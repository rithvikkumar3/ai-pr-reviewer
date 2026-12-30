import type { LlmReviewOutput } from '../prompts/review-v1.js';
import type { PrFileInput } from '../services/diff.js';

export interface ReviewRequestedMessage {
  reviewId: string;
  outboxEventId: string;
}

export interface DlqMessage {
  reviewId: string;
  reason: string;
  failedAt: string;
}

export type MessageHandler<T> = (payload: T) => Promise<void>;

export interface QueueProvider {
  connect(): Promise<void>;
  publishReviewRequested(payload: ReviewRequestedMessage): Promise<void>;
  publishDlq(payload: DlqMessage): Promise<void>;
  consumeReviewRequested(
    handler: MessageHandler<ReviewRequestedMessage>,
    options?: { prefetch?: number },
  ): Promise<void>;
  stopConsuming(): Promise<void>;
  isHealthy(): Promise<boolean>;
  close(): Promise<void>;
}

export interface LlmReviewRequest {
  systemPrompt: string;
  userPrompt: string;
}

export interface LlmReviewResponse {
  output: LlmReviewOutput;
  model: string;
  providerRole: 'primary' | 'fallback';
  inputTokens: number;
  outputTokens: number;
}

export interface LLMProvider {
  reviewDiff(request: LlmReviewRequest): Promise<LlmReviewResponse>;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  body: string;
  htmlUrl: string;
  state: string;
  headSha: string;
}

export interface GitHubPullRequestReview {
  id: bigint;
  body: string;
  userLogin: string | null;
  userType: string | null;
}

export interface GitHubInlineComment {
  path: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  body: string;
}

export interface GitHubProvider {
  getPullRequest(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<GitHubPullRequest>;
  listPullRequestFiles(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<PrFileInput[]>;
  listPullRequestReviews(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<GitHubPullRequestReview[]>;
  createPullRequestReview(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
    commitId: string;
    body: string;
    comments: GitHubInlineComment[];
  }): Promise<{ id: bigint }>;
}

export interface GitHubOAuthToken {
  accessToken: string;
  tokenExpiresAt: Date | null;
}

export interface GitHubAuthenticatedUser {
  id: bigint;
  login: string;
  avatarUrl: string | null;
}

export interface GitHubUserInstallation {
  id: bigint;
  accountLogin: string;
  accountType: string;
  role: string;
}

export interface GitHubUserRepository {
  id: bigint;
  fullName: string;
  defaultBranch: string;
}

export interface GitHubAuthProvider {
  exchangeOAuthCode(params: { code: string; redirectUri: string }): Promise<GitHubOAuthToken>;
  getAuthenticatedUser(userAccessToken: string): Promise<GitHubAuthenticatedUser>;
  listUserInstallations(userAccessToken: string): Promise<GitHubUserInstallation[]>;
  listUserInstallationRepositories(
    userAccessToken: string,
    githubInstallationId: bigint,
  ): Promise<GitHubUserRepository[]>;
}
