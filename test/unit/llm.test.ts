import OpenAI from 'openai';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import {
  LlmProviderError,
  OpenAiCompatibleLlmProvider,
  type OpenAiChatClient,
  parseRetryAfterMs,
} from '../../src/providers/llm.js';

const logger = pino({ level: 'silent' });

function makeValidPayload(summary = 'Looks solid.') {
  return JSON.stringify({
    summary,
    findings: [
      {
        file: 'src/app.ts',
        line: 12,
        side: 'RIGHT',
        severity: 'MEDIUM',
        category: 'bug',
        explanation: 'Possible null dereference.',
        suggestion: 'Check for null before reading property.',
      },
    ],
  });
}

describe('OpenAiCompatibleLlmProvider', () => {
  it('parses Retry-After numeric seconds and caps oversized delays', () => {
    const headers = new Headers({ 'retry-after': '3' });
    expect(parseRetryAfterMs(headers)).toBe(3000);

    const capped = new Headers({ 'retry-after': '9999' });
    expect(parseRetryAfterMs(capped)).toBe(60_000);
  });

  it('retries once on invalid JSON/Zod output and succeeds on repair response', async () => {
    let calls = 0;
    const primaryClient: OpenAiChatClient = {
      chat: {
        completions: {
          create: () => {
            calls += 1;
            if (calls === 1) {
              return Promise.resolve({
                choices: [{ message: { content: '{"summary": 123, "findings": "bad"}' } }],
                usage: { prompt_tokens: 100, completion_tokens: 20 },
              });
            }
            return Promise.resolve({
              choices: [{ message: { content: makeValidPayload('Fixed JSON') } }],
              usage: { prompt_tokens: 120, completion_tokens: 30 },
            });
          },
        },
      },
    };

    const provider = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      logger,
      clientFactory: () => primaryClient,
      sleepFn: () => Promise.resolve(),
      randomFn: () => 0,
    });

    const res = await provider.reviewDiff({ systemPrompt: 'sys', userPrompt: 'usr' });
    expect(calls).toBe(2);
    expect(res.providerRole).toBe('primary');
    expect(res.model).toBe('gemini-3.5-flash-lite');
    expect(res.output.summary).toBe('Fixed JSON');
    expect(res.inputTokens).toBe(220);
    expect(res.outputTokens).toBe(50);
  });

  it('retries 429 honoring Retry-After and 5xx with backoff, then falls back to fallback model', async () => {
    const sleepDelays: number[] = [];
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const primaryClient: OpenAiChatClient = {
      chat: {
        completions: {
          create: () => {
            primaryCalls += 1;
            if (primaryCalls === 1) {
              return Promise.reject(
                new OpenAI.APIError(
                  429,
                  { message: 'rate limited' },
                  'rate limited',
                  new Headers({ 'retry-after': '2' }),
                ),
              );
            }
            return Promise.reject(
              new OpenAI.APIError(503, { message: 'unavailable' }, 'unavailable', new Headers()),
            );
          },
        },
      },
    };

    const fallbackClient: OpenAiChatClient = {
      chat: {
        completions: {
          create: () => {
            fallbackCalls += 1;
            return Promise.resolve({
              choices: [{ message: { content: makeValidPayload('Reviewed by Groq fallback') } }],
              usage: { prompt_tokens: 90, completion_tokens: 25 },
            });
          },
        },
      },
    };

    const provider = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      maxRetriesPerProvider: 2,
      logger,
      clientFactory: (ep) =>
        ep.model === 'gemini-3.5-flash-lite' ? primaryClient : fallbackClient,
      sleepFn: (ms) => {
        sleepDelays.push(ms);
        return Promise.resolve();
      },
      randomFn: () => 0,
    });

    const res = await provider.reviewDiff({ systemPrompt: 'sys', userPrompt: 'usr' });

    expect(primaryCalls).toBe(3); // 1 initial + 2 retries
    expect(fallbackCalls).toBe(1);
    expect(sleepDelays).toEqual([2000, 2000]); // Retry-After 2s, then 2^(2-1)*1000 = 2s
    expect(res.providerRole).toBe('fallback');
    expect(res.model).toBe('openai/gpt-oss-20b');
    expect(res.output.summary).toBe('Reviewed by Groq fallback');
  });

  it('does not retry non-retryable 400 errors and throws non-retryable when both fail with 400', async () => {
    let calls = 0;
    const badClient: OpenAiChatClient = {
      chat: {
        completions: {
          create: () => {
            calls += 1;
            return Promise.reject(
              new OpenAI.APIError(400, { message: 'bad request' }, 'bad request', new Headers()),
            );
          },
        },
      },
    };

    const provider = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      maxRetriesPerProvider: 2,
      logger,
      clientFactory: () => badClient,
      sleepFn: () => Promise.resolve(),
    });

    await expect(
      provider.reviewDiff({ systemPrompt: 'sys', userPrompt: 'usr' }),
    ).rejects.toMatchObject({
      name: 'LlmProviderError',
      retryable: false,
    });
    expect(calls).toBe(2); // 1 primary + 1 fallback, zero retries
    expect(new LlmProviderError('x', false).retryable).toBe(false);
  });
});
