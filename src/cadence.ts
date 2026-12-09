import { Cron } from 'croner';
import type { Confidence, ScheduleRule } from './types.js';

const MIN = 60_000;
const DAY = 86_400_000;

const cronCache = new Map<string, Cron | null>();

function cronFor(expr: string, tz: string): Cron | null {
  const key = `${tz}|${expr}`;
  let cron = cronCache.get(key);
  if (cron === undefined) {
    try {
      cron = new Cron(expr, { timezone: tz, paused: true });
    } catch {
      cron = null;
    }
    cronCache.set(key, cron);
  }
  return cron;
}

export function isValidCron(expr: string, tz: string): boolean {
  return cronFor(expr, tz) !== null;
}

/** First tick of the rule strictly after `afterMs`. */
export function nextTick(rule: ScheduleRule, afterMs: number, tz: string): number | null {
  if (rule.cron === null) return null;
  const cron = cronFor(rule.cron, tz);
  if (!cron) return null;
  const next = cron.nextRun(new Date(afterMs));
  return next ? next.getTime() : null;
}

function localDayIndex(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return Math.floor(Date.UTC(get('year'), get('month') - 1, get('day')) / DAY);
}

/** Index of the Sunday-start week a moment falls in, in the given timezone. */
export function weekIndex(ms: number, tz: string): number {
  return Math.floor((localDayIndex(ms, tz) + 4) / 7);
}

export interface Scheduled {
  at: number;
  rule: ScheduleRule;
}

/**
 * The next moment any of the rules should fire.
 * `lastRunMs` is the start of the newest run the trigger produced (null if none is known).
 * `floorMs` is the earliest moment expectations may start from: nothing is expected before it.
 */
export function nextScheduled(rules: ScheduleRule[], lastRunMs: number | null, floorMs: number, tz: string): Scheduled | null {
  let best: Scheduled | null = null;
  for (const rule of rules) {
    let t: number | null;
    if (rule.everyMs !== undefined) {
      t = Math.max(lastRunMs ?? Number.NEGATIVE_INFINITY, floorMs) + rule.everyMs;
    } else {
      // +2 s: a run belongs to the tick it started on, even if its timestamp is a moment early.
      const anchor = Math.max((lastRunMs ?? Number.NEGATIVE_INFINITY) + 2_000, floorMs);
      t = nextTick(rule, anchor, tz);
      if (rule.minGapMs !== undefined && lastRunMs !== null) {
        let guard = 0;
        while (t !== null && guard++ < 2000) {
          const farEnough = t - lastRunMs >= rule.minGapMs;
          const sameWeek = rule.sameWeekOk === true && weekIndex(t, tz) === weekIndex(lastRunMs, tz);
          if (farEnough || sameWeek) break;
          t = nextTick(rule, t, tz);
        }
      }
    }
    if (t !== null && (best === null || t < best.at)) best = { at: t, rule };
  }
  return best;
}

/**
 * How many of the given run start times line up with a tick of the schedule.
 * Used to notice a wrong timezone (or a schedule we misread) before alerting on it.
 */
export function scheduleMatchesHistory(rules: ScheduleRule[], starts: number[], tz: string): { checked: number; matched: number } {
  let matched = 0;
  for (const start of starts) {
    const hit = rules.some((rule) => {
      if (rule.everyMs !== undefined) return true; // an interval has no clock time to disagree with
      const t = nextTick(rule, start - rule.slackMs - 90_000, tz);
      return t !== null && t <= start + 2_000;
    });
    if (hit) matched += 1;
  }
  return { checked: starts.length, matched };
}

export interface Learned {
  /** Number of gaps between consecutive runs. */
  samples: number;
  confidence: Confidence;
  medianMs: number | null;
  maxMs: number | null;
  spanMs: number;
  /** Silence longer than this is unusual for this workflow. */
  limitMs: number | null;
}

/**
 * Learn a cadence from run start times (ascending).
 * The limit is built from the longest silence already seen, so nights and weekends that are in the
 * history do not alert. Confidence grows with the number of runs and the days of history covered.
 */
export function learnCadence(starts: number[], minSamples: number): Learned {
  const gaps: number[] = [];
  for (let i = 1; i < starts.length; i++) gaps.push(starts[i]! - starts[i - 1]!);
  const spanMs = starts.length > 1 ? starts[starts.length - 1]! - starts[0]! : 0;
  if (gaps.length < minSamples) {
    return { samples: gaps.length, confidence: 'learning', medianMs: null, maxMs: null, spanMs, limitMs: null };
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const maxMs = sorted[sorted.length - 1]!;
  const limitMs = Math.max(maxMs * 1.5, medianMs * 3, 5 * MIN);

  let confidence: Confidence = 'low';
  if (gaps.length >= 50 && spanMs >= 14 * DAY) confidence = 'high';
  else if (gaps.length >= 20 && spanMs >= 7 * DAY) confidence = 'medium';

  return { samples: gaps.length, confidence, medianMs, maxMs, spanMs, limitMs };
}

const RANK: Record<Confidence, number> = { none: 0, learning: 1, low: 2, medium: 3, high: 4, exact: 5 };

export function confidenceAtLeast(actual: Confidence, wanted: Confidence): boolean {
  return RANK[actual] >= RANK[wanted];
}
