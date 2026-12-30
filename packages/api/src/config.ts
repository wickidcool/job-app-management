export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  dataDir: string;
  nodeEnv: string;
  anthropicApiKey: string | null;
  llmModel: string;
  aiParseTimeoutMs: number;
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
  supabaseJwtSecret: string | null;
  r2Endpoint: string | null;
  r2AccessKeyId: string | null;
  r2SecretAccessKey: string | null;
  r2Bucket: string | null;
  analyticsSink: 'noop' | 'console' | 'posthog';
  posthogApiKey: string | null;
  posthogHost: string;
  localDevUserId: string;
  stripeSecretKey: string | null;
  stripeWebhookSecret: string | null;
  stripePricePro: string | null;
}

/**
 * ADR-010 D3 — the owner the auth bypass supplies in local dev.
 *
 * This is the placeholder `migrations/0017_enforce_userid_not_null.sql` backfills
 * every pre-tenancy `user_id` to before setting the column `NOT NULL`, so local
 * dev queries as a tenant that genuinely owns the legacy rows rather than as an
 * absence. The two must not drift, and the literal here is not the guarantee —
 * `test/local-dev-owner.test.ts` parses the sentinel back out of that migration
 * and asserts equality, so a change to either side fails the suite.
 *
 * Note this is a `string`, not `string | null`: D3 retires the owner-absent
 * affordance ADR-003 left open, and the whole point is that there is no
 * configuration in which the bypass yields "no tenant".
 */
export const LOCAL_DEV_USER_ID_DEFAULT = '00000000-0000-0000-0000-000000000000';

function normalizeAnalyticsSink(raw: string | undefined): Config['analyticsSink'] {
  const value = raw?.trim().toLowerCase();
  if (value === 'posthog' || value === 'console' || value === 'noop') return value;
  return 'noop';
}

/** The documented defaults, kept as named constants so `.env.example` has one source of truth. */
export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = '127.0.0.1';

/**
 * WIC-3668 — the ceiling, in milliseconds, on the single synchronous Anthropic call the resume
 * upload makes (`ai-parser.service.parseResumeWithAI`).
 *
 * The upload handler runs that parse inline in the request, and the browser aborts the whole
 * upload at `UPLOAD_TIMEOUT_MS` (120 s, `web/.../ResumeUpload.tsx`). The AI leg is the only
 * unbounded step in the pipeline — DB access has its own statement/connect deadlines, R2 writes
 * are fast, and PDF/DOCX extraction is CPU-bounded by the Worker — so a slow or stalled parse is
 * what pushes the upload past the client budget and surfaces as "upload times out". Bounding it
 * below the client budget guarantees the upload returns in time: on expiry the parse is aborted
 * and the caller falls back to the heuristic parse, which still produces a valid STAR export.
 *
 * 60 s leaves generous headroom under the 120 s client budget for the rest of the pipeline even
 * on a cold Worker. Override with `AI_PARSE_TIMEOUT_MS` to tune without a redeploy.
 */
export const DEFAULT_AI_PARSE_TIMEOUT_MS = 60_000;

/**
 * Resolve `AI_PARSE_TIMEOUT_MS`: blank means "unset" (the documented default), and anything
 * non-blank that is not a positive integer throws naming the variable — the diagnosable-error
 * posture `resolvePort` established, rather than a silent `NaN` fed to `setTimeout`.
 */
export function resolveAiParseTimeoutMs(raw: string | undefined): number {
  if (!raw || raw.trim() === '') return DEFAULT_AI_PARSE_TIMEOUT_MS;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new Error(
      `Invalid AI_PARSE_TIMEOUT_MS: ${JSON.stringify(raw)} — must be a positive integer (milliseconds).`
    );
  }
  return ms;
}

/**
 * WIC-2197 — resolve `PORT` so that *blank* means "unset", and invalid means a
 * diagnosable error.
 *
 * `parseInt(process.env.PORT ?? '3000', 10)` coerced a present-but-empty `PORT`
 * to `NaN` (`??` falls back only on `null`/`undefined`), and `index.ts` handed
 * that straight to `serve()`. Node rejects it with `ERR_SOCKET_BAD_PORT:
 * options.port should be >= 0 and < 65536. Received type number (NaN)` — which
 * never names `PORT`, so a one-character `.env` slip surfaces as an opaque
 * socket error. Same coercion family as WIC-2183 (`Number('')` is `0`).
 *
 * This one failed *loud*, unlike its `HOST` sibling below, so the fix is about
 * diagnosability rather than safety: blank falls back to the documented default,
 * and anything non-blank that is not a valid port throws naming the variable.
 */
export function resolvePort(raw: string | undefined): number {
  if (!raw || raw.trim() === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(
      `Invalid PORT: ${JSON.stringify(raw)} — must be an integer between 0 and 65535.`
    );
  }
  return port;
}

