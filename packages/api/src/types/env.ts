export interface R2Object {
  key: string;
  size: number;
  uploaded: Date;
  etag: string;
  httpEtag: string;
}

export interface R2ObjectBody extends R2Object {
  body: ReadableStream;
  bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
  blob(): Promise<Blob>;
}

export interface R2Objects {
  objects: R2Object[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes: string[];
}

export interface R2Bucket {
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<R2Object>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
    delimiter?: string;
  }): Promise<R2Objects>;
  head(key: string): Promise<R2Object | null>;
}

/** Cloudflare static-assets binding (`assets.binding` in wrangler.jsonc). */
export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS?: AssetsBinding;
  HYPERDRIVE?: { connectionString: string };
  DATABASE_URL?: string;
  R2_BUCKET?: R2Bucket;
  SUPABASE_JWT_SECRET?: string;
  ANTHROPIC_API_KEY?: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  /**
   * Stripe test-mode secret key (`sk_test_…`) used to call the Stripe REST API
   * for Checkout and Customer Portal sessions (WIC-2643, parent WIC-2570).
   * Billing degrades to "not configured" (503) when absent. Pushed to the
   * preview Worker by `deploy.yml`; set once on prod via `wrangler secret put`.
   */
  STRIPE_SECRET_KEY?: string;
  /**
   * Stripe webhook signing secret (`whsec_…`). The `/api/stripe/webhook` handler
   * verifies the `Stripe-Signature` header against it; the webhook is rejected
   * (400) when a request is unsigned or mis-signed, and the whole endpoint is
   * "not configured" (503) when this is absent.
   */
  STRIPE_WEBHOOK_SECRET?: string;
  /**
   * Stripe Price id for the Pro plan (`price_…`), the single line item on the
   * Checkout Session. Non-secret: lives in `wrangler.jsonc` `vars` (test price
   * under `env.preview`, live price at top level). AI/billing features treat an
   * empty value as "not configured".
   */
  STRIPE_PRICE_PRO?: string;
  NODE_ENV?: string;
  /** Opt in to trusting `x-forwarded-proto` for the HTTPS redirect (WIC-1011). */
  TRUST_PROXY_PROTO?: string;
  /**
   * The owner the auth bypass supplies in local dev (ADR-010 D3). Read only on
   * the bypass path, so it has no effect on a deployment with Supabase
   * configured. Defaults to the migration `0017` sentinel — see
   * `LOCAL_DEV_USER_ID_DEFAULT` in `config.ts`.
   */
  LOCAL_DEV_USER_ID?: string;
  /**
   * Milliseconds a Workers request will wait for a database connection before
   * tearing the pool down and failing fast (WIC-2043). Defaults to
   * `DEFAULT_CONNECT_DEADLINE_MS`; an unparseable value falls back to it, and
   * so does a **blank** one — `Number('')` is `0`, which is a valid setting
   * here (immediate trip) rather than a rejected one, so blank had to be
   * excluded explicitly. See `resolveConnectDeadlineMs`.
   */
  DB_CONNECT_DEADLINE_MS?: string;
  /**
   * WIC-3082: the production Hyperdrive config id the scheduled auto-repair
   * restarts (`e377f340…`). Non-secret; set in `wrangler.jsonc` `vars`. The
   * recycle handler no-ops when this is absent (e.g. a deploy before the vars
   * landed) and hard-refuses the preview config id.
   */
  HYPERDRIVE_CONFIG_ID?: string;
  /**
   * WIC-3082: Cloudflare account id for the Hyperdrive restart API call.
   * Non-secret identifier; set in `wrangler.jsonc` `vars`.
   */
  CLOUDFLARE_ACCOUNT_ID?: string;
  /**
   * WIC-3082: Cloudflare API token (Hyperdrive:Edit) the scheduled auto-repair
   * uses to POST the Hyperdrive restart endpoint. Pushed as a production Worker
   * secret by `deploy.yml`. Absent ⇒ the recycle handler no-ops (logged), so a
   * deploy without the secret degrades to "no auto-repair" rather than erroring.
   */
  HYPERDRIVE_RESTART_TOKEN?: string;
  /**
   * Milliseconds the bounded DB probe (`/api/health`) waits for a query result
   * before failing fast, so the probe can never hang to the edge timeout when a
   * pool connects but then wedges mid-query (WIC-3083). Defaults to
   * `DEFAULT_QUERY_DEADLINE_MS`; blank/unparseable falls back to it, same
   * coercion guard as `DB_CONNECT_DEADLINE_MS`. See `resolveQueryDeadlineMs`.
   */
  DB_QUERY_DEADLINE_MS?: string;
  /**
   * Server-side `statement_timeout` (milliseconds) applied to the Workers
   * postgres-js pool, so a query that reaches a backend but stalls is cancelled
   * rather than hanging the request (WIC-3083). Generous by default
   * (`DEFAULT_STATEMENT_TIMEOUT_MS`) so ordinary interactive queries are never
   * cut short; blank/unparseable falls back. Bounds only SQL execution time, so
   * it does not touch non-DB work (AI generation, PDF/DOCX parsing) that runs
   * synchronously in the same request. `'0'` disables it (Postgres semantics).
   */
  DB_STATEMENT_TIMEOUT_MS?: string;
}

export interface HonoVariables {
  /**
   * The authenticated caller's id (ADR-010 D1.2).
   *
   * Declared `string`, not `string | null`: after D1.1 (`requireSubject`) and D3
   * (the local-dev bypass supplies a real owner), no path through
   * `middleware/auth.ts` reaches a guarded route with an absent owner. Narrowing
   * it is what makes the compiler reject a reintroduced
   * `c.get('userId') ?? undefined` — the laundering D1.3 deleted at 66 sites.
   *
   * One caveat this type cannot express: the three `PUBLIC_PATHS` routes run
   * *before* an owner exists, so `authMiddleware` leaves the variable unset and
   * `c.get('userId')` is `undefined` there at runtime despite this declaration.
   * That is why `requireOwner` re-checks at runtime rather than trusting the
   * type, and why `routes/auth.ts` and `routes/onboarding.ts` keep their
   * `if (!userId)` guards (AC-5) — a truthiness test stays legal and stays
   * correct under this narrowing.
   */
  userId: string;

  /**
   * The authenticated caller's `email` claim, when the verified token carried one
   * (WIC-2383).
   *
   * Deliberately optional, and deliberately NOT used for authorization. Two paths
   * through `middleware/auth.ts` reach a guarded route without it: the local-dev
   * bypass (no token at all) and a verified token that simply omits `email`, which
   * is legal — `requireSubject` mandates `sub` and nothing else. Identity is
   * `userId`; this is a display attribute, and `/auth/me` reports it as `null`
   * rather than inventing one when it is absent.
   *
   * It exists so `/auth/me` can answer from the token the middleware already
   * verified. The previous implementation called `supabase.auth.admin.getUserById`
   * with the **anon** key, which no deployment can satisfy — this repo provisions
   * no service-role key anywhere — so that call 401'd at GoTrue and the route
   * always 404'd. Do not reintroduce an admin call here to populate this.
   */
  userEmail?: string;
}

export type AppEnv = { Bindings: Env; Variables: HonoVariables };
