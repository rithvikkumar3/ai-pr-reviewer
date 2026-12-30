import { describe, expect, it } from 'vitest';
import {
  classifySkippedFile,
  estimateTokens,
  isLineInDiff,
  parsePatchLineMap,
  prepareDiffForReview,
} from '../../src/services/diff.js';

describe('diff filtering, line mapping, and chunking', () => {
  it('classifies lockfiles, generated artifacts, and binary files as skipped', () => {
    expect(
      classifySkippedFile({
        filename: 'package-lock.json',
        status: 'modified',
        additions: 100,
        deletions: 50,
        changes: 150,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
      }),
    ).toBe('lockfile');

    expect(
      classifySkippedFile({
        filename: 'apps/web/pnpm-lock.yaml',
        status: 'modified',
        additions: 10,
        deletions: 10,
        changes: 20,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
      }),
    ).toBe('lockfile');

    expect(
      classifySkippedFile({
        filename: 'dist/bundle.min.js',
        status: 'modified',
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
      }),
    ).toBe('generated');

    expect(
      classifySkippedFile({
        filename: 'assets/logo.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        changes: 0,
        patch: undefined,
      }),
    ).toBe('binary');

    expect(
      classifySkippedFile({
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        changes: 3,
        patch: '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;',
      }),
    ).toBeNull();
  });

  it('maps RIGHT and LEFT diff line numbers accurately and rejects non-diff lines', () => {
    const patch = [
      '@@ -10,4 +10,5 @@ export function demo() {',
      ' const keep = true;',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '+const extra = 3;',
      ' return keep;',
      '\\ No newline at end of file',
    ].join('\n');

    const map = parsePatchLineMap(patch);
    const maps = new Map([['src/demo.ts', map]]);

    // Context line 10, added lines 11 & 12, context line 13 on RIGHT
    expect(isLineInDiff(maps, 'src/demo.ts', 10, 'RIGHT')).toBe(true);
    expect(isLineInDiff(maps, 'src/demo.ts', 11, 'RIGHT')).toBe(true);
    expect(isLineInDiff(maps, 'src/demo.ts', 12, 'RIGHT')).toBe(true);
    expect(isLineInDiff(maps, 'src/demo.ts', 13, 'RIGHT')).toBe(true);
    expect(isLineInDiff(maps, 'src/demo.ts', 14, 'RIGHT')).toBe(false);
    expect(isLineInDiff(maps, 'src/demo.ts', 9, 'RIGHT')).toBe(false);
    expect(isLineInDiff(maps, 'src/demo.ts', null, 'RIGHT')).toBe(false);

    // Deleted line 11 and context line 12 on LEFT; line 13 is outside LEFT hunk
    expect(isLineInDiff(maps, 'src/demo.ts', 11, 'LEFT')).toBe(true);
    expect(isLineInDiff(maps, 'src/demo.ts', 12, 'LEFT')).toBe(true);
    expect(isLineInDiff(maps, 'src/demo.ts', 13, 'LEFT')).toBe(false);
  });

  it('splits large individual files across hunks and oversized hunks within char and token limits', () => {
    const longLineA = 'const alpha = "' + 'a'.repeat(120) + '";';
    const longLineB = 'const beta  = "' + 'b'.repeat(120) + '";';
    const patch = [
      '@@ -1,2 +1,3 @@',
      `+${longLineA}`,
      `+${longLineA}`,
      '@@ -50,2 +51,3 @@',
      `+${longLineB}`,
      `+${longLineB}`,
      `+${longLineB}`,
    ].join('\n');

    const prepared = prepareDiffForReview({
      files: [
        {
          filename: 'src/large.ts',
          status: 'modified',
          additions: 5,
          deletions: 0,
          changes: 5,
          patch,
        },
      ],
      maxDiffChars: 5_000,
      maxDiffTokens: 2_000,
      maxFilesPerPr: 10,
      chunkMaxChars: 400,
      chunkMaxTokens: 120,
    });

    expect(prepared.includedFiles).toEqual(['src/large.ts']);
    expect(prepared.chunks.length).toBeGreaterThan(1);
    for (const chunk of prepared.chunks) {
      expect(chunk.charCount).toBeLessThanOrEqual(400);
      expect(chunk.estimatedTokens).toBeLessThanOrEqual(120);
      expect(chunk.files).toEqual(['src/large.ts']);
    }
    expect(estimateTokens('')).toBe(0);
  });

  it('enforces maxFilesPerPr and records remaining files as budget_exceeded', () => {
    const files = ['a.ts', 'b.ts', 'c.ts'].map((name) => ({
      filename: name,
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: '@@ -1,1 +1,2 @@\n const x = 1;\n+const y = 2;',
    }));

    const prepared = prepareDiffForReview({
      files,
      maxDiffChars: 10_000,
      maxDiffTokens: 3_000,
      maxFilesPerPr: 2,
    });

    expect(prepared.includedFiles).toEqual(['a.ts', 'b.ts']);
    expect(prepared.skippedFiles).toEqual([{ path: 'c.ts', reason: 'budget_exceeded' }]);
  });
});
