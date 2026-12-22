/** Alert delivery: Resend email (primary) + Paperclip critical card (WIC-3311). */

import type { Env } from './types';

export type AlertKind = 'critical' | 'recovery';

export interface IncidentDetails {
  envLabel: string;
  kind: AlertKind;
  healthUrl: string;
  firstFailureAt: string | null;
  incidentDeclaredAt: string | null;
  consecutiveFailures: number;
  threshold: number;
  lastSampleDetail: string;
  nowIso: string;
  /** Human duration string, e.g. "4m 12s", when derivable. */
  durationText: string | null;
}

export interface DeliveryResult {
  channel: 'email' | 'card';
  ok: boolean;
  info: string;
}

/**
 * A sink the monitor calls on a state transition. Separated behind an interface so the
 * monitor core can be tested against a fake sink with no network.
 */
export interface AlertSink {
  sendEmail(details: IncidentDetails): Promise<DeliveryResult>;
  /** Only invoked for `critical`. Recovery never files a card. */
  fileCard(details: IncidentDetails): Promise<DeliveryResult>;
}

const DEFAULT_MENTION = '391fb7d1-0a9f-4d3a-ae11-d81e7d15215d'; // CTO
const DEFAULT_ASSIGNEE = '288abc97-28c2-46af-9291-80506c2f285b'; // DevOps

function subjectFor(d: IncidentDetails): string {
  return d.kind === 'critical'
    ? `[CRITICAL] ${d.envLabel} /api/health sustained wedge`
    : `[RESOLVED] ${d.envLabel} /api/health recovered`;
}

function emailText(d: IncidentDetails): string {
  // Built by conditional push (not a blanket blank-line filter) so intended blank spacer
  // lines survive while the OPTIONAL duration line is omitted when absent (WIC-3313 item 3).
  if (d.kind === 'critical') {
    const lines = [
      `SUSTAINED WEDGE on ${d.envLabel}.`,
      ``,
      `Target:            ${d.healthUrl}`,
      `First failing fire: ${d.firstFailureAt ?? 'unknown'}`,
      `Declared CRITICAL:  ${d.incidentDeclaredAt ?? d.nowIso}`,
      `Consecutive fails:  ${d.consecutiveFailures} (threshold ${d.threshold})`,
    ];
    if (d.durationText) lines.push(`Open for:          ${d.durationText}`);
    lines.push(
      `Last sample:       ${d.lastSampleDetail}`,
      ``,
      `This sustained wedge did NOT self-recover within the window.`,
      `Manual intervention likely required. Production connects directly to the Supabase`,
      `transaction pooler (:6543) via DATABASE_URL — there is no Hyperdrive layer to restart.`,
      `Check the Supabase pooler / Postgres connection health (WIC-3428).`
    );
    return lines.join('\n');
  }
  const lines = [
    `RECOVERED: ${d.envLabel} /api/health is returning 200 ok again.`,
    ``,
    `Target:            ${d.healthUrl}`,
    `Incident opened:   ${d.incidentDeclaredAt ?? 'unknown'}`,
    `Recovered at:      ${d.nowIso}`,
  ];
  if (d.durationText) lines.push(`Total duration:    ${d.durationText}`);
  return lines.join('\n');
}

function cardBody(d: IncidentDetails, mentionId: string): string {
  // The @-mention links by agent id; the bracket label is display-only. Keep the "CTO" label
  // truthful only when the id is the default CTO, else a neutral label (WIC-3313 item 4).
  const mentionLabel = mentionId === DEFAULT_MENTION ? 'CTO' : 'on-call';
  const mention = `[@${mentionLabel}](agent://${mentionId})`;
  const lines = [
    `## 🔴 careerpin prod sustained wedge — automated alert from careerpin-uptime-monitor`,
    ``,
    `${mention} — the external uptime monitor (CF Worker Cron) detected a **sustained** ${d.envLabel} \`/api/health\` wedge that did **not** self-recover.`,
    ``,
    `- **Target:** \`${d.healthUrl}\``,
    `- **First failing fire:** ${d.firstFailureAt ?? 'unknown'}`,
    `- **Declared CRITICAL:** ${d.incidentDeclaredAt ?? d.nowIso}`,
    `- **Consecutive failures:** ${d.consecutiveFailures} (threshold ${d.threshold}, ~1/min cadence)`,
  ];
  if (d.durationText) lines.push(`- **Open for:** ${d.durationText}`);
  lines.push(
    `- **Last sample:** \`${d.lastSampleDetail}\``,
    ``,
    `Production connects directly to the Supabase transaction pooler (\`:6543\`) via \`DATABASE_URL\` — there is no Hyperdrive layer to restart (WIC-3428). Check Supabase pooler / Postgres connection health (e.g. \`pg_stat_activity\`, Supavisor client-connection ceiling). This card was filed automatically; a recovery email is sent when the endpoint returns 200 ok again.`
  );
  return lines.join('\n');
}

