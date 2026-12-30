import { useEffect, useState } from 'react';
import {
  ApiError,
  type AuthUser,
  type Repository,
  type ReviewDetail,
  type ReviewStatus,
  type ReviewSummary,
  fetchRepositories,
  fetchReviewDetail,
  fetchReviews,
  getSession,
  logout,
  retryReview,
  toggleRepository,
} from './api';

const STATUS_OPTIONS: Array<{ value: '' | ReviewStatus; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'QUEUED', label: 'Queued' },
  { value: 'PROCESSING', label: 'Processing' },
  { value: 'RETRY_WAIT', label: 'Retry Wait' },
  { value: 'COMPLETED', label: 'Completed' },
  { value: 'FAILED', label: 'Failed' },
  { value: 'SUPERSEDED', label: 'Superseded' },
  { value: 'SKIPPED', label: 'Skipped' },
];

function usePathname() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = (to: string) => {
    if (to !== window.location.pathname) {
      window.history.pushState({}, '', to);
      setPathname(to);
    }
  };

  return { pathname, navigate };
}

function LoginPage() {
  return (
    <div className="container">
      <div className="card login-card">
        <h1>AI Pull Request Reviewer</h1>
        <p className="muted">
          Sign in with GitHub to manage repositories and inspect automated pull request reviews.
        </p>
        <p style={{ marginTop: '1.5rem' }}>
          <a className="btn btn-primary" href="/auth/github">
            Sign in with GitHub
          </a>
        </p>
      </div>
    </div>
  );
}

