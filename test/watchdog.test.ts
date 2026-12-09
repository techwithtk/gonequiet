import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/store.js';
import { toRun, Watchdog } from '../src/watchdog.js';
import { at, config, FakeClock, FakeN8n, HOUR, MIN, quiet, RecordingChannel, scheduleNodes, SEC, webhookNodes } from './helpers.js';

const T0 = at('2026-12-08T10:00:00Z');
const every5 = scheduleNodes({ field: 'minutes', minutesInterval: 5 });

function setup(cfgOver = {}) {
  const cfg = config(cfgOver);
  const api = new FakeN8n();
  const clock = new FakeClock(T0);
  const store = new MemoryStore();
  const channel = new RecordingChannel();
  const dog = new Watchdog(cfg, api, store, [channel], clock, quiet);
  /** Advance one minute at a time, polling each minute; `eachMinute` can add runs before the poll. */
  const minutes = async (count: number, eachMinute?: (minute: number, now: number) => void) => {
    for (let i = 0; i < count; i++) {
      clock.advance(MIN);
      const minute = Math.round((clock.now() - T0) / MIN);
      eachMinute?.(minute, clock.now());
      await dog.tick();
    }
  };
  return { cfg, api, clock, store, channel, dog, minutes };
}

test('watchdog: one alert when a scheduled workflow stops, silence while it stays broken, one recovery when it runs again', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();

  // 30 healthy minutes.
  await s.minutes(30, (m, now) => m % 5 === 0 && s.api.addRun('wf1', now - 2 * SEC));
  assert.deepEqual(s.channel.lines, []);
  assert.equal(s.dog.snapshot().workflows[0]!.state, 'ok');

  // It stops. Last run at 29:58, so the next is expected at 34:58 (n8n counts from the previous run).
  // Late after slack + one poll (36:58), missed after the grace period (38:58): the minute-39 poll alerts.
  await s.minutes(8);
  assert.deepEqual(s.channel.lines, [], 'no alert up to the deadline');
  assert.equal(s.dog.snapshot().workflows[0]!.state, 'late', 'amber before red');
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1']);
  assert.equal(s.channel.events[0]!.title, 'Missed run: Lead intake');
  assert.equal(s.dog.snapshot().workflows[0]!.state, 'down');

  // Two more hours of polling while broken: still exactly one message.
  await s.minutes(120);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1']);

  // It runs again.
  s.api.addRun('wf1', s.clock.now() + 30 * SEC);
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1', 'recovery missed_run wf1']);
  assert.match(s.channel.events[1]!.message, /Ran again at/);
  assert.equal(s.channel.events[1]!.details.resolution, 'recovered');

  await s.minutes(4);
  assert.equal(s.channel.events.length, 2);
  assert.equal(s.dog.snapshot().incidents.length, 0);
});

test('watchdog: a restart of the watchdog does not repeat an alert that is already open', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  await s.minutes(15);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1']);

  // New process, same state file.
  const channel2 = new RecordingChannel();
  const dog2 = new Watchdog(s.cfg, s.api, s.store, [channel2], s.clock, quiet);
  for (let i = 0; i < 10; i++) {
    s.clock.advance(MIN);
    await dog2.tick();
  }
  assert.deepEqual(channel2.lines, []);
  assert.equal(dog2.snapshot().incidents.length, 1);
});

test('watchdog: error streak alerts once at the threshold and recovers on the next success', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Invoice reminders', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  await s.minutes(25, (m, now) => m % 5 === 0 && s.api.addRun('wf1', now - 2 * SEC, m <= 5 ? 'success' : 'error'));
  // Failures at minutes 10, 15, 20, 25: the alert is sent once, at the third.
  assert.deepEqual(s.channel.lines, ['alert error_streak wf1']);
  assert.match(s.channel.events[0]!.message, /3 runs in a row have failed/);

  await s.minutes(5, (m, now) => m % 5 === 0 && s.api.addRun('wf1', now - 2 * SEC, 'success'));
  assert.deepEqual(s.channel.lines, ['alert error_streak wf1', 'recovery error_streak wf1']);
});

