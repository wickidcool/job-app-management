// Hyperdrive inter-node timeout is transient and safe to retry because it
// fires before any SQL executes (during connection pool coordination).
export const HYPERDRIVE_TIMEOUT_MSG =
  'Timed out while waiting for a message from another Hyperdrive node';

export function isHyperdriveTimeout(err: unknown): boolean {
  return err instanceof Error && err.message.includes(HYPERDRIVE_TIMEOUT_MSG);
}

// Workers spend one subrequest per outbound TCP connect and per fetch(), from a
// budget shared by the whole invocation. Once it is gone nothing else in that
// invocation can reach the network — not a retry, not the analytics capture that
// would have reported the failure. So this error is the opposite of the timeout
// above: never retryable, and the only correct response is to stop immediately.
export const SUBREQUEST_LIMIT_MSG = 'Too many subrequests';

export function isSubrequestExhaustion(err: unknown): boolean {
  return err instanceof Error && err.message.includes(SUBREQUEST_LIMIT_MSG);
}

// A query that reached a backend and then stalled is cancelled by the
// server-side `statement_timeout` we set on the Workers pool (WIC-3083),
// surfacing as Postgres error `57014`. That is an availability failure, not a
// route bug: the honest answer is a fast `503 + Retry-After`, the same shape as
// a connect-deadline trip, rather than a generic 500. Keyed on the SQLSTATE
// code, with the stable message text as a fallback — postgres-js attaches
// `.code` on its `PostgresError`, and the text is invariant across PG versions.
export const STATEMENT_TIMEOUT_CODE = '57014';
export const STATEMENT_TIMEOUT_MSG = 'canceling statement due to statement timeout';

export function isStatementTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ((err as { code?: unknown }).code === STATEMENT_TIMEOUT_CODE) return true;
  return err.message.includes(STATEMENT_TIMEOUT_MSG);
}
