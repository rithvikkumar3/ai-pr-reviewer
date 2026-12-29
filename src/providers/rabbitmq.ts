import amqplib, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';
import type {
  DlqMessage,
  MessageHandler,
  QueueProvider,
  ReviewRequestedMessage,
} from './interfaces.js';

export const REVIEWS_MAIN_QUEUE = 'reviews.main';
export const REVIEWS_DLQ_QUEUE = 'reviews.dlq';

const PUBLISH_CONFIRM_TIMEOUT_MS = 10_000;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

export class RabbitMqError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'RabbitMqError';
    this.retryable = retryable;
  }
}

export class RabbitMqProvider implements QueueProvider {
  private readonly url: string;
  private readonly logger: Logger;
  private readonly mainQueue: string;
  private readonly dlqQueue: string;
  private connection: ChannelModel | null = null;
  private publishChannel: ConfirmChannel | null = null;
  private consumeChannel: ConfirmChannel | null = null;
  private consumerRegistration: {
    handler: MessageHandler<ReviewRequestedMessage>;
    prefetch: number;
  } | null = null;
  private consumerTag: string | null = null;
  private closing = false;
  private reconnecting = false;
  private connectPromise: Promise<void> | null = null;

  constructor(deps: { url: string; logger: Logger; mainQueue?: string; dlqQueue?: string }) {
    this.url = deps.url;
    this.logger = deps.logger.child({ component: 'rabbitmq' });
    this.mainQueue = deps.mainQueue ?? REVIEWS_MAIN_QUEUE;
    this.dlqQueue = deps.dlqQueue ?? REVIEWS_DLQ_QUEUE;
  }

  async connect(): Promise<void> {
    if (this.closing) {
      throw new RabbitMqError('RabbitMQ provider is closing', false);
    }
    if (this.connection && this.publishChannel) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.establishConnection();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async establishConnection(): Promise<void> {
    const conn = await amqplib.connect(this.url, { timeout: 5_000 });
    conn.on('error', (err: unknown) => {
      if (!this.closing) {
        this.logger.warn({ err }, 'RabbitMQ connection error');
      }
    });
    conn.on('close', () => {
      this.connection = null;
      this.publishChannel = null;
      this.consumeChannel = null;
      this.consumerTag = null;
      if (!this.closing) {
        this.logger.warn('RabbitMQ connection closed unexpectedly; scheduling reconnect');
        this.scheduleReconnect();
      }
    });

    const pubChannel = await conn.createConfirmChannel();
    pubChannel.on('error', (err: unknown) => {
      if (!this.closing) {
        this.logger.warn({ err }, 'RabbitMQ publish channel error');
      }
    });
    pubChannel.on('close', () => {
      this.publishChannel = null;
    });

    await pubChannel.assertQueue(this.mainQueue, { durable: true });
    await pubChannel.assertQueue(this.dlqQueue, { durable: true });

    this.connection = conn;
    this.publishChannel = pubChannel;
    this.logger.info('Connected to RabbitMQ');

    if (this.consumerRegistration) {
      await this.startConsuming(
        this.consumerRegistration.handler,
        this.consumerRegistration.prefetch,
      );
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnecting || this.closing) {
      return;
    }
    this.reconnecting = true;

    void (async () => {
      let attempt = 0;
      while (!this.closing) {
        attempt += 1;
        const delayMs = Math.min(BASE_RECONNECT_MS * 2 ** (attempt - 1), MAX_RECONNECT_MS);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (this.closing) {
          break;
        }
        try {
          await this.connect();
          this.reconnecting = false;
          this.logger.info({ attempt }, 'Reconnected to RabbitMQ');
          return;
        } catch (err) {
          this.logger.warn({ attempt, delayMs, err }, 'RabbitMQ reconnect attempt failed');
        }
      }
      this.reconnecting = false;
    })();
  }

  async publishReviewRequested(payload: ReviewRequestedMessage): Promise<void> {
    await this.publishConfirmed(this.mainQueue, payload);
  }

  async publishDlq(payload: DlqMessage): Promise<void> {
    await this.publishConfirmed(this.dlqQueue, payload);
  }

  private async publishConfirmed(queueName: string, payload: unknown): Promise<void> {
    await this.connect();
    const channel = this.publishChannel;
    if (!channel) {
      throw new RabbitMqError('RabbitMQ publish channel unavailable', true);
    }

    let body: Buffer;
    try {
      body = Buffer.from(JSON.stringify(payload), 'utf8');
    } catch (err) {
      throw new RabbitMqError(
        `Failed to serialize queue payload: ${err instanceof Error ? err.message : String(err)}`,
        false,
      );
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new RabbitMqError('RabbitMQ publisher confirm timed out', true));
      }, PUBLISH_CONFIRM_TIMEOUT_MS);

