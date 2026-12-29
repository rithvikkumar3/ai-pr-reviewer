import type { LlmFinding } from '../src/prompts/review-v1.js';
import type { PrFileInput } from '../src/services/diff.js';

export interface ExpectedBug {
  id: string;
  file: string;
  lineRange?: [number, number];
  keywords: string[];
  description: string;
}

export interface EvalFixture {
  id: string;
  name: string;
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  prBody: string;
  files: PrFileInput[];
  expectedBugs: ExpectedBug[];
}

export interface FixtureEvalResult {
  fixtureId: string;
  fixtureName: string;
  caught: ExpectedBug[];
  missed: ExpectedBug[];
  falseAlarms: LlmFinding[];
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

export interface EvalSummary {
  totalFixtures: number;
  totalExpected: number;
  bugsCaught: number;
  bugsMissed: number;
  falseAlarms: number;
  recall: number;
  precision: number;
  results: FixtureEvalResult[];
}

const LINE_TOLERANCE = 3;

function matchesExpectedBug(finding: LlmFinding, bug: ExpectedBug): boolean {
  const normalizedFindingFile = finding.file.replace(/\\/g, '/').replace(/^\.\//, '');
  const normalizedBugFile = bug.file.replace(/\\/g, '/').replace(/^\.\//, '');

  if (normalizedFindingFile !== normalizedBugFile) {
    return false;
  }

  if (bug.lineRange && finding.line !== null) {
    const [minLine, maxLine] = bug.lineRange;
    if (finding.line < minLine - LINE_TOLERANCE || finding.line > maxLine + LINE_TOLERANCE) {
      return false;
    }
  }

  const haystack =
    `${finding.category} ${finding.explanation} ${finding.suggestion ?? ''}`.toLowerCase();
  return bug.keywords.some((kw) => haystack.includes(kw.toLowerCase()));
}

export function scoreFixtureFindings(
  fixture: EvalFixture,
  findings: readonly LlmFinding[],
  meta: { model: string; inputTokens: number; outputTokens: number; latencyMs: number },
): FixtureEvalResult {
  const matchedFindingIndexes = new Set<number>();
  const caught: ExpectedBug[] = [];
  const missed: ExpectedBug[] = [];

  for (const bug of fixture.expectedBugs) {
    const matchIndex = findings.findIndex(
      (f, idx) => !matchedFindingIndexes.has(idx) && matchesExpectedBug(f, bug),
    );
    if (matchIndex >= 0) {
      matchedFindingIndexes.add(matchIndex);
      caught.push(bug);
    } else {
      missed.push(bug);
    }
  }

  const falseAlarms = findings.filter((_, idx) => !matchedFindingIndexes.has(idx));

  return {
    fixtureId: fixture.id,
    fixtureName: fixture.name,
    caught,
    missed,
    falseAlarms,
    model: meta.model,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    latencyMs: meta.latencyMs,
  };
}

export function summarizeEvalResults(results: readonly FixtureEvalResult[]): EvalSummary {
  const bugsCaught = results.reduce((sum, r) => sum + r.caught.length, 0);
  const bugsMissed = results.reduce((sum, r) => sum + r.missed.length, 0);
  const falseAlarms = results.reduce((sum, r) => sum + r.falseAlarms.length, 0);
  const totalExpected = bugsCaught + bugsMissed;
  const totalReported = bugsCaught + falseAlarms;

  return {
    totalFixtures: results.length,
    totalExpected,
    bugsCaught,
    bugsMissed,
    falseAlarms,
    recall: totalExpected === 0 ? 1 : bugsCaught / totalExpected,
    precision: totalReported === 0 ? 1 : bugsCaught / totalReported,
    results: [...results],
  };
}
