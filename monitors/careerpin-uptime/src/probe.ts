/** One HTTP probe of the health endpoint, bounded by a timeout (WIC-3311). */

import type { Sample } from './classify';

const DEFAULT_URL = 'https://app.careerpin.app/api/health';
const DEFAULT_TIMEOUT_MS = 10_000;

export interface ProbeConfig {
  url: string;
  timeoutMs: number;
}

export function resolveProbeConfig(env: {
  HEALTH_URL?: string;
  PROBE_TIMEOUT_MS?: string;
}): ProbeConfig {
  const timeout = Number(env.PROBE_TIMEOUT_MS);
  return {
    url: env.HEALTH_URL || DEFAULT_URL,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

/**
 * Perform one probe. Never throws: a timeout or network error is converted into a
 * failing Sample with httpStatus 0 ("HTTP 000"), matching how the card frames a wedge.
 */
export async function probe(config: ProbeConfig): Promise<Sample> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const res = await fetch(config.url, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'user-agent': 'careerpin-uptime-monitor', accept: 'application/json' },
      cf: { cacheTtl: 0 },
    } as RequestInit);
    const elapsed = Date.now() - started;

    let bodyStatus: string | null = null;
    let bodyText = '';
    try {
      bodyText = await res.text();
      const parsed = JSON.parse(bodyText) as { status?: unknown };
      bodyStatus = typeof parsed.status === 'string' ? parsed.status : null;
    } catch {
      bodyStatus = null;
    }

    const bodySnippet = bodyText.slice(0, 120).replace(/\s+/g, ' ').trim();
    return {
      httpStatus: res.status,
      bodyStatus,
      detail: `HTTP ${res.status}${
        bodyStatus ? ` status=${bodyStatus}` : ''
      } in ${elapsed}ms${bodySnippet ? ` body="${bodySnippet}"` : ''}`,
    };
  } catch (err) {
    const elapsed = Date.now() - started;
    const aborted = controller.signal.aborted;
    const reason = aborted
      ? `timeout after ${elapsed}ms`
      : `network error: ${(err as Error)?.message ?? String(err)}`;
    return { httpStatus: 0, bodyStatus: null, detail: `HTTP 000 ${reason}` };
  } finally {
    clearTimeout(timer);
  }
}