/** Build the real env-backed sink. */
export function makeSink(env: Env): AlertSink {
  const mentionId = env.CRITICAL_MENTION_AGENT_ID || DEFAULT_MENTION;
  return {
    async sendEmail(d: IncidentDetails): Promise<DeliveryResult> {
      if (!env.RESEND_API_KEY || !env.ALERT_EMAIL_FROM || !env.ALERT_EMAIL_TO) {
        return {
          channel: 'email',
          ok: false,
          info: 'email not configured (RESEND_API_KEY/ALERT_EMAIL_FROM/ALERT_EMAIL_TO)',
        };
      }
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.RESEND_API_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            from: env.ALERT_EMAIL_FROM,
            to: [env.ALERT_EMAIL_TO],
            subject: subjectFor(d),
            text: emailText(d),
          }),
        });
        const ok = res.ok;
        return {
          channel: 'email',
          ok,
          info: ok ? `sent (${res.status})` : `resend ${res.status}: ${await res.text()}`,
        };
      } catch (err) {
        return { channel: 'email', ok: false, info: `error: ${(err as Error).message}` };
      }
    },

    async fileCard(d: IncidentDetails): Promise<DeliveryResult> {
      // Preferred: routine webhook (capability URL, no long-lived agent key embedded).
      if (env.PAPERCLIP_WEBHOOK_URL) {
        try {
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (env.PAPERCLIP_WEBHOOK_TOKEN) {
            headers.authorization = `Bearer ${env.PAPERCLIP_WEBHOOK_TOKEN}`;
          }
          const res = await fetch(env.PAPERCLIP_WEBHOOK_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              title: `[AUTO] careerpin prod sustained /api/health wedge (${d.incidentDeclaredAt ?? d.nowIso})`,
              body: cardBody(d, mentionId),
              priority: 'critical',
              firstFailureAt: d.firstFailureAt,
              incidentDeclaredAt: d.incidentDeclaredAt,
              consecutiveFailures: d.consecutiveFailures,
              lastSample: d.lastSampleDetail,
            }),
          });
          const ok = res.ok;
          return {
            channel: 'card',
            ok,
            info: ok ? `webhook ok (${res.status})` : `webhook ${res.status}: ${await res.text()}`,
          };
        } catch (err) {
          return { channel: 'card', ok: false, info: `webhook error: ${(err as Error).message}` };
        }
      }

      // Fallback: scoped API key → create an issue directly.
      if (env.PAPERCLIP_API_URL && env.PAPERCLIP_COMPANY_ID && env.PAPERCLIP_API_KEY) {
        try {
          const base = env.PAPERCLIP_API_URL.replace(/\/$/, '').replace(/\/api$/, '');
          const res = await fetch(`${base}/api/companies/${env.PAPERCLIP_COMPANY_ID}/issues`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${env.PAPERCLIP_API_KEY}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              title: `[AUTO] careerpin prod sustained /api/health wedge (${d.incidentDeclaredAt ?? d.nowIso})`,
              description: cardBody(d, mentionId),
              priority: 'critical',
              assigneeAgentId: env.CRITICAL_ASSIGNEE_AGENT_ID || DEFAULT_ASSIGNEE,
            }),
          });
          const ok = res.ok;
          return {
            channel: 'card',
            ok,
            info: ok ? `api ok (${res.status})` : `api ${res.status}: ${await res.text()}`,
          };
        } catch (err) {
          return { channel: 'card', ok: false, info: `api error: ${(err as Error).message}` };
        }
      }

      return { channel: 'card', ok: false, info: 'card filing not configured (no webhook or API key)' };
    },
  };
}
