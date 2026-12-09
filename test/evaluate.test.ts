import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateWorkflow } from '../src/evaluate.js';
import type { Run } from '../src/types.js';
import { at, config, ctx, DAY, HOUR, iso, MIN, run, scheduleNodes, SEC, webhookNodes, wf } from './helpers.js';

const T0 = at('2026-12-08T10:00:00Z');
const types = (r: ReturnType<typeof evaluateWorkflow>) => r.conditions.map((c) => c.type);

// Defaults in play: poll every 60 s, 120 s grace, 60 s of start tolerance on generated rules.

// ---- missed-run detection: schedule ----------------------------------------

test('missed run: an every-5-minutes workflow goes on time -> late -> gone quiet, at the documented moments', () => {
  const runs = [0, 5, 10, 15].map((m) => run(T0 + m * MIN));
  const last = T0 + 15 * MIN;
  const w = wf({ runs });

  const onTime = evaluateWorkflow(w, ctx(last + 4 * MIN));
  assert.equal(onTime.status.state, 'ok');
  assert.equal(onTime.status.cadence.confidence, 'exact');
  assert.equal(iso(onTime.status.cadence.nextExpectedAt), iso(last + 5 * MIN));
  assert.deepEqual(types(onTime), []);

  // Expected at +5 min. Late after +5 min + 60 s tolerance + 60 s poll = +7 min.
  assert.equal(evaluateWorkflow(w, ctx(last + 6.9 * MIN)).status.state, 'ok');
  const late = evaluateWorkflow(w, ctx(last + 7.5 * MIN));
  assert.equal(late.status.state, 'late');
  assert.deepEqual(types(late), []);

  // Missed after another 120 s of grace = +9 min.
  assert.deepEqual(types(evaluateWorkflow(w, ctx(last + 9 * MIN))), []);
  const missed = evaluateWorkflow(w, ctx(last + 9 * MIN + SEC));
  assert.equal(missed.status.state, 'down');
  assert.deepEqual(types(missed), ['missed_run']);
  assert.equal(missed.conditions[0]!.details.expectedAt, iso(last + 5 * MIN));
  assert.equal(missed.conditions[0]!.details.lastRunAt, iso(last));
  assert.match(missed.conditions[0]!.summary, /No run since 2026-12-08 10:15 UTC/);
});

test('missed run: a daily cron workflow is checked against the clock', () => {
  const nodes = scheduleNodes({ field: 'days', triggerAtHour: 9 });
  const runs = [5, 6, 7].map((d) => run(at(`2026-12-0${d}T09:00:04Z`)));
  const w = wf({ runs }, nodes);

  const before = evaluateWorkflow(w, ctx(at('2026-12-08T08:59:00Z')));
  assert.equal(before.status.state, 'ok');
  assert.equal(iso(before.status.cadence.nextExpectedAt), '2026-12-08T09:00:00.000Z');
  assert.equal(before.status.cadence.label, 'daily at 09:00');

  assert.equal(evaluateWorkflow(w, ctx(at('2026-12-08T09:01:30Z'))).status.state, 'ok'); // inside tolerance
  assert.equal(evaluateWorkflow(w, ctx(at('2026-12-08T09:03:00Z'))).status.state, 'late');
  const missed = evaluateWorkflow(w, ctx(at('2026-12-08T09:04:01Z')));
  assert.deepEqual(types(missed), ['missed_run']);
  assert.equal(missed.conditions[0]!.details.overdueSeconds, 241);
});

test('missed run: a run that arrives clears the condition', () => {
  const runs = [0, 5, 10, 15].map((m) => run(T0 + m * MIN));
  const w = wf({ runs });
  const now = T0 + 30 * MIN;
  assert.deepEqual(types(evaluateWorkflow(w, ctx(now))), ['missed_run']);
  w.runs.push(run(now - 10 * SEC));
  const after = evaluateWorkflow(w, ctx(now));
  assert.deepEqual(types(after), []);
  assert.equal(after.status.state, 'ok');
});

