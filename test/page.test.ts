import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ConfigError, loadConfig, matchesList } from '../src/config.js';
import { humanDuration, stamp } from '../src/format.js';
import { renderPage } from '../src/page.js';
import { createStatusServer, listen } from '../src/server.js';
import { emptyState, JsonFileStore } from '../src/store.js';
import { Watchdog, type Snapshot } from '../src/watchdog.js';
import { MemoryStore } from '../src/store.js';
import { at, config, FakeClock, FakeN8n, MIN, quiet, scheduleNodes, SEC, webhookNodes } from './helpers.js';

const T0 = at('2026-12-08T10:00:00Z');

async function snapshotWith(build: (api: FakeN8n) => void, minutes = 0): Promise<Snapshot> {
  const api = new FakeN8n();
  build(api);
  const clock = new FakeClock(T0);
  const dog = new Watchdog(config(), api, new MemoryStore(), [], clock, quiet);
  await dog.tick();
  for (let i = 0; i < minutes; i++) {
    clock.advance(MIN);
    await dog.tick();
  }
  return dog.snapshot();
}

test('page: all healthy reads as one sentence', async () => {
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', 'Lead intake', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
    api.addRun('wf1', T0 - 10 * SEC);
  });
  const html = renderPage(s);
  assert.match(html, /<h1>Everything ran when it should\.<\/h1>/);
  assert.match(html, /1 active workflow watched: 1 on time\./);
  assert.match(html, /On time/);
  assert.match(html, /every 5 minutes, from the schedule/);
});

test('page: a quiet workflow is the headline, sorted first, with the reason', async () => {
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', 'Alpha healthy', scheduleNodes({ field: 'hours', hoursInterval: 1 }));
    api.addRun('wf1', T0); // ran on its 10:00 tick; the next one is 11:00
    api.addWorkflow('wf2', 'Zulu broken', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
    api.addRun('wf2', T0 - 10 * SEC);
    api.addWorkflow('wf3', 'Stripe hook', webhookNodes());
  }, 12);
  const html = renderPage(s);
  assert.match(html, /<h1>1 workflow has gone quiet\.<\/h1>/);
  assert.ok(html.indexOf('Zulu broken') < html.indexOf('Alpha healthy'), 'broken workflow listed first');
  assert.match(html, /Gone quiet/);
  assert.match(html, /Learning/);
  assert.match(html, /No run since 2026-12-08 09:59 UTC/);
  assert.match(html, /Missed run: Zulu broken/, 'the alert is in the change log');
});

test('page: failed runs lead the headline, and workflows that cannot be checked are grouped once, never called on time', async () => {
  const noSave = { settings: { saveDataSuccessExecution: 'none' } };
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', 'Post scheduler', scheduleNodes({ field: 'hours', hoursInterval: 1 }), noSave);
    api.addRun('wf1', T0 - 2 * 60 * MIN, 'error');
    api.addRun('wf1', T0 - 60 * MIN, 'error');
    api.addWorkflow('wf2', 'Carousel poster', scheduleNodes({ field: 'hours', hoursInterval: 1 }), noSave);
    api.addWorkflow('wf3', 'News digest', scheduleNodes({ field: 'hours', hoursInterval: 1 }), noSave);
    api.addWorkflow('wf4', 'Lead intake', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
    api.addRun('wf4', T0 - 10 * SEC);
  });
  const html = renderPage(s);
  assert.match(html, /<h1>1 workflow failed its last run\.<\/h1>/);
  assert.ok(!html.includes('Everything is running'), 'no claim that everything runs while runs fail or cannot be checked');
  assert.match(html, /4 active workflows watched: 1 failed recently, 1 on time\. 2 of 4 cannot be checked for missed runs yet \(2 do not save successful runs\)\./);
  // the failing workflow: a link straight to the failed execution, and honest labels for what is not saved
  assert.match(html, /<a class="act" href="[^"]*\/workflow\/wf1\/executions\/\d+" rel="noopener">Open failed run<\/a>/);
  assert.match(html, /Last saved run/);
  assert.match(html, /<b>cannot tell<\/b><small>successful runs are not saved<\/small>/);
  // the two that cannot be checked: one heading, one explanation with the n8n fix, one line each
  assert.match(html, /Cannot be checked for missed runs \(2\)/);
  assert.equal(html.split('Save successful production executions').length - 1, 1, 'the fix is explained once');
  assert.equal(html.split('set to not save successful executions').length - 1, 1, 'the reason is not repeated per workflow');
  assert.match(html, /<li><a class="name" href="[^"]*\/workflow\/wf2"[^>]*>Carousel poster<\/a>.*no failed run on record/);
  assert.ok(!html.includes('<b>not known</b>'), 'no bare "not known"');
});

