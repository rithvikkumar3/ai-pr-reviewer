import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Logger } from 'pino';
import type { DbClient } from '../db/client.js';
import {
  claimPendingOutboxEvents,
  failOutboxEventAndReview,
  markOutboxPublished,
  purgeOldPublishedOutboxEvents,
  rescheduleOutboxEvent,
} from '../db/repositories/outboxRepository.js';
import type { QueueProvider } from '../providers/interfaces.js';
import { RabbitMqError } from '../providers/rabbitmq.js';

const OUTBOX_LEASE_MS = 15_000;
const OUTBOX_BATCH_SIZE = 20;
const PURGE_EVERY_N_POLLS = 100;

export function computeOutboxBackoffMs(
  attempt: number,
  randomFn: () => number = Math.random,
): number {
  const baseMs = Math.min(1_000 * 2 ** Math.max(0, attempt - 1), 60_000);
  const jitterMs = Math.floor(randomFn() * 500);
  return baseMs + jitterMs;
}

export class OutboxPublisher {
  private readonly prisma: DbClient;
  private readonly queue: QueueProvider;
  private readonly logger: Logger;
  private readonly publisherId: string;
  private readonly pollIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly retentionDays: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;
  private pollCount = 0;

  constructor(deps: {
    prisma: DbClient;
    queue: QueueProvider;
    logger: Logger;
    pollIntervalMs: number;
    maxAttempts: number;
    retentionDays: number;
    publisherId?: string;
  }) {
    this.prisma = deps.prisma;
    this.queue = deps.queue;
    this.logger = deps.logger.child({ component: 'outbox-publisher' });
    this.pollIntervalMs = deps.pollIntervalMs;
    this.maxAttempts = deps.maxAttempts;
    this.retentionDays = deps.retentionDays;
    this.publisherId =
      deps.publisherId ?? `outbox-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNext(0);
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => {
      this.inFlight = this.runCycle().finally(() => {
        this.inFlight = null;
        this.scheduleNext(this.pollIntervalMs);
      });
    }, delayMs);
  }

  private async runCycle(): Promise<void> {
    try {
      await this.pollOnce();
      this.pollCount += 1;
      if (this.pollCount % PURGE_EVERY_N_POLLS === 0) {
        const deleted = await purgeOldPublishedOutboxEvents(this.prisma, {
          retentionDays: this.retentionDays,
        });
        if (deleted > 0) {
          this.logger.info({ deleted }, 'Purged expired published outbox events');
        }
      }
    } catch (err) {
      this.logger.warn({ err }, 'Outbox poll cycle failed');
    }
  }

  async pollOnce(): Promise<number> {
    const claimed = await claimPendingOutboxEvents(this.prisma, {
      publisherId: this.publisherId,
      leaseMs: OUTBOX_LEASE_MS,
      limit: OUTBOX_BATCH_SIZE,
    });

    for (const event of claimed) {
      const payloadObj =
        typeof event.payload === 'object' && event.payload !== null
          ? (event.payload as Record<string, unknown>)
          : null;
      const reviewId =
        payloadObj && typeof payloadObj.reviewId === 'string' ? payloadObj.reviewId : null;

      if (event.eventType !== 'REVIEW_REQUESTED' || !reviewId) {
        const errorMsg = 'Malformed outbox event type or payload';
        await failOutboxEventAndReview(this.prisma, {
          id: event.id,
          lockedBy: event.lockedBy,
          claimVersion: event.claimVersion,
          aggregateType: event.aggregateType,
          aggregateId: event.aggregateId,
          lastError: errorMsg,
        });
        this.logger.error(
          { outboxEventId: event.id, eventType: event.eventType, aggregateId: event.aggregateId },
          errorMsg,
        );
        continue;
      }

      try {
        await this.queue.publishReviewRequested({
          reviewId,
          outboxEventId: event.id,
        });

        const marked = await markOutboxPublished(this.prisma, {
          id: event.id,
          lockedBy: event.lockedBy,
          claimVersion: event.claimVersion,
        });
        if (!marked) {
          this.logger.warn(
            { outboxEventId: event.id, claimVersion: event.claimVersion },
            'Outbox ownership lost before marking PUBLISHED',
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const permanent = err instanceof RabbitMqError && !err.retryable;

        if (permanent || event.attempts >= this.maxAttempts) {
          await failOutboxEventAndReview(this.prisma, {
            id: event.id,
            lockedBy: event.lockedBy,
            claimVersion: event.claimVersion,
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            lastError: message,
          });
          this.logger.error(
            { outboxEventId: event.id, reviewId, attempts: event.attempts, err: message },
            'Outbox event permanently failed; review marked FAILED for operator intervention',
          );
        } else {
          const delayMs = computeOutboxBackoffMs(event.attempts);
          await rescheduleOutboxEvent(this.prisma, {
            id: event.id,
            lockedBy: event.lockedBy,
            claimVersion: event.claimVersion,
            delayMs,
            lastError: message,
          });
          this.logger.warn(
            { outboxEventId: event.id, reviewId, attempts: event.attempts, delayMs, err: message },
            'Outbox publish failed; rescheduled',
          );
        }
      }
    }

    return claimed.length;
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
    this.logger.info('Outbox publisher stopped');
  }
}
