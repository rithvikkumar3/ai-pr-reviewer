import pg from 'pg';
import type { Logger } from 'pino';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

export type DbClient = PrismaClient;

export interface DatabaseHandle {
  prisma: PrismaClient;
  pool: pg.Pool;
  checkHealth(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(deps: { databaseUrl: string; logger: Logger }): DatabaseHandle {
  const dbLogger = deps.logger.child({ component: 'db' });

  const pool = new pg.Pool({
    connectionString: deps.databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  pool.on('error', (err) => {
    dbLogger.warn({ err }, 'Unexpected PostgreSQL pool error');
  });

  const adapter = new PrismaPg(pool, {
    disposeExternalPool: true,
    onPoolError: (err) => {
      dbLogger.warn({ err }, 'PrismaPg pool error');
    },
  });

  const prisma = new PrismaClient({ adapter });

  return {
    prisma,
    pool,
    async checkHealth(): Promise<void> {
      await prisma.$queryRaw`SELECT 1`;
    },
    async close(): Promise<void> {
      await prisma.$disconnect();
      dbLogger.info('Database connection closed');
    },
  };
}
