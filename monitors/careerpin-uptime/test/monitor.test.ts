import { describe, it, expect, beforeEach } from 'vitest';
import { runCheck, type RunResult } from '../src/monitor';
import type { AlertSink, DeliveryResult, IncidentDetails } from '../src/alert';
import type { Env } from '../src/types';
import type { Sample } from '../src/classify';

/** In-memory KV good enough for get/put. Counts puts so tests can assert write volume. */
class FakeKV {
  private m = new Map<string, string>();
  puts = 0;
  async get(k: string): Promise<string | null> {
    return this.m.get(k) ?? null;
  }
  async put(k: string, v: string): Promise<void> {
    this.puts += 1;
    this.m.set(k, v);
  }
}

function recordingSink() {
  const emails: IncidentDetails[] = [];
  const cards: IncidentDetails[] = [];
  const sink: AlertSink = {
    async sendEmail(d: IncidentDetails): Promise<DeliveryResult> {
      emails.push(d);
      return { channel: 'email', ok: true, info: 'ok' };
    },
    async fileCard(d: IncidentDetails): Promise<DeliveryResult> {
      cards.push(d);
      return { channel: 'card', ok: true, info: 'ok' };
    },
  };
  return { sink, emails, cards };
}

const HEALTHY: Sample = { httpStatus: 200, bodyStatus: 'ok', detail: 'HTTP 200 status=ok' };
const DEGRADED: Sample = { httpStatus: 503, bodyStatus: 'degraded', detail: 'HTTP 503 status=degraded' };
const ERR500: Sample = { httpStatus: 500, bodyStatus: null, detail: 'HTTP 500' };
const TIMEOUT: Sample = { httpStatus: 0, bodyStatus: null, detail: 'HTTP 000 timeout after 10000ms' };

const ENV = { FAILURE_THRESHOLD: '4', ENV_LABEL: 'careerpin prod' } as unknown as Env;

