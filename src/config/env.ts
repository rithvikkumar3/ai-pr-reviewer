import dotenv from 'dotenv';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_BASE_URL: z.string().url(),
  RUN_MODE: z.enum(['api', 'worker', 'all']).default('all'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .refine(
      (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
      'Must be a PostgreSQL connection URL (postgres:// or postgresql://)',
    ),
  RABBITMQ_URL: z
    .string()
    .min(1)
    .refine(
      (val) => val.startsWith('amqp://') || val.startsWith('amqps://'),
      'Must be an AMQP connection URL (amqp:// or amqps://)',
    ),

  GITHUB_APP_ID: z.string().min(1),
  GITHUB_PRIVATE_KEY: z
    .string()
    .min(1)
    .transform((val) => val.replace(/\\n/g, '\n')),
  GITHUB_WEBHOOK_SECRET: z.string().min(16, 'Must be at least 16 characters'),
  GITHUB_CLIENT_ID: z.string().min(1),
  GITHUB_CLIENT_SECRET: z.string().min(1),

  SESSION_SECRET: z.string().min(32, 'Must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).default(24),

  LLM_PRIMARY_BASE_URL: z.string().url(),
  LLM_PRIMARY_API_KEY: z.string().min(1),
  LLM_PRIMARY_MODEL: z.string().min(1),

  LLM_FALLBACK_BASE_URL: z.string().url(),
  LLM_FALLBACK_API_KEY: z.string().min(1),
  LLM_FALLBACK_MODEL: z.string().min(1),

  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MAX_DIFF_CHARS: z.coerce.number().int().positive().default(60_000),
  MAX_DIFF_TOKENS: z.coerce.number().int().positive().default(12_000),
  MAX_FILES_PER_PR: z.coerce.number().int().positive().default(30),
  MAX_JOB_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  MAX_REVIEWS_PER_DAY: z.coerce.number().int().positive().default(100),

  LEASE_DURATION_MS: z.coerce.number().int().min(5_000).default(180_000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(250).default(2_000),
  RECOVERY_INTERVAL_MS: z.coerce.number().int().min(1_000).default(30_000),
  MAX_OUTBOX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(10),
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
});

export type AppConfig = z.infer<typeof envSchema>;

export class ConfigValidationError extends Error {
  readonly invalidKeys: string[];

  constructor(message: string, invalidKeys: string[]) {
    super(message);
    this.name = 'ConfigValidationError';
    this.invalidKeys = invalidKeys;
  }
}

/**
 * Loads and validates configuration from environment variables.
 * Throws ConfigValidationError listing all missing or invalid variable names without leaking values.
 */
export function loadConfig(rawEnv?: Record<string, string | undefined>): AppConfig {
  if (!rawEnv) {
    dotenv.config({ quiet: true });
  }

  const source = rawEnv ?? process.env;
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => {
      const key = issue.path.length > 0 ? issue.path.join('.') : 'ENV';
      return `${key}: ${issue.message}`;
    });
    const invalidKeys = Array.from(
      new Set(parsed.error.issues.map((issue) => issue.path.join('.')).filter(Boolean)),
    );

    throw new ConfigValidationError(
      `Invalid environment configuration:\n- ${details.join('\n- ')}`,
      invalidKeys,
    );
  }

  return parsed.data;
}
