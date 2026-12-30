/**
 * Pre-migration database auth probe (WIC-3671).
 *
 * The authenticated credential preflight (ADR-0001 Pillar 1, WIC-878) validates
 * `SUPABASE_ANON_KEY` against the Supabase *auth* endpoint — it never opens a
 * Postgres connection, so a stale/rotated `SUPABASE_DATABASE_PASSWORD` sails
 * through it and only dies deep in `db:migrate` as a raw
 * `PostgresError: password authentication failed … code: '28P01'`. That is the
 * exact failure that took the production deploy lane down on 2026-12-30: the
 * migration step reached the pooler host but was rejected on the password, with
 * no actionable pointer to the secret to fix.
 *
 * This module runs a single `SELECT 1` against the *same* reconstructed
 * `DATABASE_URL` the migration uses (same host, port, SSL, prepared-statement
 * settings), immediately before `db:migrate`, and maps the common connection
 * failure codes to a loud, greppable, actionable `::error::` naming the exact
 * env var and the Supabase dashboard path to correct — so a bad DB credential
 * fails here, early and clearly, instead of as an opaque 28P01 mid-migration.
 *
 * Design mirrors `lib/credential-preflight.ts`:
 *   - Dependency-injected (`env`, `probe`) so every classification path is
 *     unit-testable without a live database.
 *   - NEVER logs secret material. Messages only ever contain the env-var *name*,
 *     the pooler host (password masked), and the Postgres SQLSTATE — never the
 *     password value.
 */

export interface DbPreflightResult {
  outcome: 'ok' | 'fail';
  /** Short, greppable slug, e.g. `password-authentication-failed`, `host-unreachable`. */
  reason: string;
  /** Human-readable. NEVER contains secret material — only var names, host, SQLSTATE. */
  detail: string;
}

/** Shape of the pieces of a `postgres`/node error we classify on. */
export interface DbProbeError {
  /** Postgres SQLSTATE, e.g. `28P01`. Present on server-side auth/permission errors. */
  code?: string;
  /**
   * Node socket error code. On a DNS/connect failure the `postgres` driver sets
   * the string form (`ENOTFOUND`) on `.code` and the numeric libuv form (`-3008`)
   * on `.errno`, so we accept both and pick the string one.
   */
  errno?: string | number;
  message?: string;
}

export interface DbPreflightDeps {
  env: Record<string, string | undefined>;
  /**
   * Opens a connection to the given URL and runs a trivial liveness query,
   * resolving on success and rejecting with a `postgres`/node-style error on
   * failure. Injected so tests exercise every branch without a real database.
   */
  probe: (url: string) => Promise<void>;
}

/** Returns the URL with its password masked, or a safe placeholder if unparseable. */
function maskedTarget(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return `${u.protocol}//${u.username}:***@${u.host}${u.pathname}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

const DASHBOARD_HINT =
  'Supabase dashboard → Settings → Database → Connection string, then update the ' +
  'SUPABASE_DATABASE_PASSWORD secret in the GitHub `production` environment.';

/**
 * Maps a probe failure to a structured, secret-free result. Exported for tests.
 * `code` (Postgres SQLSTATE) is checked before `errno` (socket error) because a
 * server that answers with 28P01 was reached — the credential, not the host, is
 * the problem.
 */
export function classifyDbProbeError(err: DbProbeError, target: string): DbPreflightResult {
  const code = err.code;
  // A Node socket failure (DNS/connect) surfaces as a string `E…` code on either
  // `.code` or `.errno` (the driver also sets a numeric `.errno` like -3008, which
  // we ignore). Those string codes are disjoint from Postgres SQLSTATEs, and the
  // SQLSTATE branches below run first, so a server that answered (e.g. 28P01) is
  // never misread as a socket problem. The character class allows `_` so DNS
  // codes with an underscore (`EAI_AGAIN`) match; 5-char Postgres SQLSTATEs have
  // no underscore, so the two sets stay disjoint.
  const socket = [code, err.errno].find(
    (v): v is string => typeof v === 'string' && /^E[A-Z_]+$/.test(v)
  );

  // 28P01 = invalid_password, 28000 = invalid_authorization_specification.
  if (code === '28P01' || code === '28000') {
    return {
      outcome: 'fail',
      reason: 'password-authentication-failed',
      detail:
        `SUPABASE_DATABASE_PASSWORD was rejected by the Supabase pooler at ${target} ` +
        `(Postgres ${code} password authentication failed). The production DB password is ` +
        `stale or was rotated without updating the secret. Fix: copy the current password from ` +
        DASHBOARD_HINT,
    };
  }

  // 3D000 = invalid_catalog_name (database does not exist) — usually a wrong
  // pooler prefix/region or project ref, not the password.
  if (code === '3D000') {
    return {
      outcome: 'fail',
      reason: 'database-not-found',
      detail:
        `The Supabase pooler at ${target} rejected the target database (Postgres 3D000). ` +
        `Check SUPABASE_URL (project ref), SUPABASE_POOLER_REGION, and SUPABASE_POOLER_PREFIX.`,
    };
  }

  // Socket-level connect failures: the host itself was not reachable, so this is
  // a region/prefix/DNS problem rather than a credential problem.
  if (socket === 'ENOTFOUND' || socket === 'EAI_AGAIN') {
    return {
      outcome: 'fail',
      reason: 'host-unreachable',
      detail:
        `Could not resolve the Supabase pooler host for ${target} (${socket}). Check ` +
        `SUPABASE_POOLER_REGION / SUPABASE_POOLER_PREFIX and that the project is not paused.`,
    };
  }
  if (socket === 'ETIMEDOUT' || socket === 'ECONNREFUSED' || socket === 'ECONNRESET') {
    return {
      outcome: 'fail',
      reason: 'network-error',
      detail: `Could not connect to the Supabase pooler at ${target} (${socket}).`,
    };
  }

  const where = socket ? socket : code ? `Postgres ${code}` : 'unknown error';
  return {
    outcome: 'fail',
    reason: 'probe-failed',
    detail: `Database auth probe against ${target} failed (${where}).`,
  };
}

/**
 * Runs the pre-migration DB auth probe. Returns a structured result; the CLI
 * wrapper translates that into stdout/`::error::` + exit code.
 */
export async function runDbPreflight(deps: DbPreflightDeps): Promise<DbPreflightResult> {
  const url = deps.env.DATABASE_URL?.trim();
  if (!url) {
    return {
      outcome: 'fail',
      reason: 'missing-var',
      detail:
        'DATABASE_URL is not set. The migration step must reconstruct it from ' +
        'SUPABASE_DATABASE_PASSWORD (+ pooler region/prefix) before the probe runs.',
    };
  }
  const target = maskedTarget(url);
  try {
    await deps.probe(url);
    return {
      outcome: 'ok',
      reason: 'ok',
      detail: `Database authenticated against ${target} (SELECT 1 succeeded).`,
    };
  } catch (err) {
    return classifyDbProbeError((err ?? {}) as DbProbeError, target);
  }
}
