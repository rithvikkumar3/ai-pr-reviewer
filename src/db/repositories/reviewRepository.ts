import type { DbClient } from '../client.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { DiffSide, FindingSeverity, ReviewStatus } from '../../generated/prisma/enums.js';

export interface ClaimedReview {
  id: string;
  repositoryId: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  status: ReviewStatus;
  attempts: number;
  lockedBy: string;
  leaseVersion: number;
  githubReviewId: bigint | null;
}

export async function claimReviewForProcessing(
  prisma: DbClient,
  params: { reviewId: string; workerId: string; leaseMs: number },
): Promise<ClaimedReview | null> {
  const rows = await prisma.$queryRaw<ClaimedReview[]>`
    UPDATE reviews
    SET status = 'PROCESSING'::"ReviewStatus",
        locked_by = ${params.workerId},
        lease_version = lease_version + 1,
        lease_expires_at = NOW() + (${params.leaseMs} * INTERVAL '1 millisecond'),
        heartbeat_at = NOW(),
        last_attempt_at = NOW(),
        processing_started_at = COALESCE(processing_started_at, NOW()),
        attempts = attempts + 1,
        updated_at = NOW()
    WHERE id = ${params.reviewId}
      AND status IN ('QUEUED'::"ReviewStatus", 'RETRY_WAIT'::"ReviewStatus")
      AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
    RETURNING
      id,
      repository_id AS "repositoryId",
      pr_number AS "prNumber",
      pr_title AS "prTitle",
      pr_url AS "prUrl",
      head_sha AS "headSha",
      status,
      attempts,
      locked_by AS "lockedBy",
      lease_version AS "leaseVersion",
      github_review_id AS "githubReviewId"
  `;

  return rows[0] ?? null;
}

export async function renewReviewLease(
  prisma: DbClient,
  params: { reviewId: string; workerId: string; leaseVersion: number; leaseMs: number },
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE reviews
    SET heartbeat_at = NOW(),
        lease_expires_at = NOW() + (${params.leaseMs} * INTERVAL '1 millisecond'),
        updated_at = NOW()
    WHERE id = ${params.reviewId}
      AND status = 'PROCESSING'::"ReviewStatus"
      AND locked_by = ${params.workerId}
      AND lease_version = ${params.leaseVersion}
  `;

  return affected > 0;
}

export async function verifyReviewOwnership(
  prisma: DbClient,
  params: { reviewId: string; workerId: string; leaseVersion: number },
): Promise<boolean> {
  const found = await prisma.review.findFirst({
    where: {
      id: params.reviewId,
      status: 'PROCESSING',
      lockedBy: params.workerId,
      leaseVersion: params.leaseVersion,
    },
    select: { id: true },
  });

  return found !== null;
}

/**
 * Reconciles an unexpectedly early delivery of a RETRY_WAIT review by ensuring a pending
 * OutboxEvent exists for its scheduled nextAttemptAt before acknowledging the current message.
 */
export async function reconcileEarlyRetryWait(
  prisma: DbClient,
  params: { reviewId: string; deliveredOutboxEventId: string },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const review = await tx.review.findUnique({
      where: { id: params.reviewId },
      select: { id: true, status: true, nextAttemptAt: true },
    });

    if (!review || review.status !== 'RETRY_WAIT') {
      return false;
    }

    const existingPending = await tx.outboxEvent.findFirst({
      where: {
        aggregateType: 'REVIEW',
        aggregateId: review.id,
        status: 'PENDING',
        id: { not: params.deliveredOutboxEventId },
      },
      select: { id: true },
    });

    if (!existingPending) {
      await tx.outboxEvent.create({
        data: {
          eventType: 'REVIEW_REQUESTED',
          aggregateType: 'REVIEW',
          aggregateId: review.id,
          payload: { reviewId: review.id },
          status: 'PENDING',
          nextAttemptAt: review.nextAttemptAt ?? new Date(),
        },
      });
    }

    return true;
  });
}

export async function scheduleReviewRetry(
  prisma: DbClient,
  params: {
    reviewId: string;
    workerId: string;
    leaseVersion: number;
    delayMs: number;
    error: string;
  },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.$queryRaw<Array<{ nextAttemptAt: Date }>>`
      UPDATE reviews
      SET status = 'RETRY_WAIT'::"ReviewStatus",
          next_attempt_at = NOW() + (${params.delayMs} * INTERVAL '1 millisecond'),
          locked_by = NULL,
          lease_expires_at = NULL,
          heartbeat_at = NULL,
          error = ${params.error},
          updated_at = NOW()
      WHERE id = ${params.reviewId}
        AND status = 'PROCESSING'::"ReviewStatus"
        AND locked_by = ${params.workerId}
        AND lease_version = ${params.leaseVersion}
      RETURNING next_attempt_at AS "nextAttemptAt"
    `;

    const row = updated[0];
    if (!row) {
      return false;
    }

    await tx.outboxEvent.create({
      data: {
        eventType: 'REVIEW_REQUESTED',
        aggregateType: 'REVIEW',
        aggregateId: params.reviewId,
        payload: { reviewId: params.reviewId },
        status: 'PENDING',
        nextAttemptAt: row.nextAttemptAt,
      },
    });

    return true;
  });
}

export async function markReviewFailed(
  prisma: DbClient,
  params: { reviewId: string; workerId: string; leaseVersion: number; error: string },
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE reviews
    SET status = 'FAILED'::"ReviewStatus",
        locked_by = NULL,
        lease_expires_at = NULL,
        heartbeat_at = NULL,
        error = ${params.error},
        updated_at = NOW()
    WHERE id = ${params.reviewId}
      AND status = 'PROCESSING'::"ReviewStatus"
      AND locked_by = ${params.workerId}
      AND lease_version = ${params.leaseVersion}
  `;

  return affected > 0;
}