test('missed run: a workflow that has never run is expected one interval after it was first seen', () => {
  const w = wf({ firstSeenAt: T0, runs: [] });
  assert.equal(evaluateWorkflow(w, ctx(T0 + 4 * MIN)).status.state, 'ok');
  const missed = evaluateWorkflow(w, ctx(T0 + 10 * MIN));
  assert.deepEqual(types(missed), ['missed_run']);
  assert.match(missed.conditions[0]!.summary, /No run seen yet/);
});

test('missed run: a manual test run does not prove the schedule works', () => {
  const runs = [0, 5, 10].map((m) => run(T0 + m * MIN));
  const now = T0 + 40 * MIN;
  runs.push(run(now - MIN, 'success', { mode: 'manual' }));
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(now))), ['missed_run']);
});

test('missed run: not alerted before any saved successful execution has been seen on the instance', () => {
  // Instances with EXECUTIONS_DATA_SAVE_ON_SUCCESS=none look exactly like "nothing ever runs".
  const w = wf({ firstSeenAt: T0, runs: [] });
  const r = evaluateWorkflow(w, ctx(T0 + 30 * MIN, config(), { sawSavedSuccess: false }));
  assert.deepEqual(types(r), []);
  assert.equal(r.status.state, 'late');
  assert.match(r.status.reason, /no saved successful execution/);
});

test('missed run: a workflow set to not save successful executions is "cannot verify", never an alert', () => {
  const w = wf({ savesSuccess: false, runs: [] });
  const r = evaluateWorkflow(w, ctx(T0 + 10 * DAY));
  assert.deepEqual(types(r), []);
  assert.equal(r.status.state, 'unknown');
});

test('missed run: the clock restarts after a re-activation, an edit, or an n8n outage', () => {
  const runs = [0, 5, 10].map((m) => run(T0 + m * MIN));
  const now = T0 + 3 * HOUR;
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(now))), ['missed_run']);

  const recent = now - 2 * MIN;
  assert.deepEqual(types(evaluateWorkflow(wf({ runs, anchorFloor: recent }), ctx(now))), [], 're-activation seen by the watchdog');
  assert.deepEqual(types(evaluateWorkflow(wf({ runs, updatedAtMs: recent }), ctx(now))), [], 'workflow edited');
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(now, config(), { outageEndedAt: recent }))), [], 'n8n was down');

  // ...and it is held to the schedule again afterwards.
  assert.deepEqual(types(evaluateWorkflow(wf({ runs, anchorFloor: recent }), ctx(now + 20 * MIN))), ['missed_run']);
});

test('missed run: when runs do not line up with the schedule (wrong timezone), the schedule is not trusted', () => {
  const nodes = scheduleNodes({ field: 'days', triggerAtHour: 9 });
  // Runs happen at 09:00 Berlin time, but the watchdog was told the instance is in New York.
  const runs = [4, 5, 6, 7].map((d) => run(at(`2026-12-0${d}T08:00:04Z`)));
  const cfg = config({ timezone: 'America/New_York' });
  // 16:00 UTC is two hours after 09:00 New York: a trusted schedule would call this missed.
  const r = evaluateWorkflow(wf({ runs }, nodes), ctx(at('2026-12-08T16:00:00Z'), cfg));
  assert.deepEqual(types(r), []);
  assert.equal(r.status.cadence.source, 'learned');
  assert.match(r.status.cadence.note ?? '', /GQ_TIMEZONE/);
});

test('missed run: a workflow-level timezone overrides the instance timezone', () => {
  const nodes = scheduleNodes({ field: 'days', triggerAtHour: 9 });
  const runs = [5, 6, 7].map((d) => run(at(`2026-12-0${d}T08:00:04Z`)));
  const r = evaluateWorkflow(wf({ runs, timezone: 'Europe/Berlin' }, nodes), ctx(at('2026-12-08T07:30:00Z')));
  assert.equal(iso(r.status.cadence.nextExpectedAt), '2026-12-08T08:00:00.000Z');
});

// ---- missed-run detection: learned -----------------------------------------

const everySixHours = (count: number, end: number): Run[] => Array.from({ length: count }, (_, i) => run(end - (count - 1 - i) * 6 * HOUR, 'success', { mode: 'webhook' }));

