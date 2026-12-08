import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeRequestDb, createRequestContext } from '../src/db/context.js';
import type { Env } from '../src/types/env.js';

/**
 * WIC-2977: every served Workers request opened a postgres-js pool on the
 * request context and nothing on the success path closed it, so connections
 * leaked at the pooler until the origin pool exhausted and prod flapped with
 * `"Timed out while waiting for an open slot in the pool."`. These tests pin
 * the teardown contract that fixes it.
 */

/** A stand-in for the slice of a postgres-js pool `closeRequestDb` touches. */
function fakePool(endImpl?: () => Promise<unknown>) {
  const end = vi.fn(endImpl ?? (() => Promise.resolve()));
  return { end };
}

describe('closeRequestDb', () => {
  it('ends the pool exactly once and clears ctx.sql', async () => {
    const pool = fakePool();
    const ctx = createRequestContext({} as Env);
    ctx.sql = pool;

    await closeRequestDb(ctx);

    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(pool.end).toHaveBeenCalledWith({ timeout: 5 });
    expect(ctx.sql).toBeUndefined();
  });

  it('is a no-op when no pool was opened (DB-less request)', async () => {
    const ctx = createRequestContext({} as Env);
    await expect(closeRequestDb(ctx)).resolves.toBeUndefined();
    expect(ctx.sql).toBeUndefined();
  });

  it('is idempotent — a second call does not re-end the pool', async () => {
    const pool = fakePool();
    const ctx = createRequestContext({} as Env);
    ctx.sql = pool;

    await closeRequestDb(ctx);
    await closeRequestDb(ctx);

    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('swallows a rejecting end() — teardown is best-effort', async () => {
    const pool = fakePool(() => Promise.reject(new Error('socket already gone')));
    const ctx = createRequestContext({} as Env);
    ctx.sql = pool;

    await expect(closeRequestDb(ctx)).resolves.toBeUndefined();
    expect(ctx.sql).toBeUndefined();
  });

  it('does not re-end a pool tripDbCircuit already closed (ctx.sql nulled)', async () => {
    const pool = fakePool();
    const ctx = createRequestContext({} as Env);
    // tripDbCircuit nulls ctx.sql after ending the pool itself.
    ctx.sql = undefined;

    await closeRequestDb(ctx);

    expect(pool.end).not.toHaveBeenCalled();
  });
});

describe('worker fetch lifecycle', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.resetModules();
    // Replace the Hono app with a stub so the worker's connection-teardown
    // wiring can be tested without a real DB or router.
    vi.doMock('../src/app.js', () => ({
      buildApp: () => ({ fetch: fetchSpy }),
    }));
  });

  afterEach(() => {
    vi.doUnmock('../src/app.js');
  });

  // After vi.resetModules() the worker binds a FRESH copy of db/context.js with
  // its own AsyncLocalStorage, so the handler's active context is only visible
  // through that same fresh module — pull getRequestContext from it, not from a
  // stale top-level import.
  async function loadWorker() {
    const worker = (await import('../src/worker.js')).default;
    const { getRequestContext } = await import('../src/db/context.js');
    return { worker, getRequestContext };
  }

  function fakeExecutionContext() {
    const scheduled: Promise<unknown>[] = [];
    return {
      ctx: {
        waitUntil: vi.fn((p: Promise<unknown>) => {
          scheduled.push(Promise.resolve(p));
        }),
        passThroughOnException: vi.fn(),
      } as unknown as ExecutionContext,
      scheduled,
    };
  }

  it('schedules teardown of the pool a successful request opened', async () => {
    const pool = fakePool();
    const { worker, getRequestContext } = await loadWorker();
    // The handler opens a pool on the active request context, as getDb() does.
    fetchSpy.mockImplementation(() => {
      const active = getRequestContext();
      if (active) active.sql = pool;
      return new Response('ok', { status: 200 });
    });

    const { ctx, scheduled } = fakeExecutionContext();
    const res = await worker.fetch(new Request('https://x/health'), {} as Env, ctx);

    expect(res.status).toBe(200);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(scheduled);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('still schedules teardown when the handler throws a non-DB error', async () => {
    const pool = fakePool();
    const { worker, getRequestContext } = await loadWorker();
    fetchSpy.mockImplementation(() => {
      const active = getRequestContext();
      if (active) active.sql = pool;
      throw new Error('boom');
    });

    const { ctx, scheduled } = fakeExecutionContext();
    const res = await worker.fetch(new Request('https://x/health'), {} as Env, ctx);

    // Non-DB throw → generic 503, and the opened pool is still released.
    expect(res.status).toBe(503);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(scheduled);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });
});