export async function markReviewSuperseded(
  prisma: DbClient,
  params: { reviewId: string; workerId: string; leaseVersion: number },
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE reviews
    SET status = 'SUPERSEDED'::"ReviewStatus",
        locked_by = NULL,
        lease_expires_at = NULL,
        heartbeat_at = NULL,
        updated_at = NOW()
    WHERE id = ${params.reviewId}
      AND status = 'PROCESSING'::"ReviewStatus"
      AND locked_by = ${params.workerId}
      AND lease_version = ${params.leaseVersion}
  `;

  return affected > 0;
}

export interface RecoveredExpiredLease {
  reviewId: string;
  outcome: 'requeued' | 'failed';
  attempts: number;
  error: string;
}

/**
 * Reclaims ONLY PROCESSING reviews whose lease has expired (`lease_expires_at < NOW()`).
 * Active leases are left untouched.
 */
export async function recoverExpiredReviewLeases(
  prisma: DbClient,
  params: {
    maxJobAttempts: number;
    retryDelayMs: number;
    batchLimit?: number;
  },
): Promise<RecoveredExpiredLease[]> {
  const limit = params.batchLimit ?? 20;

  return prisma.$transaction(async (tx) => {
    const expired = await tx.$queryRaw<Array<{ id: string; attempts: number }>>`
      SELECT id, attempts
      FROM reviews
      WHERE status = 'PROCESSING'::"ReviewStatus"
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < NOW()
      ORDER BY lease_expires_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `;

    const results: RecoveredExpiredLease[] = [];

    for (const row of expired) {
      if (row.attempts < params.maxJobAttempts) {
        const errorMsg = 'Worker lease expired; reclaimed for retry';

        const updated = await tx.$queryRaw<Array<{ nextAttemptAt: Date }>>`
          UPDATE reviews
          SET status = 'RETRY_WAIT'::"ReviewStatus",
              next_attempt_at = NOW() + (${params.retryDelayMs} * INTERVAL '1 millisecond'),
              locked_by = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              error = ${errorMsg},
              updated_at = NOW()
          WHERE id = ${row.id}
            AND status = 'PROCESSING'::"ReviewStatus"
          RETURNING next_attempt_at AS "nextAttemptAt"
        `;

        await tx.outboxEvent.create({
          data: {
            eventType: 'REVIEW_REQUESTED',
            aggregateType: 'REVIEW',
            aggregateId: row.id,
            payload: { reviewId: row.id },
            status: 'PENDING',
            nextAttemptAt: updated[0]?.nextAttemptAt ?? new Date(),
          },
        });

        results.push({
          reviewId: row.id,
          outcome: 'requeued',
          attempts: row.attempts,
          error: errorMsg,
        });
      } else {
        const errorMsg = 'Worker lease expired after max attempts';

        await tx.$executeRaw`
          UPDATE reviews
          SET status = 'FAILED'::"ReviewStatus",
              locked_by = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              error = ${errorMsg},
              updated_at = NOW()
          WHERE id = ${row.id}
            AND status = 'PROCESSING'::"ReviewStatus"
        `;

        results.push({
          reviewId: row.id,
          outcome: 'failed',
          attempts: row.attempts,
          error: errorMsg,
        });
      }
    }

    return results;
  });
}

export async function getReviewExecutionContext(prisma: DbClient, reviewId: string) {
  return prisma.review.findUnique({
    where: { id: reviewId },
    select: {
      id: true,
      githubReviewId: true,
      repository: {
        select: {
          fullName: true,
          removedAt: true,
          reviewsEnabled: true,
          installation: {
            select: {
              githubInstallationId: true,
              deletedAt: true,
              suspendedAt: true,
            },
          },
        },
      },
    },
  });
}

export async function saveGitHubReviewId(
  prisma: DbClient,
  params: {
    reviewId: string;
    workerId: string;
    leaseVersion: number;
    githubReviewId: bigint;
  },
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE reviews
    SET github_review_id = ${params.githubReviewId},
        updated_at = NOW()
    WHERE id = ${params.reviewId}
      AND status = 'PROCESSING'::"ReviewStatus"
      AND locked_by = ${params.workerId}
      AND lease_version = ${params.leaseVersion}
  `;

  return affected > 0;
}

