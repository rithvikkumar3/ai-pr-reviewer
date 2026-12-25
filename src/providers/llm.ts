import OpenAI from 'openai';
import type { Logger } from 'pino';
import {
  REVIEW_RESPONSE_JSON_SCHEMA,
  llmReviewOutputSchema,
  type LlmReviewOutput,
} from '../prompts/review-v1.js';
import type { LLMProvider, LlmReviewRequest, LlmReviewResponse } from './interfaces.js';

export interface LlmEndpointConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export class LlmProviderError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'LlmProviderError';
    this.retryable = retryable;
  }
}

export interface OpenAiChatClient {
  chat: {
    completions: {
      create(
        body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        options?: { timeout?: number },
      ): Promise<{
        choices: Array<{ message: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number } | undefined;
      }>;
    };
  };
}

const MAX_RETRY_AFTER_MS = 60_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 20_000;

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const record = headers as Record<string, unknown>;
  const direct = record[name] ?? record[name.toLowerCase()];
  return typeof direct === 'string' ? direct : undefined;
}

export function parseRetryAfterMs(headers: unknown, nowMs: number = Date.now()): number | null {
  const raw = readHeader(headers, 'retry-after');
  if (!raw) {
    return null;
  }

  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number.parseFloat(trimmed);
    return Math.min(Math.max(0, Math.ceil(seconds * 1_000)), MAX_RETRY_AFTER_MS);
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - nowMs;
    return Math.min(Math.max(0, delta), MAX_RETRY_AFTER_MS);
  }

  return null;
}

export function classifyLlmError(err: unknown): {
  retryable: boolean;
  statusCode: number | undefined;
  retryAfterMs: number | null;
  message: string;
} {
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return {
      retryable: true,
      statusCode: undefined,
      retryAfterMs: null,
      message: `LLM request timed out: ${err.message}`,
    };
  }

  if (err instanceof OpenAI.APIConnectionError) {
    return {
      retryable: true,
      statusCode: undefined,
      retryAfterMs: null,
      message: `LLM network error: ${err.message}`,
    };
  }

  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === 'number' ? err.status : undefined;
    const retryable = status === 408 || status === 429 || (status !== undefined && status >= 500);
    return {
      retryable,
      statusCode: status,
      retryAfterMs: parseRetryAfterMs(err.headers),
      message: `LLM HTTP ${status ?? 'error'}: ${err.message}`,
    };
  }

  // Fallback check for plain mocked errors with status/headers
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    const status = typeof rec.status === 'number' ? rec.status : undefined;
    if (status !== undefined) {
      const retryable = status === 408 || status === 429 || status >= 500;
      return {
        retryable,
        statusCode: status,
        retryAfterMs: parseRetryAfterMs(rec.headers),
        message: err instanceof Error ? err.message : `LLM HTTP ${status}`,
      };
    }
    if (rec.name === 'AbortError' || rec.code === 'ETIMEDOUT' || rec.code === 'ECONNRESET') {
      return {
        retryable: true,
        statusCode: undefined,
        retryAfterMs: null,
        message: err instanceof Error ? err.message : 'LLM transient connection error',
      };
    }
  }

  return {
    retryable: false,
    statusCode: undefined,
    retryAfterMs: null,
    message: err instanceof Error ? err.message : 'Unknown LLM error',
  };
}

export function computeProviderBackoffMs(params: {
  attempt: number;
  retryAfterMs: number | null;
  randomFn?: () => number;
}): number {
  const rand = params.randomFn ?? Math.random;
  const jitter = Math.floor(rand() * 400);
  if (params.retryAfterMs !== null) {
    return Math.min(params.retryAfterMs + jitter, MAX_RETRY_AFTER_MS);
  }
  const exp = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, params.attempt - 1), MAX_BACKOFF_MS);
  return exp + jitter;
}