test('learned: an event-driven workflow with too little history is "learning" and never alerts', () => {
  const runs = [0, 1, 2].map((h) => run(T0 + h * HOUR, 'success', { mode: 'webhook' }));
  const r = evaluateWorkflow(wf({ runs }, webhookNodes()), ctx(T0 + 30 * DAY));
  assert.deepEqual(types(r), []);
  assert.equal(r.status.state, 'learning');
  assert.equal(r.status.cadence.confidence, 'learning');
  assert.match(r.status.reason, /3 of 9 runs/);
});

test('learned: with medium confidence, a silence far longer than any seen before is a missed run', () => {
  const last = T0;
  const runs = everySixHours(33, last); // 32 gaps over 8 days: medium. Limit = 3 x 6 h = 18 h.
  const w = wf({ runs }, webhookNodes());

  const fine = evaluateWorkflow(w, ctx(last + 17 * HOUR));
  assert.equal(fine.status.state, 'ok');
  assert.equal(fine.status.cadence.confidence, 'medium');
  assert.equal(fine.status.cadence.label, 'about every 6 h');

  const missed = evaluateWorkflow(w, ctx(last + 18 * HOUR + 2 * MIN));
  assert.deepEqual(types(missed), ['missed_run']);
  assert.equal(missed.conditions[0]!.details.confidence, 'medium');
  assert.match(missed.conditions[0]!.summary, /usually runs about every 6 h/);
});

test('learned: low confidence shows amber on the page but sends no alert', () => {
  const runs = Array.from({ length: 12 }, (_, i) => run(T0 + i * HOUR, 'success', { mode: 'webhook' }));
  const w = wf({ runs }, webhookNodes());
  const r = evaluateWorkflow(w, ctx(T0 + 11 * HOUR + 2 * DAY));
  assert.deepEqual(types(r), []);
  assert.equal(r.status.state, 'late');
  assert.match(r.status.reason, /Confidence is low/);

  // The alert level is a setting.
  const eager = evaluateWorkflow(w, ctx(T0 + 11 * HOUR + 2 * DAY, config({ minConfidence: 'low' })));
  assert.deepEqual(types(eager), ['missed_run']);
});

test('learned: a schedule that cannot be read statically falls back to history', () => {
  const nodes = scheduleNodes({ field: 'cronExpression', expression: '={{ $vars.cron }}' });
  const runs = everySixHours(33, T0).map((r) => ({ ...r, mode: 'trigger' }));
  const r = evaluateWorkflow(wf({ runs }, nodes), ctx(T0 + HOUR));
  assert.equal(r.status.cadence.source, 'learned');
  assert.equal(r.status.state, 'ok');
});

// ---- error streak -----------------------------------------------------------

const statuses = (...list: Run['status'][]) => list.map((s, i) => run(T0 + i * 5 * MIN, s));
const evalAt = (runs: Run[], cfg = config()) => evaluateWorkflow(wf({ runs }), ctx(runs.at(-1)!.startedAt + MIN, cfg));

test('error streak: three failures in a row alert, two do not', () => {
  const two = evalAt(statuses('success', 'error', 'error'));
  assert.deepEqual(types(two), []);
  assert.equal(two.status.state, 'late');
  assert.match(two.status.reason, /Last 2 runs failed/);

  const three = evalAt(statuses('success', 'error', 'error', 'error'));
  assert.deepEqual(types(three), ['error_streak']);
  assert.equal(three.conditions[0]!.details.streak, 3);
  assert.match(String(three.conditions[0]!.details.lastExecutionUrl), /\/workflow\/wf1\/executions\/\d+$/);
});

test('error streak: a success in between resets the count', () => {
  assert.deepEqual(types(evalAt(statuses('error', 'error', 'success', 'error', 'error'))), []);
  assert.deepEqual(types(evalAt(statuses('error', 'error', 'error', 'success'))), []);
});

test('error streak: crashed runs count, running and canceled runs are skipped over', () => {
  assert.deepEqual(types(evalAt(statuses('error', 'crashed', 'error'))), ['error_streak']);
  assert.deepEqual(types(evalAt(statuses('error', 'error', 'canceled', 'error', 'running'))), ['error_streak']);
});

