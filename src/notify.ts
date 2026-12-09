import type { Config } from './config.js';
import { escapeHtml, humanDuration, stamp } from './format.js';
import type { Transition } from './incidents.js';
import type { AlertEvent, AlertType, WorkflowStatus } from './types.js';

export const VERSION = '0.1.0';

const ALERT_TITLES: Record<AlertType, string> = {
  missed_run: 'Missed run',
  error_streak: 'Failing',
  empty_success: 'Empty results',
  unreachable: 'n8n unreachable',
};

export interface EventContext {
  cfg: Config;
  now: number;
  status: (workflowId: string) => WorkflowStatus | undefined;
}

/** Turn an incident opening or closing into the message that is sent out. */
export function buildEvent(t: Transition, ctx: EventContext): AlertEvent {
  const { cfg, now } = ctx;
  const inc = t.incident;
  const status = inc.workflowId ? ctx.status(inc.workflowId) : undefined;
  const name = inc.workflowName ?? status?.name ?? inc.workflowId ?? '';
  const instance = cfg.n8nPublicUrl.replace(/^https?:\/\//, '');
  const workflow = inc.workflowId ? { id: inc.workflowId, name, url: `${cfg.n8nPublicUrl}/workflow/${inc.workflowId}` } : null;
  const base = {
    type: inc.type,
    workflow,
    instance,
    openedAt: new Date(inc.openedAt).toISOString(),
    at: new Date(now).toISOString(),
    details: Object.fromEntries(Object.entries(inc.details).filter(([k]) => k !== 'lastRunAtOpen')),
    ...(cfg.publicUrl ? { statusPage: cfg.publicUrl } : {}),
  };

  if (t.kind === 'opened') {
    const title = inc.type === 'unreachable' ? ALERT_TITLES.unreachable : `${ALERT_TITLES[inc.type]}: ${name}`;
    return { id: `${inc.key}:${inc.openedAt}:alert`, kind: 'alert', title, message: inc.summary, ...base };
  }

  const duration = humanDuration(now - inc.openedAt);
  let title = `Recovered: ${name}`;
  let message: string;
  if (inc.type === 'unreachable') {
    title = 'n8n is back';
    // The outage is longer than the alert was open: it began at the last good answer, not when the alert went out.
    const lastOk = typeof inc.details.lastOkAt === 'string' ? Date.parse(inc.details.lastOkAt) : NaN;
    const silent = Number.isFinite(lastOk) ? ` It had not answered for ${humanDuration(now - lastOk)}.` : '';
    message = `${instance} is answering again.${silent} Runs missed while it was down are not held against workflows.`;
  } else if (t.resolution === 'deactivated') {
    title = `Closed: ${name}`;
    message = 'The workflow is no longer active, so it is no longer watched.';
  } else if (inc.type === 'missed_run' && t.resolution === 'reset') {
    title = `Closed: ${name}`;
    message = 'The workflow was changed or re-activated, so the missed-run alert is closed and the clock starts again. No new run has been seen yet.';
  } else if (inc.type === 'missed_run') {
    const last = status?.lastRun;
    message = last ? `Ran again at ${stamp(last.startedAt, cfg.timezone)}. The alert was open for ${duration}.` : `Running again. The alert was open for ${duration}.`;
  } else if (inc.type === 'error_streak') {
    message = `The latest run succeeded. The alert was open for ${duration}.`;
  } else {
    const last = [...(status?.recent ?? [])].reverse().find((r) => r.status === 'success' && typeof r.items === 'number');
    message = last ? `The latest successful run returned ${last.items} item${last.items === 1 ? '' : 's'} again. The alert was open for ${duration}.` : `Returning items again. The alert was open for ${duration}.`;
  }
  return {
    id: `${inc.key}:${inc.openedAt}:recovery`,
    kind: 'recovery',
    title,
    message,
    durationSeconds: Math.round((now - inc.openedAt) / 1000),
    ...base,
    details: { ...base.details, resolution: t.resolution ?? 'recovered' },
  };
}

const icon = (e: AlertEvent) => (e.kind === 'alert' ? '🔴' : e.title.startsWith('Closed') ? '⚪' : '🟢');

function links(e: AlertEvent): { label: string; url: string }[] {
  const out: { label: string; url: string }[] = [];
  if (e.workflow) out.push({ label: 'Open workflow', url: e.workflow.url });
  if (e.statusPage) out.push({ label: 'Status page', url: e.statusPage });
  return out;
}

export interface Channel {
  readonly name: string;
  send(events: AlertEvent[]): Promise<void>;
}

type Post = (url: string, body: unknown) => Promise<void>;

export async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': `gonequiet/${VERSION}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
  }
}

