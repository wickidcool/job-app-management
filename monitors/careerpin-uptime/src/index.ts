/**
 * careerpin-uptime-monitor — external uptime alarm for app.careerpin.app/api/health.
 *
 * A SEPARATE Cloudflare Worker (not the jobtrail prod Worker) on a 1-minute Cron. Each
 * fire takes one bounded sample, updates KV incident state, and alerts ONCE on the
 * transition into a sustained wedge (≥ FAILURE_THRESHOLD consecutive failing fires) via
 * Resend email + a Paperclip critical card, and once more on recovery. See WIC-3311.
 */

import { makeSink } from './alert';
import { runCheck } from './monitor';
import { probe, resolveProbeConfig } from './probe';
import { INCIDENT_KEY, defaultState, type Env } from './types';

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const config = resolveProbeConfig(env);
    const run = runCheck(env, env.MONITOR_STATE, {
      sample: () => probe(config),
      sink: makeSink(env),
      now: () => new Date(),
    }).then((result) => {
      // Structured line for `wrangler tail` / observability.
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          outcome: result.outcome,
          action: result.action,
          consecutiveFailures: result.state.consecutiveFailures,
          incidentOpen: result.state.incidentOpen,
          sample: result.sampleDetail,
          deliveries: result.deliveries,
        })
      );
    });
    ctx.waitUntil(run);
    await run;
  },

  /**
   * Non-secret debug surface: returns the current incident state as JSON. Useful for
   * verifying the alarm end-to-end. Exposes no secrets, but is OFF by default so the public
   * `*.workers.dev` URL does not leak incident state — enable with the `DEBUG_ENDPOINT=1`
   * var (e.g. temporarily during post-deploy verification). See WIC-3313 review item 5.
   */
  async fetch(_req: Request, env: Env): Promise<Response> {
    if (env.DEBUG_ENDPOINT !== '1') {
      return new Response('not found', { status: 404 });
    }
    let state = defaultState();
    try {
      const raw = await env.MONITOR_STATE.get(INCIDENT_KEY);
      if (raw) state = { ...state, ...JSON.parse(raw) };
    } catch {
      /* fall back to default */
    }
    return Response.json({
      monitor: 'careerpin-uptime-monitor',
      target: resolveProbeConfig(env).url,
      state,
    });
  },
};
