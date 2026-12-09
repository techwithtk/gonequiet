import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEMO_CYCLE_MS, DEMO_NOTICE, DemoN8n } from '../src/demo.js';
import { renderPage } from '../src/page.js';
import { MemoryStore } from '../src/store.js';
import { Watchdog } from '../src/watchdog.js';
import { at, config, FakeClock, quiet, RecordingChannel, SEC } from './helpers.js';

// The demo is the real watchdog on a simulated n8n, so this is also a whole-loop test of all three workflow alerts.
test('demo: one full cycle raises each alert once and recovers each once', async () => {
  const clock = new FakeClock(at('2026-12-08T10:07:13Z'));
  const cfg = config({ pollSeconds: 5, graceSeconds: 10, timezone: 'Europe/Berlin' });
  const channel = new RecordingChannel();
  const dog = new Watchdog(cfg, new DemoN8n(clock, cfg.timezone), new MemoryStore(), [channel], clock, quiet);
  dog.notice = DEMO_NOTICE;

  await dog.tick();
  const first = dog.snapshot();
  assert.equal(first.workflows.length, 9);
  assert.deepEqual(
    first.workflows.map((w) => `${w.name}: ${w.state}`).sort(),
    [
      'Abandoned cart emails: ok',
      'Contact form to Slack: ok',
      'Daily social post: unknown', // set to not save successful runs, so a missed run cannot be seen
      'Hourly support digest: ok',
      'Invoice reminders: ok',
      'Lead intake to CRM: ok',
      'Nightly database backup: ok',
      'Refund to ledger: learning',
      'Weekly revenue report: ok',
    ],
  );
  assert.match(renderPage(first), /Demo: these workflows are simulated/);

  const seen: string[] = [];
  const when = new Map<string, number>();
  for (let s = 5; s <= DEMO_CYCLE_MS / SEC + 40; s += 5) {
    clock.advance(5 * SEC);
    await dog.tick();
    for (const line of channel.lines.slice(seen.length)) {
      seen.push(line);
      when.set(line, s);
    }
  }

  assert.deepEqual(seen, [
    'alert missed_run demo1',
    'alert error_streak demo2',
    'alert empty_success demo3',
    'recovery missed_run demo1',
    'recovery error_streak demo2',
    'recovery empty_success demo3',
  ]);
  // Last run at 0:30, next due 1:00, missed once slack (10 s), one poll (5 s) and the grace (10 s) have passed.
  assert.ok(when.get('alert missed_run demo1')! >= 85 && when.get('alert missed_run demo1')! <= 95, `missed run alerted at ${when.get('alert missed_run demo1')} s`);
  assert.ok(when.get('alert error_streak demo2')! >= 120 && when.get('alert error_streak demo2')! <= 130);
  assert.ok(when.get('alert empty_success demo3')! >= 150 && when.get('alert empty_success demo3')! <= 160);
  assert.equal(dog.snapshot().incidents.length, 0, 'everything is closed again before the next cycle bites');
});

test('demo: the simulated history is stable and newest-first like n8n', async () => {
  const clock = new FakeClock(at('2026-12-08T10:07:13Z'));
  const api = new DemoN8n(clock, 'UTC');
  const page = await api.listExecutions({ workflowId: 'demo5', limit: 100 });
  const starts = page.data.map((e) => e.startedAt!.slice(11, 16));
  assert.equal(starts.length, 30, 'thirty nightly backups in thirty days');
  assert.ok(starts.every((t) => t === '02:30'), 'each at 02:30');
  const ids = page.data.map((e) => Number(e.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
});