describe('runCheck — incident lifecycle', () => {
  let kv: FakeKV;
  let t: number;

  beforeEach(() => {
    kv = new FakeKV();
    t = Date.parse('2026-12-18T00:00:00.000Z');
  });

  /** Fire once with a given sample, advancing the clock by one minute each call. */
  async function fire(sink: AlertSink, sample: Sample): Promise<RunResult> {
    const now = new Date(t);
    t += 60_000;
    return runCheck(ENV, kv as unknown as KVNamespace, {
      sample: async () => sample,
      sink,
      now: () => now,
    });
  }

  it('Case 1 — sustained 5xx: ONE critical alert+card at the threshold, deduped after, recovery email on return', async () => {
    const { sink, emails, cards } = recordingSink();

    // fires 1..3 — below threshold → no alert
    for (let i = 0; i < 3; i++) {
      const r = await fire(sink, ERR500);
      expect(r.action).toBe('none');
      expect(r.outcome).toBe('failing');
    }
    expect(emails).toHaveLength(0);
    expect(cards).toHaveLength(0);

    // fire 4 — crosses threshold → CRITICAL declared: exactly one email + one card
    const r4 = await fire(sink, ERR500);
    expect(r4.action).toBe('critical_declared');
    expect(r4.state.incidentOpen).toBe(true);
    expect(r4.state.consecutiveFailures).toBe(4);
    expect(emails).toHaveLength(1);
    expect(cards).toHaveLength(1);
    expect(emails[0].kind).toBe('critical');
    expect(cards[0].kind).toBe('critical');

    // fires 5..7 — incident already open → NO further alerts (de-dup)
    for (let i = 0; i < 3; i++) {
      const r = await fire(sink, ERR500);
      expect(r.action).toBe('none');
    }
    expect(emails).toHaveLength(1); // still exactly one
    expect(cards).toHaveLength(1);

    // recovery — healthy sample → exactly one recovery email, no new card
    const rec = await fire(sink, HEALTHY);
    expect(rec.action).toBe('recovered');
    expect(rec.state.incidentOpen).toBe(false);
    expect(rec.state.consecutiveFailures).toBe(0);
    expect(emails).toHaveLength(2);
    expect(emails[1].kind).toBe('recovery');
    expect(cards).toHaveLength(1); // recovery NEVER files a card

    // steady healthy afterwards → silent
    const after = await fire(sink, HEALTHY);
    expect(after.action).toBe('none');
    expect(emails).toHaveLength(2);
  });

  it('Case 2 — sustained timeout (HTTP 000): declares CRITICAL the same way', async () => {
    const { sink, emails, cards } = recordingSink();
    let last: RunResult | undefined;
    for (let i = 0; i < 4; i++) last = await fire(sink, TIMEOUT);
    expect(last!.action).toBe('critical_declared');
    expect(emails).toHaveLength(1);
    expect(cards).toHaveLength(1);
    expect(emails[0].lastSampleDetail).toContain('HTTP 000');
  });

  it('Case 3 — self-healing 503: a single degraded fire that recovers never alerts', async () => {
    const { sink, emails, cards } = recordingSink();

    await fire(sink, HEALTHY);
    const degraded = await fire(sink, DEGRADED); // one failing fire, well below threshold
    expect(degraded.outcome).toBe('failing');
    expect(degraded.action).toBe('none');
    expect(degraded.state.consecutiveFailures).toBe(1);

    const healed = await fire(sink, HEALTHY); // recovers next minute
    expect(healed.action).toBe('none'); // no incident was ever open → not even a recovery
    expect(healed.state.consecutiveFailures).toBe(0);

    expect(emails).toHaveLength(0);
    expect(cards).toHaveLength(0);
  });

  it('Case 3b — a flapping 503 that resets below threshold each time never alerts', async () => {
    const { sink, emails } = recordingSink();
    // fail,fail,fail,heal repeated — never 4 in a row
    for (let cycle = 0; cycle < 3; cycle++) {
      for (let i = 0; i < 3; i++) await fire(sink, DEGRADED);
      const r = await fire(sink, HEALTHY);
      expect(r.state.consecutiveFailures).toBe(0);
    }
    expect(emails).toHaveLength(0);
  });

  it('Case 4 — steady healthy: never alerts', async () => {
    const { sink, emails, cards } = recordingSink();
    for (let i = 0; i < 10; i++) {
      const r = await fire(sink, HEALTHY);
      expect(r.outcome).toBe('healthy');
      expect(r.action).toBe('none');
    }
    expect(emails).toHaveLength(0);
    expect(cards).toHaveLength(0);
  });

  it('state persists across fires via KV (counter survives re-read)', async () => {
    const { sink } = recordingSink();
    await fire(sink, ERR500);
    await fire(sink, ERR500);
    const raw = await kv.get('incident');
    expect(JSON.parse(raw!).consecutiveFailures).toBe(2);
  });

  it('threshold is configurable (threshold=2 alerts on the 2nd failure)', async () => {
    const env2 = { FAILURE_THRESHOLD: '2' } as unknown as Env;
    const { sink, emails } = recordingSink();
    const now = new Date(t);
    await runCheck(env2, kv as unknown as KVNamespace, { sample: async () => ERR500, sink, now: () => now });
    const r2 = await runCheck(env2, kv as unknown as KVNamespace, {
      sample: async () => ERR500,
      sink,
      now: () => now,
    });
    expect(r2.action).toBe('critical_declared');
    expect(emails).toHaveLength(1);
  });

  it('corrupt KV state is treated as fresh (no throw)', async () => {
    await kv.put('incident', '{not valid json');
    const { sink } = recordingSink();
    const r = await fire(sink, HEALTHY);
    expect(r.outcome).toBe('healthy');
    expect(r.state.consecutiveFailures).toBe(0);
  });

  it('WIC-3754 — steady healthy performs ZERO KV writes (state never changes)', async () => {
    const { sink } = recordingSink();
    for (let i = 0; i < 10; i++) await fire(sink, HEALTHY);
    expect(kv.puts).toBe(0);
  });

  it('WIC-3754 — a failing fire that advances the counter DOES write', async () => {
    const { sink } = recordingSink();
    await fire(sink, HEALTHY); // healthy→healthy: no write
    expect(kv.puts).toBe(0);
    const r = await fire(sink, ERR500); // counter 0→1: state changed → write
    expect(r.state.consecutiveFailures).toBe(1);
    expect(kv.puts).toBe(1);
  });

  it('WIC-3754 — open and recover transitions each write exactly once; de-dup fires do not', async () => {
    const { sink } = recordingSink();
    // fires 1..3 advance the counter → 3 writes
    for (let i = 0; i < 3; i++) await fire(sink, ERR500);
    expect(kv.puts).toBe(3);
    // fire 4 crosses threshold → incident opens (state changes) → 1 write
    const r4 = await fire(sink, ERR500);
    expect(r4.action).toBe('critical_declared');
    expect(kv.puts).toBe(4);
    // fires 5..7 already-open, counter advances → still writes each (counter changed)
    for (let i = 0; i < 3; i++) await fire(sink, ERR500);
    expect(kv.puts).toBe(7);
    // recovery flips incidentOpen true→false and resets counter → 1 write
    const rec = await fire(sink, HEALTHY);
    expect(rec.action).toBe('recovered');
    expect(kv.puts).toBe(8);
    // steady healthy afterwards → no further writes
    for (let i = 0; i < 5; i++) await fire(sink, HEALTHY);
    expect(kv.puts).toBe(8);
  });

  it('WIC-3754 — delivery-retry path still writes (counter advanced even though incident stayed closed)', async () => {
    const emails: IncidentDetails[] = [];
    const cards: IncidentDetails[] = [];
    const sink: AlertSink = {
      async sendEmail(d) {
        emails.push(d);
        return { channel: 'email', ok: false, info: 'boom' };
      },
      async fileCard(d) {
        cards.push(d);
        return { channel: 'card', ok: false, info: 'boom' };
      },
    };
    for (let i = 0; i < 3; i++) await fire(sink, ERR500);
    expect(kv.puts).toBe(3);
    // fire 4: both channels fail → incidentOpen stays false BUT counter advanced to 4 → must write
    const r4 = await fire(sink, ERR500);
    expect(r4.action).toBe('critical_delivery_failed');
    expect(r4.state.incidentOpen).toBe(false);
    expect(r4.state.consecutiveFailures).toBe(4);
    expect(kv.puts).toBe(4);
  });

  it('per-incident dedup — a second wedge after recovery re-alerts with a fresh card', async () => {
    const { sink, emails, cards } = recordingSink();
    for (let i = 0; i < 4; i++) await fire(sink, ERR500); // incident 1 → critical
    await fire(sink, HEALTHY); // recovery 1
    expect(emails).toHaveLength(2);
    expect(cards).toHaveLength(1);
    for (let i = 0; i < 4; i++) await fire(sink, ERR500); // incident 2 → fresh critical
    const rec2 = await fire(sink, HEALTHY); // recovery 2
    expect(rec2.action).toBe('recovered');
    expect(cards).toHaveLength(2); // a NEW card for the new incident
    expect(emails).toHaveLength(4); // crit1, rec1, crit2, rec2
  });

  it('item 1 — both channels failing at threshold does NOT open the incident; next fire retries and alerts once', async () => {
    // A sink whose delivery can be toggled from failing to succeeding.
    let deliver = false;
    const emails: IncidentDetails[] = [];
    const cards: IncidentDetails[] = [];
    const sink: AlertSink = {
      async sendEmail(d) {
        if (deliver) emails.push(d);
        return { channel: 'email', ok: deliver, info: deliver ? 'ok' : 'boom' };
      },
      async fileCard(d) {
        if (deliver) cards.push(d);
        return { channel: 'card', ok: deliver, info: deliver ? 'ok' : 'boom' };
      },
    };

    // fire 4 crosses the threshold but BOTH channels fail → incident must stay closed so a
    // later fire can retry, rather than de-duping an alert nobody ever received.
    for (let i = 0; i < 3; i++) await fire(sink, ERR500);
    const r4 = await fire(sink, ERR500);
    expect(r4.action).toBe('critical_delivery_failed');
    expect(r4.state.incidentOpen).toBe(false);
    expect(r4.state.incidentDeclaredAt).toBeNull();
    expect(r4.state.consecutiveFailures).toBe(4);
    expect(emails).toHaveLength(0);
    expect(cards).toHaveLength(0);

    // next fire, delivery now works → the retry declares CRITICAL exactly once.
    deliver = true;
    const r5 = await fire(sink, ERR500);
    expect(r5.action).toBe('critical_declared');
    expect(r5.state.incidentOpen).toBe(true);
    expect(emails).toHaveLength(1);
    expect(cards).toHaveLength(1);

    // subsequent failing fire is de-duped (no second alert).
    const r6 = await fire(sink, ERR500);
    expect(r6.action).toBe('none');
    expect(emails).toHaveLength(1);
    expect(cards).toHaveLength(1);
  });

  it('item 1 — a single successful channel (email ok, card down) still opens the incident', async () => {
    const emails: IncidentDetails[] = [];
    const sink: AlertSink = {
      async sendEmail(d) {
        emails.push(d);
        return { channel: 'email', ok: true, info: 'ok' };
      },
      async fileCard() {
        return { channel: 'card', ok: false, info: 'webhook 503' };
      },
    };
    for (let i = 0; i < 4; i++) await fire(sink, ERR500);
    const raw = await kv.get('incident');
    expect(JSON.parse(raw!).incidentOpen).toBe(true);
    expect(emails).toHaveLength(1); // the alert reached the operator via ≥1 channel
  });
});
