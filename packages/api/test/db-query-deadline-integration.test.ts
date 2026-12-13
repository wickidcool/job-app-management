import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types/env.js';

/**
 * WIC-3083 end-to-end: the two surfaces that must fail fast when a pool
 * connects and then wedges mid-query. Both mock a dependency and so run under
 * vi.resetModules() with dynamic imports — the worker binds a fresh
 * db/context.js (its own AsyncLocalStorage), so the active context is only
 * visible through that same fresh module.
 */

interface HealthBody {
  status: string;
  hyperdrive: boolean;
  db: string;
}

describe('/api/health is bounded when the pool wedges mid-query', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.doUnmock('../src/db/client.js');
  });

  it('returns a fast 503 degraded instead of hanging to the edge timeout', async () => {
    // getDb() hands back a db whose query never resolves — the wedge. The real
    // getDb opens a pool on the request context; we set ctx.sql below so the
    // deadline trip exercises the pool teardown too.
    vi.doMock('../src/db/client.js', () => ({
      getDb: () => ({ execute: () => new Promise(() => {}) }),
    }));

    const { buildApp } = await import('../src/app.js');
    const { runWithEnv, getRequestContext } = await import('../src/db/context.js');

    const app = buildApp();
    const end = vi.fn(() => Promise.resolve());
    const env: Env = {
      HYPERDRIVE: { connectionString: 'postgres://u:p@hd.example.invalid:5432/app' },
      DB_QUERY_DEADLINE_MS: '20',
    };

    const started = Date.now();
    const { httpStatus, body } = await runWithEnv(env, async () => {
      getRequestContext()!.sql = { end };
      const res = await app.fetch(
        new Request('https://health.example.invalid/api/health'),
        env as unknown as Record<string, unknown>
      );
      return { httpStatus: res.status, body: (await res.json()) as HealthBody };
    });

    expect(httpStatus).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.db).toMatch(/^query deadline exceeded: no query result within 20ms/);
    expect(body.db).not.toContain('connect deadline');
    // The wedged pool was torn down, not left dangling (WIC-2977).
    expect(end).toHaveBeenCalledWith({ timeout: 0 });
    // Bounded: nowhere near a 12s edge-timeout hang.
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('worker answers 503 + Retry-After on a statement_timeout', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.resetModules();
    vi.doMock('../src/app.js', () => ({ buildApp: () => ({ fetch: fetchSpy }) }));
  });
  afterEach(() => {
    vi.doUnmock('../src/app.js');
  });

  function fakeExecutionContext() {
    const scheduled: Promise<unknown>[] = [];
    return {
      ctx: {
        waitUntil: vi.fn((p: Promise<unknown>) => scheduled.push(Promise.resolve(p))),
        passThroughOnException: vi.fn(),
      } as unknown as ExecutionContext,
      scheduled,
    };
  }

  it('maps a cancelled stalled query to 503, does not retry it', async () => {
    const worker = (await import('../src/worker.js')).default;
    fetchSpy.mockImplementation(() => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
      });
    });

    const { ctx } = fakeExecutionContext();
    const res = await worker.fetch(new Request('https://x/api/applications'), {} as Env, ctx);

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(body.error.message).toMatch(/query timed out/i);
    // Answered once — not retried through the Hyperdrive-timeout loop.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
