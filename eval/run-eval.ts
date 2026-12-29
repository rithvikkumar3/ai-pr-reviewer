import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { loadConfig } from '../src/config/env.js';
import { REVIEW_SYSTEM_PROMPT, buildReviewUserPrompt } from '../src/prompts/review-v1.js';
import type { LLMProvider, LlmReviewResponse } from '../src/providers/interfaces.js';
import { OpenAiCompatibleLlmProvider } from '../src/providers/llm.js';
import { prepareDiffForReview } from '../src/services/diff.js';
import {
  type EvalFixture,
  type FixtureEvalResult,
  scoreFixtureFindings,
  summarizeEvalResults,
} from './scorer.js';

function loadFixtures(fixturesDir: string): EvalFixture[] {
  const files = readdirSync(fixturesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  return files.map((file) => {
    const raw = readFileSync(path.join(fixturesDir, file), 'utf8');
    return JSON.parse(raw) as EvalFixture;
  });
}

function createMockEvalProvider(fixtures: readonly EvalFixture[]): LLMProvider {
  return {
    reviewDiff(req): Promise<LlmReviewResponse> {
      const matched = fixtures.find((f) =>
        req.userPrompt.includes(`${f.repoFullName}#${f.prNumber}`),
      );
      const findings = (matched?.expectedBugs ?? []).map((bug) => ({
        file: bug.file,
        line: bug.lineRange ? bug.lineRange[0] : null,
        side: 'RIGHT' as const,
        severity: 'HIGH' as const,
        category: bug.keywords[0] ?? 'bug',
        explanation: bug.description,
        suggestion: `Fix: ${bug.description}`,
      }));

      return Promise.resolve({
        model: 'mock-eval',
        providerRole: 'primary',
        inputTokens: 100,
        outputTokens: 50,
        output: {
          summary: `Mock evaluation for ${matched?.id ?? 'unknown'}`,
          findings,
        },
      });
    },
  };
}

async function runEval(): Promise<void> {
  const useMock = process.argv.includes('--mock');
  const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
  const fixtures = loadFixtures(fixturesDir);
  const logger = pino({ level: 'warn' });

  let llm: LLMProvider;
  let maxDiffChars = 60_000;
  let maxDiffTokens = 12_000;
  let maxFilesPerPr = 30;

  if (useMock) {
    llm = createMockEvalProvider(fixtures);
    console.log(
      'Running eval in --mock mode (use `npm run eval` with real keys for live LLM eval).\n',
    );
  } else {
    const config = loadConfig();
    maxDiffChars = config.MAX_DIFF_CHARS;
    maxDiffTokens = config.MAX_DIFF_TOKENS;
    maxFilesPerPr = config.MAX_FILES_PER_PR;
    llm = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: config.LLM_PRIMARY_BASE_URL,
        apiKey: config.LLM_PRIMARY_API_KEY,
        model: config.LLM_PRIMARY_MODEL,
      },
      fallback: {
        baseUrl: config.LLM_FALLBACK_BASE_URL,
        apiKey: config.LLM_FALLBACK_API_KEY,
        model: config.LLM_FALLBACK_MODEL,
      },
      timeoutMs: config.LLM_TIMEOUT_MS,
      logger,
    });
  }

  const results: FixtureEvalResult[] = [];

  for (const fixture of fixtures) {
    const startedAt = Date.now();
    const prepared = prepareDiffForReview({
      files: fixture.files,
      maxDiffChars,
      maxDiffTokens,
      maxFilesPerPr,
    });

    const findings = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let model = 'none';

    for (const chunk of prepared.chunks) {
      const res = await llm.reviewDiff({
        systemPrompt: REVIEW_SYSTEM_PROMPT,
        userPrompt: buildReviewUserPrompt({
          repoFullName: fixture.repoFullName,
          prNumber: fixture.prNumber,
          prTitle: fixture.prTitle,
          prBody: fixture.prBody,
          chunkIndex: chunk.index,
          totalChunks: prepared.chunks.length,
          diffText: chunk.diffText,
        }),
      });
      model = res.model;
      inputTokens += res.inputTokens;
      outputTokens += res.outputTokens;
      findings.push(...res.output.findings);
    }

    const scored = scoreFixtureFindings(fixture, findings, {
      model,
      inputTokens,
      outputTokens,
      latencyMs: Date.now() - startedAt,
    });
    results.push(scored);

    console.log(
      `[${fixture.id}] ${fixture.name} (${scored.model}, ${scored.latencyMs}ms): ` +
        `caught=${scored.caught.length}, missed=${scored.missed.length}, falseAlarms=${scored.falseAlarms.length}`,
    );
    for (const missed of scored.missed) {
      console.log(`  - MISSED (${missed.id}): ${missed.description}`);
    }
    for (const fp of scored.falseAlarms) {
      console.log(`  - FALSE ALARM (${fp.file}:${fp.line ?? '?'}): ${fp.explanation}`);
    }
  }

  const summary = summarizeEvalResults(results);
  console.log('\n=== Eval Summary ===');
  console.log(`Fixtures:     ${summary.totalFixtures}`);
  console.log(`Expected:     ${summary.totalExpected}`);
  console.log(`Bugs caught:  ${summary.bugsCaught}`);
  console.log(`Bugs missed:  ${summary.bugsMissed}`);
  console.log(`False alarms: ${summary.falseAlarms}`);
  console.log(`Recall:       ${(summary.recall * 100).toFixed(1)}%`);
  console.log(`Precision:    ${(summary.precision * 100).toFixed(1)}%`);
}

void runEval().catch((err: unknown) => {
  console.error('Eval failed:', err);
  process.exit(1);
});
