/// <reference types="@cloudflare/workers-types" />
import { buildApp } from './app.js';
import { closeRequestDb, createRequestContext, runInContext } from './db/context.js';
import { isDatabaseUnreachable } from './db/connect-bound.js';
import {
  isHyperdriveTimeout,
  isStatementTimeout,
  isSubrequestExhaustion,
} from './db/hyperdrive.js';
import type { Env } from './types/env.js';

const app = buildApp();

const MAX_HYPERDRIVE_RETRIES = 3;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    for (let attempt = 1; attempt <= MAX_HYPERDRIVE_RETRIES; attempt++) {
      // A fresh request context per attempt (fresh pool) so a retry never
      // reuses a potentially broken connection. Held here so the `finally` can
      // release the pool this attempt opened — on the success path too, which
      // is the leak WIC-2977 fixes.
      const requestCtx = createRequestContext(env);
      try {
        return await runInContext(requestCtx, () =>
          Promise.resolve(app.fetch(request, env as Record<string, unknown>, ctx))
        );
      } catch (err) {
        // A retry costs subrequests we no longer have, and it cannot succeed:
        // the budget does not refill mid-invocation. Answer on the first failure
        // so the response itself still fits in what is left.
        if (isSubrequestExhaustion(err)) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message:
                  'Database unreachable: the request exhausted its outbound connection budget.',
              },
            }),
            { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5' } }
          );
        }
        // The connect deadline expired and the pool was torn down. Retrying
        // would re-enter the dial loop the teardown just stopped, on a budget
        // the first burst already spent part of. Answer once.
        if (isDatabaseUnreachable(err)) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: 'Database unreachable: no connection could be established.',
              },
            }),
            { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5' } }
          );
        }
        // A query reached a backend and stalled past the server-side
        // statement_timeout (WIC-3083). The pool is healthy, so unlike the
        // connect-deadline trip there is nothing torn down — but a stalled
        // backend will not clear on an immediate retry, and a retry costs
        // subrequests, so answer once with a short Retry-After.
        if (isStatementTimeout(err)) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: 'Database query timed out. Please retry.',
              },
            }),
            { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }
          );
        }
        if (isHyperdriveTimeout(err) && attempt < MAX_HYPERDRIVE_RETRIES) {
          await new Promise<void>((r) => setTimeout(r, 50 * attempt));
          continue;
        }
        return new Response(
          JSON.stringify({
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Database connection timed out. Please retry.',
            },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }
        );
      } finally {
        // Release this attempt's DB connection once the response is on its way.
        // Runs on success (return), retry (continue) and error-return alike, so
        // no served request leaves a connection dangling at the pooler. Deferred
        // via waitUntil so the close completes after the Worker returns without
        // delaying the response. See db/context.ts closeRequestDb / WIC-2977.
        ctx.waitUntil(closeRequestDb(requestCtx));
      }
    }
    // unreachable
    return new Response('Internal Server Error', { status: 500 });
  },
};
