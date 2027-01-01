/** Core monitor logic: sample → update KV state → decide alerts (WIC-3311). */

import { classify, type Sample, type SampleOutcome } from './classify';
import type { AlertSink, DeliveryResult, IncidentDetails } from './alert';
import { INCIDENT_KEY, defaultState, type Env, type IncidentState } from './types';
import { resolveProbeConfig } from './probe';

const DEFAULT_THRESHOLD = 4;

export interface RunDeps {
  sample: () => Promise<Sample>;
  sink: AlertSink;
  now: () => Date;
}

export type RunAction = 'none' | 'critical_declared' | 'critical_delivery_failed' | 'recovered';

export interface RunResult {
  outcome: SampleOutcome;
  action: RunAction;
  state: IncidentState;
  deliveries: DeliveryResult[];
  sampleDetail: string;
}

export function resolveThreshold(env: Env): number {
  const n = Number(env.FAILURE_THRESHOLD);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_THRESHOLD;
}

async function readState(store: KVNamespace): Promise<IncidentState> {
  try {
    // NOTE (KV eventual consistency — accepted limitation, WIC-3313 review item 2):
    // Workers KV is read-your-write only within a single edge location and the read is
    // edge-cached (min cacheTtl 60s). At a 1/min cadence a fire can read a slightly stale
    // `incidentOpen`/counter. The de-dup gate below plus the retry-on-delivery-failure path
    // bound the worst case to a possible DUPLICATE alert (or a one-fire-late declaration) —
    // never a MISSED one. Full elimination is not possible with KV; a Durable Object would be
    // required and is overkill for a 1/min single-key alarm. Documented, not mitigated.
    const raw = await store.get(INCIDENT_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw) as Partial<IncidentState>;
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

/**
 * Structural equality over all four IncidentState fields. Explicit field-by-field
 * (rather than JSON.stringify) so TypeScript flags any future field added to
 * IncidentState that is not accounted for here.
 */
function stateEquals(a: IncidentState, b: IncidentState): boolean {
  return (
    a.consecutiveFailures === b.consecutiveFailures &&
    a.incidentOpen === b.incidentOpen &&
    a.firstFailureAt === b.firstFailureAt &&
    a.incidentDeclaredAt === b.incidentDeclaredAt
  );
}

function durationText(fromIso: string | null, now: Date): string | null {
  if (!fromIso) return null;
  const start = Date.parse(fromIso);
  if (!Number.isFinite(start)) return null;
  const secs = Math.max(0, Math.round((now.getTime() - start) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/**
 * Run one monitor fire. Pure w.r.t. injected deps (sampler / sink / clock) so it is
 * fully testable without network or a real KV. State is persisted to `store` on exit.
 *
 * De-dup invariant: an alert email + card is sent EXACTLY on the false→true
 * `incidentOpen` transition, and a single recovery email EXACTLY on true→false.
 * Every other fire (below threshold, or already-open) only advances the counter.
 */
export async function runCheck(env: Env, store: KVNamespace, deps: RunDeps): Promise<RunResult> {
  const threshold = resolveThreshold(env);
  const { url } = resolveProbeConfig(env);
  const envLabel = env.ENV_LABEL || 'careerpin prod';
  const prev = await readState(store);

  const sample = await deps.sample();
  const outcome = classify(sample);
  const now = deps.now();
  const nowIso = now.toISOString();

  const deliveries: DeliveryResult[] = [];
  let action: RunAction = 'none';
  let next: IncidentState;

  const baseDetails = (
    kind: IncidentDetails['kind'],
    consecutive: number,
    firstFailureAt: string | null,
    incidentDeclaredAt: string | null,
    startForDuration: string | null
  ): IncidentDetails => ({
    envLabel,
    kind,
    healthUrl: url,
    firstFailureAt,
    incidentDeclaredAt,
    consecutiveFailures: consecutive,
    threshold,
    lastSampleDetail: sample.detail,
    nowIso,
    durationText: durationText(startForDuration, now),
  });

  if (outcome === 'healthy') {
    if (prev.incidentOpen) {
      action = 'recovered';
      deliveries.push(
        await deps.sink.sendEmail(
          baseDetails('recovery', prev.consecutiveFailures, prev.firstFailureAt, prev.incidentDeclaredAt, prev.incidentDeclaredAt)
        )
      );
    }
    next = defaultState();
  } else {
    const consecutive = prev.consecutiveFailures + 1;
    const firstFailureAt = prev.firstFailureAt ?? nowIso;

    if (!prev.incidentOpen && consecutive >= threshold) {
      const details = baseDetails('critical', consecutive, firstFailureAt, nowIso, firstFailureAt);
      deliveries.push(await deps.sink.sendEmail(details));
      deliveries.push(await deps.sink.fileCard(details));
      // Only OPEN the incident (which arms de-dup) once at least one channel actually
      // delivered. If BOTH email and card fail — e.g. a transient Resend/webhook hiccup at
      // the exact threshold-crossing minute — we leave `incidentOpen` false so the NEXT fire
      // re-attempts delivery, instead of silently de-duping an alert nobody received. This is
      // the one failure mode an alerter must not have (WIC-3313 review item 1).
      const delivered = deliveries.some((d) => d.ok);
      if (delivered) {
        action = 'critical_declared';
        next = {
          consecutiveFailures: consecutive,
          incidentOpen: true,
          firstFailureAt,
          incidentDeclaredAt: nowIso,
        };
      } else {
        action = 'critical_delivery_failed';
        next = {
          consecutiveFailures: consecutive,
          incidentOpen: false,
          firstFailureAt,
          incidentDeclaredAt: null,
        };
      }
    } else {
      // Below threshold, or an incident is already open: advance the counter only.
      next = {
        consecutiveFailures: consecutive,
        incidentOpen: prev.incidentOpen,
        firstFailureAt,
        incidentDeclaredAt: prev.incidentDeclaredAt,
      };
    }
  }

  // Persist ONLY when the state actually changed. Cloudflare KV free tier allows 1,000
  // writes/day; this monitor fires every minute (1,440/day). The overwhelmingly common
  // "healthy, already-healthy" fire leaves `next` identical to `prev`, so skipping the
  // write there drops steady-state writes to ~0/day (reads are unaffected, ~1,440/day,
  // well under the 100k read limit). Writes now happen only while a failure counter is
  // advancing or on an incident open/recover transition — all of which change `next`,
  // so the de-dup and delivery-retry invariants above are preserved (WIC-3754).
  if (!stateEquals(prev, next)) {
    await store.put(INCIDENT_KEY, JSON.stringify(next));
  }
  return { outcome, action, state: next, deliveries, sampleDetail: sample.detail };
}
