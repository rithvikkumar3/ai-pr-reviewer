import type { DbClient } from '../db/client.js';
import {
  type ClaimedReview,
  type PersistFindingInput,
  completeReviewAtomically,
  getReviewExecutionContext,
  markReviewSuperseded,
  saveGitHubReviewId,
} from '../db/repositories/reviewRepository.js';
import {
  REVIEW_PROMPT_VERSION,
  REVIEW_SYSTEM_PROMPT,
  buildReviewUserPrompt,
  type LlmFinding,
} from '../prompts/review-v1.js';
import { GitHubApiError } from '../providers/github.js';
import type { GitHubInlineComment, GitHubProvider, LLMProvider } from '../providers/interfaces.js';
import { LlmProviderError } from '../providers/llm.js';
import type {
  ReviewAttemptResult,
  ReviewProcessor,
  ReviewProcessorContext,
} from '../worker/consumer.js';
import { type SkippedFile, isLineInDiff, prepareDiffForReview } from './diff.js';

export function buildReviewMarker(reviewId: string, headSha: string): string {
  return `<!-- ai-pr-reviewer:id=${reviewId}:sha=${headSha} -->`;
}

function formatInlineCommentBody(finding: LlmFinding): string {
  const lines = [`**[${finding.severity}] (${finding.category})**`, '', finding.explanation];
  if (finding.suggestion) {
    lines.push('', `**Suggestion:** ${finding.suggestion}`);
  }
  return lines.join('\n');
}

function formatSummaryReviewBody(params: {
  summary: string;
  generalFindings: readonly LlmFinding[];
  skippedFiles: readonly SkippedFile[];
  modelLabel: string;
  promptVersion: string;
  marker: string;
}): string {
  const sections: string[] = ['## AI Pull Request Review', '', params.summary];

  if (params.generalFindings.length > 0) {
    sections.push('', '### Additional Findings (not mapped to diff lines)');
    for (const f of params.generalFindings) {
      const location = f.line ? `${f.file}:${f.line}` : f.file;
      const suggestion = f.suggestion ? ` — *Suggestion:* ${f.suggestion}` : '';
      sections.push(
        `- **[${f.severity}]** \`${location}\` (${f.category}): ${f.explanation}${suggestion}`,
      );
    }
  }

  if (params.skippedFiles.length > 0) {
    sections.push('', '### Skipped Files');
    for (const s of params.skippedFiles.slice(0, 30)) {
      sections.push(`- \`${s.path}\` (${s.reason})`);
    }
    if (params.skippedFiles.length > 30) {
      sections.push(`- ...and ${params.skippedFiles.length - 30} more`);
    }
  }

  sections.push(
    '',
    `<sub>Model: \`${params.modelLabel}\` · Prompt: \`${params.promptVersion}\`</sub>`,
    params.marker,
  );

  return sections.join('\n');
}

export class ReviewService implements ReviewProcessor {
  private readonly prisma: DbClient;
  private readonly github: GitHubProvider;
  private readonly llm: LLMProvider;
  private readonly maxDiffChars: number;
  private readonly maxDiffTokens: number;
  private readonly maxFilesPerPr: number;

  constructor(deps: {
    prisma: DbClient;
    github: GitHubProvider;
    llm: LLMProvider;
    maxDiffChars: number;
    maxDiffTokens: number;
    maxFilesPerPr: number;
  }) {
    this.prisma = deps.prisma;
    this.github = deps.github;
    this.llm = deps.llm;
    this.maxDiffChars = deps.maxDiffChars;
    this.maxDiffTokens = deps.maxDiffTokens;
    this.maxFilesPerPr = deps.maxFilesPerPr;
  }