test('watchdog: a run first seen as "running" is re-read until it has a final status', async () => {
  const s = setup({ errorStreak: 1 });
  s.api.addWorkflow('wf1', 'Slow job', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  s.clock.advance(5 * MIN);
  const id = s.api.addRun('wf1', s.clock.now() - SEC, 'running');
  await s.dog.tick();
  assert.deepEqual(s.channel.lines, []);
  // Newer executions arrive on other workflows meanwhile; the open one must not be skipped.
  s.api.addWorkflow('wf2', 'Other', every5);
  s.api.addRun('wf2', s.clock.now());
  await s.minutes(1);
  s.api.finish(id, 'error');
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert error_streak wf1']);
});

test('watchdog: empty success reads item counts only for opted-in workflows', async () => {
  const s = setup({ outputBaselineRuns: 3 });
  s.api.addWorkflow('wf1', 'Abandoned carts', every5, { tags: [{ name: 'gonequiet-output' }] });
  s.api.addWorkflow('wf2', 'Not opted in', every5);
  const add = (now: number, items: number) => {
    s.api.outputs.set(s.api.addRun('wf1', now - 2 * SEC), items);
    s.api.addRun('wf2', now - 2 * SEC);
  };
  add(T0, 4);
  await s.dog.tick();
  await s.minutes(15, (m, now) => m % 5 === 0 && add(now, 3));
  assert.deepEqual(s.channel.lines, []);
  await s.minutes(10, (m, now) => m % 5 === 0 && add(now, 0));
  assert.deepEqual(s.channel.lines, ['alert empty_success wf1']);
  assert.match(s.channel.events[0]!.message, /returned 0 items/);
  await s.minutes(5, (m, now) => m % 5 === 0 && add(now, 2));
  assert.deepEqual(s.channel.lines, ['alert empty_success wf1', 'recovery empty_success wf1']);
  assert.match(s.channel.events[1]!.message, /returned 2 items again/);
  assert.equal(s.api.calls.outputs, 7, 'one detail read per successful run of the opted-in workflow, none for the other');
});

test('watchdog: n8n unreachable alerts once after N failed checks, then one "back" notice, and no storm afterwards', async () => {
  const s = setup({ unreachableAfter: 3 });
  for (const id of ['a', 'b', 'c', 'd']) s.api.addWorkflow(id, `Workflow ${id}`, every5);
  const runAll = (now: number) => ['a', 'b', 'c', 'd'].forEach((id) => s.api.addRun(id, now - 2 * SEC));
  runAll(T0);
  await s.dog.tick();
  await s.minutes(10, (m, now) => m % 5 === 0 && runAll(now));

  s.api.down = 'Cannot reach n8n at http://n8n.test/api/v1 (ECONNREFUSED)';
  await s.minutes(2);
  assert.deepEqual(s.channel.lines, [], 'two failed checks are not an outage yet');
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert unreachable']);
  assert.match(s.channel.events[0]!.message, /ECONNREFUSED/);
  assert.equal(s.dog.snapshot().n8n.reachable, false);

  // Down for 40 more minutes: every workflow misses eight runs. Still one message.
  await s.minutes(40);
  assert.deepEqual(s.channel.lines, ['alert unreachable']);

  // Back. Workflows resume on their schedule.
  s.api.down = null;
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert unreachable', 'recovery unreachable']);
  assert.equal(s.channel.events[1]!.title, 'n8n is back');
  await s.minutes(20, (m, now) => m % 5 === 0 && runAll(now));
  assert.deepEqual(s.channel.lines, ['alert unreachable', 'recovery unreachable'], 'runs missed during the outage are not alerted one by one');
});

test('watchdog: a workflow that stays dead after an outage is still caught', async () => {
  const s = setup({ unreachableAfter: 2 });
  s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  s.api.down = 'ECONNREFUSED';
  await s.minutes(5);
  s.api.down = null;
  await s.minutes(1); // back at minute 6; the next run is now expected by minute 11
  await s.minutes(8);
  assert.deepEqual(s.channel.lines, ['alert unreachable', 'recovery unreachable']);
  await s.minutes(2);
  assert.deepEqual(s.channel.lines, ['alert unreachable', 'recovery unreachable', 'alert missed_run wf1']);
});

test('watchdog: many alerts in one poll go out as a single digest per channel', async () => {
  const s = setup({ digestOver: 5 });
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (const id of ids) {
    s.api.addWorkflow(id, `Workflow ${id}`, every5);
    s.api.addRun(id, T0);
  }
  await s.dog.tick();
  await s.minutes(12);
  assert.equal(s.channel.batches.length, 1, 'one message');
  assert.equal(s.channel.batches[0]!.length, 8, 'carrying all eight alerts');
});

test('watchdog: a failed delivery is retried on later polls and delivered once', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  s.channel.failNext = 3;
  await s.minutes(10); // the alert is created at minute 10 and the first send fails
  assert.deepEqual(s.channel.lines, []);
  await s.minutes(2); // two more failures
  assert.deepEqual(s.channel.lines, []);
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1']);
  await s.minutes(5);
  assert.equal(s.channel.events.length, 1);
});

test('watchdog: deactivating a broken workflow closes its alert with a "closed" notice', async () => {
  const s = setup();
  const w = s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  await s.minutes(10);
  w.active = false;
  await s.minutes(1);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1', 'recovery missed_run wf1']);
  assert.equal(s.channel.events[1]!.title, 'Closed: Lead intake');
  assert.equal(s.channel.events[1]!.details.resolution, 'deactivated');
  assert.equal(s.dog.snapshot().workflows.length, 0);
});

