import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_QUERY_DEADLINE_MS,
  DatabaseUnreachableError,
  describeDbFailure,
  isDatabaseUnreachable,
  raceDbDeadline,
  resolveQueryDeadlineMs,
  type Timers,
} from '../src/db/connect-bound.js';
import { isStatementTimeout } from '../src/db/hyperdrive.js';
import { createRequestContext } from '../src/db/context.js';
import type { RequestContext } from '../src/db/context.js';
import type { Env } from '../src/types/env.js';

/**
 * WIC-3083. The connect deadline (`createConnectBound`) is disarmed on the first
 * ParameterStatus, so it cannot see a pool that connects and then wedges
 * mid-query — the request hangs to the edge timeout and the client gets nothing
 * (HTTP 000). `raceDbDeadline` bounds that query, and `/api/health` uses it so
 * the monitored surface the WIC-3082/WIC-3036 auto-repair keys on can never
 * hang. These tests pin the mechanism and the three error classifications it
 * flows through.
 */

/** A hand-fired timer so a deadline trip is deterministic, not wall-clock. */
function controllableTimers(): { timers: Timers; fire: () => void; cleared: () => boolean } {
  let fn: (() => void) | undefined;
  let cleared = false;
  return {
    timers: {
      setTimeout: (f: () => void) => {
        fn = f;
        return 1;
      },
      clearTimeout: () => {
        cleared = true;
      },
    },
    fire: () => fn?.(),
    cleared: () => cleared,
  };
}

/** The slice of a postgres-js pool the circuit teardown touches, with a spy. */
function fakePool() {
  const end = vi.fn(() => Promise.resolve());
  return { end };
}

function ctxWithPool(): { ctx: RequestContext; pool: ReturnType<typeof fakePool> } {
  const ctx = createRequestContext({} as Env);
  const pool = fakePool();
  ctx.sql = pool;
  return { ctx, pool };
}

describe('resolveQueryDeadlineMs (WIC-3083)', () => {
  it('falls back to the default on undefined, blank, and whitespace', () => {
    expect(resolveQueryDeadlineMs(undefined)).toBe(DEFAULT_QUERY_DEADLINE_MS);
    expect(resolveQueryDeadlineMs('')).toBe(DEFAULT_QUERY_DEADLINE_MS);
    expect(resolveQueryDeadlineMs('   ')).toBe(DEFAULT_QUERY_DEADLINE_MS);
    expect(resolveQueryDeadlineMs('\n')).toBe(DEFAULT_QUERY_DEADLINE_MS);
  });

  it('falls back on an unparseable or negative value', () => {
    expect(resolveQueryDeadlineMs('nope')).toBe(DEFAULT_QUERY_DEADLINE_MS);
    expect(resolveQueryDeadlineMs('-5')).toBe(DEFAULT_QUERY_DEADLINE_MS);
  });

  it('honours an explicit value, including the instant-trip zero', () => {
    expect(resolveQueryDeadlineMs('250')).toBe(250);
    // `0` is a meaningful setting (arm on the first macrotask), not a blank.
    expect(resolveQueryDeadlineMs('0')).toBe(0);
  });
});

describe('raceDbDeadline (WIC-3083)', () => {
  it('returns the op result and clears the timer when the op wins', async () => {
    const { ctx } = ctxWithPool();
    const t = controllableTimers();

    await expect(raceDbDeadline(ctx, Promise.resolve('row'), 3000, t.timers)).resolves.toBe('row');

    expect(t.cleared()).toBe(true);
    expect(ctx.dbUnreachable).toBeUndefined();
    expect(ctx.sql).toBeDefined(); // circuit never opened
  });

  it('propagates an op rejection without opening the circuit', async () => {
    const { ctx, pool } = ctxWithPool();
    const t = controllableTimers();

    await expect(
      raceDbDeadline(ctx, Promise.reject(new Error('boom')), 3000, t.timers)
    ).rejects.toThrow('boom');

    expect(ctx.dbUnreachable).toBeUndefined();
    expect(pool.end).not.toHaveBeenCalled();
    expect(t.cleared()).toBe(true);
  });

  it('on timeout trips the circuit, tears the pool down, and rejects unreachable', async () => {
    const { ctx, pool } = ctxWithPool();
    const t = controllableTimers();

    const hang = new Promise<never>(() => {});
    const p = raceDbDeadline(ctx, hang, 3000, t.timers);
    t.fire(); // the deadline expires

    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(DatabaseUnreachableError);
    expect(isDatabaseUnreachable(err)).toBe(true);
    expect((err as DatabaseUnreachableError).detail).toBe('no query result within 3000ms');
    // The pool is torn down (abandons the wedged query, no leak — WIC-2977).
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(pool.end).toHaveBeenCalledWith({ timeout: 0 });
    expect(ctx.sql).toBeUndefined();
    expect(ctx.dbUnreachable).toBe(err);
  });

  it('opens the circuit even when no pool is present to tear down', async () => {
    const ctx = createRequestContext({} as Env); // no ctx.sql
    const t = controllableTimers();

    const p = raceDbDeadline(ctx, new Promise<never>(() => {}), 3000, t.timers);
    t.fire();

    await expect(p).rejects.toBeInstanceOf(DatabaseUnreachableError);
    expect(ctx.dbUnreachable).toBeInstanceOf(DatabaseUnreachableError);
  });

  it('does not re-open a circuit the connect deadline already tripped', async () => {
    const { ctx, pool } = ctxWithPool();
    const prior = new DatabaseUnreachableError('no connection within 1500ms');
    ctx.dbUnreachable = prior;
    const t = controllableTimers();

    const p = raceDbDeadline(ctx, new Promise<never>(() => {}), 3000, t.timers);
    t.fire();

    const err = await p.catch((e) => e);
    // Rejects with the first cause; tripDbCircuit keeps the earlier error.
    expect(err).toBe(prior);
  });
});

describe('describeDbFailure picks the phase verb (WIC-3083 / WIC-2163)', () => {
  it('reports a query-phase trip as "query deadline exceeded", not connect', () => {
    const ctx = { dbUnreachable: new DatabaseUnreachableError('no query result within 3000ms') };
    const rendered = describeDbFailure(ctx.dbUnreachable, ctx as RequestContext);
    expect(rendered).toBe('query deadline exceeded: no query result within 3000ms');
    expect(rendered).not.toContain('connect deadline');
  });

  it('leaves the connect-phase string unchanged', () => {
    const ctx = { dbUnreachable: new DatabaseUnreachableError('no connection within 1500ms') };
    const rendered = describeDbFailure(ctx.dbUnreachable, ctx as RequestContext);
    expect(rendered).toBe('connect deadline exceeded: no connection within 1500ms');
  });
});

describe('isStatementTimeout (WIC-3083)', () => {
  it('matches the Postgres SQLSTATE code', () => {
    expect(isStatementTimeout(Object.assign(new Error('whatever'), { code: '57014' }))).toBe(true);
  });

  it('matches the stable message text as a fallback', () => {
    expect(isStatementTimeout(new Error('canceling statement due to statement timeout'))).toBe(
      true
    );
  });

  it('does not match ordinary errors', () => {
    expect(isStatementTimeout(new Error('syntax error at or near'))).toBe(false);
    expect(isStatementTimeout(Object.assign(new Error('x'), { code: '23505' }))).toBe(false);
    expect(isStatementTimeout('not an error')).toBe(false);
  });
});