function RepositoriesPage({
  csrfToken,
  onUnauthorized,
}: {
  csrfToken: string;
  onUnauthorized: () => void;
}) {
  const [repos, setRepos] = useState<Repository[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setRepos(await fetchRepositories());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load repositories');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleToggle = async (repo: Repository) => {
    setBusyId(repo.id);
    setError(null);
    try {
      const updated = await toggleRepository(repo.id, !repo.reviewsEnabled, csrfToken);
      setRepos((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to update repository');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="card">
      <div className="header-row">
        <h2 style={{ margin: 0 }}>Repositories</h2>
        <button className="btn" onClick={() => void load()} disabled={loading}>
          Refresh
        </button>
      </div>
      {error && <div className="alert-error">{error}</div>}
      {loading ? (
        <p className="muted">Loading repositories...</p>
      ) : repos.length === 0 ? (
        <p className="muted">
          No repositories found. Install the GitHub App on a repository you manage, then refresh.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Repository</th>
                <th>Account</th>
                <th>Default Branch</th>
                <th>Auto Reviews</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {repos.map((repo) => (
                <tr key={repo.id}>
                  <td className="mono">{repo.fullName}</td>
                  <td>{repo.accountLogin}</td>
                  <td className="mono">{repo.defaultBranch}</td>
                  <td>
                    <span className={`badge ${repo.reviewsEnabled ? 'badge-enabled' : ''}`}>
                      {repo.reviewsEnabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </td>
                  <td>
                    <button
                      className={repo.reviewsEnabled ? 'btn btn-danger' : 'btn btn-primary'}
                      disabled={busyId === repo.id}
                      onClick={() => void handleToggle(repo)}
                    >
                      {repo.reviewsEnabled ? 'Disable' : 'Enable'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ReviewsPage({
  onSelectReview,
  onUnauthorized,
}: {
  onSelectReview: (id: string) => void;
  onUnauthorized: () => void;
}) {
  const [statusFilter, setStatusFilter] = useState<'' | ReviewStatus>('');
  const [reviews, setReviews] = useState<ReviewSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (status: '' | ReviewStatus) => {
    setLoading(true);
    setError(null);
    try {
      setReviews(await fetchReviews(status));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load reviews');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(statusFilter);
  }, [statusFilter]);

  return (
    <div className="card">
      <div className="header-row">
        <h2 style={{ margin: 0 }}>Pull Request Reviews</h2>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as '' | ReviewStatus)}
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt.label} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <button className="btn" onClick={() => void load(statusFilter)} disabled={loading}>
            Refresh
          </button>
        </div>
      </div>

      {error && <div className="alert-error">{error}</div>}
      {loading ? (
        <p className="muted">Loading reviews...</p>
      ) : reviews.length === 0 ? (
        <p className="muted">No reviews match the current filter.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Pull Request</th>
                <th>Commit</th>
                <th>Status</th>
                <th>Model</th>
                <th>Attempts</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {reviews.map((r) => (
                <tr key={r.id}>
                  <td>
                    <a
                      href={`/reviews/${r.id}`}
                      onClick={(e) => {
                        e.preventDefault();
                        onSelectReview(r.id);
                      }}
                    >
                      <strong>
                        {r.repositoryFullName}#{r.prNumber}
                      </strong>{' '}
                      — {r.prTitle}
                    </a>
                  </td>
                  <td className="mono">{r.headSha.slice(0, 7)}</td>
                  <td>
                    <span className={`badge badge-${r.status}`}>{r.status}</span>
                  </td>
                  <td className="mono">{r.model ?? '—'}</td>
                  <td>{r.attempts}</td>
                  <td className="muted">{new Date(r.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ReviewDetailPage({
  reviewId,
  csrfToken,
  onBack,
  onUnauthorized,
}: {
  reviewId: string;
  csrfToken: string;
  onBack: () => void;
  onUnauthorized: () => void;
}) {
  const [review, setReview] = useState<ReviewDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setReview(await fetchReviewDetail(reviewId));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load review');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [reviewId]);

  const handleRetry = async () => {
    setRetrying(true);
    setError(null);
    try {
      await retryReview(reviewId, csrfToken);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(err instanceof Error ? err.message : 'Retry failed');
    } finally {
      setRetrying(false);
    }
  };

  if (loading) {
    return <div className="card muted">Loading review detail...</div>;
  }

  if (!review) {
    return (
      <div className="card">
        {error && <div className="alert-error">{error}</div>}
        <button className="btn" onClick={onBack}>
          Back to Reviews
        </button>
      </div>
    );
  }

  return (
    <div>
      <div style={{ marginBottom: '0.75rem' }}>
        <button className="btn" onClick={onBack}>
          ← Back to Reviews
        </button>
      </div>

      {error && <div className="alert-error">{error}</div>}

      <div className="card">
        <div className="header-row">
          <div>
            <h2 style={{ margin: 0 }}>
              {review.repositoryFullName}#{review.prNumber}: {review.prTitle}
            </h2>
            <a href={review.prUrl} target="_blank" rel="noreferrer">
              View Pull Request on GitHub ↗
            </a>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            <span className={`badge badge-${review.status}`}>{review.status}</span>
            {review.status === 'FAILED' && (
              <button
                className="btn btn-primary"
                disabled={retrying}
                onClick={() => void handleRetry()}
              >
                {retrying ? 'Retrying...' : 'Retry Review'}
              </button>
            )}
          </div>
        </div>

        <div className="meta-grid">
          <div className="meta-item">
            <label>Head SHA</label>
            <span className="mono">{review.headSha}</span>
          </div>
          <div className="meta-item">
            <label>Model</label>
            <span className="mono">{review.model ?? '—'}</span>
          </div>
          <div className="meta-item">
            <label>Prompt Version</label>
            <span className="mono">{review.promptVersion ?? '—'}</span>
          </div>
          <div className="meta-item">
            <label>Attempts</label>
            <span>{review.attempts}</span>
          </div>
          <div className="meta-item">
            <label>Tokens (in / out)</label>
            <span>
              {review.inputTokens ?? 0} / {review.outputTokens ?? 0}
            </span>
          </div>
          <div className="meta-item">
            <label>Latency</label>
            <span>{review.latencyMs !== null ? `${review.latencyMs} ms` : '—'}</span>
          </div>
        </div>
      </div>

      {review.error && (
        <div className="alert-error">
          <strong>Error:</strong> {review.error}
        </div>
      )}

      {review.summary && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Summary</h3>
          <p style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>{review.summary}</p>
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Findings ({review.findings.length})</h3>
        {review.findings.length === 0 ? (
          <p className="muted">No findings recorded.</p>
        ) : (
          review.findings.map((f) => (
            <div key={f.id} className="finding">
              <div className="finding-head">
                <span className={`badge badge-${f.severity}`}>{f.severity}</span>
                <span className="badge">{f.category}</span>
                <span className="mono">
                  {f.file}
                  {f.line ? `:${f.line}` : ''} ({f.inDiff ? 'inline' : 'summary'})
                </span>
              </div>
              <p style={{ margin: '0.35rem 0' }}>{f.explanation}</p>
              {f.suggestion && (
                <p className="muted" style={{ margin: 0 }}>
                  <strong>Suggestion:</strong> {f.suggestion}
                </p>
              )}
            </div>
          ))
        )}
      </div>

      {Array.isArray(review.skippedFiles) && review.skippedFiles.length > 0 && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Skipped Files ({review.skippedFiles.length})</h3>
          <ul>
            {review.skippedFiles.map((s) => (
              <li key={s.path} className="mono">
                {s.path} — <span className="muted">{s.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function App() {
  const { pathname, navigate } = usePathname();
  const [authState, setAuthState] = useState<{
    loading: boolean;
    user: AuthUser | null;
    csrfToken: string | null;
  }>({ loading: true, user: null, csrfToken: null });

  const loadSession = async () => {
    try {
      const session = await getSession();
      if (session) {
        setAuthState({ loading: false, user: session.user, csrfToken: session.csrfToken });
      } else {
        setAuthState({ loading: false, user: null, csrfToken: null });
      }
    } catch {
      setAuthState({ loading: false, user: null, csrfToken: null });
    }
  };

  useEffect(() => {
    void loadSession();
  }, []);

  const handleLogout = async () => {
    if (authState.csrfToken) {
      await logout(authState.csrfToken).catch(() => undefined);
    }
    setAuthState({ loading: false, user: null, csrfToken: null });
    navigate('/login');
  };

  if (authState.loading) {
    return <div className="container muted">Loading...</div>;
  }

  if (!authState.user || !authState.csrfToken) {
    return <LoginPage />;
  }

  const reviewMatch = /^\/reviews\/([0-9a-f-]+)$/i.exec(pathname);
  const currentTab = pathname.startsWith('/reviews') ? 'reviews' : 'repositories';

  return (
    <div>
      <header className="topbar">
        <div className="nav">
          <span className="brand">AI PR Reviewer</span>
          <a
            href="/repositories"
            className={currentTab === 'repositories' ? 'active' : ''}
            onClick={(e) => {
              e.preventDefault();
              navigate('/repositories');
            }}
          >
            Repositories
          </a>
          <a
            href="/reviews"
            className={currentTab === 'reviews' ? 'active' : ''}
            onClick={(e) => {
              e.preventDefault();
              navigate('/reviews');
            }}
          >
            Reviews
          </a>
        </div>
        <div className="user-bar">
          {authState.user.avatarUrl && (
            <img className="avatar" src={authState.user.avatarUrl} alt={authState.user.login} />
          )}
          <span>@{authState.user.login}</span>
          <button className="btn" onClick={() => void handleLogout()}>
            Sign out
          </button>
        </div>
      </header>

      <main className="container">
        {reviewMatch ? (
          <ReviewDetailPage
            reviewId={reviewMatch[1]!}
            csrfToken={authState.csrfToken}
            onBack={() => navigate('/reviews')}
            onUnauthorized={() => setAuthState({ loading: false, user: null, csrfToken: null })}
          />
        ) : currentTab === 'reviews' ? (
          <ReviewsPage
            onSelectReview={(id) => navigate(`/reviews/${id}`)}
            onUnauthorized={() => setAuthState({ loading: false, user: null, csrfToken: null })}
          />
        ) : (
          <RepositoriesPage
            csrfToken={authState.csrfToken}
            onUnauthorized={() => setAuthState({ loading: false, user: null, csrfToken: null })}
          />
        )}
      </main>
    </div>
  );
}
