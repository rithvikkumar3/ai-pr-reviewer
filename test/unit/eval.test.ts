import { describe, expect, it } from 'vitest';
import { type EvalFixture, scoreFixtureFindings, summarizeEvalResults } from '../../eval/scorer.js';

describe('eval scorer', () => {
  const fixture: EvalFixture = {
    id: 'fx-1',
    name: 'Sample fixture',
    repoFullName: 'acme/app',
    prNumber: 1,
    prTitle: 'Test PR',
    prBody: '',
    files: [],
    expectedBugs: [
      {
        id: 'bug-1',
        file: 'src/a.ts',
        lineRange: [10, 14],
        keywords: ['sql injection', 'interpolat'],
        description: 'SQL injection',
      },
      {
        id: 'bug-2',
        file: 'src/b.ts',
        lineRange: [20, 22],
        keywords: ['null', 'dereference'],
        description: 'Null dereference',
      },
    ],
  };

  it('reports caught bugs, missed bugs, false alarms, precision, and recall', () => {
    const result = scoreFixtureFindings(
      fixture,
      [
        {
          file: 'src/a.ts',
          line: 12,
          side: 'RIGHT',
          severity: 'CRITICAL',
          category: 'security',
          explanation: 'User input is interpolated directly, causing SQL injection.',
          suggestion: 'Use parameterized queries.',
        },
        {
          file: 'src/a.ts',
          line: 40,
          side: 'RIGHT',
          severity: 'LOW',
          category: 'style',
          explanation: 'Consider renaming variable.',
          suggestion: null,
        },
      ],
      { model: 'gemini-3.5-flash-lite', inputTokens: 100, outputTokens: 50, latencyMs: 120 },
    );

    expect(result.caught.map((b) => b.id)).toEqual(['bug-1']);
    expect(result.missed.map((b) => b.id)).toEqual(['bug-2']);
    expect(result.falseAlarms).toHaveLength(1);

    const summary = summarizeEvalResults([result]);
    expect(summary.totalExpected).toBe(2);
    expect(summary.bugsCaught).toBe(1);
    expect(summary.bugsMissed).toBe(1);
    expect(summary.falseAlarms).toBe(1);
    expect(summary.recall).toBe(0.5);
    expect(summary.precision).toBe(0.5);
  });
});