function parseAndValidateOutput(content: string | null | undefined): {
  output: LlmReviewOutput | null;
  error: string | null;
} {
  if (!content) {
    return { output: null, error: 'Empty response content from LLM' };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (err) {
    return {
      output: null,
      error: `Invalid JSON from LLM: ${err instanceof Error ? err.message : 'parse error'}`,
    };
  }

  const validated = llmReviewOutputSchema.safeParse(parsedJson);
  if (!validated.success) {
    const issueMsg = validated.error.issues
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('; ');
    return { output: null, error: `Schema validation failed: ${issueMsg}` };
  }

  return { output: validated.data, error: null };
}

export class OpenAiCompatibleLlmProvider implements LLMProvider {
  private readonly primary: LlmEndpointConfig;
  private readonly fallback: LlmEndpointConfig;
  private readonly primaryClient: OpenAiChatClient;
  private readonly fallbackClient: OpenAiChatClient;
  private readonly timeoutMs: number;
  private readonly maxRetriesPerProvider: number;
  private readonly logger: Logger;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(deps: {
    primary: LlmEndpointConfig;
    fallback: LlmEndpointConfig;
    timeoutMs: number;
    logger: Logger;
    maxRetriesPerProvider?: number;
    clientFactory?: (endpoint: LlmEndpointConfig, timeoutMs: number) => OpenAiChatClient;
    sleepFn?: (ms: number) => Promise<void>;
    randomFn?: () => number;
  }) {
    this.primary = deps.primary;
    this.fallback = deps.fallback;
    this.timeoutMs = deps.timeoutMs;
    this.maxRetriesPerProvider = deps.maxRetriesPerProvider ?? 2;
    this.logger = deps.logger.child({ component: 'llm-provider' });
    this.sleepFn = deps.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.randomFn = deps.randomFn ?? Math.random;

    const factory =
      deps.clientFactory ??
      ((endpoint, timeout) =>
        new OpenAI({
          apiKey: endpoint.apiKey,
          baseURL: endpoint.baseUrl,
          timeout,
          maxRetries: 0,
        }));

    this.primaryClient = factory(this.primary, this.timeoutMs);
    this.fallbackClient = factory(this.fallback, this.timeoutMs);
  }

  async reviewDiff(request: LlmReviewRequest): Promise<LlmReviewResponse> {
    let anyRetryableFailure = false;
    const errors: string[] = [];

    const endpoints: Array<{
      role: 'primary' | 'fallback';
      config: LlmEndpointConfig;
      client: OpenAiChatClient;
    }> = [
      { role: 'primary', config: this.primary, client: this.primaryClient },
      { role: 'fallback', config: this.fallback, client: this.fallbackClient },
    ];

    for (const ep of endpoints) {
      try {
        return await this.callEndpointWithRetries(ep.role, ep.config, ep.client, request);
      } catch (err) {
        const retryable = err instanceof LlmProviderError ? err.retryable : true;
        if (retryable) {
          anyRetryableFailure = true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${ep.role}(${ep.config.model}): ${msg}`);
        this.logger.warn(
          { providerRole: ep.role, model: ep.config.model, retryable, err: msg },
          'LLM endpoint failed',
        );
      }
    }

    throw new LlmProviderError(
      `All LLM providers failed: ${errors.join(' | ')}`,
      anyRetryableFailure,
    );
  }

  private async callEndpointWithRetries(
    role: 'primary' | 'fallback',
    endpoint: LlmEndpointConfig,
    client: OpenAiChatClient,
    request: LlmReviewRequest,
  ): Promise<LlmReviewResponse> {
    const totalAttempts = 1 + this.maxRetriesPerProvider;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      try {
        return await this.invokeAndValidateOnce(role, endpoint, client, request);
      } catch (err) {
        if (err instanceof LlmProviderError) {
          // Structured output invalid even after 1 repair retry — don't loop provider retries.
          throw err;
        }

        const classified = classifyLlmError(err);
        if (!classified.retryable || attempt >= totalAttempts) {
          throw new LlmProviderError(classified.message, classified.retryable);
        }

        const delayMs = computeProviderBackoffMs({
          attempt,
          retryAfterMs: classified.retryAfterMs,
          randomFn: this.randomFn,
        });

        this.logger.warn(
          {
            providerRole: role,
            model: endpoint.model,
            attempt,
            delayMs,
            statusCode: classified.statusCode,
          },
          'Transient LLM failure; retrying with backoff',
        );
        await this.sleepFn(delayMs);
      }
    }

    throw new LlmProviderError('Exhausted LLM provider retries', true);
  }

  private async invokeAndValidateOnce(
    role: 'primary' | 'fallback',
    endpoint: LlmEndpointConfig,
    client: OpenAiChatClient,
    request: LlmReviewRequest,
  ): Promise<LlmReviewResponse> {
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: request.userPrompt },
    ];

    const first = await client.chat.completions.create(
      {
        model: endpoint.model,
        temperature: 0.1,
        messages,
        response_format: {
          type: 'json_schema',
          json_schema: REVIEW_RESPONSE_JSON_SCHEMA,
        },
      },
      { timeout: this.timeoutMs },
    );

    const firstContent = first.choices[0]?.message?.content ?? null;
    let totalInputTokens = first.usage?.prompt_tokens ?? 0;
    let totalOutputTokens = first.usage?.completion_tokens ?? 0;

    const firstCheck = parseAndValidateOutput(firstContent);
    if (firstCheck.output) {
      return {
        output: firstCheck.output,
        model: endpoint.model,
        providerRole: role,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      };
    }

    // Retry once if JSON or Zod schema validation fails
    this.logger.warn(
      { providerRole: role, model: endpoint.model, reason: firstCheck.error },
      'LLM returned invalid structured output; retrying once',
    );

    const repair = await client.chat.completions.create(
      {
        model: endpoint.model,
        temperature: 0,
        messages: [
          ...messages,
          { role: 'assistant', content: firstContent ?? '' },
          {
            role: 'user',
            content: `Your previous response failed validation (${firstCheck.error ?? 'invalid JSON'}). Return ONLY a valid JSON object matching the schema.`,
          },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: REVIEW_RESPONSE_JSON_SCHEMA,
        },
      },
      { timeout: this.timeoutMs },
    );

    const repairContent = repair.choices[0]?.message?.content ?? null;
    totalInputTokens += repair.usage?.prompt_tokens ?? 0;
    totalOutputTokens += repair.usage?.completion_tokens ?? 0;

    const repairCheck = parseAndValidateOutput(repairContent);
    if (repairCheck.output) {
      return {
        output: repairCheck.output,
        model: endpoint.model,
        providerRole: role,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      };
    }

    throw new LlmProviderError(
      `Invalid LLM structured output after retry: ${repairCheck.error ?? 'unknown'}`,
      true,
    );
  }
}
