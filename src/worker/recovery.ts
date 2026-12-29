import type { Logger } from 'pino';
import type { DbClient } from '../db/client.js';
import {
  type RecoveredExpiredLease,
  recoverExpiredReviewLeases,
} from '../db/repositories/reviewRepository.js';
import type { QueueProvider } from '../providers/interfaces.js';

const DEFAULT_RECOVERY_RETRY_DELAY_MS = 5_000;

export class RecoveryService {
  private readonly prisma: DbClient;
  private readonly queue: QueueProvider;
  private readonly logger: Logger;
  private readonly intervalMs: number;
  private readonly maxJobAttempts: number;
  private readonly retryDelayMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(deps: {
    prisma: DbClient;
    queue: QueueProvider;
    logger: Logger;
    intervalMs: number;
    maxJobAttempts: number;
    retryDelayMs?: number;
  }) {
    this.prisma = deps.prisma;
    this.queue = deps.queue;
    this.logger = deps.logger.child({ component: 'lease-recovery' });
    this.intervalMs = deps.intervalMs;
    this.maxJobAttempts = deps.maxJobAttempts;
    this.retryDelayMs = deps.retryDelayMs ?? DEFAULT_RECOVERY_RETRY_DELAY_MS;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNext(this.intervalMs);
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => {
      this.inFlight = this.runCycle().finally(() => {
        this.inFlight = null;
        this.scheduleNext(this.intervalMs);
      });
    }, delayMs);
  }

  private async runCycle(): Promise<void> {
    try {
      await this.recoverOnce();
    } catch (err) {
      this.logger.warn({ err }, 'Expired lease recovery cycle failed');
    }
  }

  async recoverOnce(): Promise<RecoveredExpiredLease[]> {
    const recovered = await recoverExpiredReviewLeases(this.prisma, {
      maxJobAttempts: this.maxJobAttempts,
      retryDelayMs: this.retryDelayMs,
    });

    for (const item of recovered) {
      if (item.outcome === 'requeued') {
        this.logger.warn(
          { jobId: item.reviewId, attempts: item.attempts },
          'Reclaimed expired review lease for retry via outbox',
        );
      } else {
        this.logger.error(
          { jobId: item.reviewId, attempts: item.attempts },
          'Expired review lease exceeded max attempts; marked FAILED',
        );
        await this.queue
          .publishDlq({
            reviewId: item.reviewId,
            reason: item.error,
            failedAt: new Date().toISOString(),
          })
          .catch((dlqErr: unknown) => {
            this.logger.warn(
              { jobId: item.reviewId, err: dlqErr },
              'Best-effort DLQ publish failed after expired-lease FAILED transition',
            );
          });
      }
    }

    return recovered;
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    this.logger.info('Lease recovery service stopped');
  }
}
