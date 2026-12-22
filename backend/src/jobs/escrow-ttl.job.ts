import Redis from "ioredis";
import { PrismaClient, NotificationType } from "@prisma/client";
import { Keypair, TransactionBuilder, rpc, nativeToScVal, Contract, BASE_FEE } from "@stellar/stellar-sdk";
import { config } from "../config";
import { logger } from "../lib/logger";
import { NotificationService } from "../services/notification.service";
import { ContractService } from "../services/contract.service";

const prisma = new PrismaClient();
const ONE_HOUR_MS = 60 * 60 * 1000;

/** Warn the client once the escrow has fewer than this many days before archival. */
const WARNING_THRESHOLD_DAYS = 14;
/** Proactively extend the escrow TTL once fewer than this many days remain. */
const AUTO_EXTEND_THRESHOLD_DAYS = 7;
/** Do not repeat the warning for the same job within this window. */
const DUPLICATE_ALERT_WINDOW_MS = 24 * ONE_HOUR_MS;

// Distributed lock (mirrors expiry.job.ts): the keeper account is shared by
// every backend instance, so concurrent sweeps race on its sequence number.
const LOCK_KEY = "lock:escrow-ttl-job";
const LOCK_TTL_MS = 55_000;

function getRedisClient(): Redis | null {
  const url = process.env.REDIS_URL || "redis://localhost:6379";
  if (!url) return null;
  try {
    return new Redis(url, {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      enableReadyCheck: false,
    });
  } catch {
    return null;
  }
}

async function acquireLock(redis: Redis): Promise<boolean> {
  const result = await redis.set(LOCK_KEY, "1", "PX", LOCK_TTL_MS, "NX");
  return result === "OK";
}

async function releaseLock(redis: Redis): Promise<void> {
  await redis.del(LOCK_KEY);
}

async function checkEscrowTtls(): Promise<void> {
  logger.info("[EscrowTtlJob] Checking escrow TTLs...");
  
  try {
    const activeJobs = await prisma.job.findMany({
      where: {
        escrowStatus: "FUNDED",
        contractJobId: { not: null },
        status: { notIn: ["COMPLETED", "CANCELLED", "EXPIRED"] },
      },
      select: {
        id: true,
        title: true,
        contractJobId: true,
        clientId: true,
      },
    });

    logger.info({ count: activeJobs.length }, `[EscrowTtlJob] Found ${activeJobs.length} active jobs to check`);

    for (const job of activeJobs) {
      if (!job.contractJobId) continue;
      
      const ttlInfo = await ContractService.getEscrowTtl(job.contractJobId);
      if (!ttlInfo) {
        logger.warn({ jobId: job.id, contractJobId: job.contractJobId }, "[EscrowTtlJob] Escrow not found on-chain");
        continue;
      }

      const { daysRemaining, currentLedger, expiryLedger } = ttlInfo;
      logger.info(
        { jobId: job.id, daysRemaining, currentLedger, expiryLedger },
        `[EscrowTtlJob] Escrow status: ${daysRemaining} days remaining`
      );

      if (daysRemaining < WARNING_THRESHOLD_DAYS) {
        const lastAlerts = await prisma.notification.findMany({
          where: {
            userId: job.clientId,
            type: NotificationType.ESCROW_TTL_WARNING,
            createdAt: {
              gte: new Date(Date.now() - DUPLICATE_ALERT_WINDOW_MS),
            },
          },
        });

        const alreadyAlerted = lastAlerts.some((alert) => {
          const meta = alert.metadata;
          return (
            meta !== null &&
            typeof meta === "object" &&
            !Array.isArray(meta) &&
            (meta as { jobId?: unknown }).jobId === job.id
          );
        });

        if (!alreadyAlerted) {
          await NotificationService.sendNotification({
            userId: job.clientId,
            type: NotificationType.ESCROW_TTL_WARNING,
            title: "Escrow Expiry Warning",
            message: `The escrow for your job "${job.title}" has ${daysRemaining} days remaining before archival.`,
            metadata: { jobId: job.id, daysRemaining },
          });
          logger.info({ jobId: job.id }, "[EscrowTtlJob] Sent escrow expiry warning notification to client");
        }
      }

      if (daysRemaining < AUTO_EXTEND_THRESHOLD_DAYS) {
        if (!config.stellar.keeperSecretKey) {
          logger.warn(
            { jobId: job.id, daysRemaining },
            `[EscrowTtlJob] Escrow within ${AUTO_EXTEND_THRESHOLD_DAYS} days of expiry but no keeperSecretKey configured to extend it.`
          );
          continue;
        }

        try {
          const keeperKeypair = Keypair.fromSecret(config.stellar.keeperSecretKey);
          const server = new rpc.Server(config.stellar.rpcUrl);
          
          logger.info(
            { jobId: job.id, daysRemaining },
            `[EscrowTtlJob] Proactively extending escrow TTL (days remaining: ${daysRemaining})`
          );

          const account = await server.getAccount(keeperKeypair.publicKey());
          const contract = new Contract(config.stellar.escrowContractId);

          const tx = new TransactionBuilder(account, {
            fee: BASE_FEE,
            networkPassphrase: config.stellar.networkPassphrase,
          })
            .addOperation(
              contract.call(
                "extend_escrow_ttl",
                nativeToScVal(BigInt(job.contractJobId)),
              ),
            )
            .setTimeout(0)
            .build();

          tx.sign(keeperKeypair);

          const response = await server.sendTransaction(tx);
          if (response.status === "ERROR") {
            logger.error({ jobId: job.id, response }, "[EscrowTtlJob] Failed to submit extend_escrow_ttl transaction");
          } else {
            logger.info({ jobId: job.id, txHash: response.hash }, "[EscrowTtlJob] Submitted extend_escrow_ttl transaction");
          }
        } catch (err) {
          logger.error({ err, jobId: job.id }, "[EscrowTtlJob] Failed to extend escrow TTL");
        }
      }
    }
  } catch (error) {
    logger.error({ err: error }, "[EscrowTtlJob] Error during checking escrow TTLs");
  }
}

async function executeWithLock(): Promise<void> {
  const redis = getRedisClient();

  if (redis) {
    try {
      await redis.connect();
      const acquired = await acquireLock(redis);
      if (!acquired) {
        logger.debug(
          "[EscrowTtlJob] Lock not acquired — another instance is handling the sweep",
        );
        await redis.quit();
        return;
      }
    } catch (err) {
      logger.warn({ err }, "[EscrowTtlJob] Redis lock error, proceeding without lock");
    }
  } else {
    logger.debug("[EscrowTtlJob] No Redis configured, proceeding without distributed lock");
  }

  try {
    await checkEscrowTtls();
  } finally {
    if (redis) {
      try {
        await releaseLock(redis);
        await redis.quit();
      } catch {
        // Best-effort lock release
      }
    }
  }
}

export function startEscrowTtlJob(): void {
  void executeWithLock();
  setInterval(executeWithLock, ONE_HOUR_MS);
  logger.info("[EscrowTtlJob] Scheduled — runs every hour with distributed lock");
}

export {
  checkEscrowTtls,
  WARNING_THRESHOLD_DAYS,
  AUTO_EXTEND_THRESHOLD_DAYS,
  DUPLICATE_ALERT_WINDOW_MS,
};
