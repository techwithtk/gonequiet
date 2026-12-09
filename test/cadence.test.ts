import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confidenceAtLeast, isValidCron, learnCadence, nextScheduled, nextTick, scheduleMatchesHistory, weekIndex } from '../src/cadence.js';
import { ruleToSchedule } from '../src/triggers.js';
import { at, DAY, HOUR, iso, MIN, SEC } from './helpers.js';

const rule = (raw: Record<string, unknown>) => ruleToSchedule(raw)!;

// ---- cadence from cron ------------------------------------------------------

test('cron cadence: a daily rule is evaluated in the instance timezone, across daylight saving', () => {
  const daily = rule({ field: 'days', triggerAtHour: 9, triggerAtMinute: 15 });
  // Winter in Berlin is UTC+1, summer is UTC+2.
  assert.equal(iso(nextTick(daily, at('2026-12-08T10:00:00Z'), 'Europe/Berlin')), '2026-12-09T08:15:00.000Z');
  assert.equal(iso(nextTick(daily, at('2026-07-01T10:00:00Z'), 'Europe/Berlin')), '2026-07-02T07:15:00.000Z');
  assert.equal(iso(nextTick(daily, at('2026-12-08T10:00:00Z'), 'UTC')), '2026-12-09T09:15:00.000Z');
});

test('cron cadence: a 5-field custom expression skips the weekend', () => {
  const weekdays = rule({ field: 'cronExpression', expression: '0 9 * * 1-5' });
  // Friday 10:30 in New York: the next run is Monday 09:00 EST = 14:00 UTC.
  assert.equal(iso(nextTick(weekdays, at('2026-12-11T15:30:00Z'), 'America/New_York')), '2026-12-14T14:00:00.000Z');
});

test('cron cadence: a 6-field custom expression with seconds works', () => {
  const tenMin = rule({ field: 'cronExpression', expression: '30 */10 * * * *' });
  assert.equal(iso(nextTick(tenMin, at('2026-12-08T10:01:00Z'), 'UTC')), '2026-12-08T10:10:30.000Z');
});

test('cron cadence: an invalid expression is reported, not thrown', () => {
  assert.equal(isValidCron('not a cron', 'UTC'), false);
  assert.equal(isValidCron('0 9 * * 1-5', 'UTC'), true);
  assert.equal(nextScheduled([{ cron: 'not a cron', slackMs: 0, label: 'bad' }], null, at('2026-12-08T10:00:00Z'), 'UTC'), null);
});

test('interval cadence: "every 5 minutes" is expected 5 minutes after the last run', () => {
  const every5 = rule({ field: 'minutes', minutesInterval: 5 });
  const last = at('2026-12-08T10:02:37Z'); // not on a clock boundary: n8n 2.x counts from activation
  assert.equal(iso(nextScheduled([every5], last, 0, 'UTC')!.at), '2026-12-08T10:07:37.000Z');
});

test('interval cadence: with no run yet, the first one is expected one interval after the floor', () => {
  const every7 = rule({ field: 'minutes', minutesInterval: 7 });
  const seen = at('2026-12-08T10:00:10Z');
  assert.equal(iso(nextScheduled([every7], null, seen, 'UTC')!.at), '2026-12-08T10:07:10.000Z');
});

test('interval cadence: a floor newer than the last run restarts the count', () => {
  const every5 = rule({ field: 'minutes', minutesInterval: 5 });
  const last = at('2026-12-08T08:00:00Z');
  const floor = at('2026-12-08T10:00:00Z'); // e.g. n8n came back from an outage
  assert.equal(iso(nextScheduled([every5], last, floor, 'UTC')!.at), '2026-12-08T10:05:00.000Z');
});

test('recurrence: "every 3 days at 06:00" waits three days from the last run', () => {
  const every3 = rule({ field: 'days', daysInterval: 3, triggerAtHour: 6 });
  const last = at('2026-12-01T06:00:04Z');
  assert.equal(iso(nextScheduled([every3], last, 0, 'UTC')!.at), '2026-12-04T06:00:00.000Z');
});

test('recurrence: "every 5 hours" on a clock that does not divide', () => {
  const every5h = rule({ field: 'hours', hoursInterval: 5 });
  const last = at('2026-12-08T03:00:04Z');
  assert.equal(iso(nextScheduled([every5h], last, 0, 'UTC')!.at), '2026-12-08T08:00:00.000Z');
});

test('recurrence: "every 2 weeks on Mon and Thu" fires twice in a firing week, then skips a week', () => {
  const biweekly = rule({ field: 'weeks', weeksInterval: 2, triggerAtDay: [1, 4], triggerAtHour: 9 });
  const monday = at('2026-12-07T09:00:04Z');
  const thursday = at('2026-12-10T09:00:04Z');
  assert.equal(iso(nextScheduled([biweekly], monday, 0, 'UTC')!.at), '2026-12-10T09:00:00.000Z');
  assert.equal(iso(nextScheduled([biweekly], thursday, 0, 'UTC')!.at), '2026-12-21T09:00:00.000Z');
});