test('watchdog: a workflow paused for hours and re-activated is not alerted for the pause', async () => {
  const s = setup();
  const w = s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  await s.minutes(5, (m, now) => m % 5 === 0 && s.api.addRun('wf1', now - 2 * SEC));
  w.active = false;
  await s.minutes(180);
  w.active = true;
  await s.minutes(8); // re-activated: the first run is expected within 5 minutes, alert only after 9
  assert.deepEqual(s.channel.lines, []);
  await s.minutes(3);
  assert.deepEqual(s.channel.lines, ['alert missed_run wf1'], 'but it is held to its schedule again');
});

test('watchdog: changing the schedule restarts the clock', async () => {
  const s = setup();
  const w = s.api.addWorkflow('wf1', 'Report', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  await s.minutes(4);
  const hourly = scheduleNodes({ field: 'hours', hoursInterval: 1 });
  w.nodes = hourly;
  w.activeVersion = { nodes: hourly };
  await s.minutes(30);
  assert.deepEqual(s.channel.lines, [], 'the old 5-minute expectation is gone');
  assert.equal(s.dog.snapshot().workflows[0]!.cadence.label, 'every hour at :00');
});

test('watchdog: the published version decides the trigger, not the unpublished draft', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Draft differs', scheduleNodes({ field: 'hours', hoursInterval: 1 }), { activeVersion: { nodes: every5 } });
  await s.dog.tick();
  assert.equal(s.dog.snapshot().workflows[0]!.cadence.label, 'every 5 minutes');
});

test('watchdog: ignored workflows are not watched', async () => {
  const s = setup({ ignore: ['Scratch pad'] });
  s.api.addWorkflow('wf1', 'Scratch pad', every5);
  s.api.addWorkflow('wf2', 'Tagged out', every5, { tags: [{ name: 'gonequiet-ignore' }] });
  s.api.addWorkflow('wf3', 'Watched', every5);
  await s.dog.tick();
  assert.deepEqual(s.dog.snapshot().workflows.map((w) => w.name), ['Watched']);
});

test('watchdog: event-driven workflows with little history are shown as learning and never alerted', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Stripe webhook', webhookNodes());
  s.api.addRun('wf1', T0 - HOUR, 'success', { mode: 'webhook' });
  s.api.addRun('wf1', T0, 'success', { mode: 'webhook' });
  // A scheduled workflow proves that this instance saves successful runs.
  s.api.addWorkflow('wf2', 'Heartbeat', every5);
  await s.dog.tick();
  await s.minutes(24 * 60, (m, now) => m % 5 === 0 && s.api.addRun('wf2', now - 2 * SEC));
  const stripe = s.dog.snapshot().workflows.find((w) => w.id === 'wf1')!;
  assert.equal(stripe.state, 'learning');
  assert.deepEqual(s.channel.lines, []);
});

test('watchdog: history is read once per workflow, then one incremental page per poll', async () => {
  const s = setup();
  for (const id of ['a', 'b', 'c']) {
    s.api.addWorkflow(id, `Workflow ${id}`, every5);
    s.api.addRun(id, T0);
  }
  await s.dog.tick();
  assert.equal(s.api.calls.executions, 3, 'first poll: one history read per workflow');
  await s.minutes(10);
  assert.equal(s.api.calls.executions, 13, 'afterwards: one read per poll');
  assert.equal(s.api.calls.workflows, 11);
});

test('watchdog: a long gap in its own polling triggers a fresh read of history instead of false alerts', async () => {
  const s = setup();
  s.api.addWorkflow('wf1', 'Lead intake', every5);
  s.api.addRun('wf1', T0);
  await s.dog.tick();
  // The watchdog host sleeps for six hours; n8n kept running the whole time.
  for (let m = 5; m <= 360; m += 5) s.api.addRun('wf1', T0 + m * MIN);
  s.clock.advance(360 * MIN + 30 * SEC);
  await s.dog.tick();
  assert.deepEqual(s.channel.lines, []);
  assert.equal(s.dog.snapshot().workflows[0]!.state, 'ok');
});

test('toRun: maps API executions, and skips ones that have not started', () => {
  assert.deepEqual(toRun({ id: '42', status: 'success', mode: 'trigger', startedAt: '2026-12-08T10:00:00.000Z', stoppedAt: '2026-12-08T10:00:01.000Z' }), {
    id: 42,
    startedAt: T0,
    stoppedAt: T0 + SEC,
    status: 'success',
    mode: 'trigger',
  });
  assert.equal(toRun({ id: '43', status: 'new', startedAt: null }), null);
  // Older n8n versions without a status field.
  assert.equal(toRun({ id: 44, finished: true, startedAt: '2026-12-08T10:00:00.000Z' })?.status, 'success');
  assert.equal(toRun({ id: 45, finished: false, startedAt: '2026-12-08T10:00:00.000Z', stoppedAt: '2026-12-08T10:00:01.000Z' })?.status, 'error');
  assert.equal(toRun({ id: 46, finished: false, startedAt: '2026-12-08T10:00:00.000Z' })?.status, 'running');
});