      channel.sendToQueue(
        queueName,
        body,
        {
          persistent: true,
          contentType: 'application/json',
        },
        (err: unknown) => {
          clearTimeout(timer);
          if (err) {
            const msg = err instanceof Error ? err.message : 'Unknown publisher confirm error';
            reject(new RabbitMqError(`RabbitMQ publisher confirm failed: ${msg}`, true));
            return;
          }
          resolve();
        },
      );
    });
  }

  async consumeReviewRequested(
    handler: MessageHandler<ReviewRequestedMessage>,
    options?: { prefetch?: number },
  ): Promise<void> {
    await this.stopConsuming();
    const prefetch = options?.prefetch ?? 1;
    this.consumerRegistration = { handler, prefetch };
    await this.connect();
    await this.startConsuming(handler, prefetch);
  }

  async stopConsuming(): Promise<void> {
    this.consumerRegistration = null;
    const consumeCh = this.consumeChannel;
    const tag = this.consumerTag;
    this.consumeChannel = null;
    this.consumerTag = null;

    if (consumeCh && tag) {
      await consumeCh.cancel(tag).catch(() => undefined);
    }
    if (consumeCh) {
      await consumeCh.close().catch(() => undefined);
    }
  }

  private async startConsuming(
    handler: MessageHandler<ReviewRequestedMessage>,
    prefetch: number,
  ): Promise<void> {
    const conn = this.connection;
    if (!conn || this.consumeChannel) {
      return;
    }

    const ch = await conn.createConfirmChannel();
    ch.on('error', (err: unknown) => {
      if (!this.closing) {
        this.logger.warn({ err }, 'RabbitMQ consume channel error');
      }
    });
    ch.on('close', () => {
      this.consumeChannel = null;
      this.consumerTag = null;
    });

    await ch.assertQueue(this.mainQueue, { durable: true });
    await ch.prefetch(prefetch);

    const { consumerTag } = await ch.consume(
      this.mainQueue,
      (msg: ConsumeMessage | null) => {
        if (!msg) {
          return;
        }
        void this.handleDelivery(ch, msg, handler);
      },
      { noAck: false },
    );

    this.consumeChannel = ch;
    this.consumerTag = consumerTag;
    this.logger.info({ queue: this.mainQueue, prefetch }, 'RabbitMQ consumer started');
  }

  private async handleDelivery(
    channel: ConfirmChannel,
    msg: ConsumeMessage,
    handler: MessageHandler<ReviewRequestedMessage>,
  ): Promise<void> {
    let parsed: ReviewRequestedMessage;
    try {
      const raw: unknown = JSON.parse(msg.content.toString('utf8'));
      if (
        typeof raw !== 'object' ||
        raw === null ||
        typeof (raw as Record<string, unknown>).reviewId !== 'string' ||
        typeof (raw as Record<string, unknown>).outboxEventId !== 'string'
      ) {
        throw new Error('Missing reviewId or outboxEventId');
      }
      parsed = raw as ReviewRequestedMessage;
    } catch (err) {
      this.logger.error({ err }, 'Malformed RabbitMQ message payload; acknowledging to discard');
      channel.ack(msg);
      return;
    }

    try {
      await handler(parsed);
      channel.ack(msg);
    } catch (err) {
      this.logger.error(
        { err, reviewId: parsed.reviewId },
        'Unhandled error in message handler; leaving unacked for broker redelivery on channel close',
      );
      // Do not nack(requeue=true) in a tight loop; only nack without requeue if unrecoverable.
      // When the worker fails cleanly via DB RETRY_WAIT + OutboxEvent, handler resolves normally and acks.
      channel.nack(msg, false, false);
    }
  }

  isHealthy(): Promise<boolean> {
    return Promise.resolve(Boolean(this.connection && this.publishChannel && !this.closing));
  }

  async close(): Promise<void> {
    this.closing = true;
    const consumeCh = this.consumeChannel;
    const pubCh = this.publishChannel;
    const conn = this.connection;

    if (consumeCh && this.consumerTag) {
      await consumeCh.cancel(this.consumerTag).catch(() => undefined);
    }
    if (consumeCh) {
      await consumeCh.close().catch(() => undefined);
    }
    if (pubCh) {
      await pubCh.close().catch(() => undefined);
    }
    if (conn) {
      await conn.close().catch(() => undefined);
    }

    this.consumeChannel = null;
    this.publishChannel = null;
    this.connection = null;
    this.consumerTag = null;
    this.logger.info('RabbitMQ provider closed');
  }
}
