import amqplib from 'amqplib';
import { Client } from 'pg';
import type { QueueProvider } from '../providers/interfaces.js';
import type { DatabaseHandle } from './client.js';

export interface ReadinessProbe {
  readonly name: string;
  check(): Promise<void>;
}

const PROBE_TIMEOUT_MS = 3_000;

export function createPrismaProbe(db: Pick<DatabaseHandle, 'checkHealth'>): ReadinessProbe {
  return {
    name: 'postgres',
    async check(): Promise<void> {
      await db.checkHealth();
    },
  };
}

export function createQueueProbe(queue: Pick<QueueProvider, 'isHealthy'>): ReadinessProbe {
  return {
    name: 'rabbitmq',
    async check(): Promise<void> {
      const healthy = await queue.isHealthy();
      if (!healthy) {
        throw new Error('RabbitMQ connection is not healthy');
      }
    },
  };
}

export function createPostgresProbe(databaseUrl: string): ReadinessProbe {
  return {
    name: 'postgres',
    async check(): Promise<void> {
      const client = new Client({
        connectionString: databaseUrl,
        connectionTimeoutMillis: PROBE_TIMEOUT_MS,
        query_timeout: PROBE_TIMEOUT_MS,
      });

      try {
        await client.connect();
        await client.query('SELECT 1');
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  };
}

export function createRabbitMqProbe(rabbitmqUrl: string): ReadinessProbe {
  return {
    name: 'rabbitmq',
    async check(): Promise<void> {
      const connection = await amqplib.connect(rabbitmqUrl, {
        timeout: PROBE_TIMEOUT_MS,
      });

      try {
        const channel = await connection.createChannel();
        await channel.close();
      } finally {
        await connection.close().catch(() => undefined);
      }
    },
  };
}
