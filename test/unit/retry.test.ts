import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import {
  classifyLlmError,
  computeProviderBackoffMs,
  parseRetryAfterMs,
} from '../../src/providers/llm.js';
import { computeJobRetryDelayMs } from '../../src/worker/consumer.js';
import { computeOutboxBackoffMs } from '../../src/worker/outbox.js';

describe('retry backoff and error classification', () => {
  it('computes bounded exponential backoff with jitter for job and outbox retries', () => {
    expect(computeJobRetryDelayMs(1, () => 0)).toBe(5_000);
    expect(computeJobRetryDelayMs(2, () => 0)).toBe(10_000);
    expect(computeJobRetryDelayMs(3, () => 0.5)).toBe(20_500);
    expect(computeJobRetryDelayMs(20, () => 0)).toBe(300_000);

    expect(computeOutboxBackoffMs(1, () => 0)).toBe(1_000);
    expect(computeOutboxBackoffMs(3, () => 0.5)).toBe(4_250);
    expect(computeOutboxBackoffMs(20, () => 0)).toBe(60_000);
  });

  it('honors Retry-After HTTP-date headers as well as numeric seconds', () => {
    const now = Date.parse('2026-12-25T12:00:00Z');
    const headers = new Headers({ 'retry-after': 'Fri, 25 Dec 2026 12:00:08 GMT' });
    expect(parseRetryAfterMs(headers, now)).toBe(8_000);

    expect(
      computeProviderBackoffMs({
        attempt: 1,
        retryAfterMs: 8_000,
        randomFn: () => 0.5,
      }),
    ).toBe(8_200);
  });

  it('distinguishes retryable timeouts/429/5xx from non-retryable 4xx errors', () => {
    const timeoutErr = new OpenAI.APIConnectionTimeoutError({ message: 'Request timed out.' });
    expect(classifyLlmError(timeoutErr).retryable).toBe(true);

    const connErr = new OpenAI.APIConnectionError({ message: 'Socket hang up' });
    expect(classifyLlmError(connErr).retryable).toBe(true);

    const err429 = new OpenAI.APIError(
      429,
      { message: 'Too many requests' },
      'Too many requests',
      new Headers({ 'retry-after': '4' }),
    );
    expect(classifyLlmError(err429)).toMatchObject({
      retryable: true,
      statusCode: 429,
      retryAfterMs: 4_000,
    });

    const err502 = new OpenAI.APIError(
      502,
      { message: 'Bad gateway' },
      'Bad gateway',
      new Headers(),
    );
    expect(classifyLlmError(err502).retryable).toBe(true);

    for (const code of [400, 401, 403, 404, 422]) {
      const err4xx = new OpenAI.APIError(
        code,
        { message: 'Client error' },
        'Client error',
        new Headers(),
      );
      expect(classifyLlmError(err4xx).retryable).toBe(false);
    }
  });
});
