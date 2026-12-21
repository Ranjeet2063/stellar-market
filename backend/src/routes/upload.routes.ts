import { Router, Response } from "express";
import { PrismaClient } from "@prisma/client";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { authenticate, AuthRequest } from "../middleware/auth";
import { validate } from "../middleware/validation";
import { config } from "../config";
import { logger } from "../lib/logger";
import {
  upload,
  UPLOAD_DIR,
  MAX_FILE_SIZE,
  AVATAR_UPLOAD_DIR,
} from "../config/upload";
import { validateFileMimeType, formatFileSize } from "../utils/fileValidation";
import { scanFile } from "../utils/virusScanner";
import { auditLogger } from "../utils/auditLogger";
import { withUpstreamTimeout } from "../lib/upstream-timeout";

const router = Router();
const prisma = new PrismaClient();

// Rate limiter for uploads (10 uploads per hour per user)
const uploadRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => {
    const userId = (req as AuthRequest).userId;
    if (userId) return String(userId);
    return (req.ip ?? req.socket?.remoteAddress ?? "anon").replace(/^::ffff:/i, "");
  },
  validate: { ip: false },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res
      .status(429)
      .json({ error: "Upload limit reached — you may upload up to 10 files per hour" });
  },
});

// Validation schemas
const uploadSchema = {
  body: z.object({
    jobId: z.string().optional(),
    disputeId: z.string().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/, "Invalid SHA-256 hash").optional(),
    anchorTxHash: z.string().min(1).optional(),
  }),
};

const deleteSchema = {
  params: z.object({
    id: z.string(),
  }),
};

const getFileSchema = {
  params: z.object({
    id: z.string(),
  }),
};

/**
 * Horizon exposes a transaction's memo via `memo_type` plus `memo`. Evidence
 * anchors carry the file's sha256 either as a text memo (the hex digest) or as
 * a hash memo (base64-encoded 32-byte digest). Normalise both shapes to a
 * lowercase hex string so we can compare them with the digest supplied by the
 * client (issue #1949).
 */
function normaliseAnchorMemo(tx: unknown): string | null {
  if (!tx || typeof tx !== "object") return null;
  const record = tx as Record<string, unknown>;
  const memoType = record.memo_type;
  const memo = record.memo;

  if (typeof memo !== "string" || !memo) return null;

  if (memoType === "text" || memoType === "id") {
    return memo.trim().toLowerCase();
  }

  if (memoType === "hash" || memoType === "return") {
    try {
      const decoded = Buffer.from(memo, "base64");
      if (decoded.length !== 32) return null;
      return decoded.toString("hex").toLowerCase();
    } catch {
      return null;
    }
  }

  return null;
}

router.get("/avatars/:filename", (req, res) => {
  const filename = req.params.filename as string;
  if (!filename || filename.includes("..")) {
    return res.status(400).json({ error: "Invalid filename" });
  }
  const filePath = path.join(AVATAR_UPLOAD_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Avatar not found" });
  }
  res.setHeader(
    "Content-Type",
    filename.endsWith(".png") ? "image/png" : "image/jpeg",
  );
  const fileStream = fs.createReadStream(filePath);
  fileStream.pipe(res);
});

/**
 * POST /api/uploads
 * Upload a file and create attachment record
 */
