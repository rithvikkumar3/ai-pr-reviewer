import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { createLoggerOptions } from '../../src/config/logger.js';

describe('logger redaction', () => {
  it('redacts keys, tokens, secrets, and auth headers', () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });

    const options = createLoggerOptions({ LOG_LEVEL: 'info', NODE_ENV: 'production' });
    const logger = pino(options, stream);

    logger.info(
      {
        provider: {
          apiKey: 'secret-api-key-123',
          accessToken: 'ghu_secret_token',
        },
        req: {
          headers: {
            authorization: 'Bearer top-secret',
            cookie: 'sid=secret-cookie',
            'x-hub-signature-256': 'sha256=abcdef',
          },
        },
      },
      'test log',
    );

    const output = chunks.join('');
    expect(output).not.toContain('secret-api-key-123');
    expect(output).not.toContain('ghu_secret_token');
    expect(output).not.toContain('Bearer top-secret');
    expect(output).not.toContain('sid=secret-cookie');
    expect(output).not.toContain('sha256=abcdef');
    expect(output).toContain('[REDACTED]');
  });
});
