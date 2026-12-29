export type ReviewStatus =
  'QUEUED' | 'PROCESSING' | 'RETRY_WAIT' | 'COMPLETED' | 'FAILED' | 'SUPERSEDED' | 'SKIPPED';

export interface AuthUser {
  id: string;
  githubUserId: string;
  login: string;
  avatarUrl: string | null;
}

export interface Repository {
  id: string;
  githubRepoId: string;
  fullName: string;
  defaultBranch: string;
  reviewsEnabled: boolean;
  installationId: string;
  accountLogin: string;
  updatedAt: string;
}

export interface ReviewSummary {
  id: string;
  repositoryId: string;
  repositoryFullName: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  status: ReviewStatus;
  model: string | null;
  promptVersion: string | null;
  attempts: number;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Finding {
  id: string;
  file: string;
  line: number | null;
  side: 'LEFT' | 'RIGHT';
  inDiff: boolean;
  severity: string;
  category: string;
  explanation: string;
  suggestion: string | null;
}

export interface SkippedFileEntry {
  path: string;
  reason: string;
}

export interface ReviewDetail extends ReviewSummary {
  summary: string | null;
  skippedFiles: SkippedFileEntry[] | null;
  githubReviewId: string | null;
  findings: Finding[];
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function requestJson<T>(
  url: string,
  init?: RequestInit & { csrfToken?: string },
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.csrfToken) {
    headers.set('X-CSRF-Token', init.csrfToken);
  }
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers,
  });

  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) {
        msg = data.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new ApiError(res.status, msg);
  }

  return (await res.json()) as T;
}

export async function getSession(): Promise<{ user: AuthUser; csrfToken: string } | null> {
  try {
    return await requestJson<{ user: AuthUser; csrfToken: string }>('/auth/me');
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

export async function logout(csrfToken: string): Promise<void> {
  await requestJson<{ ok: boolean }>('/auth/logout', {
    method: 'POST',
    csrfToken,
  });
}

export async function fetchRepositories(): Promise<Repository[]> {
  const data = await requestJson<{ repositories: Repository[] }>('/api/repositories');
  return data.repositories;
}

export async function toggleRepository(
  id: string,
  reviewsEnabled: boolean,
  csrfToken: string,
): Promise<Repository> {
  const data = await requestJson<{ repository: Repository }>(`/api/repositories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ reviewsEnabled }),
    csrfToken,
  });
  return data.repository;
}

export async function fetchReviews(status?: ReviewStatus | ''): Promise<ReviewSummary[]> {
  const params = new URLSearchParams();
  if (status) {
    params.set('status', status);
  }
  const qs = params.toString();
  const data = await requestJson<{ reviews: ReviewSummary[] }>(
    qs ? `/api/reviews?${qs}` : '/api/reviews',
  );
  return data.reviews;
}

export async function fetchReviewDetail(id: string): Promise<ReviewDetail> {
  const data = await requestJson<{ review: ReviewDetail }>(`/api/reviews/${id}`);
  return data.review;
}

export async function retryReview(id: string, csrfToken: string): Promise<ReviewSummary> {
  const data = await requestJson<{ review: ReviewSummary }>(`/api/reviews/${id}/retry`, {
    method: 'POST',
    csrfToken,
  });
  return data.review;
}
