/**
 * Pure classification of a single /api/health probe (WIC-3311).
 *
 * The careerpin prod health endpoint (packages/api/src/app.ts) answers:
 *   - HEALTHY  : HTTP 200  {"status":"ok", ...}
 *   - DEGRADED : HTTP 503  {"status":"degraded", "db": "<error>"}
 *   - WEDGE    : no response — the request hangs past our client timeout, which
 *                curl/monitors render as "HTTP 000". Modelled here as httpStatus 0.
 *
 * A SINGLE sample is only ever "healthy" or "failing". Sustained-wedge detection
 * (counting consecutive failing samples across a window) lives in monitor.ts — this
 * module is deliberately stateless and side-effect free so it is trivially testable.
 */

export type SampleOutcome = 'healthy' | 'failing';

export interface Sample {
  /** HTTP status code. 0 means timeout / connection failure (curl "HTTP 000"). */
  httpStatus: number;
  /**
   * The `status` field parsed from the JSON body, when the body was valid JSON and
   * carried one. `null` when there was no body, it was not JSON, or it lacked `status`.
   */
  bodyStatus: string | null;
  /** Human-readable one-liner for the alert (e.g. "HTTP 000 timeout after 10013ms"). */
  detail: string;
}

/**
 * HEALTHY iff the endpoint returned HTTP 200 AND the body self-reports `status: "ok"`.
 *
 * Everything else is a failing sample: a timeout (httpStatus 0), any 5xx including the
 * 503 `degraded`, any other non-200, or a 200 whose body does not say `ok` (a shape the
 * endpoint should never emit, but treating it as failing is the safe direction).
 *
 * A self-healing 503 is still classified `failing` here — that is correct. It does not
 * become an ALERT unless it persists across the whole threshold window (monitor.ts), so
 * a transient degraded that recovers the next minute never reaches the alert path.
 */
export function classify(sample: Sample): SampleOutcome {
  if (sample.httpStatus === 200 && sample.bodyStatus === 'ok') {
    return 'healthy';
  }
  return 'failing';
}
