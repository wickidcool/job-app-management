/** Shared types and env surface for the careerpin uptime monitor (WIC-3311). */

export interface Env {
  /** KV namespace holding the single incident-state record. */
  MONITOR_STATE: KVNamespace;

  // --- Non-secret config (wrangler.jsonc `vars`) ---
  /** Full URL to probe. Default: https://app.careerpin.app/api/health */
  HEALTH_URL?: string;
  /** Consecutive failing fires before CRITICAL. Default: "4" (~3 min at 1/min). */
  FAILURE_THRESHOLD?: string;
  /** Per-probe timeout in ms. Default: "10000". */
  PROBE_TIMEOUT_MS?: string;
  /** Agent id to @-mention on the critical card. Default: the CTO. */
  CRITICAL_MENTION_AGENT_ID?: string;
  /** Agent id to assign the critical card to. Default: DevOps. */
  CRITICAL_ASSIGNEE_AGENT_ID?: string;
  /** Human label for the environment, used in alert subjects. Default: "careerpin prod". */
  ENV_LABEL?: string;
  /**
   * Opt-in for the `fetch` state-debug endpoint. Off by default: the live Worker URL would
   * otherwise expose incident state (no secrets) to anyone who finds it. Set to "1" to expose
   * it, e.g. temporarily during post-deploy verification. Default: disabled → 404.
   */
  DEBUG_ENDPOINT?: string;

  // --- Secrets (wrangler secret put; never committed) ---
  /** Resend API key. Required to send email alerts. */
  RESEND_API_KEY?: string;
  /** Verified Resend sender, e.g. careerpin-uptime@wickidcool.com. */
  ALERT_EMAIL_FROM?: string;
  /** Alert destination inbox (confirmed with the board). */
  ALERT_EMAIL_TO?: string;

  // Paperclip card-filing — EITHER the webhook path (preferred, least-privilege)...
  /** Routine webhook URL whose firing files the critical card. */
  PAPERCLIP_WEBHOOK_URL?: string;
  /** Optional bearer/shared-secret for the webhook, if the routine requires one. */
  PAPERCLIP_WEBHOOK_TOKEN?: string;
  // ...OR the scoped-API-key fallback.
  /** Paperclip API base, e.g. https://…  (no trailing /api). */
  PAPERCLIP_API_URL?: string;
  PAPERCLIP_COMPANY_ID?: string;
  /** Scoped Paperclip API key (fallback path only). */
  PAPERCLIP_API_KEY?: string;
}

/** The single record persisted in KV under INCIDENT_KEY. */
export interface IncidentState {
  /** Count of consecutive failing fires. Reset to 0 on any healthy sample. */
  consecutiveFailures: number;
  /** True once CRITICAL has been declared, until recovery. Drives alert de-dup. */
  incidentOpen: boolean;
  /** ISO timestamp of the first failing fire of the current run of failures. */
  firstFailureAt: string | null;
  /** ISO timestamp CRITICAL was declared (incidentOpen flipped true). */
  incidentDeclaredAt: string | null;
}

export const INCIDENT_KEY = 'incident';

export function defaultState(): IncidentState {
  return {
    consecutiveFailures: 0,
    incidentOpen: false,
    firstFailureAt: null,
    incidentDeclaredAt: null,
  };
}
