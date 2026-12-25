import path from 'node:path';

export interface PrFileInput {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string | undefined;
}

export type SkippedFileReason = 'lockfile' | 'generated' | 'binary' | 'budget_exceeded';

export interface SkippedFile {
  path: string;
  reason: SkippedFileReason;
}

export interface FileDiffLineMap {
  rightLines: Set<number>;
  leftLines: Set<number>;
}

export interface DiffChunk {
  index: number;
  files: string[];
  diffText: string;
  charCount: number;
  estimatedTokens: number;
}

export interface PreparedDiff {
  chunks: DiffChunk[];
  lineMaps: Map<string, FileDiffLineMap>;
  skippedFiles: SkippedFile[];
  includedFiles: string[];
}

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'gemfile.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'go.sum',
  'flake.lock',
  'packages.lock.json',
]);

const GENERATED_DIR_PREFIXES = [
  'dist/',
  'build/',
  'coverage/',
  'vendor/',
  '.next/',
  'out/',
  'src/generated/',
];

const GENERATED_FILE_PATTERNS = [
  /\.min\.(js|css|mjs|cjs)$/i,
  /\.map$/i,
  /\.pb\.go$/i,
  /_pb2\.py$/i,
  /\.generated\.(ts|tsx|js|jsx|cs|go|py)$/i,
  /\.g\.dart$/i,
  /\.snap$/i,
];

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 3.5);
}

export function classifySkippedFile(file: PrFileInput): SkippedFileReason | null {
  const normalized = file.filename.replace(/\\/g, '/').replace(/^\.\//, '');
  const baseName = path.posix.basename(normalized).toLowerCase();

  if (LOCKFILE_BASENAMES.has(baseName)) {
    return 'lockfile';
  }

  const lowerPath = normalized.toLowerCase();
  if (
    GENERATED_DIR_PREFIXES.some(
      (prefix) => lowerPath.startsWith(prefix) || lowerPath.includes(`/${prefix}`),
    ) ||
    GENERATED_FILE_PATTERNS.some((pattern) => pattern.test(lowerPath))
  ) {
    return 'generated';
  }

  if (!file.patch) {
    // GitHub omits `patch` for binary files (or pure renames / oversized blobs).
    if (file.status === 'renamed' && file.changes === 0) {
      return null;
    }
    return 'binary';
  }

  return null;
}

/**
 * Parses a GitHub file patch into valid RIGHT (new file) and LEFT (old file) line numbers,
 * and annotates each diff line with its line number so the LLM can cite exact lines accurately.
 */
export function parsePatchLineMap(patch: string): FileDiffLineMap {
  const rightLines = new Set<number>();
  const leftLines = new Set<number>();

  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of patch.split('\n')) {
    const match = HUNK_HEADER_REGEX.exec(line);
    if (match) {
      oldLine = Number.parseInt(match[1] ?? '0', 10);
      newLine = Number.parseInt(match[3] ?? '0', 10);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith('+')) {
      rightLines.add(newLine);
      newLine += 1;
    } else if (line.startsWith('-')) {
      leftLines.add(oldLine);
      oldLine += 1;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" marker does not advance line numbers
      continue;
    } else {
      // Context line exists on both sides; GitHub inline reviews allow commenting on RIGHT for context lines.
      rightLines.add(newLine);
      leftLines.add(oldLine);
      oldLine += 1;
      newLine += 1;
    }
  }

  return { rightLines, leftLines };
}

export function isLineInDiff(
  lineMaps: ReadonlyMap<string, FileDiffLineMap>,
  file: string,
  line: number | null,
  side: 'RIGHT' | 'LEFT',
): boolean {
  if (line === null || line < 1) {
    return false;
  }
  const map = lineMaps.get(file);
  if (!map) {
    return false;
  }
  return side === 'RIGHT' ? map.rightLines.has(line) : map.leftLines.has(line);
}

interface NumberedHunk {
  header: string;
  bodyLines: string[];
}

