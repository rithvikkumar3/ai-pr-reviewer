import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from '../../src/config/env.js';

function validEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    PORT: '3000',
    APP_BASE_URL: 'https://reviewer.example.com',
    RUN_MODE: 'all',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/ai_pr_reviewer',
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nKEYDATA\\n-----END RSA PRIVATE KEY-----',
    GITHUB_WEBHOOK_SECRET: 'super-secret-webhook-key-123',
    GITHUB_CLIENT_ID: 'client-id',
    GITHUB_CLIENT_SECRET: 'client-secret',
    SESSION_SECRET: '0123456789abcdef0123456789abcdef',
    LLM_PRIMARY_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    LLM_PRIMARY_API_KEY: 'gemini-key',
    LLM_PRIMARY_MODEL: 'gemini-3.5-flash-lite',
    LLM_FALLBACK_BASE_URL: 'https://api.groq.com/openai/v1',
    LLM_FALLBACK_API_KEY: 'groq-key',
    LLM_FALLBACK_MODEL: 'openai/gpt-oss-20b',
  };
}

describe('loadConfig', () => {
  it('parses valid environment variables, applies defaults, and normalizes private key newlines', () => {
    const config = loadConfig(validEnv());

    expect(config.PORT).toBe(3000);
    expect(config.RUN_MODE).toBe('all');
    expect(config.MAX_DIFF_CHARS).toBe(60_000);
    expect(config.MAX_DIFF_TOKENS).toBe(12_000);
    expect(config.MAX_JOB_ATTEMPTS).toBe(5);
    expect(config.MAX_OUTBOX_ATTEMPTS).toBe(10);
    expect(config.GITHUB_PRIVATE_KEY).toContain('\nKEYDATA\n');
  });

  it('fails with a clear message naming all missing required variables', () => {
    expect(() => loadConfig({})).toThrowError(ConfigValidationError);

    try {
      loadConfig({});
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const configErr = err as ConfigValidationError;
      expect(configErr.invalidKeys).toEqual(
        expect.arrayContaining([
          'APP_BASE_URL',
          'DATABASE_URL',
          'RABBITMQ_URL',
          'GITHUB_APP_ID',
          'SESSION_SECRET',
          'LLM_PRIMARY_API_KEY',
          'LLM_FALLBACK_API_KEY',
        ]),
      );
      expect(configErr.message).toContain('DATABASE_URL');
      expect(configErr.message).toContain('SESSION_SECRET');
    }
  });

  it('rejects invalid scheme, short secrets, and out-of-range ports without leaking values', () => {
    const env = validEnv();
    env.PORT = '99999';
    env.DATABASE_URL = 'mysql://bad:secret-db-pass@localhost/db';
    env.RABBITMQ_URL = 'http://localhost:5672';
    env.SESSION_SECRET = 'too-short-secret-value';

    try {
      loadConfig(env);
      expect.unreachable('Expected loadConfig to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const configErr = err as ConfigValidationError;
      expect(configErr.invalidKeys).toEqual(
        expect.arrayContaining(['PORT', 'DATABASE_URL', 'RABBITMQ_URL', 'SESSION_SECRET']),
      );
      expect(configErr.message).not.toContain('secret-db-pass');
      expect(configErr.message).not.toContain('too-short-secret-value');
    }
  });
});