export interface PersistFindingInput {
  file: string;
  line: number | null;
  side: DiffSide;
  inDiff: boolean;
  severity: FindingSeverity;
  category: string;
  explanation: string;
  suggestion: string | null;
}

export async function completeReviewAtomically(
  prisma: DbClient,
  params: {
    reviewId: string;
    workerId: string;
    leaseVersion: number;
    model: string;
    promptVersion: string;
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
    summary: string;
    skippedFiles: Prisma.InputJsonValue;
    githubReviewId: bigint | null;
    findings: readonly PersistFindingInput[];
  },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const affected = await tx.$executeRaw`
      UPDATE reviews
      SET status = 'COMPLETED'::"ReviewStatus",
          model = ${params.model},
          prompt_version = ${params.promptVersion},
          input_tokens = ${params.inputTokens},
          output_tokens = ${params.outputTokens},
          latency_ms = ${params.latencyMs},
          summary = ${params.summary},
          skipped_files = ${JSON.stringify(params.skippedFiles)}::jsonb,
          github_review_id = COALESCE(${params.githubReviewId}, github_review_id),
          locked_by = NULL,
          lease_expires_at = NULL,
          heartbeat_at = NULL,
          error = NULL,
          updated_at = NOW()
      WHERE id = ${params.reviewId}
        AND status = 'PROCESSING'::"ReviewStatus"
        AND locked_by = ${params.workerId}
        AND lease_version = ${params.leaseVersion}
    `;

    if (affected === 0) {
      return false;
    }

    await tx.finding.deleteMany({
      where: { reviewId: params.reviewId },
    });

    if (params.findings.length > 0) {
      await tx.finding.createMany({
        data: params.findings.map((f) => ({
          reviewId: params.reviewId,
          file: f.file,
          line: f.line,
          side: f.side,
          inDiff: f.inDiff,
          severity: f.severity,
          category: f.category,
          explanation: f.explanation,
          suggestion: f.suggestion,
        })),
      });
    }

    return true;
  });
}
