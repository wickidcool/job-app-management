import { AsyncLocalStorage } from 'node:async_hooks';
import type { Env } from '../types/env.js';

export interface RequestContext {
  env: Env;
  // postgres.Sql instance; lazily set by db/client.ts so each Workers request
  // creates exactly one connection through Hyperdrive regardless of how many
  // times getDb() is called.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sql?: any;
  // Set once this request's connect deadline expires. While it is set every
  // getDb() throws immediately instead of building another pool, so a database
  // that cannot be reached costs one bounded burst of dials per invocation
  // rather than one per service call. See db/connect-bound.ts.
  dbUnreachable?: Error;
}

const requestStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Build a fresh per-request context. Exposed (rather than hidden inside
 * `runWithEnv`) so the Worker entry point can hold a reference to the exact
 * context a request ran under and tear its DB connection down afterwards — see
 * `closeRequestDb` and `worker.ts`. Each call returns a distinct object so a
 * retry never reuses a prior attempt's pool.
 */
export function createRequestContext(env: Env): RequestContext {
  return { env };
}

/** Run `fn` with `context` as the active request context. */
export function runInContext<T>(context: RequestContext, fn: () => Promise<T>): Promise<T> {
  return requestStorage.run(context, fn);
}

export function runWithEnv<T>(env: Env, fn: () => Promise<T>): Promise<T> {
  return runInContext(createRequestContext(env), fn);
}

/**
 * Release the postgres-js pool a request opened, if any. Workers are stateless
 * and `db/client.ts` builds exactly one pool per request on `ctx.sql`; nothing
 * on the success path ever closed it, so each served request left a connection
 * dangling. Hyperdrive (and the direct pooler) then hold that origin connection
 * open until an idle timeout, and under sustained traffic the origin pool fills
 * and new requests get `"Timed out while waiting for an open slot in the pool."`
 * or stall outright — the flap tracked in WIC-2977.
 *
 * Closing here is the teardown half of the per-request connection lifecycle,
 * matching Cloudflare's documented Hyperdrive + postgres-js guidance to end the
 * connection after the response (via `ctx.waitUntil`). Idempotent: clears
 * `ctx.sql` first so a double call (or a prior `tripDbCircuit`, which already
 * nulls it) is a no-op. `timeout` lets any in-flight query finish before close;
 * after the response is sent there is none, so it returns promptly.
 */
export function closeRequestDb(context: RequestContext, timeoutSeconds = 5): Promise<unknown> {
  const sql = context.sql as { end?: (opts: { timeout: number }) => Promise<unknown> } | undefined;
  context.sql = undefined;
  if (!sql || typeof sql.end !== 'function') return Promise.resolve();
  return Promise.resolve(sql.end({ timeout: timeoutSeconds })).catch(() => {
    /* teardown is best-effort; the connection is being discarded regardless */
  });
}

export function getRequestEnv(): Env | undefined {
  return requestStorage.getStore()?.env;
}

export function getRequestContext(): RequestContext | undefined {
  return requestStorage.getStore();
}