function formatPatchWithLineNumbers(filename: string, patch: string): NumberedHunk[] {
  const hunks: NumberedHunk[] = [];
  let currentHunk: NumberedHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of patch.split('\n')) {
    const match = HUNK_HEADER_REGEX.exec(line);
    if (match) {
      oldLine = Number.parseInt(match[1] ?? '0', 10);
      newLine = Number.parseInt(match[3] ?? '0', 10);
      currentHunk = { header: line, bodyLines: [] };
      hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith('+')) {
      currentHunk.bodyLines.push(`+ [R:${newLine}] ${line.slice(1)}`);
      newLine += 1;
    } else if (line.startsWith('-')) {
      currentHunk.bodyLines.push(`- [L:${oldLine}] ${line.slice(1)}`);
      oldLine += 1;
    } else if (line.startsWith('\\')) {
      currentHunk.bodyLines.push(line);
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      currentHunk.bodyLines.push(`  [R:${newLine}] ${text}`);
      oldLine += 1;
      newLine += 1;
    }
  }

  if (hunks.length === 0) {
    return [{ header: `@@ ${filename} @@`, bodyLines: [patch] }];
  }

  return hunks;
}

function splitFileIntoSegments(params: {
  filename: string;
  patch: string;
  maxSegmentChars: number;
  maxSegmentTokens: number;
}): string[] {
  const fileHeader = `=== File: ${params.filename} ===\n`;
  const hunks = formatPatchWithLineNumbers(params.filename, params.patch);
  const fullText =
    fileHeader + hunks.map((h) => `${h.header}\n${h.bodyLines.join('\n')}`).join('\n');

  if (
    fullText.length <= params.maxSegmentChars &&
    estimateTokens(fullText) <= params.maxSegmentTokens
  ) {
    return [fullText];
  }

  // Split a large single file across hunk boundaries, and if a single hunk is oversized, across lines.
  const segments: string[] = [];
  let current = fileHeader;

  const flushCurrent = () => {
    if (current.length > fileHeader.length) {
      segments.push(current.trimEnd());
      current = `${fileHeader}(continued)\n`;
    }
  };

  for (const hunk of hunks) {
    const hunkBlock = `${hunk.header}\n${hunk.bodyLines.join('\n')}\n`;
    const candidate = current + hunkBlock;

    if (
      candidate.length <= params.maxSegmentChars &&
      estimateTokens(candidate) <= params.maxSegmentTokens
    ) {
      current = candidate;
      continue;
    }

    flushCurrent();

    const singleHunkWithHeader = current + hunkBlock;
    if (
      singleHunkWithHeader.length <= params.maxSegmentChars &&
      estimateTokens(singleHunkWithHeader) <= params.maxSegmentTokens
    ) {
      current = singleHunkWithHeader;
      continue;
    }

    // Single hunk itself exceeds chunk budget: split line-by-line preserving hunk header.
    let lineBuffer = `${current}${hunk.header}\n`;
    for (const bodyLine of hunk.bodyLines) {
      const clippedLine =
        bodyLine.length > params.maxSegmentChars - 200
          ? `${bodyLine.slice(0, params.maxSegmentChars - 220)} ...[truncated]`
          : bodyLine;
      const next = `${lineBuffer}${clippedLine}\n`;

      if (next.length > params.maxSegmentChars || estimateTokens(next) > params.maxSegmentTokens) {
        if (lineBuffer.length > current.length + hunk.header.length + 1) {
          segments.push(lineBuffer.trimEnd());
        }
        lineBuffer = `${fileHeader}(continued)\n${hunk.header}\n${clippedLine}\n`;
      } else {
        lineBuffer = next;
      }
    }
    if (lineBuffer.length > fileHeader.length) {
      segments.push(lineBuffer.trimEnd());
      current = `${fileHeader}(continued)\n`;
    }
  }

  flushCurrent();
  return segments;
}