/**
 * WIC-2197 — resolve `HOST` so that a blank value cannot silently widen the bind.
 *
 * `process.env.HOST ?? '127.0.0.1'` let a present-but-empty `HOST` win the
 * coalesce as `''`, and `index.ts` passes it to `serve({ hostname })`. Node
 * treats an empty host as *unspecified* and binds the wildcard address —
 * measured: `host: ''` yields `{"address":"::","family":"IPv6"}` (dual-stack, so
 * IPv4 too), against `{"address":"127.0.0.1"}` for the default. The bind goes
 * from loopback-only to every interface, with no error and no warning: the
 * startup banner just prints `http://:::3000`.
 *
 * That matters because `HOST` is read *only* on the Node entry — i.e. local dev
 * and self-host — which is the same configuration in which `middleware/auth.ts`
 * takes its ADR-010 D3 bypass and serves every request as
 * `LOCAL_DEV_USER_ID_DEFAULT`. Neither half is a defect alone; blank `HOST` plus
 * the local-dev bypass is an unauthenticated, full-legacy-tenant API exposed to
 * the local network.
 *
 * Blank is the shape the repo invites: `.env.example` ships `HOST=127.0.0.1`, and
 * editing that to `HOST=` — the natural way to write "just use the default" —
 * sets `''`, which `dotenv/config` loads as present-but-empty.
 *
 * Deliberately NOT `?.trim() ||`, for the reason recorded at `middleware/auth.ts`
 * and repeated below on the Supabase pair: `'   '` is truthy and currently fails
 * **closed** (measured: `listen({host:'  '})` → `ENOTFOUND`). Trimming would
 * collapse it to `''` and route it into the wildcard bind — moving the one input
 * that fails safely into the unsafe direction. `||` alone is what is wanted here.
 */
export function resolveHost(raw: string | undefined): string {
  return raw || DEFAULT_HOST;
}

let _config: Config | null = null;

export function _resetConfig(): void {
  _config = null;
}

export function getConfig(): Config {
  if (!_config) {
    // Trim API key to remove invisible characters (Windows line endings, trailing spaces)
    const rawKey = process.env.ANTHROPIC_API_KEY;
    const cleanKey = rawKey ? rawKey.trim().replace(/^["']|["']$/g, '') : null;

    _config = {
      port: resolvePort(process.env.PORT),
      host: resolveHost(process.env.HOST),
      databaseUrl: process.env.DATABASE_URL ?? '',
      dataDir: process.env.DATA_DIR ?? './data',
      nodeEnv: process.env.NODE_ENV ?? 'development',
      anthropicApiKey: cleanKey || null,
      llmModel: process.env.LLM_MODEL ?? 'claude-sonnet-4-6',
      aiParseTimeoutMs: resolveAiParseTimeoutMs(process.env.AI_PARSE_TIMEOUT_MS),
      // WIC-2191 — `||`, not `??`, on the two that gate `middleware/auth.ts`'s
      // local-dev bypass: a blank env var must resolve to `null` rather than to
      // `''`, so the declared `string | null` is honest and "unset" has exactly
      // one representation on the fallback side of every `c.env?.X ?? getConfig().x`
      // call site. Not `?.trim()` — see the note at `middleware/auth.ts:57`;
      // whitespace-only must stay truthy (fail-closed), and `supabaseJwtSecret`
      // is HS256 key material that must pass through byte-for-byte.
      supabaseUrl: process.env.SUPABASE_URL || null,
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? null,
      supabaseJwtSecret: process.env.SUPABASE_JWT_SECRET || null,
      r2Endpoint: process.env.R2_ENDPOINT ?? null,
      r2AccessKeyId: process.env.R2_ACCESS_KEY_ID ?? null,
      r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? null,
      r2Bucket: process.env.R2_BUCKET ?? null,
      analyticsSink: normalizeAnalyticsSink(process.env.ANALYTICS_SINK),
      posthogApiKey: process.env.POSTHOG_API_KEY?.trim() || null,
      posthogHost: process.env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com',
      // `||` rather than `??` on purpose: an empty or whitespace-only
      // `LOCAL_DEV_USER_ID` must fall back to the sentinel, not resolve to `''`.
      // The empty string is falsy and `requireOwner` rejects it explicitly, so
      // `??` here would turn a blank env var into a 401 on every dev request —
      // reintroducing the owner-absent outcome D3 exists to remove.
      localDevUserId: process.env.LOCAL_DEV_USER_ID?.trim() || LOCAL_DEV_USER_ID_DEFAULT,
      // `?.trim() || null` matches the Anthropic/PostHog key handling above: a
      // present-but-blank Stripe var means "not configured" (the billing routes
      // 503), never the empty string. Unlike `supabaseJwtSecret` these are not
      // byte-sensitive key material — `whsec_…`/`sk_…`/`price_…` are ASCII tokens,
      // and surrounding whitespace from an env expansion is spurious, so trimming
      // is safe and desirable here. The webhook secret is HMAC key material, but
      // Stripe emits it without leading/trailing whitespace, so a trim only ever
      // strips an env-injection artifact.
      stripeSecretKey: process.env.STRIPE_SECRET_KEY?.trim() || null,
      stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET?.trim() || null,
      stripePricePro: process.env.STRIPE_PRICE_PRO?.trim() || null,
    };
  }
  return _config;
}