test('error streak: the threshold is a setting', () => {
  assert.deepEqual(types(evalAt(statuses('success', 'error'), config({ errorStreak: 1 }))), ['error_streak']);
});

test('error streak: still watched when successful executions are not saved', () => {
  const runs = statuses('error', 'error', 'error');
  const r = evaluateWorkflow(wf({ runs, savesSuccess: false }), ctx(runs.at(-1)!.startedAt + MIN));
  assert.deepEqual(types(r), ['error_streak']);
});

// ---- empty success ----------------------------------------------------------

const withItems = (...items: (number | null | undefined)[]) => items.map((n, i) => run(T0 + i * 5 * MIN, 'success', n === undefined ? {} : { items: n }));
const output = (runs: Run[], cfg = config()) => evaluateWorkflow(wf({ runs, tags: ['gonequiet-output'] }), ctx(runs.at(-1)!.startedAt + MIN, cfg));

test('empty success: opt-in by tag; two empty runs after a healthy baseline alert', () => {
  const runs = withItems(3, 4, 2, 5, 3, 0, 0);
  const r = output(runs);
  assert.deepEqual(types(r), ['empty_success']);
  assert.equal(r.conditions[0]!.details.emptyRuns, 2);
  assert.equal(r.conditions[0]!.details.baselineMedianItems, 3);
  assert.equal(r.status.state, 'down');

  // Same history, not opted in: nothing.
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(runs.at(-1)!.startedAt + MIN))), []);
});

test('empty success: opt-in by id or name through GQ_OUTPUT_CHECK', () => {
  const runs = withItems(3, 4, 2, 5, 3, 0, 0);
  const now = runs.at(-1)!.startedAt + MIN;
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(now, config({ outputCheck: ['test workflow'] })))), ['empty_success']);
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(now, config({ outputCheck: ['wf1'] })))), ['empty_success']);
  assert.deepEqual(types(evaluateWorkflow(wf({ runs }), ctx(now, config({ outputCheck: ['something else'] })))), []);
});

test('empty success: one empty run is not enough, and items coming back clears it', () => {
  assert.deepEqual(types(output(withItems(3, 4, 2, 5, 3, 0))), []);
  assert.deepEqual(types(output(withItems(3, 4, 2, 5, 3, 0, 0, 4))), []);
});

test('empty success: needs a baseline first', () => {
  assert.deepEqual(types(output(withItems(3, 4, 0, 0))), []); // 2 baseline runs, 5 required
  assert.deepEqual(types(output(withItems(0, 0, 0, 0, 0, 0, 0, 0))), []); // always empty: that is its normal
});

test('empty success: a workflow that is often empty anyway needs a longer run of zeros', () => {
  // 4 of the 9 baseline runs were empty, so a few zeros in a row are normal: 6 are needed for <1%.
  assert.deepEqual(types(output(withItems(3, 0, 4, 0, 2, 0, 5, 0, 3, 0, 0, 0))), []);
  assert.deepEqual(types(output(withItems(3, 0, 4, 0, 2, 0, 5, 0, 3, 0, 0, 0, 0, 0, 0))), ['empty_success']);
});

test('empty success: unknown item counts (pruned or oversized data) are never treated as zero', () => {
  assert.deepEqual(types(output(withItems(3, 4, 2, 5, 3, null, null, null))), []);
  assert.deepEqual(types(output(withItems(3, 4, 2, 5, 3, undefined, undefined))), []);
});

// ---- status -----------------------------------------------------------------

test('status carries what the page shows: trigger, cadence, last run, recent runs', () => {
  const runs = [0, 5, 10, 15].map((m) => run(T0 + m * MIN));
  const s = evaluateWorkflow(wf({ runs }), ctx(T0 + 16 * MIN)).status;
  assert.equal(s.triggerLabel, 'Schedule Trigger');
  assert.equal(s.cadence.label, 'every 5 minutes');
  assert.equal(s.lastRun?.startedAt, T0 + 15 * MIN);
  assert.equal(s.recent.length, 4);
  assert.equal(s.url, 'http://n8n.test/workflow/wf1');
  assert.equal(s.reason, 'Running on schedule.');
});
