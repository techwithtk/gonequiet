import type { ScheduleRule, TriggerInfo } from './types.js';

export interface N8nNode {
  id?: string;
  name: string;
  type: string;
  typeVersion?: number;
  disabled?: boolean;
  parameters?: Record<string, unknown>;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** n8n puts a per-node "jitter" second on generated rules, so a run can start up to 59 s after the minute. */
const JITTER_SLACK_MS = 60_000;
/** Tolerance for "every N seconds" rules, where a minute of slack would be longer than the interval. */
const SECONDS_SLACK_MS = 10_000;

const SCHEDULE_TYPE = 'n8n-nodes-base.scheduleTrigger';

/** Node types that start a production execution but do not end in "Trigger". */
const TRIGGER_TYPES_WITHOUT_SUFFIX = new Set([
  'n8n-nodes-base.webhook',
  'n8n-nodes-base.cron',
  'n8n-nodes-base.interval',
  'n8n-nodes-base.emailReadImap',
]);

/** Triggers that never start a production run on their own. */
const NON_PRODUCTION_TRIGGERS = new Set([
  'n8n-nodes-base.manualTrigger',
  'n8n-nodes-base.start',
  'n8n-nodes-base.executeWorkflowTrigger',
  'n8n-nodes-base.errorTrigger',
  'n8n-nodes-base.evaluationTrigger',
]);

const LABELS: Record<string, string> = {
  'n8n-nodes-base.scheduleTrigger': 'Schedule Trigger',
  'n8n-nodes-base.webhook': 'Webhook',
  'n8n-nodes-base.cron': 'Cron (legacy)',
  'n8n-nodes-base.interval': 'Interval (legacy)',
  'n8n-nodes-base.emailReadImap': 'Email Trigger (IMAP)',
  'n8n-nodes-base.executeWorkflowTrigger': 'Called by another workflow',
  'n8n-nodes-base.errorTrigger': 'Error Trigger',
};

export function isTriggerType(type: string): boolean {
  return /trigger$/i.test(type) || TRIGGER_TYPES_WITHOUT_SUFFIX.has(type) || type === 'n8n-nodes-base.start';
}

export function triggerLabel(type: string): string {
  const known = LABELS[type];
  if (known) return known;
  const short = type.split('.').pop() ?? type;
  const words = short.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
  return words;
}

function num(v: unknown, def: number): number | null {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null; // an n8n expression or something we cannot evaluate
}

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const plural = (n: number, unit: string) => (n === 1 ? `every ${unit}` : `every ${n} ${unit}s`);

/**
 * Convert one Schedule Trigger rule into the cron n8n registers for it.
 * Mirrors n8n-nodes-base 2.50.8 (withIntervalDefaults + toCronExpression + intervalToRecurrence);
 * the unit tests compare against output recorded from that code.
 * Returns null when the rule cannot be read statically (for example it uses an expression).
 */
export function ruleToSchedule(raw: Record<string, unknown>): ScheduleRule | null {
  const field = typeof raw.field === 'string' ? raw.field : 'days';

  if (field === 'cronExpression') {
    const expr = typeof raw.expression === 'string' ? raw.expression.trim() : '';
    if (!expr || expr.startsWith('=')) return null;
    return { cron: expr, slackMs: 0, label: `cron ${expr}` };
  }

  // Seconds and minutes: n8n's durable scheduler (2.x, N8N_SCHEDULER_TRIGGER_NODE_MODE=new, the
  // default in 2.50.8) runs these as plain intervals counted from activation, not on the clock.
  // Older versions and "legacy" mode use a clock-aligned cron. In both, runs are N apart.
  if (field === 'seconds') {
    const s = num(raw.secondsInterval, 30);
    if (s === null || s < 1 || s > 59) return null;
    return { cron: null, everyMs: s * 1000, slackMs: SECONDS_SLACK_MS, label: plural(s, 'second') };
  }

  if (field === 'minutes') {
    const m = num(raw.minutesInterval, 5);
    if (m === null || m < 1 || m > 59) return null;
    return { cron: null, everyMs: m * MIN, slackMs: JITTER_SLACK_MS, label: plural(m, 'minute') };
  }

  const minute = num(raw.triggerAtMinute, 0);
  if (minute === null || minute < 0 || minute > 59) return null;

  if (field === 'hours') {
    const h = num(raw.hoursInterval, 1);
    if (h === null || h < 1 || h > 23) return null;
    const label = `${plural(h, 'hour')} at :${pad(minute)}`;
    if (24 % h === 0) return { cron: `0 ${minute} */${h} * * *`, slackMs: JITTER_SLACK_MS, label };
    return { cron: `0 ${minute} * * * *`, slackMs: JITTER_SLACK_MS, minGapMs: h * HOUR - 30 * MIN, label };
  }

  const hour = num(raw.triggerAtHour, 0);
  if (hour === null || hour < 0 || hour > 23) return null;
  const at = `${pad(hour)}:${pad(minute)}`;

  if (field === 'days') {
    const d = num(raw.daysInterval, 1);
    if (d === null || d < 1 || d > 31) return null;
    const rule: ScheduleRule = { cron: `0 ${minute} ${hour} * * *`, slackMs: JITTER_SLACK_MS, label: `${d === 1 ? 'daily' : `every ${d} days`} at ${at}` };
    if (d !== 1) rule.minGapMs = d * DAY - 12 * HOUR;
    return rule;
  }

  if (field === 'weeks') {
    const w = num(raw.weeksInterval, 1);
    if (w === null || w < 1) return null;
    const rawDays = raw.triggerAtDay === undefined ? [0] : raw.triggerAtDay;
    if (!Array.isArray(rawDays) || rawDays.some((d) => typeof d !== 'number' || d < 0 || d > 6)) return null;
    const days = rawDays as number[];
    const dow = days.length === 0 ? '*' : days.join(',');
    const names = days.length === 0 ? 'every day' : days.map((d) => WEEKDAYS[d]).join(', ');
    const rule: ScheduleRule = {
      cron: `0 ${minute} ${hour} * * ${dow}`,
      slackMs: JITTER_SLACK_MS,
      label: `${w === 1 ? 'weekly' : `every ${w} weeks`} on ${names} at ${at}`,
    };
    // n8n also fires on the other chosen weekdays of a firing week; the smallest gap between
    // two firing weeks is (7w - 6) days.
    if (w !== 1) {
      rule.minGapMs = (7 * w - 6) * DAY - 12 * HOUR;
      rule.sameWeekOk = true;
    }
    return rule;
  }

  if (field === 'months') {
    const mo = num(raw.monthsInterval, 1);
    const dom = num(raw.triggerAtDayOfMonth, 1);
    if (mo === null || mo < 1 || dom === null || dom < 1 || dom > 31) return null;
    const label = `${mo === 1 ? 'monthly' : `every ${mo} months`} on day ${dom} at ${at}`;
    if (12 % mo === 0) return { cron: `0 ${minute} ${hour} ${dom} */${mo} *`, slackMs: JITTER_SLACK_MS, label };
    return { cron: `0 ${minute} ${hour} ${dom} * *`, slackMs: JITTER_SLACK_MS, minGapMs: mo * 28 * DAY, label };
  }

  return null;
}

/** Work out what starts a workflow in production, from its node list. */
export function describeTrigger(nodes: N8nNode[]): TriggerInfo {
  const triggers = nodes.filter((n) => !n.disabled && isTriggerType(n.type));
  const production = triggers.filter((n) => !NON_PRODUCTION_TRIGGERS.has(n.type));
  const notes: string[] = [];

  const scheduleNodes = production.filter((n) => n.type === SCHEDULE_TYPE);
  const rules: ScheduleRule[] = [];
  let unreadable = 0;
  for (const node of scheduleNodes) {
    const rule = (node.parameters?.rule ?? {}) as { interval?: unknown };
    const intervals = Array.isArray(rule.interval) && rule.interval.length > 0 ? rule.interval : [{}];
    for (const item of intervals) {
      const parsed = item && typeof item === 'object' ? ruleToSchedule(item as Record<string, unknown>) : null;
      if (parsed) rules.push(parsed);
      else unreadable += 1;
    }
  }

  const labels = [...new Set((production.length > 0 ? production : triggers).map((n) => triggerLabel(n.type)))];
  const label = labels.length === 0 ? 'No trigger found' : labels.join(' + ');
  const signature = JSON.stringify(
    production.map((n) => [n.type, n.type === SCHEDULE_TYPE ? n.parameters?.rule ?? null : null]),
  );

  if (unreadable > 0) {
    notes.push('A schedule rule uses a value that cannot be read from the workflow definition; cadence is learned from history instead.');
  }

  // Only trust the schedule when every production trigger is a readable schedule rule.
  // A workflow that also has a webhook runs at times the schedule cannot predict, which is fine:
  // extra runs never count against it. A missing scheduled run still does.
  if (rules.length > 0 && unreadable === 0) {
    return { kind: 'schedule', label, rules, notes, signature };
  }
  return { kind: 'event', label, rules: [], notes, signature };
}
