import { describe, it, expect, afterEach, vi } from 'vitest';
import { probe, resolveProbeConfig } from '../src/probe';
import { classify } from '../src/classify';

afterEach(() => vi.unstubAllGlobals());

describe('probe — against a mocked endpoint', () => {
  it('healthy 200 ok → classifies healthy', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ status: 'ok', db: 'ok' }), { status: 200 }));
    const s = await probe({ url: 'https://x/api/health', timeoutMs: 1000 });
    expect(s.httpStatus).toBe(200);
    expect(s.bodyStatus).toBe('ok');
    expect(classify(s)).toBe('healthy');
  });

  it('503 degraded → failing sample, detail carries status', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ status: 'degraded', db: 'CONNECTION_DESTROYED' }), { status: 503 })
    );
    const s = await probe({ url: 'https://x/api/health', timeoutMs: 1000 });
    expect(s.httpStatus).toBe(503);
    expect(classify(s)).toBe('failing');
    expect(s.detail).toContain('503');
  });

  it('timeout → HTTP 000 failing sample (never throws)', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    const s = await probe({ url: 'https://x/api/health', timeoutMs: 10 });
    expect(s.httpStatus).toBe(0);
    expect(s.detail).toContain('HTTP 000');
    expect(s.detail).toContain('timeout');
    expect(classify(s)).toBe('failing');
  });

  it('a 200 with a non-JSON body → failing (bodyStatus null)', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>maintenance</html>', { status: 200 }));
    const s = await probe({ url: 'https://x/api/health', timeoutMs: 1000 });
    expect(s.httpStatus).toBe(200);
    expect(s.bodyStatus).toBeNull();
    expect(classify(s)).toBe('failing');
  });

  it('a network error (not an abort) → HTTP 000 failing sample', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network down');
    });
    const s = await probe({ url: 'https://x/api/health', timeoutMs: 1000 });
    expect(s.httpStatus).toBe(0);
    expect(s.detail).toContain('network error');
    expect(classify(s)).toBe('failing');
  });
});

describe('resolveProbeConfig', () => {
  it('defaults when unset', () => {
    const c = resolveProbeConfig({});
    expect(c.url).toBe('https://app.careerpin.app/api/health');
    expect(c.timeoutMs).toBe(10000);
  });
  it('honours overrides and rejects garbage timeout', () => {
    expect(resolveProbeConfig({ HEALTH_URL: 'https://y', PROBE_TIMEOUT_MS: '5000' })).toEqual({
      url: 'https://y',
      timeoutMs: 5000,
    });
    expect(resolveProbeConfig({ PROBE_TIMEOUT_MS: 'abc' }).timeoutMs).toBe(10000);
  });
});