router.post(
  "/",
  authenticate,
  uploadRateLimiter,
  upload.single("file"),
  validate(uploadSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const { jobId, disputeId, sha256, anchorTxHash } = req.body;

      if (anchorTxHash && !sha256) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({
          error: "sha256 is required when anchorTxHash is provided",
        });
      }

      if (!jobId && !disputeId) {
        // Clean up uploaded file
        fs.unlinkSync(req.file.path);
        return res.status(400).json({
          error: "Either jobId or disputeId must be provided",
        });
      }

      // Validate file content (MIME sniffing)
      const validation = await validateFileMimeType(req.file.path, req.file.mimetype);
      if (!validation.valid) {
        // Clean up uploaded file
        fs.unlinkSync(req.file.path);
        
        const statusCode = validation.error?.includes("match actual file content") || 
                           validation.error?.includes("Unsupported file type signature") 
                           ? 415 
                           : 400;
                           
        return res.status(statusCode).json({
          error: validation.error || "Invalid file type",
        });
      }

      // Scan file for viruses
      const scanResult = await scanFile(req.file.path);
      if (scanResult.isInfected) {
        // Delete infected file immediately
        fs.unlinkSync(req.file.path);

        // Log the incident
        auditLogger.log({
          action: "INFECTED_FILE_UPLOAD_BLOCKED",
          userId: req.userId!,
          details: {
            filename: req.file.originalname,
            viruses: scanResult.viruses,
            jobId,
            disputeId,
          },
          ipAddress: req.ip || "unknown",
        });

        return res.status(422).json({
          error: "File contains malware and has been rejected",
          viruses: scanResult.viruses,
        });
      }

      // Log if scan was skipped (for monitoring)
      if (scanResult.skipped) {
        auditLogger.log({
          action: "VIRUS_SCAN_SKIPPED",
          userId: req.userId!,
          details: {
            filename: req.file.originalname,
            reason: scanResult.error || "ClamAV not available",
          },
          ipAddress: req.ip || "unknown",
        });
      }

      // If jobId provided, verify job exists and user has access
      if (jobId) {
        const job = await prisma.job.findUnique({
          where: { id: jobId },
          select: {
            id: true,
            clientId: true,
            freelancerId: true,
          },
        });

        if (!job) {
          fs.unlinkSync(req.file.path);
          return res.status(404).json({ error: "Job not found" });
        }

        // Only job client or freelancer can upload files
        if (job.clientId !== req.userId && job.freelancerId !== req.userId) {
          fs.unlinkSync(req.file.path);
          return res.status(403).json({
            error: "Only job participants can upload files",
          });
        }
      }

      // If disputeId provided, verify dispute exists and user has access
      if (disputeId) {
        const dispute = await prisma.dispute.findUnique({
          where: { id: disputeId },
          select: {
            id: true,
            clientId: true,
            freelancerId: true,
          },
        });

        if (!dispute) {
          fs.unlinkSync(req.file.path);
          return res.status(404).json({ error: "Dispute not found" });
        }

        // Only dispute client or freelancer can upload files
        if (dispute.clientId !== req.userId && dispute.freelancerId !== req.userId) {
          fs.unlinkSync(req.file.path);
          return res.status(403).json({
            error: "Only dispute participants can upload files",
          });
        }
      }

      if (anchorTxHash) {
        try {
          const horizonRes = await withUpstreamTimeout(
            async (signal) =>
              fetch(
                `${config.stellar.horizonUrl}/transactions/${anchorTxHash}`,
                { signal },
              ),
            {
              route: "POST /api/uploads",
              target: "Horizon",
              code: "HorizonUnavailable",
            },
          );
          if (!horizonRes.ok) {
            fs.unlinkSync(req.file.path);
            return res.status(422).json({
              error:
                "Anchor transaction not found on the Stellar network. Provide a valid transaction hash.",
            });
          }

          // Existence alone is not proof of anchoring: the transaction memo
          // must carry this file's sha256 digest (issue #1949).
          let anchoredTx: unknown;
          try {
            anchoredTx = await horizonRes.json();
          } catch {
            fs.unlinkSync(req.file.path);
            return res.status(422).json({
              error: "Unable to parse anchor transaction from the Stellar network.",
            });
          }

          const txMemo = normaliseAnchorMemo(anchoredTx);
          if (!txMemo || txMemo !== sha256.toLowerCase()) {
            fs.unlinkSync(req.file.path);
            return res.status(422).json({
              error:
                "Anchor transaction memo does not match the uploaded file's sha256.",
            });
          }
        } catch (error) {
          fs.unlinkSync(req.file.path);
          const statusCode = (error as { statusCode?: number })?.statusCode || 502;
          return res.status(statusCode).json({
            error:
              "Unable to verify anchor transaction on the Stellar network. Please try again.",
          });
        }
      }

      const attachment = await prisma.attachment.create({
        data: {
          uploaderId: req.userId!,
          jobId: jobId || null,
          disputeId: disputeId || null,
          filename: req.file.filename,
          originalName: req.file.originalname,
          mimeType: validation.detectedType || req.file.mimetype,
          size: req.file.size,
          url: `/api/uploads/${req.file.filename}`,
          sha256: sha256 || null,
          anchorTxHash: anchorTxHash || null,
        },
        include: {
          uploader: {
            select: {
              id: true,
              username: true,
              walletAddress: true,
            },
          },
        },
      });

      res.status(201).json({
        ...attachment,
        sizeFormatted: formatFileSize(attachment.size),
      });
    } catch (error) {
      // Clean up file if it was uploaded
      if (req.file && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }

      // Handle multer errors
      if ((error as { code?: string })?.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          error: `File too large. Maximum size is ${formatFileSize(MAX_FILE_SIZE)}`,
        });
      }

      logger.error({ err: error }, "Error uploading file:");
      res.status(500).json({ error: "Failed to upload file" });
    }
  },
);

