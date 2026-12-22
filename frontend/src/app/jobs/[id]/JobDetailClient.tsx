"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useParams } from "next/navigation";
import { useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import {
  Clock,
  DollarSign,
  ArrowLeft,
  MessageSquare,
  ShieldCheck,
  AlertCircle,
  Loader2,
  CheckCircle,
  UserCheck,
  XCircle,
  PencilLine,
  Star,
  ChevronDown,
} from "lucide-react";
import Link from "next/link";
import axios from "axios";
import { useWallet } from "@/context/WalletContext";
import { useAuth } from "@/context/AuthContext";
import { PAYMENT_TOKENS, checkTokenBalance, requiredTokenAmount } from "@/constants/jobs";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import StatusBadge from "@/components/StatusBadge";
import ApplyModal from "@/components/ApplyModal";
import RaiseDisputeModal from "@/components/RaiseDisputeModal";
import ReviewModal from "@/components/ReviewModal";
import MilestoneTimeline, {
  getMilestoneDraftKey,
  type MilestoneSubmissionDraft,
} from "@/components/MilestoneTimeline";
import MilestoneProgressTracker from "@/components/MilestoneProgressTracker";
import TransactionConfirmationModal from "@/components/TransactionConfirmationModal";
import DepositRateInfo from "@/components/DepositRateInfo";
import ProposeRevisionModal, {
  type ProposeRevisionMilestoneInput,
} from "@/components/ProposeRevisionModal";
import { Job, Application, PaginatedResponse, Review } from "@/types";
import { parseJobIdFromResult } from "@/utils/stellar";
import ShareMenu from "@/components/ShareMenu";
import { useToast } from "@/components/Toast";
import WalletAddress from "@/components/WalletAddress";
import ApproveMilestoneModal from "@/components/ApproveMilestoneModal";
import Avatar from "@/components/Avatar";


const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000/api/v1";

function stroopsToXlm(stroops: string): number {
  try {
    return Number(BigInt(stroops || "0")) / 10_000_000;
  } catch {
    return 0;
  }
}

type PendingOnChainAction = {
  title: string;
  description: string;
  actionLabel: string;
  xdr: string;
  confirmType:
    | "CREATE_JOB"
    | "FUND_JOB"
    | "APPROVE_MILESTONE"
    | "SUBMIT_MILESTONE"
    | "PROPOSE_REVISION"
    | "ACCEPT_REVISION"
    | "REJECT_REVISION"
    | "EXTEND_DEADLINE"
    | "CANCEL_JOB"
    | "CLAIM_REFUND";
  milestoneId?: string;
  submissionDraft?: MilestoneSubmissionDraft;
  newDeadline?: string;
  onChainJobId?: number | string;
  /** Exchange-rate parity context for the FUND_JOB confirmation. */
  rateInfo?: {
    agreedValueStroops: string;
    maxSlippageBps: number;
  };
};

// Only the confirmTypes that actually move funds are tracked with the
// backend's transaction-status endpoint (see WalletContext.signAndBroadcastTransaction),
// since the Transaction model's `type` column is also used for the user-facing
// financial transaction history and shouldn't be populated with non-monetary
// actions (e.g. CREATE_JOB, PROPOSE_REVISION) under a misleading DEPOSIT/RELEASE/REFUND label.
const MONEY_MOVING_TX_TYPE: Partial<
  Record<PendingOnChainAction["confirmType"], "DEPOSIT" | "RELEASE" | "REFUND">
> = {
  FUND_JOB: "DEPOSIT",
  APPROVE_MILESTONE: "RELEASE",
  CANCEL_JOB: "REFUND",
  CLAIM_REFUND: "REFUND",
};

// Endpoints that produce a fresh unsigned XDR for a given confirmType, reused
// both for the initial build and to rebuild after an EXPIRED (canRetry) result.
const CONFIRM_TYPE_ENDPOINT: Partial<Record<PendingOnChainAction["confirmType"], string>> = {
  FUND_JOB: "/escrow/init-fund",
  APPROVE_MILESTONE: "/escrow/init-approve",
  CANCEL_JOB: "/escrow/init-cancel",
  CLAIM_REFUND: "/escrow/init-refund",
};

// Saved after a successful broadcast but before (or after a failed) confirm-tx
// call.  Persisted to localStorage so it survives a page reload.  The retry
// path re-sends this hash to confirm-tx without re-signing or re-broadcasting.
type PendingConfirmation = {
  hash: string;
  confirmType: PendingOnChainAction["confirmType"];
  milestoneId?: string;
  submissionDraft?: MilestoneSubmissionDraft;
  newDeadline?: string;
  onChainJobId?: number | string;
};

// Unique key per action so concurrent approvals on different milestones each
// get their own slot rather than the latter overwriting the former.
function confirmActionKey(
  confirmType: PendingOnChainAction["confirmType"],
  milestoneId?: string,
): string {
  return `${confirmType}:${milestoneId ?? ""}`;
}

const CONFIRM_TYPE_LABEL: Partial<Record<PendingOnChainAction["confirmType"], string>> = {
  FUND_JOB: "Fund escrow",
  APPROVE_MILESTONE: "Approve milestone",
  CANCEL_JOB: "Cancel and refund",
  CLAIM_REFUND: "Claim refund",
  SUBMIT_MILESTONE: "Submit milestone",
  PROPOSE_REVISION: "Propose revision",
  ACCEPT_REVISION: "Accept revision",
  REJECT_REVISION: "Reject revision",
  EXTEND_DEADLINE: "Extend deadline",
  CREATE_JOB: "Initialize escrow",
};

export default function JobDetailClient({
  initialJob,
}: {
  initialJob?: Job | null;
}) {
  const { id } = useParams();
  const { address, balances, signAndBroadcastTransaction } = useWallet();
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const {
    data: job = initialJob ?? null,
    isLoading: isJobLoading,
    isFetching: isJobFetching,
    error: jobError
  } = useQuery<Job | null>({
    queryKey: ["job", id],
    queryFn: async () => {
      // Read the auth token with the correct key (stellarmarket_jwt) falling
      // back to the legacy "token" key for backward compatibility (#958).
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      const res = await axios.get(`${API_URL}/jobs/${id}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      return res.data;
    },
    initialData: initialJob ?? undefined,
    staleTime: 60_000,
    // initialJob comes from an unauthenticated server-side fetch (SSR can't
    // read the browser's token), which is deliberately a reduced shape —
    // missing deadline/status/skills/etc. staleTime alone let that reduced
    // data sit there as "fresh" for a full 60s (even across a hard refresh,
    // since a fresh SSR fetch just re-seeds the same reduced shape), so a
    // logged-in viewer's own authenticated, complete fetch never ran and
    // e.g. the Apply button stayed hidden because job.status looked missing.
    // Forcing a refetch on every mount doesn't defeat the point of
    // initialData (instant first paint) — it just stops that first paint
    // from being mistaken for the real, authenticated answer.
    refetchOnMount: "always",
  });

  const {
    data: reviews = [],
    isLoading: reviewsLoading
  } = useQuery<Review[]>({
    queryKey: ["reviews", id],
    queryFn: async () => {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      const res = await axios.get<PaginatedResponse<Review>>(`${API_URL}/reviews`, {
        params: { jobId: id, page: 1, limit: 50 },
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      return res.data.data ?? [];
    },
    staleTime: 60_000,
  });

  const {
    data: myAppInfo
  } = useQuery<{ applied: boolean; appId: string | null }>({
    queryKey: ["application", id, user?.id],
    queryFn: async () => {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      if (!token || !user) return { applied: false, appId: null };
      try {
        const res = await axios.get<PaginatedResponse<Application>>(`${API_URL}/applications`, {
          params: { jobId: id, freelancerId: user.id, limit: 1 },
          headers: { Authorization: `Bearer ${token}` },
        });
        const applied = res.data.total > 0;
        return {
          applied,
          appId: applied && res.data.data[0] ? res.data.data[0].id : null
        };
      } catch {
        return { applied: false, appId: null };
      }
    },
    enabled: !!user && user.role === "FREELANCER",
    staleTime: 60_000,
  });

  const hasApplied = myAppInfo?.applied ?? false;
  const myApplicationId = myAppInfo?.appId ?? null;

  const PAGE_SIZE = 20;

  const {
    data: appsPages,
    isLoading: loadingApps,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: ["applications", id],
    queryFn: async ({ pageParam = 1 }: { pageParam: number }) => {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      const res = await axios.get<{ data: Application[]; total: number; page: number; totalPages: number }>(
        `${API_URL}/jobs/${id}/applications`,
        {
          params: { page: pageParam, limit: PAGE_SIZE },
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }
      );
      return res.data;
    },
    getNextPageParam: (lastPage) =>
      lastPage.page < lastPage.totalPages ? lastPage.page + 1 : undefined,
    initialPageParam: 1,
    enabled: !!job && !!user && user.id === job.client.id,
    staleTime: 60_000,
  });

  const applications = appsPages?.pages.flatMap((p) => p.data) ?? [];
  const totalApplications = appsPages?.pages[0]?.total ?? 0;

  const loading = isJobLoading;

  const setJob = useCallback((updater: Job | null | ((prev: Job | null) => Job | null)) => {
    queryClient.setQueryData<Job | null>(["job", id], (old) => {
      if (typeof updater === 'function') {
        return updater(old ?? null);
      }
      return updater;
    });
  }, [queryClient, id]);

  const setHasApplied = (val: boolean) => {
    queryClient.setQueryData<{ applied: boolean; appId: string | null } | undefined>(["application", id, user?.id], (old) => old ? { ...old, applied: val } : undefined);
  };

  const setMyApplicationId = (val: string | null) => {
    queryClient.setQueryData<{ applied: boolean; appId: string | null } | undefined>(["application", id, user?.id], (old) => old ? { ...old, appId: val } : undefined);
  };

  const [processing, setProcessing] = useState(false);
  const [actioningMilestoneId, setActioningMilestoneId] = useState<
    string | null
  >(null);
  const [confirmingMilestoneId, setConfirmingMilestoneId] = useState<
    string | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (jobError) {
      setError(jobError instanceof Error ? jobError.message : "Failed to fetch job details.");
    }
  }, [jobError]);

  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [disputeModalOpen, setDisputeModalOpen] = useState(false);
  const [reviewModalOpen, setReviewModalOpen] = useState(false);
  const [withdrawConfirmOpen, setWithdrawConfirmOpen] = useState(false);
  const withdrawConfirmRef = useRef<HTMLDivElement>(null);
  useFocusTrap(withdrawConfirmRef, { open: withdrawConfirmOpen, onClose: () => setWithdrawConfirmOpen(false) });
  const [withdrawing, setWithdrawing] = useState(false);

  // Accepting an application never syncs the job's budget/milestones to the
  // freelancer's bid — nothing prevents a client from accidentally accepting
  // a bid that doesn't match what the job actually pays out. Surface that
  // mismatch before the accept goes through instead of leaving it to be
  // discovered mid-contract.
  const [acceptBidMismatch, setAcceptBidMismatch] = useState<{
    appId: string;
    freelancerName: string;
    bidAmount: number;
  } | null>(null);
  const acceptBidMismatchRef = useRef<HTMLDivElement>(null);
  useFocusTrap(acceptBidMismatchRef, {
    open: !!acceptBidMismatch,
    onClose: () => setAcceptBidMismatch(null),
  });
  const [actioningApp, setActioningApp] = useState<string | null>(null);
  const [proposeRevisionOpen, setProposeRevisionOpen] = useState(false);
  const [recentlyApprovedMilestoneId, setRecentlyApprovedMilestoneId] = useState<
    string | null
  >(null);
  const [extendDeadlineDate, setExtendDeadlineDate] = useState<Record<string, string>>({});
  const [pendingOnChainAction, setPendingOnChainAction] = useState<PendingOnChainAction | null>(null);
  const [pendingConfirmations, setPendingConfirmations] = useState<Record<string, PendingConfirmation>>({});
  const [selectedPaymentToken, setSelectedPaymentToken] = useState<(typeof PAYMENT_TOKENS)[number]>("XLM");
  const [approveMilestoneModalId, setApproveMilestoneModalId] = useState<string | null>(null);

  const isClient = Boolean(job && address === job.client.walletAddress);

  const fetchJob = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["job", id] });
    await queryClient.invalidateQueries({ queryKey: ["reviews", id] });
    await queryClient.invalidateQueries({ queryKey: ["application", id, user?.id] });
  }, [queryClient, id, user?.id]);

  const fetchApplications = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["applications", id] });
  }, [queryClient, id]);

  // Restore any in-flight confirmations from localStorage on mount so page
  // reloads after a successful broadcast still show the retry banner.
  useEffect(() => {
    try {
      const prefix = `sm_pending_confirm_${String(id)}:`;
      const restored: Record<string, PendingConfirmation> = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const conf = JSON.parse(raw) as PendingConfirmation;
        restored[confirmActionKey(conf.confirmType, conf.milestoneId)] = conf;
      }
      if (Object.keys(restored).length > 0) setPendingConfirmations(restored);
    } catch {
      // localStorage unavailable or malformed — ignore
    }
  }, [id]);

  const savePendingConfirmation = useCallback((conf: PendingConfirmation) => {
    try {
      const storageKey = `sm_pending_confirm_${String(id)}:${confirmActionKey(conf.confirmType, conf.milestoneId)}`;
      localStorage.setItem(storageKey, JSON.stringify(conf));
    } catch {
      // localStorage unavailable — in-memory state is the fallback
    }
    const actionKey = confirmActionKey(conf.confirmType, conf.milestoneId);
    setPendingConfirmations((prev) => ({ ...prev, [actionKey]: conf }));
  }, [id]);

  const clearPendingConfirmation = useCallback(
    (confirmType: PendingOnChainAction["confirmType"], milestoneId?: string) => {
      try {
        const storageKey = `sm_pending_confirm_${String(id)}:${confirmActionKey(confirmType, milestoneId)}`;
        localStorage.removeItem(storageKey);
      } catch {
        // ignore
      }
      const actionKey = confirmActionKey(confirmType, milestoneId);
      setPendingConfirmations((prev) => {
        const next = { ...prev };
        delete next[actionKey];
        return next;
      });
    },
    [id],
  );

  const retryConfirmation = useCallback(async (conf: PendingConfirmation) => {
    setError(null);
    setProcessing(true);
    try {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      await axios.post(
        `${API_URL}/escrow/confirm-tx`,
        {
          hash: conf.hash,
          type: conf.confirmType,
          jobId: id,
          milestoneId: conf.milestoneId,
          submissionDraft: conf.submissionDraft,
          newDeadline: conf.newDeadline,
          onChainJobId: conf.onChainJobId,
        },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      clearPendingConfirmation(conf.confirmType, conf.milestoneId);
      await fetchJob();
      if (conf.confirmType === "APPROVE_MILESTONE" && conf.milestoneId) {
        setRecentlyApprovedMilestoneId(conf.milestoneId);
      }
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : "Confirmation retry failed. Please try again.",
      );
    } finally {
      setProcessing(false);
    }
  }, [id, clearPendingConfirmation, fetchJob]);

  const handleApplicationStatus = async (
    appId: string,
    status: "ACCEPTED" | "REJECTED",
  ) => {
    setActioningApp(appId);
    try {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      await axios.put(
        `${API_URL}/applications/${appId}/status`,
        { status },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      await fetchApplications();
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : "Failed to update application.",
      );
    } finally {
      setActioningApp(null);
    }
  };

  const myReview = useMemo(() => {
    if (!user) return null;
    return reviews.find((r) => r.reviewerId === user.id) ?? null;
  }, [reviews, user]);

  // Auto-show review modal when job is completed and current user hasn't reviewed yet.
  // Runs once after job + reviews are loaded.
  useEffect(() => {
    if (!job || !user) return;
    if (job.status !== "COMPLETED") return;
    if (myReview) return; // already reviewed

    const isParticipant =
      user.id === job.client.id ||
      (job.freelancer && user.id === job.freelancer.id);
    if (!isParticipant) return;

    // Only auto-open once per session per job
    const sessionKey = `review_prompted_${job.id}`;
    if (sessionStorage.getItem(sessionKey)) return;
    sessionStorage.setItem(sessionKey, "1");

    setReviewModalOpen(true);
  }, [job, user, myReview]);

  useEffect(() => {
    if (!recentlyApprovedMilestoneId) return;
    if (!job) return;

    const timer = window.setTimeout(() => {
      setRecentlyApprovedMilestoneId(null);
    }, 1600);

    const allApproved = job.milestones.every((m) => m.status === "APPROVED");
    if (allApproved && isClient && job.status === "IN_PROGRESS") {
      setRecentlyApprovedMilestoneId(null);
      void handleCompleteJob();
    }

    return () => window.clearTimeout(timer);
  }, [job, isClient, recentlyApprovedMilestoneId]);

  const handleWithdrawApplication = async () => {
    if (!myApplicationId) return;
    setWithdrawing(true);
    try {
      const token = localStorage.getItem("stellarmarket_jwt");
      await axios.delete(`${API_URL}/applications/${myApplicationId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setHasApplied(false);
      setMyApplicationId(null);
      setWithdrawConfirmOpen(false);
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : "Failed to withdraw application.",
      );
    } finally {
      setWithdrawing(false);
    }
  };

  const rebuildXdrForAction = async (
    action: PendingOnChainAction,
    authToken: string | null,
  ): Promise<string> => {
    const endpoint = CONFIRM_TYPE_ENDPOINT[action.confirmType];
    if (!endpoint) {
      throw new Error("This action cannot be automatically retried.");
    }
    const payload: Record<string, unknown> =
      action.confirmType === "FUND_JOB"
        ? { jobId: id, paymentToken: selectedPaymentToken }
        : action.confirmType === "APPROVE_MILESTONE"
          ? { milestoneId: action.milestoneId }
          : { jobId: id };

    const res = await axios.post(`${API_URL}${endpoint}`, payload, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    return res.data.xdr;
  };

  const confirmPendingOnChainAction = async (preparedXdr: string) => {
    if (!pendingOnChainAction) return;

    const action = pendingOnChainAction;
    setError(null);
    setProcessing(true);
    if (action.confirmType === "APPROVE_MILESTONE" && action.milestoneId) {
      setConfirmingMilestoneId(action.milestoneId);
    }

    try {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      const txType = MONEY_MOVING_TX_TYPE[action.confirmType];
      const meta = txType
        ? { type: txType, jobId: String(id), milestoneId: action.milestoneId }
        : undefined;

      let xdrToSend = preparedXdr;
      let txResult = await signAndBroadcastTransaction(xdrToSend, meta);

      if (!txResult.success && txResult.canRetry && meta) {
        // Transaction's ledger deadline passed before it was included — the
        // original sequence number is no longer usable. Rebuild against the
        // same init endpoint (which always fetches the account's current
        // sequence number) and resubmit once.
        xdrToSend = await rebuildXdrForAction(action, token);
        txResult = await signAndBroadcastTransaction(xdrToSend, meta);
      }

      if (txResult.status === "STALE_SESSION") {
        throw new Error(
          "Wallet changed while the transaction was processing. No job update was confirmed.",
        );
      }
      if (!txResult.success) {
        throw new Error(txResult.error || "Transaction failed");
      }

      let onChainJobId: number | string | undefined =
        action.onChainJobId ?? job?.contractJobId;

      if (action.confirmType === "CREATE_JOB") {
        if (!txResult.resultXdr) {
          throw new Error(
            "Transaction succeeded but no return value was found — cannot determine on-chain job ID",
          );
        }
        onChainJobId = parseJobIdFromResult(txResult.resultXdr);
      }

      // Broadcast succeeded — close the XDR modal immediately and persist the
      // hash before the fallible backend call.  If confirm-tx fails, the retry
      // banner lets the user confirm the same hash without re-broadcasting.
      savePendingConfirmation({
        hash: txResult.hash!,
        confirmType: action.confirmType,
        milestoneId: action.milestoneId,
        submissionDraft: action.submissionDraft,
        newDeadline: action.newDeadline,
        onChainJobId,
      });
      setPendingOnChainAction(null);

      await axios.post(
        `${API_URL}/escrow/confirm-tx`,
        {
          hash: txResult.hash,
          type: action.confirmType,
          jobId: id,
          milestoneId: action.milestoneId,
          submissionDraft: action.submissionDraft,
          newDeadline: action.newDeadline,
          onChainJobId,
        },
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );

      clearPendingConfirmation(action.confirmType, action.milestoneId);
      await fetchJob();

      if (
        action.confirmType === "APPROVE_MILESTONE" &&
        action.milestoneId
      ) {
        setRecentlyApprovedMilestoneId(action.milestoneId);
      }

      if (
        action.confirmType === "SUBMIT_MILESTONE" &&
        action.milestoneId &&
        job
      ) {
        window.localStorage.removeItem(
          getMilestoneDraftKey(job.id, action.milestoneId),
        );
      }

      if (action.confirmType === "PROPOSE_REVISION") {
        setProposeRevisionOpen(false);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Action failed.");
      // If pendingConfirmation was saved (broadcast succeeded), the XDR modal
      // is already closed and the retry banner guides the user.
      // If broadcast failed, pendingConfirmation was never set and the modal
      // remains open so the user can try signing again.
    } finally {
      setConfirmingMilestoneId(null);
      setProcessing(false);
    }
  };

  const handleEscrowAction = async (
    action:
      | "init"
      | "fund"
      | "approve"
      | "submit"
      | "extend-deadline"
      | "cancel"
      | "refund",
    milestoneId?: string,
    submissionDraft?: MilestoneSubmissionDraft,
  ) => {
    setError(null);

    try {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      let endpoint = "";
      let payload: Record<string, unknown> = { jobId: id };
      let type: PendingOnChainAction["confirmType"] = "CREATE_JOB";
      let title = "";
      let description = "";
      let actionLabel = "Confirm";

      if (action === "init") {
        endpoint = "/escrow/init-create";
        type = "CREATE_JOB";
        title = "Initialize escrow";
        description = "Deploy the job to the on-chain escrow contract.";
        actionLabel = "Confirm initialize";
      } else if (action === "fund") {
        endpoint = "/escrow/init-fund";
        payload = { jobId: id, paymentToken: selectedPaymentToken };
        type = "FUND_JOB";
        title = "Fund escrow";
        description = "Lock the job budget into the escrow contract.";
        actionLabel = "Confirm funding";
      } else if (action === "approve") {
        endpoint = "/escrow/init-approve";
        payload = { milestoneId };
        type = "APPROVE_MILESTONE";
        title = "Approve milestone";
        description = "Approve the milestone and release the associated funds.";
        actionLabel = "Confirm approval";
      } else if (action === "submit") {
        endpoint = "/escrow/init-submit";
        payload = { milestoneId, submissionDraft };
        type = "SUBMIT_MILESTONE";
        title = "Submit milestone";
        description = "Submit the milestone for client review.";
        actionLabel = "Confirm submission";
      } else if (action === "extend-deadline") {
        endpoint = "/escrow/init-extend-deadline";
        payload = {
          milestoneId,
          newDeadline: milestoneId ? extendDeadlineDate[milestoneId] : undefined,
        };
        type = "EXTEND_DEADLINE";
        title = "Extend milestone deadline";
        description = "Request a new deadline for this milestone.";
        actionLabel = "Confirm extension";
      } else if (action === "cancel") {
        endpoint = "/escrow/init-cancel";
        type = "CANCEL_JOB";
        title = "Cancel and refund";
        description =
          "Cancel the job and return the remaining escrow balance to the client.";
        actionLabel = "Confirm cancel";
      } else if (action === "refund") {
        endpoint = "/escrow/init-refund";
        type = "CLAIM_REFUND";
        title = "Claim refund";
        description =
          "Claim the refundable balance after the job deadline and grace period.";
        actionLabel = "Confirm refund";
      }

      const res = await axios.post(`${API_URL}${endpoint}`, payload, {
        headers: { Authorization: `Bearer ${token}` },
      });

      setPendingOnChainAction({
        title,
        description,
        actionLabel,
        xdr: res.data.xdr,
        confirmType: type,
        milestoneId,
        submissionDraft,
        newDeadline:
          action === "extend-deadline" && milestoneId
            ? extendDeadlineDate[milestoneId]
            : undefined,
        rateInfo:
          action === "fund" && res.data.agreedValueStroops
            ? {
                agreedValueStroops: String(res.data.agreedValueStroops),
                maxSlippageBps: Number(res.data.maxSlippageBps ?? 0),
              }
            : undefined,
      });
    } catch (err: unknown) {
      // Surface the contract's exchange-rate parity failures with their detail.
      if (axios.isAxiosError(err) && err.response?.data?.error === "InsufficientValue") {
        setError(
          err.response.data.message ??
            "The deposit is worth less than the agreed job value at the current exchange rate.",
        );
      } else if (axios.isAxiosError(err) && err.response?.data?.error === "OracleUnavailable") {
        setError(
          err.response.data.message ??
            "The exchange-rate oracle is currently unavailable. Try again shortly.",
        );
      } else {
        setError(err instanceof Error ? err.message : "Action failed.");
      }
    }
  };

  const handleCompleteJob = async () => {
    setError(null);
    setProcessing(true);
    try {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      await axios.patch(
        `${API_URL}/jobs/${id}/complete`,
        {},
        { headers: { Authorization: `Bearer ${token}` } },
      );

      await fetchJob();

      // Show review modal after completion
      if (!myReview) {
        setReviewModalOpen(true);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to complete job.");
    } finally {
      setProcessing(false);
    }
  };

  const handleUpdateMilestoneStatus = async (
    milestoneId: string,
    status: string,
  ) => {
    setError(null);
    setActioningMilestoneId(milestoneId);
    try {
      const token =
        localStorage.getItem("stellarmarket_jwt") ??
        localStorage.getItem("token");
      await axios.patch(
        `${API_URL}/milestones/${milestoneId}/status`,
        { status },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      await fetchJob();
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to update milestone status.",
      );
    } finally {
      setActioningMilestoneId(null);
    }
  };

  const handleSubmitMilestone = async (
    milestoneId: string,
    draft?: MilestoneSubmissionDraft,
  ) => {
    await handleEscrowAction("submit", milestoneId, draft);
  };

  const handleApproveMilestone = async (milestoneId: string) => {
    setError(null);
    setActioningMilestoneId(milestoneId);
    const previousMilestones = job?.milestones ?? [];
    setJob((prev) =>
      prev
        ? {
            ...prev,
            milestones: prev.milestones.map((m) =>
              m.id === milestoneId ? { ...m, status: "APPROVED" } : m,
            ),
          }
        : prev,
    );
    setConfirmingMilestoneId(milestoneId);
    try {
      const token =
        localStorage.getItem("stellarmarket_jwt") ??
        localStorage.getItem("token");

      if (!token) {
        throw new Error("Please log in again.");
      }

      const fetchApproveXdr = async () => {
        const r = await axios.put(
          `${API_URL}/milestones/${milestoneId}/approve`,
          {},
          { headers: { Authorization: `Bearer ${token}` } },
        );
        return r.data.xdr as string;
      };

      const meta = { type: "RELEASE" as const, jobId: String(id), milestoneId };
      let xdrToSend = await fetchApproveXdr();
      let txResult = await signAndBroadcastTransaction(xdrToSend, meta);

      if (!txResult.success && txResult.canRetry) {
        xdrToSend = await fetchApproveXdr();
        txResult = await signAndBroadcastTransaction(xdrToSend, meta);
      }

      if (txResult.status === "STALE_SESSION") {
        throw new Error(
          "Wallet changed while the milestone transaction was processing. The milestone was not confirmed.",
        );
      }
      if (!txResult.success) {
        throw new Error(txResult.error || "Transaction failed");
      }

      // Broadcast succeeded — save the hash before the fallible backend call
      // so a confirm-tx failure can be retried without re-broadcasting.
      savePendingConfirmation({
        hash: txResult.hash!,
        confirmType: "APPROVE_MILESTONE",
        milestoneId,
      });

      try {
        await axios.post(
          `${API_URL}/escrow/confirm-tx`,
          { hash: txResult.hash, type: "APPROVE_MILESTONE", jobId: id, milestoneId },
          { headers: { Authorization: `Bearer ${token}` } },
        );
        clearPendingConfirmation("APPROVE_MILESTONE", milestoneId);
        await fetchJob();
        setRecentlyApprovedMilestoneId(milestoneId);
      } catch (confirmErr: unknown) {
        // The on-chain release already succeeded. Never roll back the milestone
        // status — the retry banner guides the user to re-confirm with the same
        // hash without re-broadcasting.
        setError(
          confirmErr instanceof Error
            ? confirmErr.message
            : "Transaction confirmed on-chain but the server has not recorded it yet. Use the retry button above to complete confirmation.",
        );
      }
    } catch (err: unknown) {
      // Broadcast failed — safe to revert the optimistic update since nothing
      // moved on-chain.
      setJob((prev) =>
        prev
          ? {
              ...prev,
              milestones: prev.milestones.map((m) =>
                m.id === milestoneId
                  ? {
                      ...m,
                      status:
                        previousMilestones.find((pm) => pm.id === milestoneId)
                          ?.status ?? m.status,
                    }
                  : m,
              ),
            }
          : prev,
      );
      setRecentlyApprovedMilestoneId(null);
      setError(err instanceof Error ? err.message : "Action failed.");
      toast.error("Failed to approve milestone. Please try again.");
    } finally {
      setConfirmingMilestoneId(null);
      setActioningMilestoneId(null);
    }
  };

  const handleRevisionEscrow = async (
    action: "propose" | "accept" | "reject",
    milestones?: ProposeRevisionMilestoneInput[],
  ) => {
    setError(null);
    try {
      const token = localStorage.getItem("stellarmarket_jwt") ?? localStorage.getItem("token");
      let endpoint = "";
      let type: PendingOnChainAction["confirmType"] = "PROPOSE_REVISION";
      let title = "";
      let description = "";
      const payload: Record<string, unknown> = { jobId: id };

      if (action === "propose") {
        endpoint = "/escrow/init-propose-revision";
        type = "PROPOSE_REVISION";
        payload.milestones = milestones;
        title = "Propose revision";
        description = "Submit revised milestones and budget to the on-chain escrow.";
      } else if (action === "accept") {
        endpoint = "/escrow/init-accept-revision";
        type = "ACCEPT_REVISION";
        title = "Accept revision";
        description = "Accept the pending revision proposal on-chain.";
      } else {
        endpoint = "/escrow/init-reject-revision";
        type = "REJECT_REVISION";
        title = "Reject revision";
        description = "Reject the pending revision proposal on-chain.";
      }

      const res = await axios.post(`${API_URL}${endpoint}`, payload, {
        headers: { Authorization: `Bearer ${token}` },
      });

      setPendingOnChainAction({
        title,
        description,
        actionLabel: action === "reject" ? "Confirm rejection" : "Confirm revision",
        xdr: res.data.xdr,
        confirmType: type,
      });
      setProposeRevisionOpen(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Revision transaction failed.");
    }
  };

  const revisionInitialMilestones =
    useMemo((): ProposeRevisionMilestoneInput[] => {
      if (!job?.milestones?.length) return [];
      // The server-rendered `initialJob` this hydrates from is fetched
      // without auth (SSR has no access to the client's token), so it can
      // legitimately be the reduced public shape — which omits `deadline` —
      // for the brief window before the authenticated client-side refetch
      // replaces it. new Date(undefined).toISOString() throws and crashed
      // the whole page; skip a milestone that has no valid date to fall
      // back to instead.
      return job.milestones.flatMap((m) => {
        const raw = m.contractDeadline ?? job.deadline;
        const parsed = raw ? new Date(raw) : null;
        if (!parsed || Number.isNaN(parsed.getTime())) return [];
        return [{ title: m.title, amount: m.amount, deadline: parsed.toISOString() }];
      });
    }, [job]);

  const selectedTokenBalance = useMemo(() => {
    const match = balances.find((entry) => entry.asset === selectedPaymentToken);
    return Number.parseFloat(match?.balance ?? "0");
  }, [balances, selectedPaymentToken]);

  const fundingRequirement = useMemo(
    () => job?.budget ?? 0,
    [job],
  );

  const selectedTokenAmount = requiredTokenAmount(fundingRequirement, selectedPaymentToken);
  const selectedTokenBalanceCheck = checkTokenBalance(
    selectedTokenBalance,
    fundingRequirement,
    selectedPaymentToken,
  );
  // Only a known shortfall blocks funding. Without a rate (XLM today) the
  // check cannot say either way, so the user is warned instead of blocked.
  const hasSufficientSelectedTokenBalance = selectedTokenBalanceCheck !== "insufficient";

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <Loader2 className="animate-spin text-stellar-blue" size={48} />
      </div>
    );
  }

  if (!job) {
    return (
      <div className="max-w-5xl mx-auto px-4 py-12 text-center">
        <h1 className="text-2xl font-bold text-theme-heading mb-4">
          Job Not Found
        </h1>
        <Link href="/jobs" className="text-stellar-blue hover:underline">
          Return to browse jobs
        </Link>
      </div>
    );
  }

  const isFreelancerOnJob = Boolean(
    job.freelancer &&
    user?.id === job.freelancer.id &&
    address === job.freelancer.walletAddress,
  );
  const isOwnJob = user?.id === job.client.id || isClient;
  const isOwner = user?.id === job.client.id;
  const isPartyOnJob = Boolean(
    user &&
    address &&
    ((user.id === job.client.id && address === job.client.walletAddress) ||
      isFreelancerOnJob),
  );
  const pendingRevision = job.revisionProposal ?? null;
  const canRespondToRevision = Boolean(
    pendingRevision &&
    address &&
    pendingRevision.proposer !== address &&
    isPartyOnJob,
  );
  const isRevisionProposer = Boolean(
    pendingRevision && address && pendingRevision.proposer === address,
  );
  const showProposeRevisionCta =
    job.status === "IN_PROGRESS" &&
    job.escrowStatus === "FUNDED" &&
    job.contractJobId &&
    isPartyOnJob &&
    !pendingRevision;

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
      <Link
        href="/jobs"
        className="flex items-center gap-2 text-theme-text hover:text-theme-heading mb-8 transition-colors"
      >
        <ArrowLeft size={18} /> Back to Jobs
      </Link>

      {Object.values(pendingConfirmations).map((conf) => (
        <div
          key={confirmActionKey(conf.confirmType, conf.milestoneId)}
          className="mb-4 p-4 bg-theme-warning/10 border border-theme-warning/20 rounded-lg flex items-start gap-3"
        >
          <AlertCircle className="flex-shrink-0 mt-0.5 text-theme-warning" size={18} />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-theme-heading">
              {CONFIRM_TYPE_LABEL[conf.confirmType] ?? conf.confirmType} — confirmation pending
            </p>
            <p className="text-sm text-theme-text mt-1">
              The transaction was broadcast to the Stellar network but the server has not yet
              recorded the result. The on-chain action may already be complete. Retry to sync
              without re-signing or re-broadcasting.
            </p>
          </div>
          <button
            type="button"
            disabled={processing}
            onClick={() => void retryConfirmation(conf)}
            className="flex-shrink-0 btn-primary text-sm py-1.5 px-4 flex items-center gap-2"
          >
            {processing ? <Loader2 className="animate-spin" size={14} /> : null}
            Retry
          </button>
        </div>
      ))}

      {error && (
        <div className="mb-6 p-4 bg-theme-error/10 border border-theme-error/20 rounded-lg flex items-start gap-3 text-theme-error">
          <AlertCircle className="flex-shrink-0 mt-0.5" size={18} />
          <p className="text-sm">{error}</p>
        </div>
      )}

      <TransactionConfirmationModal
        isOpen={Boolean(pendingOnChainAction)}
        title={pendingOnChainAction?.title ?? "Confirm transaction"}
        description={pendingOnChainAction?.description ?? ""}
        actionLabel={pendingOnChainAction?.actionLabel ?? "Confirm"}
        transactionXdr={pendingOnChainAction?.xdr ?? null}
        onClose={() => setPendingOnChainAction(null)}
        onConfirm={async (preparedXdr) => {
          await confirmPendingOnChainAction(preparedXdr);
        }}
        extraContent={
          pendingOnChainAction?.rateInfo ? (
            <DepositRateInfo
              agreedValueStroops={pendingOnChainAction.rateInfo.agreedValueStroops}
              maxSlippageBps={pendingOnChainAction.rateInfo.maxSlippageBps}
            />
          ) : undefined
        }
      />

      {(() => {
        const pendingMilestone = approveMilestoneModalId
          ? job.milestones.find((m) => m.id === approveMilestoneModalId)
          : null;
        return (
          <ApproveMilestoneModal
            isOpen={Boolean(pendingMilestone)}
            milestoneTitle={pendingMilestone?.title ?? ""}
            milestoneAmount={pendingMilestone?.amount ?? 0}
            freelancerName={job.freelancer?.username ?? job.freelancer?.walletAddress ?? "Freelancer"}
            milestoneDescription={pendingMilestone?.description ?? ""}
            isLoading={Boolean(approveMilestoneModalId && actioningMilestoneId === approveMilestoneModalId)}
            onClose={() => setApproveMilestoneModalId(null)}
            onConfirm={() => {
              if (approveMilestoneModalId) {
                setApproveMilestoneModalId(null);
                void handleApproveMilestone(approveMilestoneModalId);
              }
            }}
          />
        );
      })()}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Main Content */}
        <div className="lg:col-span-2">
          <div className="flex items-start justify-between mb-4">
            <span className="text-sm font-medium text-stellar-purple bg-stellar-purple/10 px-3 py-1 rounded">
              {job.category}
            </span>
            <div className="flex gap-2">
              <StatusBadge status={job.status} />
              <StatusBadge status={job.escrowStatus} />
            </div>
          </div>

          <h1 className="text-3xl font-bold text-theme-heading mb-4 flex items-center gap-3">
            {job.title}
            {isJobFetching && (
              <Loader2 className="animate-spin text-theme-text/50" size={20} aria-label="Refreshing data" />
            )}
          </h1>

          <div className="flex flex-wrap items-center gap-4 mb-8">
            <ShareMenu
              title={job.title}
              url={`/jobs/${id}`}
              description={`Check out this job on StellarMarket: ${job.title}`}
            />
          </div>

          <div className="card mb-8">
            <h2 className="text-lg font-semibold text-theme-heading mb-4">
              Description
            </h2>
            <div className="text-theme-text whitespace-pre-line text-sm leading-relaxed">
              {job.description}
            </div>
          </div>

          <div className="card mb-8">
            <h2 className="text-lg font-semibold text-theme-heading mb-4">
              Skills and category
            </h2>
            <div className="flex flex-wrap gap-2">
              <Link
                href={`/jobs?category=${encodeURIComponent(job.category)}`}
                className="inline-flex items-center gap-1 rounded-full border border-stellar-purple/20 bg-stellar-purple/10 px-3 py-1 text-xs font-medium text-stellar-purple transition-colors hover:bg-stellar-purple/20"
              >
                {job.category}
              </Link>
              {(job.skills ?? []).map((skill) => (
                <Link
                  key={skill}
                  href={`/jobs?skills=${encodeURIComponent(skill)}`}
                  className="inline-flex items-center gap-1 rounded-full border border-theme-border bg-theme-bg px-3 py-1 text-xs font-medium text-theme-text transition-colors hover:border-stellar-blue hover:text-stellar-blue"
                >
                  {skill}
                </Link>
              ))}
            </div>
          </div>

          {pendingRevision && canRespondToRevision && (
            <div className="card mb-8 border-theme-warning/40 bg-theme-warning/5">
              <h2 className="text-lg font-semibold text-theme-heading mb-2">
                Pending revision proposal
              </h2>
              <p className="text-sm text-theme-text mb-3">
                The other party proposed new milestones and a budget of{" "}
                <span className="font-semibold text-stellar-blue">
                  {stroopsToXlm(
                    pendingRevision.newTotalStroops,
                  ).toLocaleString()}{" "}
                  XLM
                </span>
                . Review the milestones below, then accept or reject on-chain.
              </p>
              <ul className="space-y-2 mb-4 text-sm text-theme-text">
                {pendingRevision.milestones.map((m, i) => (
                  <li
                    key={`${m.id}-${i}`}
                    className="p-3 rounded-lg bg-theme-bg border border-theme-border"
                  >
                    <div className="font-medium text-theme-heading">
                      {m.description || `Milestone ${i + 1}`}
                    </div>
                    <div className="text-xs mt-1">
                      {stroopsToXlm(m.amountStroops).toLocaleString()} XLM · due{" "}
                      {new Date(m.deadline * 1000).toLocaleDateString()}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={processing}
                  onClick={() => void handleRevisionEscrow("accept")}
                  className="btn-primary py-2 px-4 text-sm flex items-center gap-2"
                >
                  {processing ? (
                    <Loader2 className="animate-spin" size={16} />
                  ) : (
                    <CheckCircle size={16} />
                  )}
                  Accept revision
                </button>
                <button
                  type="button"
                  disabled={processing}
                  onClick={() => void handleRevisionEscrow("reject")}
                  className="btn-secondary py-2 px-4 text-sm border-theme-error text-theme-error hover:bg-theme-error/10 flex items-center gap-2"
                >
                  {processing ? (
                    <Loader2 className="animate-spin" size={16} />
                  ) : (
                    <XCircle size={16} />
                  )}
                  Reject
                </button>
              </div>
            </div>
          )}

          {pendingRevision && isRevisionProposer && (
            <div className="card mb-8 border-stellar-blue/30 bg-stellar-blue/5">
              <p className="text-sm text-theme-text">
                You have a pending revision proposal. The other party must
                accept or reject it before escrow can move forward with the new
                scope.
              </p>
            </div>
          )}

          {/* Milestones */}
          <div className="mb-8">
            <MilestoneProgressTracker
              milestones={job.milestones}
              jobTitle={job.title}
            />
          </div>

          <div className="card">
            <h2 className="text-lg font-semibold text-theme-heading mb-4">
              Milestones
            </h2>
            <MilestoneTimeline
              milestones={job.milestones}
              isClient={isClient}
              isFreelancerOnJob={isFreelancerOnJob}
              actioningMilestoneId={actioningMilestoneId}
              recentlyApprovedMilestoneId={recentlyApprovedMilestoneId}
              onSubmitMilestone={(milestoneId, draft) =>
                void handleSubmitMilestone(milestoneId, draft)
              }
              onApproveMilestone={(milestoneId) => setApproveMilestoneModalId(milestoneId)}
              onRequestRevision={(milestoneId) =>
                void handleUpdateMilestoneStatus(milestoneId, "REJECTED")
              }
              confirmingMilestoneId={confirmingMilestoneId}
            />
          </div>

          {job.status === "COMPLETED" && !myReview && user && (
            user.id === job.client.id ||
            (job.freelancer && user.id === job.freelancer.id)
          ) && (
            <div className="card mt-8 border-stellar-blue/30 bg-stellar-blue/5">
              <h2 className="text-lg font-semibold text-theme-heading mb-2">
                Leave a review
              </h2>
              <p className="text-sm text-theme-text mb-4">
                This job is complete. Share your experience to help build trust
                on StellarMarket.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setReviewModalOpen(true)}
                >
                  Review now
                </button>
              </div>
            </div>
          )}

          {/* Reviews */}
          <div className="card mt-8">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-theme-heading">
                Reviews
              </h2>
              {myReview ? (
                <span className="text-xs text-theme-text">Already reviewed</span>
              ) : null}
            </div>

            {reviewsLoading ? (
              <div className="flex justify-center py-6">
                <Loader2 className="animate-spin text-stellar-blue" size={28} />
              </div>
            ) : reviews.length === 0 ? (
              <p className="text-sm text-theme-text">No reviews yet.</p>
            ) : (
              <div className="space-y-4">
                {reviews.map((review) => (
                  <div
                    key={review.id}
                    className="p-4 bg-theme-bg rounded-lg border border-theme-border"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <Avatar
                          src={review.reviewer.avatarUrl}
                          alt={review.reviewer.username}
                          size={36}
                        />
                        <div>
                          <div className="text-sm font-medium text-theme-heading">
                            {review.reviewer.username}
                          </div>
                          <div className="text-xs text-theme-text">
                            {new Date(review.createdAt).toLocaleDateString()}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1">
                        {[1, 2, 3, 4, 5].map((star) => (
                          <Star
                            key={star}
                            size={16}
                            className={
                              star <= review.rating
                                ? "fill-theme-warning text-theme-warning"
                                : "text-theme-border"
                            }
                          />
                        ))}
                      </div>
                    </div>
                    <p className="text-sm text-theme-text mt-3 whitespace-pre-line">
                      {review.comment}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Applicants — visible to owning client only */}
          {isOwnJob && (
            <div className="card mt-8">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-lg font-semibold text-theme-heading">
                  Applicants
                </h2>
                {!loadingApps && totalApplications > 0 && (
                  <span className="text-sm text-theme-text" data-testid="applicants-count">
                    Showing {applications.length} of {totalApplications} applications
                  </span>
                )}
              </div>
              {loadingApps ? (
                <div className="flex justify-center py-8">
                  <Loader2
                    className="animate-spin text-stellar-blue"
                    size={32}
                  />
                </div>
              ) : applications.length === 0 ? (
                <p className="text-theme-text text-sm py-4 text-center">
                  No applications yet.
                </p>
              ) : (
                <>
                  <div className="space-y-4">
                    {applications.map((app) => (
                      <div
                        key={app.id}
                        className="flex items-center justify-between p-4 bg-theme-bg rounded-lg border border-theme-border"
                      >
                        <div className="flex items-center gap-3">
                          <Avatar
                            src={app.freelancer.avatarUrl}
                            alt={app.freelancer.username}
                            size={36}
                          />
                          <div>
                            <p className="font-medium text-theme-heading text-sm">
                              {app.freelancer.username}
                            </p>
                            <p className="text-xs text-theme-text">
                              Bid: {app.bidAmount.toLocaleString()} XLM
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <StatusBadge status={app.status} />
                          {app.status === "PENDING" && (
                            <>
                              <button
                                disabled={actioningApp === app.id}
                                onClick={() =>
                                  app.bidAmount !== job.budget
                                    ? setAcceptBidMismatch({
                                        appId: app.id,
                                        freelancerName: app.freelancer.username,
                                        bidAmount: app.bidAmount,
                                      })
                                    : void handleApplicationStatus(app.id, "ACCEPTED")
                                }
                                className="flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-theme-success/10 text-theme-success hover:bg-theme-success/20 transition-colors disabled:opacity-50"
                              >
                                {actioningApp === app.id ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <UserCheck size={12} />
                                )}
                                Accept
                              </button>
                              <button
                                disabled={actioningApp === app.id}
                                onClick={() =>
                                  void handleApplicationStatus(app.id, "REJECTED")
                                }
                                className="flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-theme-error/10 text-theme-error hover:bg-theme-error/20 transition-colors disabled:opacity-50"
                              >
                                {actioningApp === app.id ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <XCircle size={12} />
                                )}
                                Reject
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  {hasNextPage && (
                    <div className="mt-4 flex justify-center">
                      <button
                        data-testid="load-more-applications"
                        onClick={() => void fetchNextPage()}
                        disabled={isFetchingNextPage}
                        className="btn-secondary flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-50"
                      >
                        {isFetchingNextPage ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <ChevronDown size={14} />
                        )}
                        Load more
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Sidebar */}
        <div className="space-y-6">
          <div className="card">
            <div className="flex items-center gap-2 mb-4">
              <DollarSign className="text-stellar-blue" size={20} />
              <span className="text-2xl font-bold text-theme-heading">
                {job.budget.toLocaleString()} XLM
              </span>
            </div>
            <div className="flex items-center gap-2 text-sm text-theme-text mb-4">
              <Clock size={14} />
              Posted {new Date(job.createdAt).toLocaleDateString()}
            </div>

            <div className="mb-4 rounded-xl border border-theme-border bg-theme-card/60 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-[10px] uppercase tracking-[0.24em] text-theme-text-muted">
                    Escrow flow
                  </p>
                  <h3 className="mt-1 text-sm font-semibold text-theme-heading">
                    Deposit, release, and refund
                  </h3>
                </div>
                <ShieldCheck className="text-stellar-blue" size={18} />
              </div>

              <div className="mt-4 space-y-2 text-sm text-theme-text">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full border border-theme-border bg-theme-bg text-xs font-semibold text-theme-heading">
                    1
                  </span>
                  Client deposits the contract budget on-chain.
                </div>
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full border border-theme-border bg-theme-bg text-xs font-semibold text-theme-heading">
                    2
                  </span>
                  Approved milestones release funds to the freelancer.
                </div>
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full border border-theme-border bg-theme-bg text-xs font-semibold text-theme-heading">
                    3
                  </span>
                  If work stalls, the client can refund the remaining balance.
                </div>
              </div>

              <div className="mt-4 space-y-2">
                {/* Only the client ever acts on this — a freelancer has no
                    business seeing "their" wallet balance weighed against a
                    "Required" amount they're not the one depositing. */}
                {isClient && (
                  <div className="rounded-xl border border-theme-border bg-theme-bg/60 p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-[10px] uppercase tracking-[0.24em] text-theme-text-muted">
                          Payment token
                        </p>
                        <h4 className="mt-1 text-sm font-semibold text-theme-heading">
                          Choose your escrow asset
                        </h4>
                      </div>
                      <div className="flex items-center gap-2 text-xs text-theme-text">
                        <span className="rounded-full border border-theme-border px-2 py-1">
                          No live XLM price yet
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2">
                      {PAYMENT_TOKENS.map((token) => (
                        <button
                          key={token}
                          type="button"
                          onClick={() => setSelectedPaymentToken(token)}
                          className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                            selectedPaymentToken === token
                              ? "border-stellar-blue bg-stellar-blue/10 text-stellar-blue"
                              : "border-theme-border bg-theme-card text-theme-text hover:border-stellar-blue hover:text-stellar-blue"
                          }`}
                        >
                          {token}
                        </button>
                      ))}
                    </div>

                    <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-theme-text">
                      <span>
                        Wallet balance: {selectedTokenBalance.toLocaleString(undefined, {
                          maximumFractionDigits: 2,
                        })} {selectedPaymentToken}
                      </span>
                      {selectedTokenAmount !== null && (
                        <span className="rounded-full border border-theme-border px-2 py-1">
                          Required: {selectedTokenAmount.toLocaleString(undefined, {
                            maximumFractionDigits: 2,
                          })} {selectedPaymentToken}
                        </span>
                      )}
                    </div>

                    {selectedTokenBalanceCheck === "insufficient" && (
                      <p className="mt-2 text-xs text-theme-error">
                        Insufficient {selectedPaymentToken} balance for this escrow deposit.
                      </p>
                    )}
                    {selectedTokenBalanceCheck === "unknown" && (
                      <p className="mt-2 text-xs text-theme-text">
                        We can&apos;t check your {selectedPaymentToken} balance against this
                        budget yet, because there&apos;s no live {selectedPaymentToken} price.
                        Make sure your wallet holds enough before funding.
                      </p>
                    )}
                  </div>
                )}

                {isClient &&
                  !job.contractJobId &&
                  job.status === "IN_PROGRESS" && (
                    <button
                      disabled={processing}
                      onClick={() => handleEscrowAction("init")}
                      className="btn-primary w-full flex items-center justify-center gap-2"
                    >
                      {processing ? (
                        <Loader2 className="animate-spin" size={18} />
                      ) : (
                        <ShieldCheck size={18} />
                      )}
                      Initialize On-Chain Escrow
                    </button>
                  )}

                {isClient &&
                  job.contractJobId &&
                  job.escrowStatus === "UNFUNDED" && (
                    <button
                      disabled={processing || !hasSufficientSelectedTokenBalance}
                      onClick={() => handleEscrowAction("fund")}
                      className="btn-secondary w-full flex items-center justify-center gap-2 border-stellar-blue text-stellar-blue hover:bg-stellar-blue/10"
                    >
                      {processing ? (
                        <Loader2 className="animate-spin" size={18} />
                      ) : (
                        <DollarSign size={18} />
                      )}
                      Fund Escrow with {selectedPaymentToken}
                    </button>
                  )}

                {isClient && job.contractJobId && job.status === "IN_PROGRESS" && (
                  <div className="grid gap-2">
                    <button
                      disabled={processing}
                      onClick={() => handleEscrowAction("cancel")}
                      className="btn-secondary w-full flex items-center justify-center gap-2 border-theme-error text-theme-error hover:bg-theme-error/10 text-sm"
                    >
                      {processing ? (
                        <Loader2 className="animate-spin" size={18} />
                      ) : (
                        <XCircle size={18} />
                      )}
                      Cancel and refund remaining balance
                    </button>
                    <button
                      disabled={processing}
                      onClick={() => handleEscrowAction("refund")}
                      className="btn-secondary w-full flex items-center justify-center gap-2 border-stellar-purple text-stellar-purple hover:bg-stellar-purple/10 text-sm"
                    >
                      {processing ? (
                        <Loader2 className="animate-spin" size={18} />
                      ) : (
                        <DollarSign size={18} />
                      )}
                      Claim refund after deadline
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Apply section — freelancers only, non-owners */}
            {user?.role === "FREELANCER" &&
              !isOwnJob &&
              job.status === "OPEN" &&
              (hasApplied ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-center gap-2 w-full py-2 px-4 rounded-lg bg-theme-success/10 text-theme-success text-sm font-medium border border-theme-success/20">
                    <CheckCircle size={16} /> Applied
                  </div>
                  <button
                    className="btn-secondary w-full flex items-center justify-center gap-2 border-theme-error text-theme-error hover:bg-theme-error/10 text-sm"
                    onClick={() => setWithdrawConfirmOpen(true)}
                  >
                    Withdraw Application
                  </button>
                </div>
              ) : (
                <button
                  className="btn-primary w-full"
                  onClick={() => setApplyModalOpen(true)}
                >
                  Apply for this Job
                </button>
              ))}

            {isOwner && (
              <div className="p-3 bg-stellar-purple/10 border border-stellar-purple/20 rounded-lg text-sm text-stellar-purple flex items-center justify-center gap-2">
                <CheckCircle size={16} />
                You posted this job
              </div>
            )}

            {job.escrowStatus === "FUNDED" && (
              <div className="p-3 bg-stellar-blue/10 border border-stellar-blue/20 rounded-lg text-xs text-stellar-blue flex items-center gap-2 mb-4">
                <ShieldCheck size={16} />
                Funds are secured in escrow
              </div>
            )}

            {/* Mark as Complete button - client only, when all milestones approved */}
            {isClient &&
              job.status === "IN_PROGRESS" &&
              job.milestones.every((m) => m.status === "APPROVED") && (
                <button
                  disabled={processing}
                  onClick={handleCompleteJob}
                  className="btn-primary w-full flex items-center justify-center gap-2 mb-4"
                >
                  {processing ? (
                    <Loader2 className="animate-spin" size={18} />
                  ) : (
                    <CheckCircle size={18} />
                  )}
                  Mark Job as Complete
                </button>
              )}

            {/* Propose Revision button */}
            {showProposeRevisionCta && (
              <button
                type="button"
                disabled={processing}
                onClick={() => setProposeRevisionOpen(true)}
                className="btn-secondary w-full flex items-center justify-center gap-2 mb-4 border-stellar-purple text-stellar-purple hover:bg-stellar-purple/10"
              >
                <PencilLine size={18} />
                Propose revision
              </button>
            )}

            {/* Raise Dispute button - only if escrow is funded */}
            {isOwnJob &&
              job.status === "IN_PROGRESS" &&
              job.escrowStatus === "FUNDED" && (
                <button
                  className="btn-secondary w-full flex items-center justify-center gap-2 border-theme-error text-theme-error hover:bg-theme-error/10"
                  onClick={() => setDisputeModalOpen(true)}
                >
                  <AlertCircle size={18} /> Raise Dispute
                </button>
              )}

            {/* Show tooltip if trying to dispute unfunded job */}
            {isOwnJob &&
              job.status === "IN_PROGRESS" &&
              job.escrowStatus !== "FUNDED" && (
                <div className="p-3 bg-theme-error/10 border border-theme-error/20 rounded-lg text-xs text-theme-error">
                  Escrow must be funded before a dispute can be raised
                </div>
              )}
          </div>

          {!isOwnJob && (
            <div className="card">
              <h3 className="font-semibold text-theme-heading mb-4">
                About the Client
              </h3>
              <div className="flex items-center gap-3 mb-3">
                <Avatar
                  src={job.client.avatarUrl}
                  alt={job.client.username}
                  size={40}
                />
                <div>
                  <div className="font-medium text-theme-heading">
                    {job.client.username}
                  </div>
                  <WalletAddress address={job.client.walletAddress} />
                </div>
              </div>
              <p className="text-sm text-theme-text mb-4">{job.client.bio}</p>
              <Link
                href={`/messages/${job.client.id}-${job.id}`}
                className="btn-secondary w-full flex items-center justify-center gap-2"
              >
                <MessageSquare size={18} /> Message Client
              </Link>
            </div>
          )}
        </div>
      </div>

      {job.status === "OPEN" && !isOwnJob && (
        <ApplyModal
          job={job}
          isOpen={applyModalOpen}
          onClose={() => setApplyModalOpen(false)}
          onSuccess={() => setHasApplied(true)}
        />
      )}

      {isOwnJob && (
        <RaiseDisputeModal
          job={job}
          isOpen={disputeModalOpen}
          onClose={() => setDisputeModalOpen(false)}
          onSuccess={() => {
            setDisputeModalOpen(false);
            fetchJob();
          }}
        />
      )}

      {/* Review Modal - shown after job completion */}
      {job.freelancer && (
        <ReviewModal
          job={job}
          revieweeId={user?.id === job.client.id ? job.freelancer.id : job.client.id}
          revieweeName={
            user?.id === job.client.id ? job.freelancer.username : job.client.username
          }
          isOpen={reviewModalOpen}
          onClose={() => {
            setReviewModalOpen(false);
          }}
          onSuccess={() => {
            fetchJob();
          }}
        />
      )}

      {showProposeRevisionCta && (
        <ProposeRevisionModal
          isOpen={proposeRevisionOpen}
          onClose={() => setProposeRevisionOpen(false)}
          initialRows={revisionInitialMilestones}
          currentMilestones={revisionInitialMilestones}
          processing={processing}
          onSubmit={async (milestones) => {
            await handleRevisionEscrow("propose", milestones);
          }}
        />
      )}

      {/* Withdraw Application confirmation dialog */}
      {withdrawConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div ref={withdrawConfirmRef} className="bg-theme-card border border-theme-border rounded-xl shadow-2xl w-full max-w-md p-6">
            <h2 className="text-lg font-semibold text-theme-heading mb-2">
              Withdraw Application?
            </h2>
            <p className="text-sm text-theme-text mb-6">
              Are you sure you want to withdraw your application for{" "}
              <span className="font-medium text-theme-heading">
                {job.title}
              </span>
              ? This cannot be undone.
            </p>
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setWithdrawConfirmOpen(false)}
                className="btn-secondary"
                disabled={withdrawing}
              >
                Cancel
              </button>
              <button
                onClick={() => void handleWithdrawApplication()}
                disabled={withdrawing}
                className="flex items-center gap-2 px-4 py-2 rounded-lg bg-theme-error text-white text-sm font-medium hover:bg-theme-error/90 transition-colors disabled:opacity-50"
              >
                {withdrawing ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : null}
                Withdraw
              </button>
            </div>
          </div>
        </div>
      )}

      {acceptBidMismatch && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div ref={acceptBidMismatchRef} className="bg-theme-card border border-theme-border rounded-xl shadow-2xl w-full max-w-md p-6">
            <h2 className="text-lg font-semibold text-theme-heading mb-2">
              Bid doesn&apos;t match this job&apos;s budget
            </h2>
            <p className="text-sm text-theme-text mb-6">
              <span className="font-medium text-theme-heading">{acceptBidMismatch.freelancerName}</span>{" "}
              proposed{" "}
              <span className="font-medium text-theme-heading">
                {acceptBidMismatch.bidAmount.toLocaleString()} XLM
              </span>
              , but this job&apos;s milestones still total{" "}
              <span className="font-medium text-theme-heading">{job.budget.toLocaleString()} XLM</span>.
              Accepting won&apos;t change that — the freelancer will only ever be paid out{" "}
              {job.budget.toLocaleString()} XLM through this job&apos;s milestones. If you agreed to their
              rate, message them to confirm before accepting, or update the milestone amounts to match
              first.
            </p>
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setAcceptBidMismatch(null)}
                className="btn-secondary"
                disabled={actioningApp === acceptBidMismatch.appId}
              >
                Cancel
              </button>
              <button
                onClick={async () => {
                  const appId = acceptBidMismatch.appId;
                  setAcceptBidMismatch(null);
                  await handleApplicationStatus(appId, "ACCEPTED");
                }}
                disabled={actioningApp === acceptBidMismatch.appId}
                className="flex items-center gap-2 px-4 py-2 rounded-lg bg-theme-success text-white text-sm font-medium hover:bg-theme-success/90 transition-colors disabled:opacity-50"
              >
                {actioningApp === acceptBidMismatch.appId ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : null}
                Accept at {job.budget.toLocaleString()} XLM anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sticky Apply bar — mobile only, freelancers, open jobs not yet applied */}
      {user?.role === "FREELANCER" &&
        !isOwnJob &&
        job.status === "OPEN" &&
        !hasApplied && (
          <div className="sm:hidden fixed bottom-0 inset-x-0 z-40 border-t border-theme-border bg-theme-card/95 px-4 py-3 backdrop-blur-sm">
            <button
              className="btn-primary w-full"
              onClick={() => setApplyModalOpen(true)}
            >
              Apply for this Job
            </button>
          </div>
        )}
    </div>
  );
}