test('page: with nothing failing but some workflows unchecked, the headline does not claim everything ran', async () => {
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', 'Lead intake', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
    api.addRun('wf1', T0 - 10 * SEC);
    api.addWorkflow('wf2', 'Stripe hook', webhookNodes());
  });
  const html = renderPage(s);
  assert.match(html, /<h1>No failed runs\. Everything checked is on time\.<\/h1>/);
  assert.match(html, /<div class="hero learning">/, 'not shown in the all-clear colour');
  assert.match(html, /1 of 2 cannot be checked for missed runs yet \(1 still learning its rhythm\)\./);
  assert.match(html, /<b>not yet<\/b><small>learning from 0 runs<\/small>/);
});

test('page: times carry their moment so the page can show them in the reader\'s timezone', async () => {
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', 'Lead intake', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
    api.addRun('wf1', T0 - 10 * SEC);
  });
  const html = renderPage(s);
  assert.match(html, new RegExp(`<time datetime="${new Date(T0 - 10 * SEC).toISOString()}" data-local="clock">`));
  assert.match(html, /times in <span id="tz">/);
  assert.match(html, /function localTimes\(\)/);
});

test('page: workflow names and errors are escaped', async () => {
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', '<script>alert(1)</script> "x" & y', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
  });
  const html = renderPage(s);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &quot;x&quot; &amp; y/);
});

test('page: n8n not answering takes over the headline', async () => {
  const api = new FakeN8n();
  api.down = 'Cannot reach n8n at http://n8n.test/api/v1 (ECONNREFUSED)';
  const dog = new Watchdog(config(), api, new MemoryStore(), [], new FakeClock(T0), quiet);
  await dog.tick();
  const html = renderPage(dog.snapshot());
  assert.match(html, /<h1>n8n is not answering\.<\/h1>/);
  assert.match(html, /ECONNREFUSED/);
});

test('page: says it is unofficial, and forces a theme when asked', async () => {
  const s = await snapshotWith(() => {});
  assert.match(renderPage(s), /not affiliated with n8n/);
  assert.match(renderPage(s, 'dark'), /<html lang="en" class="dark">/);
  assert.match(renderPage(s), /No active workflows found\./);
});

// ---- server -------------------------------------------------------------------

async function serve(basicAuth: string | null, snapshot: () => Snapshot) {
  const server = createStatusServer({ basicAuth, pollSeconds: 60 }, snapshot);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('server: page, JSON twin, health check; read-only methods', async () => {
  const s = await snapshotWith((api) => {
    api.addWorkflow('wf1', 'Lead intake', scheduleNodes({ field: 'minutes', minutesInterval: 5 }));
  });
  const base = await serve(null, () => s);

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.match(await page.text(), /Lead intake/);

  const json = (await (await fetch(`${base}/api/status`)).json()) as Snapshot;
  assert.equal(json.workflows[0]!.name, 'Lead intake');
  assert.equal(JSON.stringify(json).includes('test-key'), false, 'the API key is never in the status output');

  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('server: a port that is already taken gives a clear message, not a stack trace', async () => {
  const s = await snapshotWith(() => {});
  const first = createStatusServer({ basicAuth: null, pollSeconds: 60 }, () => s);
  await listen(first, 0, '127.0.0.1');
  after(() => first.close());
  const port = (first.address() as AddressInfo).port;

  const second = createStatusServer({ basicAuth: null, pollSeconds: 60 }, () => s);
  await assert.rejects(listen(second, port, '127.0.0.1'), (err: unknown) => {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.message, `port ${port} is already in use, most likely by another gonequiet. Stop that one, or set GQ_PORT to a free port.`);
    return true;
  });
});

test('server: health check fails when the poll loop is stale', async () => {
  const s = await snapshotWith(() => {});
  const base = await serve(null, () => ({ ...s, generatedAt: s.generatedAt + 10 * MIN }));
  assert.equal((await fetch(`${base}/healthz`)).status, 503);
});

test('server: optional basic auth protects the page and JSON, not the health check', async () => {
  const s = await snapshotWith(() => {});
  const base = await serve('ops:hunter2', () => s);
  assert.equal((await fetch(`${base}/`)).status, 401);
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  assert.equal((await fetch(`${base}/`, { headers: { authorization: `Basic ${Buffer.from('ops:wrong').toString('base64')}` } })).status, 401);
  assert.equal((await fetch(`${base}/`, { headers: { authorization: `Basic ${Buffer.from('ops:hunter2').toString('base64')}` } })).status, 200);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

// ---- config, store, formatting ---------------------------------------------

test('config: N8N_URL and N8N_API_KEY are required; everything else has a default', () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ N8N_URL: 'http://x' }), /N8N_API_KEY is required/);
  assert.throws(() => loadConfig({ N8N_URL: 'n8n.local', N8N_API_KEY: 'k' }), /must start with http/);
  const c = loadConfig({ N8N_URL: 'https://n8n.example.test/api/v1/', N8N_API_KEY: ' k ' });
  assert.equal(c.n8nUrl, 'https://n8n.example.test');
  assert.equal(c.n8nApiKey, 'k');
  assert.equal(c.pollSeconds, 60);
  assert.equal(c.port, 8377);
  assert.equal(c.errorStreak, 3);
  assert.equal(c.minConfidence, 'medium');
  assert.equal(c.timezone, 'America/New_York', "n8n's own default");
  assert.equal(c.stateFile, './data/state.json');
});