const digestTitle = (events: AlertEvent[]) => {
  const alerts = events.filter((e) => e.kind === 'alert').length;
  const rest = events.length - alerts;
  return `${events.length} changes at once: ${alerts} alert${alerts === 1 ? '' : 's'}, ${rest} recover${rest === 1 ? 'y' : 'ies'}`;
};

/** Generic webhook: the event as JSON. Several events at once arrive as one `digest`. */
export function webhookChannel(url: string, post: Post = postJson): Channel {
  return {
    name: 'webhook',
    async send(events) {
      const envelope = { source: 'gonequiet', version: VERSION };
      if (events.length === 1) await post(url, { ...envelope, ...events[0] });
      else await post(url, { ...envelope, kind: 'digest', title: digestTitle(events), count: events.length, events });
    },
  };
}

export function slackChannel(url: string, post: Post = postJson): Channel {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const one = (e: AlertEvent) =>
    [`${icon(e)} *${esc(e.title)}*`, esc(e.message), links(e).map((l) => `<${l.url}|${l.label}>`).join('  ·  ')].filter(Boolean).join('\n');
  return {
    name: 'slack',
    async send(events) {
      const text = events.length === 1 ? one(events[0]!) : [`*${digestTitle(events)}*`, ...events.map((e) => `${icon(e)} *${esc(e.title)}*: ${esc(e.message)}`)].join('\n');
      await post(url, { text: text.slice(0, 3900) });
    },
  };
}

export function discordChannel(url: string, post: Post = postJson): Channel {
  const color = (e: AlertEvent) => (e.kind === 'alert' ? 0xe5484d : e.title.startsWith('Closed') ? 0x8b8d98 : 0x30a46c);
  const embed = (e: AlertEvent) => ({
    title: `${icon(e)} ${e.title}`.slice(0, 256),
    description: [e.message, links(e).map((l) => `[${l.label}](${l.url})`).join(' · ')].filter(Boolean).join('\n').slice(0, 4000),
    color: color(e),
    timestamp: e.at,
  });
  return {
    name: 'discord',
    async send(events) {
      // allowed_mentions: a workflow called "@everyone" must not ping a server.
      const body =
        events.length === 1
          ? { embeds: [embed(events[0]!)], allowed_mentions: { parse: [] } }
          : { content: `**${digestTitle(events)}**`, embeds: events.slice(0, 10).map(embed), allowed_mentions: { parse: [] } };
      await post(url, body);
    },
  };
}

export function telegramChannel(apiBase: string, token: string, chatId: string, post: Post = postJson): Channel {
  const one = (e: AlertEvent) =>
    [`${icon(e)} <b>${escapeHtml(e.title)}</b>`, escapeHtml(e.message), links(e).map((l) => `<a href="${escapeHtml(l.url)}">${l.label}</a>`).join(' · ')]
      .filter(Boolean)
      .join('\n');
  return {
    name: 'telegram',
    async send(events) {
      const text =
        events.length === 1
          ? one(events[0]!)
          : [`<b>${escapeHtml(digestTitle(events))}</b>`, ...events.map((e) => `${icon(e)} <b>${escapeHtml(e.title)}</b>: ${escapeHtml(e.message)}`)].join('\n');
      await post(`${apiBase}/bot${token}/sendMessage`, { chat_id: chatId, text: text.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true });
    },
  };
}

export function channelsFromConfig(cfg: Config): Channel[] {
  const channels: Channel[] = [];
  if (cfg.webhookUrl) channels.push(webhookChannel(cfg.webhookUrl));
  if (cfg.slackWebhookUrl) channels.push(slackChannel(cfg.slackWebhookUrl));
  if (cfg.discordWebhookUrl) channels.push(discordChannel(cfg.discordWebhookUrl));
  if (cfg.telegramBotToken && cfg.telegramChatId) channels.push(telegramChannel(cfg.telegramApiBase, cfg.telegramBotToken, cfg.telegramChatId));
  return channels;
}
