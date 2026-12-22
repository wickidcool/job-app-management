// WIC-3082: Hyperdrive origin-pool auto-repair, driven by Cloudflare Cron
// Triggers instead of GitHub Actions `schedule:`.
//
// WHY THIS EXISTS (and why not the GitHub workflow)
// -------------------------------------------------
// WIC-3036 built the correct recovery lever — the Cloudflare Hyperdrive
// `restart` endpoint tears down and rebuilds the origin connection pool,
// dropping the zombie Supavisor sockets that wedge it — and scheduled it HOURLY
// from `hyperdrive-pool-recycle.yml` (`cron: "41 * * * *"`). The lever works;
// the *scheduler* does not. GitHub Actions `schedule:` is best-effort and is
// dropped/delayed heavily under load: measured 2026-12-13, that hourly cron had
// been live on `main` for ~26h and fired exactly ONCE. So the origin pool
// re-wedged for hours between recycles and prod was intermittently down
// (`/api/health` -> HTTP 000, 12s hangs).
//
// Cloudflare Cron Triggers run on Cloudflare's own edge scheduler, which is
// reliable at minute granularity — the right tool for a minutes-MTTR recovery
// loop. This module is the handler those triggers invoke.
//
// WHAT IT DOES
// ------------
// Two schedules, distinguished by `controller.cron`:
//   * PROACTIVE (hourly): unconditionally restart the pool. This is the
//     proven-safe WIC-3036 cadence — the clean->saturated horizon is "a few
//     hours", so an hourly refresh keeps the pool from ever reaching the wedge.
//     Prevention is what makes a "0 timeouts" window achievable; recovery alone
//     cannot, because recovery implies a wedge already happened.
//   * HEALTH (every few minutes): probe the pool and restart ONLY if it is
//     wedged. This is the event-driven fast-recovery net for a wedge that
//     somehow lands between proactive refreshes — MTTR is bounded by the probe
//     interval instead of by the next hourly tick (or, today, by hours).
//
// NON-DESTRUCTIVE: the only write it performs is POST .../restart, which never
// changes the origin, password, connection limit, or config id. Reverting the
// feature is setting `triggers.crons` to an EXPLICIT empty list (`[]`) in
// wrangler.jsonc — NOT deleting the block: `wrangler deploy` leaves the deployed
// Cron Triggers in place when `triggers`/`crons` is undefined and only removes
// them on `crons: []` (WIC-3428).
//
// INSTRUMENTATION (addresses WIC-3082 ask #1 "stop guessing"): every tick emits
// one structured JSON line via `console`, captured by Workers observability
// (`observability.enabled` in wrangler.jsonc). The line carries the mode, the
// probe outcome + latency, and the restart HTTP status, so wedge frequency and
// restart impact become measurable rather than inferred.

/** The `cron` strings wired in wrangler.jsonc `triggers.crons`. */
export const PROACTIVE_CRON = '41 * * * *';
export const HEALTH_CRON = '*/3 * * * *';

/**
 * The PREVIEW (dev) Hyperdrive config id. A hard refuse-guard: this handler must
 * never restart the dev pool. Mirrors the same guard in
 * `hyperdrive-pool-recycle.yml`. Preview deployments also disable the crons
 * entirely (`env.preview.triggers.crons: []`), so this is defence in depth.
 */
export const PREVIEW_HYPERDRIVE_CONFIG_ID = '374db58fe1014823a9e54ba393125676';

/**
 * How long the health probe waits for `SELECT 1` before declaring the pool
 * wedged. Deliberately independent of `DB_CONNECT_DEADLINE_MS`: the origin-pool
 * wedge is a *post-connect* "waiting for an open slot in the pool" stall, which
 * `connect-bound.ts` does not bound (it bounds the initial TCP+handshake dial
 * loop only). During a real wedge `/api/health` hangs for the full ~12s request
 * limit — so the probe must impose its own ceiling or it would hang too.
 */
export const PROBE_TIMEOUT_MS = 5000;

export interface RecycleEnv {
  HYPERDRIVE_CONFIG_ID?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  HYPERDRIVE_RESTART_TOKEN?: string;
}

export type ProbeOutcome = 'ok' | 'wedged';

export interface RestartResult {
  ok: boolean;
  httpStatus: number;
  detail?: string;
}

/** Injectable collaborators so the decision logic is unit-testable off-Workers. */
export interface RecycleDeps {
  /** Resolve `'ok'` if the pool answers `SELECT 1` within `PROBE_TIMEOUT_MS`, else `'wedged'`. */
  probe: () => Promise<ProbeOutcome>;
  /** POST the Cloudflare Hyperdrive restart endpoint. */
  restart: (
    env: Required<
      Pick<
        RecycleEnv,
        'HYPERDRIVE_CONFIG_ID' | 'CLOUDFLARE_ACCOUNT_ID' | 'HYPERDRIVE_RESTART_TOKEN'
      >
    >
  ) => Promise<RestartResult>;
  /** Structured log sink (Workers observability in prod; captured in tests). */
  log: (line: Record<string, unknown>) => void;
  /** `fetch`, injected for the default `restart`/`probe` wiring. */
  now: () => number;
}