/**
 * GET /api/uploads/:id
 * Download or view a file
 */
router.get(
  "/:id",
  authenticate,
  validate(getFileSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const attachmentId = req.params.id as string;

      // Check if id is a filename (for backward compatibility)
      let attachment;
      if (attachmentId.includes(".")) {
        // It's a filename
        attachment = await prisma.attachment.findFirst({
          where: { filename: attachmentId },
          include: {
            job: {
              select: {
                id: true,
                clientId: true,
                freelancerId: true,
              },
            },
            dispute: {
              select: {
                id: true,
                clientId: true,
                freelancerId: true,
              },
            },
          },
        });
      } else {
        // It's an ID
        attachment = await prisma.attachment.findUnique({
          where: { id: attachmentId },
          include: {
            job: {
              select: {
                id: true,
                clientId: true,
                freelancerId: true,
              },
            },
            dispute: {
              select: {
                id: true,
                clientId: true,
                freelancerId: true,
              },
            },
          },
        });
      }

      if (!attachment) {
        return res.status(404).json({ error: "File not found" });
      }

      // Access control: job participants can download job / milestone files
      if (attachment.job) {
        const isParticipant =
          attachment.job.clientId === req.userId ||
          attachment.job.freelancerId === req.userId;

        if (!isParticipant && attachment.uploaderId !== req.userId) {
          return res.status(403).json({ error: "Access denied" });
        }
      } else if (attachment.dispute) {
        const isDisputeParty =
          attachment.dispute.clientId === req.userId ||
          attachment.dispute.freelancerId === req.userId;

        if (!isDisputeParty && attachment.uploaderId !== req.userId) {
          return res.status(403).json({ error: "Access denied" });
        }
      } else if (attachment.uploaderId !== req.userId) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Check if file exists
      const filePath = path.join(UPLOAD_DIR, attachment.filename);
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: "File not found on server" });
      }

      // Set appropriate headers
      res.setHeader("Content-Type", attachment.mimeType);
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${attachment.originalName}"`,
      );

      // Stream file
      const fileStream = fs.createReadStream(filePath);
      fileStream.pipe(res);
    } catch (error) {
      logger.error({ err: error }, "Error downloading file:");
      res.status(500).json({ error: "Failed to download file" });
    }
  },
);

/**
 * GET /api/uploads/:id/verify
 * Re-compute SHA-256 of the stored file and compare against the recorded hash
 */