test('several rules: the earliest next run wins', () => {
  const rules = [rule({ field: 'days', triggerAtHour: 9 }), rule({ field: 'days', triggerAtHour: 17 })];
  const next = nextScheduled(rules, at('2026-12-08T09:00:03Z'), 0, 'UTC')!;
  assert.equal(iso(next.at), '2026-12-08T17:00:00.000Z');
  assert.equal(next.rule.label, 'daily at 17:00');
});

test('a run stamped a moment before its tick still belongs to that tick', () => {
  const hourly = rule({ field: 'hours', hoursInterval: 1 });
  const last = at('2026-12-08T09:59:59.400Z');
  assert.equal(iso(nextScheduled([hourly], last, 0, 'UTC')!.at), '2026-12-08T11:00:00.000Z');
});

test('weekIndex uses Sunday-start weeks in the given timezone', () => {
  assert.equal(weekIndex(at('2026-12-12T12:00:00Z'), 'UTC'), weekIndex(at('2026-12-06T12:00:00Z'), 'UTC')); // Sat and the Sun before
  assert.notEqual(weekIndex(at('2026-12-13T12:00:00Z'), 'UTC'), weekIndex(at('2026-12-12T12:00:00Z'), 'UTC')); // Sun starts a new week
  // 23:30 UTC on Saturday is already Sunday in Berlin.
  assert.notEqual(weekIndex(at('2026-12-12T23:30:00Z'), 'Europe/Berlin'), weekIndex(at('2026-12-12T23:30:00Z'), 'UTC'));
});

test('history check: runs that line up with the schedule match, a wrong timezone does not', () => {
  const daily = rule({ field: 'days', triggerAtHour: 9 });
  // Five days of runs at 09:00:04 Berlin time.
  const starts = [3, 4, 5, 6, 7].map((d) => at(`2026-12-0${d}T08:00:04Z`));
  assert.deepEqual(scheduleMatchesHistory([daily], starts, 'Europe/Berlin'), { checked: 5, matched: 5 });
  assert.deepEqual(scheduleMatchesHistory([daily], starts, 'America/New_York'), { checked: 5, matched: 0 });
});

test('history check: interval rules have no clock time to disagree with', () => {
  const every5 = rule({ field: 'minutes', minutesInterval: 5 });
  assert.deepEqual(scheduleMatchesHistory([every5], [at('2026-12-08T10:02:37Z')], 'Asia/Tokyo'), { checked: 1, matched: 1 });
});

// ---- learned cadence --------------------------------------------------------

const every = (start: number, gapMs: number, count: number) => Array.from({ length: count }, (_, i) => start + i * gapMs);

test('learned cadence: too little history stays "learning"', () => {
  const learned = learnCadence(every(at('2026-12-01T00:00:00Z'), HOUR, 6), 8);
  assert.equal(learned.confidence, 'learning');
  assert.equal(learned.samples, 5);
  assert.equal(learned.limitMs, null);
});

test('learned cadence: a short steady history is low confidence, with a limit of three typical gaps', () => {
  const learned = learnCadence(every(at('2026-12-01T00:00:00Z'), HOUR, 12), 8);
  assert.equal(learned.confidence, 'low');
  assert.equal(learned.medianMs, HOUR);
  assert.equal(learned.maxMs, HOUR);
  assert.equal(learned.limitMs, 3 * HOUR);
});

test('learned cadence: a week of history is medium, two weeks with 50 gaps is high', () => {
  assert.equal(learnCadence(every(at('2026-11-01T00:00:00Z'), 6 * HOUR, 33), 8).confidence, 'medium'); // 32 gaps, 8 days
  assert.equal(learnCadence(every(at('2026-11-01T00:00:00Z'), 6 * HOUR, 61), 8).confidence, 'high'); // 60 gaps, 15 days
  assert.equal(learnCadence(every(at('2026-11-01T00:00:00Z'), HOUR, 100), 8).confidence, 'low'); // many gaps, only 4 days
});

test('learned cadence: nights already seen in the history set the limit, so a normal night is not an alert', () => {
  // Hourly from 09:00 to 17:00, ten days in a row: nine runs a day, a 16 h gap every night.
  const starts: number[] = [];
  for (let day = 0; day < 10; day++) for (let h = 9; h <= 17; h++) starts.push(at('2026-11-02T00:00:00Z') + day * DAY + h * HOUR);
  const learned = learnCadence(starts, 8);
  assert.equal(learned.confidence, 'medium');
  assert.equal(learned.medianMs, HOUR);
  assert.equal(learned.maxMs, 16 * HOUR);
  assert.equal(learned.limitMs, 24 * HOUR);
});

test('learned cadence: very frequent workflows never get a limit under five minutes', () => {
  const learned = learnCadence(every(at('2026-12-01T00:00:00Z'), 20 * SEC, 30), 8);
  assert.equal(learned.limitMs, 5 * MIN);
});

test('confidence levels are ordered', () => {
  assert.equal(confidenceAtLeast('medium', 'medium'), true);
  assert.equal(confidenceAtLeast('low', 'medium'), false);
  assert.equal(confidenceAtLeast('exact', 'high'), true);
  assert.equal(confidenceAtLeast('learning', 'low'), false);
});