export type RecycleAction = 'skipped' | 'proactive_restart' | 'health_ok' | 'health_restart';

/**
 * Decide and perform one scheduled tick. Returns the action taken so the caller
 * (and tests) can assert on it. Never throws: a scheduled handler that throws is
 * invisible except in the dashboard, and a failed recycle must not mask the next
 * tick — every failure path is logged and swallowed.
 */
export async function handleRecycleTick(
  cron: string,
  env: RecycleEnv,
  deps: RecycleDeps
): Promise<RecycleAction> {
  const base = { event: 'hyperdrive_recycle', cron } as const;

  const configId = env.HYPERDRIVE_CONFIG_ID;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.HYPERDRIVE_RESTART_TOKEN;

  // Missing config is the normal state on preview and on any deploy that has not
  // yet had the token pushed — do nothing, loudly enough to diagnose but without
  // erroring the invocation.
  if (!configId || !accountId || !token) {
    deps.log({
      ...base,
      action: 'skipped',
      reason: 'missing HYPERDRIVE_CONFIG_ID / CLOUDFLARE_ACCOUNT_ID / HYPERDRIVE_RESTART_TOKEN',
    });
    return 'skipped';
  }

  // Never restart the dev pool, whatever the crons say.
  if (configId === PREVIEW_HYPERDRIVE_CONFIG_ID) {
    deps.log({
      ...base,
      action: 'skipped',
      reason: 'refusing to restart the PREVIEW Hyperdrive config',
    });
    return 'skipped';
  }

  const resolved = {
    HYPERDRIVE_CONFIG_ID: configId,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    HYPERDRIVE_RESTART_TOKEN: token,
  };

  // PROACTIVE: unconditional refresh. Any non-health cron falls here, so a
  // mis-wired extra cron errs toward prevention rather than silently doing
  // nothing — but only the health cron takes the probe branch.
  if (cron !== HEALTH_CRON) {
    const started = deps.now();
    const result = await deps.restart(resolved);
    deps.log({
      ...base,
      action: 'proactive_restart',
      restart_ok: result.ok,
      restart_http: result.httpStatus,
      restart_detail: result.detail,
      elapsed_ms: deps.now() - started,
    });
    return 'proactive_restart';
  }

  // HEALTH: probe, restart only on a wedge.
  const probeStarted = deps.now();
  const outcome = await deps.probe();
  const probeMs = deps.now() - probeStarted;

  if (outcome === 'ok') {
    deps.log({ ...base, action: 'health_ok', probe: outcome, probe_ms: probeMs });
    return 'health_ok';
  }

  const restartStarted = deps.now();
  const result = await deps.restart(resolved);
  deps.log({
    ...base,
    action: 'health_restart',
    probe: outcome,
    probe_ms: probeMs,
    restart_ok: result.ok,
    restart_http: result.httpStatus,
    restart_detail: result.detail,
    elapsed_ms: deps.now() - restartStarted,
  });
  return 'health_restart';
}

/**
 * Default `restart`: POST the Cloudflare Hyperdrive restart endpoint. The
 * endpoint takes no body and returns `{ success: boolean }`. A non-200 or
 * `success:false` is reported, not thrown — the caller logs it and the next tick
 * retries.
 */
export async function restartHyperdrivePool(
  env: Required<
    Pick<RecycleEnv, 'HYPERDRIVE_CONFIG_ID' | 'CLOUDFLARE_ACCOUNT_ID' | 'HYPERDRIVE_RESTART_TOKEN'>
  >,
  fetchImpl: typeof fetch = fetch
): Promise<RestartResult> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/hyperdrive/configs/${env.HYPERDRIVE_CONFIG_ID}/restart`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.HYPERDRIVE_RESTART_TOKEN}`,
        'Content-Type': 'application/json',
      },
    });
    let success = false;
    let detail: string | undefined;
    try {
      const body = (await res.json()) as {
        success?: boolean;
        errors?: Array<{ code?: number; message?: string }>;
      };
      success = body?.success === true;
      if (!success && Array.isArray(body?.errors) && body.errors.length > 0) {
        detail = body.errors.map((e) => `[${e.code}] ${e.message}`).join('; ');
      }
    } catch {
      // Non-JSON body — the HTTP status alone tells us enough.
    }
    return { ok: res.ok && success, httpStatus: res.status, detail };
  } catch (err) {
    return { ok: false, httpStatus: 0, detail: err instanceof Error ? err.message : String(err) };
  }
}
