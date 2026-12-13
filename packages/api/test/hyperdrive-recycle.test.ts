import { describe, expect, it, vi } from 'vitest';
import {
  handleRecycleTick,
  restartHyperdrivePool,
  HEALTH_CRON,
  PROACTIVE_CRON,
  PREVIEW_HYPERDRIVE_CONFIG_ID,
  type RecycleDeps,
  type RecycleEnv,
  type RestartResult,
} from '../src/scheduled/hyperdrive-recycle.js';

const PROD_ENV: RecycleEnv = {
  HYPERDRIVE_CONFIG_ID: 'e377f34016834bdab7f34ce2c629128d',
  CLOUDFLARE_ACCOUNT_ID: '23fac1cfe2cb8001183c25e5f61e7b3f',
  HYPERDRIVE_RESTART_TOKEN: 'tok_test',
};

function deps(over: Partial<RecycleDeps> = {}): {
  deps: RecycleDeps;
  logs: Record<string, unknown>[];
} {
  const logs: Record<string, unknown>[] = [];
  const base: RecycleDeps = {
    probe: vi.fn(async () => 'ok' as const),
    restart: vi.fn(async (): Promise<RestartResult> => ({ ok: true, httpStatus: 200 })),
    log: (line) => logs.push(line),
    now: () => 0,
    ...over,
  };
  return { deps: base, logs };
}

describe('handleRecycleTick', () => {
  it('proactive cron restarts unconditionally without probing', async () => {
    const { deps: d, logs } = deps();
    const action = await handleRecycleTick(PROACTIVE_CRON, PROD_ENV, d);
    expect(action).toBe('proactive_restart');
    expect(d.restart).toHaveBeenCalledTimes(1);
    expect(d.probe).not.toHaveBeenCalled();
    expect(logs[0]).toMatchObject({
      action: 'proactive_restart',
      restart_ok: true,
      restart_http: 200,
    });
  });

  it('health cron with a healthy pool does NOT restart', async () => {
    const { deps: d, logs } = deps({ probe: vi.fn(async () => 'ok' as const) });
    const action = await handleRecycleTick(HEALTH_CRON, PROD_ENV, d);
    expect(action).toBe('health_ok');
    expect(d.probe).toHaveBeenCalledTimes(1);
    expect(d.restart).not.toHaveBeenCalled();
    expect(logs[0]).toMatchObject({ action: 'health_ok', probe: 'ok' });
  });

  it('health cron with a wedged pool restarts (event-driven recovery)', async () => {
    const { deps: d, logs } = deps({ probe: vi.fn(async () => 'wedged' as const) });
    const action = await handleRecycleTick(HEALTH_CRON, PROD_ENV, d);
    expect(action).toBe('health_restart');
    expect(d.restart).toHaveBeenCalledTimes(1);
    expect(logs[0]).toMatchObject({ action: 'health_restart', probe: 'wedged', restart_ok: true });
  });

  it('refuses to restart the PREVIEW config id', async () => {
    const { deps: d } = deps();
    const env = { ...PROD_ENV, HYPERDRIVE_CONFIG_ID: PREVIEW_HYPERDRIVE_CONFIG_ID };
    const action = await handleRecycleTick(PROACTIVE_CRON, env, d);
    expect(action).toBe('skipped');
    expect(d.restart).not.toHaveBeenCalled();
  });

  it.each([
    ['HYPERDRIVE_CONFIG_ID'],
    ['CLOUDFLARE_ACCOUNT_ID'],
    ['HYPERDRIVE_RESTART_TOKEN'],
  ] as const)('no-ops (skipped) when %s is absent', async (missing) => {
    const { deps: d } = deps();
    const env = { ...PROD_ENV, [missing]: undefined } as RecycleEnv;
    const action = await handleRecycleTick(HEALTH_CRON, env, d);
    expect(action).toBe('skipped');
    expect(d.restart).not.toHaveBeenCalled();
    expect(d.probe).not.toHaveBeenCalled();
  });

  it('passes the resolved credentials through to restart', async () => {
    const restart = vi.fn(async (): Promise<RestartResult> => ({ ok: true, httpStatus: 200 }));
    const { deps: d } = deps({ restart });
    await handleRecycleTick(PROACTIVE_CRON, PROD_ENV, d);
    expect(restart).toHaveBeenCalledWith({
      HYPERDRIVE_CONFIG_ID: PROD_ENV.HYPERDRIVE_CONFIG_ID,
      CLOUDFLARE_ACCOUNT_ID: PROD_ENV.CLOUDFLARE_ACCOUNT_ID,
      HYPERDRIVE_RESTART_TOKEN: PROD_ENV.HYPERDRIVE_RESTART_TOKEN,
    });
  });

  it('logs a failed restart without throwing', async () => {
    const { deps: d, logs } = deps({
      restart: vi.fn(
        async (): Promise<RestartResult> => ({
          ok: false,
          httpStatus: 403,
          detail: '[9109] bad scope',
        })
      ),
    });
    const action = await handleRecycleTick(PROACTIVE_CRON, PROD_ENV, d);
    expect(action).toBe('proactive_restart');
    expect(logs[0]).toMatchObject({
      restart_ok: false,
      restart_http: 403,
      restart_detail: '[9109] bad scope',
    });
  });
});

describe('restartHyperdrivePool', () => {
  const resolved = {
    HYPERDRIVE_CONFIG_ID: 'cfg',
    CLOUDFLARE_ACCOUNT_ID: 'acct',
    HYPERDRIVE_RESTART_TOKEN: 'tok',
  };

  it('POSTs the restart endpoint with bearer auth and reports success', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ success: true, result: {} }), { status: 200 })
    );
    const res = await restartHyperdrivePool(resolved, fetchImpl as unknown as typeof fetch);
    expect(res).toEqual({ ok: true, httpStatus: 200, detail: undefined });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct/hyperdrive/configs/cfg/restart'
    );
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('reports success:false bodies as not ok with the error detail', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ code: 9109, message: 'no scope' }] }),
          { status: 200 }
        )
    );
    const res = await restartHyperdrivePool(resolved, fetchImpl as unknown as typeof fetch);
    expect(res.ok).toBe(false);
    expect(res.httpStatus).toBe(200);
    expect(res.detail).toBe('[9109] no scope');
  });

  it('reports a thrown fetch as httpStatus 0 without throwing', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    const res = await restartHyperdrivePool(resolved, fetchImpl as unknown as typeof fetch);
    expect(res).toMatchObject({ ok: false, httpStatus: 0, detail: 'network down' });
  });
});
