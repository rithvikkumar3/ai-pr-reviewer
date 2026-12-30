import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Logger } from 'pino';
import type { DbClient } from '../db/client.js';
import {
  type ClaimedReview,
  claimReviewForProcessing,
  markReviewFailed,
  reconcileEarlyRetryWait,
  renewReviewLease,
  scheduleReviewRetry,
  verifyReviewOwnership,
} from '../db/repositories/reviewRepository.js';
import type { QueueProvider, ReviewRequestedMessage } from '../providers/interfaces.js';

export type ReviewAttemptResult =
  | { outcome: 'completed' }
  | { outcome: 'superseded' }
  | { outcome: 'retryable_failure'; error: string }
  | { outcome: 'terminal_failure'; error: string };

export interface ReviewProcessorContext {
  workerId: string;
  leaseVersion: number;
  logger: Logger;
  ensureOwnership(): Promise<boolean>;
}

export interface ReviewProcessor {
  process(review: ClaimedReview, ctx: ReviewProcessorContext): Promise<ReviewAttemptResult>;
}

export function computeJobRetryDelayMs(
  attempt: number,
  randomFn: () => number = Math.random,
): number {
  const baseMs = Math.min(5_000 * 2 ** Math.max(0, attempt - 1), 300_000);
  const jitterMs = Math.floor(randomFn() * 1_000);
  return baseMs + jitterMs;
}

export class ReviewConsumer {
  private readonly prisma: DbClient;
  private readonly queue: QueueProvider;
  private readonly processor: ReviewProcessor;
  private readonly logger: Logger;
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly maxJobAttempts: number;
  private readonly retryDelayFn: (attempt: number) => number;
  private readonly activeJobs = new Set<Promise<void>>();

  constructor(deps: {
    prisma: DbClient;
    queue: QueueProvider;
    processor: ReviewProcessor;
    logger: Logger;
    leaseMs: number;
    maxJobAttempts: number;
    workerId?: string;
    computeRetryDelayMs?: (attempt: number) => number;
  }) {
    this.prisma = deps.prisma;
    this.queue = deps.queue;
    this.processor = deps.processor;
    this.logger = deps.logger.child({ component: 'review-consumer' });
    this.leaseMs = deps.leaseMs;
    this.maxJobAttempts = deps.maxJobAttempts;
    this.workerId =
      deps.workerId ?? `worker-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.retryDelayFn = deps.computeRetryDelayMs ?? ((attempt) => computeJobRetryDelayMs(attempt));
  }

  async start(prefetch = 1): Promise<void> {
    await this.queue.consumeReviewRequested(
      (message) => {
        const job = this.handleMessage(message);
        this.activeJobs.add(job);
        return job.finally(() => {
          this.activeJobs.delete(job);
        });
      },
      { prefetch },
    );
  }

  async handleMessage(message: ReviewRequestedMessage): Promise<void> {
    const jobLogger = this.logger.child({
      jobId: message.reviewId,
      outboxEventId: message.outboxEventId,
      workerId: this.workerId,
    });

    const claimed = await claimReviewForProcessing(this.prisma, {
      reviewId: message.reviewId,
      workerId: this.workerId,
      leaseMs: this.leaseMs,
    });

    if (!claimed) {
      const existing = await this.prisma.review.findUnique({
        where: { id: message.reviewId },
        select: { status: true, nextAttemptAt: true },
      });

      if (existing?.status === 'RETRY_WAIT') {
        await reconcileEarlyRetryWait(this.prisma, {
          reviewId: message.reviewId,
          deliveredOutboxEventId: message.outboxEventId,
        });
        jobLogger.info(
          { nextAttemptAt: existing.nextAttemptAt },
          'Reconciled early RETRY_WAIT delivery via outbox before ack',
        );
        return;
      }

      jobLogger.info(
        { status: existing?.status ?? 'missing' },
        'Skipped unclaimable or already-owned review delivery',
      );
      return;
    }

    let ownershipLost = false;
    const heartbeatIntervalMs = Math.max(1_000, Math.floor(this.leaseMs / 3));
    const heartbeat = setInterval(() => {
      void renewReviewLease(this.prisma, {
        reviewId: claimed.id,
        workerId: this.workerId,
        leaseVersion: claimed.leaseVersion,
        leaseMs: this.leaseMs,
      })
        .then((renewed) => {
          if (!renewed) {
            ownershipLost = true;
            jobLogger.warn({ leaseVersion: claimed.leaseVersion }, 'Worker lease ownership lost');
          }
        })
        .catch((err: unknown) => {
          jobLogger.warn({ err }, 'Heartbeat lease renewal failed');
        });
    }, heartbeatIntervalMs);

    let result: ReviewAttemptResult;
    try {
      result = await this.processor.process(claimed, {
        workerId: this.workerId,
        leaseVersion: claimed.leaseVersion,
        logger: jobLogger,
        ensureOwnership: async () => {
          if (ownershipLost) {
            return false;
          }
          return verifyReviewOwnership(this.prisma, {
            reviewId: claimed.id,
            workerId: this.workerId,
            leaseVersion: claimed.leaseVersion,
          });
        },
      });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      result = { outcome: 'retryable_failure', error: errorMsg };
    } finally {
      clearInterval(heartbeat);
    }

    if (result.outcome === 'completed' || result.outcome === 'superseded') {
      return;
    }

    if (result.outcome === 'retryable_failure' && claimed.attempts < this.maxJobAttempts) {
      const delayMs = this.retryDelayFn(claimed.attempts);
      const scheduled = await scheduleReviewRetry(this.prisma, {
        reviewId: claimed.id,
        workerId: this.workerId,
        leaseVersion: claimed.leaseVersion,
        delayMs,
        error: result.error,
      });

      if (!scheduled) {
        jobLogger.warn(
          { leaseVersion: claimed.leaseVersion },
          'Ownership lost before persisting RETRY_WAIT',
        );
      } else {
        jobLogger.warn(
          { attempts: claimed.attempts, delayMs, err: result.error },
          'Review scheduled for RETRY_WAIT via transactional outbox',
        );
      }
      return;
    }

    const markedFailed = await markReviewFailed(this.prisma, {
      reviewId: claimed.id,
      workerId: this.workerId,
      leaseVersion: claimed.leaseVersion,
      error: result.error,
    });

    if (markedFailed) {
      jobLogger.error(
        { attempts: claimed.attempts, err: result.error },
        'Review transitioned to authoritative FAILED status',
      );
      await this.queue
        .publishDlq({
          reviewId: claimed.id,
          reason: result.error,
          failedAt: new Date().toISOString(),
        })
        .catch((dlqErr: unknown) => {
          jobLogger.warn({ err: dlqErr }, 'Best-effort DLQ publish failed after DB FAILED state');
        });
    } else {
      jobLogger.warn(
        { leaseVersion: claimed.leaseVersion },
        'Ownership lost before marking review FAILED',
      );
    }
  }

  async stop(): Promise<void> {
    await this.queue.stopConsuming();
    if (this.activeJobs.size > 0) {
      this.logger.info({ count: this.activeJobs.size }, 'Waiting for active review jobs to finish');
      await Promise.allSettled(Array.from(this.activeJobs));
    }
    this.logger.info('Review consumer stopped');
  }
}