router.get(
  "/:id/verify",
  authenticate,
  validate(getFileSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const attachment = await prisma.attachment.findUnique({
        where: { id: req.params.id as string },
        include: {
          job: {
            select: {
              id: true,
              clientId: true,
              freelancerId: true,
            },
          },
          dispute: {
            select: {
              id: true,
              clientId: true,
              freelancerId: true,
            },
          },
        },
      });

      if (!attachment) {
        return res.status(404).json({ error: "Attachment not found" });
      }

      // Access control: reuse the same logic as the download route
      if (attachment.job) {
        const isParticipant =
          attachment.job.clientId === req.userId ||
          attachment.job.freelancerId === req.userId;

        if (!isParticipant && attachment.uploaderId !== req.userId) {
          return res.status(403).json({ error: "Access denied" });
        }
      } else if (attachment.dispute) {
        const isDisputeParty =
          attachment.dispute.clientId === req.userId ||
          attachment.dispute.freelancerId === req.userId;

        if (!isDisputeParty && attachment.uploaderId !== req.userId) {
          return res.status(403).json({ error: "Access denied" });
        }
      } else if (attachment.uploaderId !== req.userId) {
        return res.status(403).json({ error: "Access denied" });
      }

      if (!attachment.sha256) {
        return res.status(400).json({
          error: "No integrity hash recorded for this attachment",
        });
      }

      const filePath = path.join(UPLOAD_DIR, attachment.filename);
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: "File not found on server" });
      }

      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);

      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", resolve);
        stream.on("error", reject);
      });

      const computedHash = hash.digest("hex");
      const intact = computedHash === attachment.sha256;

      res.json({
        intact,
        storedHash: attachment.sha256,
        computedHash,
        anchorTxHash: attachment.anchorTxHash,
        fileName: attachment.originalName,
      });
    } catch (error) {
      logger.error({ err: error }, "Error verifying file integrity:");
      res.status(500).json({ error: "Failed to verify file integrity" });
    }
  },
);

/**
 * DELETE /api/uploads/:id
 * Delete a file (only uploader can delete)
 */
router.delete(
  "/:id",
  authenticate,
  validate(deleteSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const attachmentId = req.params.id as string;

      const attachment = await prisma.attachment.findUnique({
        where: { id: attachmentId },
      });

      if (!attachment) {
        return res.status(404).json({ error: "File not found" });
      }

      // Only uploader can delete
      if (attachment.uploaderId !== req.userId) {
        return res.status(403).json({
          error: "Only the uploader can delete this file",
        });
      }

      // Delete file from filesystem
      const filePath = path.join(UPLOAD_DIR, attachment.filename);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }

      // Delete database record
      await prisma.attachment.delete({
        where: { id: attachmentId },
      });

      res.json({ message: "File deleted successfully" });
    } catch (error) {
      logger.error({ err: error }, "Error deleting file:");
      res.status(500).json({ error: "Failed to delete file" });
    }
  },
);

/**
 * GET /api/uploads/job/:jobId
 * Get all attachments for a job
 */
router.get(
  "/job/:jobId",
  authenticate,
  async (req: AuthRequest, res: Response) => {
    try {
      const jobId = req.params.jobId as string;

      // Verify job exists and user has access
      const job = await prisma.job.findUnique({
        where: { id: jobId },
        select: {
          id: true,
          clientId: true,
          freelancerId: true,
        },
      });

      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }

      if (job.clientId !== req.userId && job.freelancerId !== req.userId) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Get attachments
      const attachments = await prisma.attachment.findMany({
        where: { jobId },
        include: {
          uploader: {
            select: {
              id: true,
              username: true,
              walletAddress: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      res.json({
        attachments: attachments.map((att) => ({
          ...att,
          sizeFormatted: formatFileSize(att.size),
        })),
      });
    } catch (error) {
      logger.error({ err: error }, "Error fetching job attachments:");
      res.status(500).json({ error: "Failed to fetch attachments" });
    }
  },
);

export default router;