export function prepareDiffForReview(params: {
  files: readonly PrFileInput[];
  maxDiffChars: number;
  maxDiffTokens: number;
  maxFilesPerPr: number;
  chunkMaxChars?: number;
  chunkMaxTokens?: number;
}): PreparedDiff {
  const chunkMaxChars = Math.min(params.maxDiffChars, params.chunkMaxChars ?? 20_000);
  const chunkMaxTokens = Math.min(params.maxDiffTokens, params.chunkMaxTokens ?? 5_000);

  const skippedFiles: SkippedFile[] = [];
  const lineMaps = new Map<string, FileDiffLineMap>();
  const includedFiles: string[] = [];
  const chunks: DiffChunk[] = [];

  let totalChars = 0;
  let totalTokens = 0;
  let activeChunkFiles: string[] = [];
  let activeChunkParts: string[] = [];
  let activeChunkChars = 0;
  let activeChunkTokens = 0;

  const flushChunk = () => {
    if (activeChunkParts.length === 0) {
      return;
    }
    const diffText = activeChunkParts.join('\n\n');
    chunks.push({
      index: chunks.length,
      files: activeChunkFiles,
      diffText,
      charCount: diffText.length,
      estimatedTokens: estimateTokens(diffText),
    });
    activeChunkFiles = [];
    activeChunkParts = [];
    activeChunkChars = 0;
    activeChunkTokens = 0;
  };

  let budgetExhausted = false;

  for (const file of params.files) {
    const skipReason = classifySkippedFile(file);
    if (skipReason) {
      skippedFiles.push({ path: file.filename, reason: skipReason });
      continue;
    }

    if (!file.patch) {
      continue;
    }

    if (budgetExhausted || includedFiles.length >= params.maxFilesPerPr) {
      skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
      continue;
    }

    const segments = splitFileIntoSegments({
      filename: file.filename,
      patch: file.patch,
      maxSegmentChars: chunkMaxChars,
      maxSegmentTokens: chunkMaxTokens,
    });

    const fileChars = segments.reduce((sum, s) => sum + s.length, 0);
    const fileTokens = segments.reduce((sum, s) => sum + estimateTokens(s), 0);

    // If adding the first segment would exceed the total PR budget, stop and record remaining as budget_exceeded.
    if (
      includedFiles.length > 0 &&
      (totalChars + fileChars > params.maxDiffChars ||
        totalTokens + fileTokens > params.maxDiffTokens)
    ) {
      budgetExhausted = true;
      skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
      continue;
    }

    // Even if a single file is larger than total PR budget and it's the very first file, take only segments that fit.
    const acceptedSegments: string[] = [];
    for (const seg of segments) {
      const segChars = seg.length;
      const segTokens = estimateTokens(seg);
      if (
        totalChars + segChars > params.maxDiffChars ||
        totalTokens + segTokens > params.maxDiffTokens
      ) {
        budgetExhausted = true;
        break;
      }
      acceptedSegments.push(seg);
      totalChars += segChars;
      totalTokens += segTokens;
    }

    if (acceptedSegments.length === 0) {
      skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
      continue;
    }

    includedFiles.push(file.filename);
    lineMaps.set(file.filename, parsePatchLineMap(file.patch));

    for (const seg of acceptedSegments) {
      const segChars = seg.length;
      const segTokens = estimateTokens(seg);
      const sepChars = activeChunkParts.length > 0 ? 2 : 0;

      if (
        activeChunkParts.length > 0 &&
        (activeChunkChars + sepChars + segChars > chunkMaxChars ||
          activeChunkTokens + segTokens > chunkMaxTokens)
      ) {
        flushChunk();
      }

      if (!activeChunkFiles.includes(file.filename)) {
        activeChunkFiles.push(file.filename);
      }
      activeChunkParts.push(seg);
      activeChunkChars += (activeChunkParts.length > 1 ? 2 : 0) + segChars;
      activeChunkTokens += segTokens;
    }
  }

  flushChunk();

  return {
    chunks,
    lineMaps,
    skippedFiles,
    includedFiles,
  };
}
