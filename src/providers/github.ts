import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import type { Logger } from 'pino';
import type { PrFileInput } from '../services/diff.js';
import type {
  GitHubAuthProvider,
  GitHubAuthenticatedUser,
  GitHubInlineComment,
  GitHubOAuthToken,
  GitHubProvider,
  GitHubPullRequest,
  GitHubPullRequestReview,
  GitHubUserInstallation,
  GitHubUserRepository,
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

export class GitHubAuthRevokedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubAuthRevokedError';
  }
}

export class OctokitGitHubAuthProvider implements GitHubAuthProvider {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly logger: Logger;

  constructor(deps: { clientId: string; clientSecret: string; logger: Logger }) {
    this.clientId = deps.clientId;
    this.clientSecret = deps.clientSecret;
    this.logger = deps.logger.child({ component: 'github-auth-provider' });
  }

  async exchangeOAuthCode(params: {
    code: string;
    redirectUri: string;
  }): Promise<GitHubOAuthToken> {
    const response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code: params.code,
        redirect_uri: params.redirectUri,
      }),
    });

    if (!response.ok) {
      throw new GitHubApiError(
        `GitHub OAuth token exchange failed with HTTP ${response.status}`,
        response.status >= 500,
        response.status,
      );
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!data.access_token) {
      throw new GitHubApiError(
        `GitHub OAuth error: ${data.error_description ?? data.error ?? 'missing access_token'}`,
        false,
        400,
      );
    }

    const tokenExpiresAt =
      typeof data.expires_in === 'number' && data.expires_in > 0
        ? new Date(Date.now() + data.expires_in * 1_000)
        : null;

    return {
      accessToken: data.access_token,
      tokenExpiresAt,
    };
  }

  private createUserClient(userAccessToken: string): Octokit {
    return new Octokit({
      auth: userAccessToken,
      request: { timeout: 15_000 },
    });
  }

  async getAuthenticatedUser(userAccessToken: string): Promise<GitHubAuthenticatedUser> {
    const client = this.createUserClient(userAccessToken);
    try {
      const { data } = await client.rest.users.getAuthenticated();
      return {
        id: BigInt(data.id),
        login: data.login,
        avatarUrl: data.avatar_url ?? null,
      };
    } catch (err) {
      const classified = classifyGitHubError(err, 'getAuthenticatedUser');
      if (classified.statusCode === 401) {
        throw new GitHubAuthRevokedError('GitHub user access token is invalid or expired');
      }
      throw classified;
    }
  }

  async listUserInstallations(userAccessToken: string): Promise<GitHubUserInstallation[]> {
    const client = this.createUserClient(userAccessToken);
    try {
      const installations = await client.paginate(
        client.rest.apps.listInstallationsForAuthenticatedUser,
        { per_page: 100 },
      );

      return installations.map((inst) => {
        const account = inst.account as { login?: string; name?: string; type?: string } | null;
        return {
          id: BigInt(inst.id),
          accountLogin: account?.login ?? account?.name ?? `installation-${inst.id}`,
          accountType: account?.type ?? 'User',
          role: inst.target_type ?? 'member',
        };
      });
    } catch (err) {
      const classified = classifyGitHubError(err, 'listUserInstallations');
      if (classified.statusCode === 401) {
        throw new GitHubAuthRevokedError('GitHub user access token is invalid or expired');
      }
      this.logger.warn({ err: classified.message }, 'Failed listing user installations');
      throw classified;
    }
  }

  async listUserInstallationRepositories(
    userAccessToken: string,
    githubInstallationId: bigint,
  ): Promise<GitHubUserRepository[]> {
    const client = this.createUserClient(userAccessToken);
    try {
      const repos = await client.paginate(
        client.rest.apps.listInstallationReposForAuthenticatedUser,
        {
          installation_id: Number(githubInstallationId),
          per_page: 100,
        },
      );

      return repos.map((r) => ({
        id: BigInt(r.id),
        fullName: r.full_name,
        defaultBranch: r.default_branch ?? 'main',
      }));
    } catch (err) {
      const classified = classifyGitHubError(err, 'listUserInstallationRepositories');
      if (classified.statusCode === 401) {
        throw new GitHubAuthRevokedError('GitHub user access token is invalid or expired');
      }
      throw classified;
    }
  }
}