  async process(review: ClaimedReview, ctx: ReviewProcessorContext): Promise<ReviewAttemptResult> {
    const startedAt = Date.now();

    try {
      const context = await getReviewExecutionContext(this.prisma, review.id);
      if (!context) {
        return { outcome: 'terminal_failure', error: 'Review record not found' };
      }

      const repoInfo = context.repository;
      if (
        repoInfo.removedAt !== null ||
        repoInfo.installation.deletedAt !== null ||
        repoInfo.installation.suspendedAt !== null
      ) {
        return {
          outcome: 'terminal_failure',
          error: 'Repository or GitHub installation is inactive',
        };
      }

      const slashIdx = repoInfo.fullName.indexOf('/');
      if (slashIdx <= 0) {
        return {
          outcome: 'terminal_failure',
          error: `Invalid repo fullName: ${repoInfo.fullName}`,
        };
      }
      const owner = repoInfo.fullName.slice(0, slashIdx);
      const repo = repoInfo.fullName.slice(slashIdx + 1);
      const installationId = Number(repoInfo.installation.githubInstallationId);

      // Head SHA Check #1
      const initialPr = await this.github.getPullRequest({
        installationId,
        owner,
        repo,
        pullNumber: review.prNumber,
      });

      if (initialPr.state !== 'open' || initialPr.headSha !== review.headSha) {
        await markReviewSuperseded(this.prisma, {
          reviewId: review.id,
          workerId: ctx.workerId,
          leaseVersion: ctx.leaseVersion,
        });
        ctx.logger.info(
          { expectedSha: review.headSha, actualSha: initialPr.headSha, state: initialPr.state },
          'PR state or head SHA changed before review; marked SUPERSEDED',
        );
        return { outcome: 'superseded' };
      }

      const files = await this.github.listPullRequestFiles({
        installationId,
        owner,
        repo,
        pullNumber: review.prNumber,
      });

      const prepared = prepareDiffForReview({
        files,
        maxDiffChars: this.maxDiffChars,
        maxDiffTokens: this.maxDiffTokens,
        maxFilesPerPr: this.maxFilesPerPr,
      });

      const chunkSummaries: string[] = [];
      const collectedFindings: LlmFinding[] = [];
      const modelsUsed = new Set<string>();
      let totalInputTokens = 0;
      let totalOutputTokens = 0;

      if (prepared.chunks.length === 0) {
        chunkSummaries.push(
          'No reviewable source code changes were found (all changed files were skipped or empty).',
        );
      } else {
        for (const chunk of prepared.chunks) {
          const stillOwned = await ctx.ensureOwnership();
          if (!stillOwned) {
            ctx.logger.warn('Lost worker lease ownership during LLM chunk loop');
            return { outcome: 'superseded' };
          }

          const llmRes = await this.llm.reviewDiff({
            systemPrompt: REVIEW_SYSTEM_PROMPT,
            userPrompt: buildReviewUserPrompt({
              repoFullName: repoInfo.fullName,
              prNumber: review.prNumber,
              prTitle: initialPr.title,
              prBody: initialPr.body,
              chunkIndex: chunk.index,
              totalChunks: prepared.chunks.length,
              diffText: chunk.diffText,
            }),
          });

          modelsUsed.add(llmRes.model);
          totalInputTokens += llmRes.inputTokens;
          totalOutputTokens += llmRes.outputTokens;
          chunkSummaries.push(llmRes.output.summary);
          collectedFindings.push(...llmRes.output.findings);
        }
      }

      const inlineComments: GitHubInlineComment[] = [];
      const generalFindings: LlmFinding[] = [];
      const persistedFindings: PersistFindingInput[] = [];
      const seenKeys = new Set<string>();

      for (const f of collectedFindings) {
        const dedupeKey = `${f.file}:${f.line ?? 'file'}:${f.side}:${f.explanation}`;
        if (seenKeys.has(dedupeKey)) {
          continue;
        }
        seenKeys.add(dedupeKey);

        const inDiff = isLineInDiff(prepared.lineMaps, f.file, f.line, f.side);
        persistedFindings.push({
          file: f.file,
          line: f.line,
          side: f.side,
          inDiff,
          severity: f.severity,
          category: f.category,
          explanation: f.explanation,
          suggestion: f.suggestion,
        });

        if (inDiff && f.line !== null) {
          inlineComments.push({
            path: f.file,
            line: f.line,
            side: f.side,
            body: formatInlineCommentBody(f),
          });
        } else {
          generalFindings.push(f);
        }
      }

      const combinedSummary =
        chunkSummaries.length === 1
          ? chunkSummaries[0]!
          : chunkSummaries.map((s, idx) => `**Part ${idx + 1}:** ${s}`).join('\n\n');
      const modelLabel = modelsUsed.size > 0 ? Array.from(modelsUsed).join(', ') : 'none';
      const marker = buildReviewMarker(review.id, review.headSha);

      const reviewBody = formatSummaryReviewBody({
        summary: combinedSummary,
        generalFindings,
        skippedFiles: prepared.skippedFiles,
        modelLabel,
        promptVersion: REVIEW_PROMPT_VERSION,
        marker,
      });

      // Clarification #1: Verify DB ownership AND PR head SHA immediately before posting to GitHub.
      const ownedBeforePost = await ctx.ensureOwnership();
      if (!ownedBeforePost) {
        ctx.logger.warn('Lost worker lease ownership immediately before GitHub post');
        return { outcome: 'superseded' };
      }

      const latestPr = await this.github.getPullRequest({
        installationId,
        owner,
        repo,
        pullNumber: review.prNumber,
      });

      if (latestPr.state !== 'open' || latestPr.headSha !== review.headSha) {
        await markReviewSuperseded(this.prisma, {
          reviewId: review.id,
          workerId: ctx.workerId,
          leaseVersion: ctx.leaseVersion,
        });
        ctx.logger.info(
          { expectedSha: review.headSha, actualSha: latestPr.headSha, state: latestPr.state },
          'PR state or head SHA changed before posting; marked SUPERSEDED without posting',
        );
        return { outcome: 'superseded' };
      }

      // Idempotent GitHub review creation:
      // Note: GitHub does not guarantee exactly-once review creation. Inspecting paginated reviews
      // for our deterministic marker prevents duplicate posting after a crash before persisting ID.
      let githubReviewId = context.githubReviewId;

      if (githubReviewId === null) {
        const existingReviews = await this.github.listPullRequestReviews({
          installationId,
          owner,
          repo,
          pullNumber: review.prNumber,
        });

        const matched = existingReviews.find(
          (r) => r.userType === 'Bot' && r.body.includes(marker),
        );

        if (matched) {
          githubReviewId = matched.id;
          ctx.logger.info(
            { githubReviewId: githubReviewId.toString() },
            'Found existing bot review via deterministic marker; skipping duplicate post',
          );
        } else {
          const created = await this.github.createPullRequestReview({
            installationId,
            owner,
            repo,
            pullNumber: review.prNumber,
            commitId: review.headSha,
            body: reviewBody,
            comments: inlineComments,
          });
          githubReviewId = created.id;
        }

        // Persist returned GitHub review ID immediately after posting/matching
        const savedId = await saveGitHubReviewId(this.prisma, {
          reviewId: review.id,
          workerId: ctx.workerId,
          leaseVersion: ctx.leaseVersion,
          githubReviewId,
        });
        if (!savedId) {
          ctx.logger.warn('Lost worker lease ownership after GitHub post before saving ID');
          return { outcome: 'superseded' };
        }
      }

      const latencyMs = Date.now() - startedAt;
      const completed = await completeReviewAtomically(this.prisma, {
        reviewId: review.id,
        workerId: ctx.workerId,
        leaseVersion: ctx.leaseVersion,
        model: modelLabel,
        promptVersion: REVIEW_PROMPT_VERSION,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        latencyMs,
        summary: combinedSummary,
        skippedFiles: prepared.skippedFiles.map((s) => ({ path: s.path, reason: s.reason })),
        githubReviewId,
        findings: persistedFindings,
      });

      if (!completed) {
        ctx.logger.warn('Lost worker lease ownership during atomic completion transaction');
        return { outcome: 'superseded' };
      }

      ctx.logger.info(
        {
          model: modelLabel,
          findings: persistedFindings.length,
          inlineComments: inlineComments.length,
          skippedFiles: prepared.skippedFiles.length,
          latencyMs,
        },
        'Review completed and posted to GitHub',
      );
      return { outcome: 'completed' };
    } catch (err) {
      if (err instanceof LlmProviderError || err instanceof GitHubApiError) {
        return err.retryable
          ? { outcome: 'retryable_failure', error: err.message }
          : { outcome: 'terminal_failure', error: err.message };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { outcome: 'retryable_failure', error: msg };
    }
  }
}
