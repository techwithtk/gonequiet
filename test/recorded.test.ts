import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countOutputItems, N8nClient, type ApiExecution, type ApiWorkflow } from '../src/n8nClient.js';
import { MemoryStore } from '../src/store.js';
import { describeTrigger } from '../src/triggers.js';
import { toRun, Watchdog } from '../src/watchdog.js';
import { at, config, FakeClock, fixture, quiet, RecordingChannel } from './helpers.js';

// Responses recorded from a real n8n 2.50.8 through its public API with a read-only key, during the
// end-to-end run of 2026-12-09 (scripts/record-fixtures.mjs). Owner and project fields are scrubbed.
const DIR = 'n8n-2.50.8';
const workflows = fixture<{ data: ApiWorkflow[]; nextCursor: string | null }>(`${DIR}/workflows.active.json`);
const executions = fixture<{ data: ApiExecution[]; nextCursor: string | null }>(`${DIR}/executions.page.json`);
const withItems = fixture<ApiExecution>(`${DIR}/execution.with-items.json`);
const empty = fixture<ApiExecution>(`${DIR}/execution.empty.json`);
const failed = fixture<ApiExecution>(`${DIR}/execution.failed.json`);

test('recorded n8n: every workflow in the list is read with the right trigger', () => {
  const read = Object.fromEntries(
    workflows.data.map((w) => {
      const t = describeTrigger(w.activeVersion?.nodes ?? w.nodes ?? []);
      const rule = t.rules[0];
      return [w.name, t.kind === 'event' ? 'event' : rule?.everyMs !== undefined ? `every ${rule.everyMs / 60_000} min` : `cron ${rule?.cron}`];
    }),
  );
  assert.deepEqual(read, {
    'Abandoned cart emails': 'every 1 min',
    'Contact form to Slack': 'event',
    'Hourly support digest': 'cron 0 0 */1 * * *', // spelled the way n8n's own conversion writes it
    'Inventory sync': 'every 2 min',
    'Invoice reminders': 'every 1 min',
    'Lead intake to CRM': 'every 1 min',
    'Month-end close': 'cron 30 6 1 * *', // a custom expression is kept exactly as typed
    'Nightly database backup': 'cron 0 30 2 * * *',
    'Refund to ledger': 'event',
    'Review requests': 'every 7 min',
    'Weekly revenue report': 'cron 0 0 9 * * 1',
  });
});

test('recorded n8n: the execution list maps to runs without losing any', () => {
  const runs = executions.data.map(toRun);
  assert.equal(runs.length, 63);
  assert.ok(runs.every((r) => r !== null));
  const tally: Record<string, number> = {};
  for (const r of runs) tally[`${r!.status} ${r!.mode}`] = (tally[`${r!.status} ${r!.mode}`] ?? 0) + 1;
  assert.deepEqual(tally, { 'success trigger': 44, 'success webhook': 16, 'error trigger': 3 });
  const ids = runs.map((r) => r!.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'n8n returns newest first');
});

test('recorded n8n: output items are counted from real execution data', () => {
  assert.equal(countOutputItems(withItems), 3, 'three carts came back');
  assert.equal(countOutputItems(empty), 0, 'the upstream returned an empty list, the run still succeeded');
  assert.equal(countOutputItems(failed), null, 'a failed node has no output to count: unknown, not zero');
});

test('recorded n8n: the real client and watchdog replay the recording to the states seen live', async () => {
  const requests: string[] = [];
  const full: Record<string, ApiExecution> = { [String(withItems.id)]: withItems, [String(empty.id)]: empty, [String(failed.id)]: failed };
  const fetchReplay = async (url: string, init: { method: string }) => {
    assert.equal(init.method, 'GET');
    const u = new URL(url);
    requests.push(u.pathname);
    let body: unknown;
    if (u.pathname === '/api/v1/workflows') body = workflows;
    else if (u.pathname === '/api/v1/executions') {
      const id = u.searchParams.get('workflowId');
      const data = executions.data.filter((e) => !id || e.workflowId === id).slice(0, Number(u.searchParams.get('limit')));
      body = { data, nextCursor: null };
    } else {
      // Executions that were not recorded in full answer the way n8n does once their data is pruned.
      const id = u.pathname.split('/').pop()!;
      body = full[id] ?? { ...executions.data.find((e) => String(e.id) === id), data: null };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const cfg = config({ timezone: 'Europe/Berlin', pollSeconds: 10, graceSeconds: 30 });
  const api = new N8nClient(cfg.n8nUrl, cfg.n8nApiKey, fetchReplay as never);
  const channel = new RecordingChannel();
  // Six seconds after the newest recorded execution.
  const dog = new Watchdog(cfg, api, new MemoryStore(), [channel], new FakeClock(at('2026-12-09T10:31:50Z')), quiet);
  await dog.tick();

  const states = Object.fromEntries(dog.snapshot().workflows.map((w) => [w.name, w.state]));
  assert.deepEqual(states, {
    'Abandoned cart emails': 'ok', // one empty run is on record, but pruned data leaves too few counted runs for a baseline
    'Contact form to Slack': 'late', // the test stopped calling this webhook ten minutes earlier; low confidence, so no alert
    'Hourly support digest': 'ok',
    'Inventory sync': 'ok',
    'Invoice reminders': 'down', // three failed runs in a row, as alerted live
    'Lead intake to CRM': 'ok', // broken and repaired earlier in the run; running again
    'Month-end close': 'ok',
    'Nightly database backup': 'ok',
    'Refund to ledger': 'learning',
    'Review requests': 'ok',
    'Weekly revenue report': 'ok',
  });
  assert.deepEqual(channel.lines, [`alert error_streak ${workflows.data.find((w) => w.name === 'Invoice reminders')!.id}`]);
  assert.ok(requests.every((p) => p.startsWith('/api/v1/workflows') || p.startsWith('/api/v1/executions')), 'only the three read endpoints are used');
});
