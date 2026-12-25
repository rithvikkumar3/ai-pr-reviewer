import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import type { Logger } from 'pino';
import type { PrFileInput } from '../services/diff.js';
import type {
  GitHubInlineComment,
  GitHubProvider,
  GitHubPullRequest,
  GitHubPullRequestReview,
} from './interfaces.js';

export class GitHubApiError extends Error {
  readonly retryable: boolean;
  readonly statusCode: number | undefined;

  constructor(message: string, retryable: boolean, statusCode?: number) {
    super(message);
    this.name = 'GitHubApiError';
    this.retryable = retryable;
    this.statusCode = statusCode;
  }
}

function classifyGitHubError(err: unknown, action: string): GitHubApiError {
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    const status = typeof rec.status === 'number' ? rec.status : undefined;
    const msg = err instanceof Error ? err.message : `GitHub ${action} failed`;

    if (status === undefined) {
      return new GitHubApiError(`GitHub network error during ${action}: ${msg}`, true);
    }

    if (status === 429 || status >= 500) {
      return new GitHubApiError(`GitHub HTTP ${status} during ${action}: ${msg}`, true, status);
    }

    // Check secondary/primary rate limit signaled via 403 + headers
    if (status === 403 && typeof rec.response === 'object' && rec.response !== null) {
      const headers = (rec.response as { headers?: Record<string, unknown> }).headers;
      if (headers && (headers['retry-after'] || headers['x-ratelimit-remaining'] === '0')) {
        return new GitHubApiError(
          `GitHub rate limited (403) during ${action}: ${msg}`,
          true,
          status,
        );
      }
    }

    return new GitHubApiError(`GitHub HTTP ${status} during ${action}: ${msg}`, false, status);
  }

  return new GitHubApiError(`GitHub ${action} failed`, true);
}

export class OctokitGitHubProvider implements GitHubProvider {
  private readonly appId: string;
  private readonly privateKey: string;
  private readonly logger: Logger;
  private readonly clients = new Map<number, Octokit>();

  constructor(deps: { appId: string; privateKey: string; logger: Logger }) {
    this.appId = deps.appId;
    this.privateKey = deps.privateKey;
    this.logger = deps.logger.child({ component: 'github-provider' });
  }

  private getClient(installationId: number): Octokit {
    const existing = this.clients.get(installationId);
    if (existing) {
      return existing;
    }

    const client = new Octokit({
      authStrategy: createAppAuth,
      auth: {
        appId: this.appId,
        privateKey: this.privateKey,
        installationId,
      },
      request: {
        timeout: 15_000,
      },
    });

    this.clients.set(installationId, client);
    return client;
  }

  async getPullRequest(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<GitHubPullRequest> {
    const client = this.getClient(params.installationId);
    try {
      const { data } = await client.rest.pulls.get({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pullNumber,
      });

      return {
        number: data.number,
        title: data.title,
        body: data.body ?? '',
        htmlUrl: data.html_url,
        state: data.state,
        headSha: data.head.sha,
      };
    } catch (err) {
      throw classifyGitHubError(err, 'getPullRequest');
    }
  }

  async listPullRequestFiles(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<PrFileInput[]> {
    const client = this.getClient(params.installationId);
    try {
      const files = await client.paginate(client.rest.pulls.listFiles, {
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pullNumber,
        per_page: 100,
      });

      return files.map((f) => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
        patch: f.patch,
      }));
    } catch (err) {
      throw classifyGitHubError(err, 'listPullRequestFiles');
    }
  }

  async listPullRequestReviews(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<GitHubPullRequestReview[]> {
    const client = this.getClient(params.installationId);
    try {
      const reviews = await client.paginate(client.rest.pulls.listReviews, {
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pullNumber,
        per_page: 100,
      });

      return reviews.map((r) => ({
        id: BigInt(r.id),
        body: r.body ?? '',
        userLogin: r.user?.login ?? null,
        userType: r.user?.type ?? null,
      }));
    } catch (err) {
      throw classifyGitHubError(err, 'listPullRequestReviews');
    }
  }

  async createPullRequestReview(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
    commitId: string;
    body: string;
    comments: GitHubInlineComment[];
  }): Promise<{ id: bigint }> {
    const client = this.getClient(params.installationId);
    try {
      const { data } = await client.rest.pulls.createReview({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pullNumber,
        commit_id: params.commitId,
        body: params.body,
        event: 'COMMENT',
        comments: params.comments.map((c) => ({
          path: c.path,
          line: c.line,
          side: c.side,
          body: c.body,
        })),
      });

      this.logger.info(
        {
          repo: `${params.owner}/${params.repo}`,
          prNumber: params.pullNumber,
          githubReviewId: data.id,
          inlineComments: params.comments.length,
        },
        'Posted PR review to GitHub',
      );

      return { id: BigInt(data.id) };
    } catch (err) {
      throw classifyGitHubError(err, 'createPullRequestReview');
    }
  }
}