test('config: bad values are rejected with the variable name', () => {
  const base = { N8N_URL: 'http://x', N8N_API_KEY: 'k' };
  assert.throws(() => loadConfig({ ...base, GQ_POLL_SECONDS: '2' }), /GQ_POLL_SECONDS/);
  assert.throws(() => loadConfig({ ...base, GQ_TIMEZONE: 'Mars/Olympus' }), /GQ_TIMEZONE/);
  assert.throws(() => loadConfig({ ...base, GQ_MIN_CONFIDENCE: 'maybe' }), /GQ_MIN_CONFIDENCE/);
  assert.throws(() => loadConfig({ ...base, GQ_TELEGRAM_BOT_TOKEN: '1:2' }), /Telegram needs both/);
  assert.throws(() => loadConfig({ ...base, GQ_BASIC_AUTH: 'nopassword' }), /GQ_BASIC_AUTH/);
});

test('config: instance timezone falls back to GENERIC_TIMEZONE, lists are split', () => {
  const c = loadConfig({ N8N_URL: 'http://x', N8N_API_KEY: 'k', GENERIC_TIMEZONE: 'Asia/Kolkata', GQ_IGNORE: ' Scratch , abc123 ,' });
  assert.equal(c.timezone, 'Asia/Kolkata');
  assert.deepEqual(c.ignore, ['Scratch', 'abc123']);
  assert.equal(matchesList(c.ignore, { id: 'zzz', name: 'scratch' }), true);
  assert.equal(matchesList(c.ignore, { id: 'abc123', name: 'Other' }), true);
  assert.equal(matchesList(c.ignore, { id: 'zzz', name: 'Other' }), false);
  assert.equal(matchesList(['*'], { id: 'zzz', name: 'Other' }), true);
});

test('store: state survives a round trip through the JSON file, written atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gonequiet-test-'));
  try {
    const file = join(dir, 'nested', 'state.json');
    const store = new JsonFileStore(file);
    assert.deepEqual(store.load(), emptyState(), 'a missing file is an empty state');
    const state = emptyState();
    state.lastSeenExecutionId = 42;
    state.instance.sawSavedSuccess = true;
    store.save(state);
    assert.deepEqual(new JsonFileStore(file).load(), state);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatting: durations and timestamps', () => {
  assert.equal(humanDuration(45 * SEC), '45 s');
  assert.equal(humanDuration(12 * MIN), '12 min');
  assert.equal(humanDuration(3.5 * 60 * MIN), '3.5 h');
  assert.equal(humanDuration(2 * 24 * 60 * MIN), '2 days');
  assert.equal(stamp(T0, 'UTC'), '2026-12-08 10:00 UTC');
  assert.equal(stamp(T0, 'Europe/Berlin'), '2026-12-08 11:00 CET');
});
