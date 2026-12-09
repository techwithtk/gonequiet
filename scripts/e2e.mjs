#!/usr/bin/env node
/**
 * End-to-end check of gonequiet against a THROWAWAY local n8n.
 *
 * This script wipes every workflow on the instance it is pointed at, so it
 * refuses to run unless the instance is on a local address and
 * E2E_THROWAWAY=yes is set. Never point it at an instance you care about.
 *
 * What it does, in order:
 *   1. starts the throwaway n8n and a local receiver that plays the part of
 *      Slack, Discord, Telegram, a generic webhook and two upstream APIs
 *   2. creates demo workflows and starts gonequiet with a read-only API key
 *   3. breaks one workflow so it stays "active" but stops firing, waits for
 *      the missed-run alert, restarts n8n, waits for the recovery notice
 *   4. makes one upstream fail (error streak) and one return nothing (empty
 *      success), waits for both alerts and both recoveries
 *   5. stops n8n (unreachable alert), starts it again (recovery)
 *   6. waits and checks that nothing else was sent
 *
 * Needs: E2E_N8N_URL, E2E_ADMIN_KEY, E2E_RO_KEY, E2E_ENCRYPTION_KEY,
 *        E2E_N8N_DIR, E2E_NODE_BIN, E2E_DATA_DIR, E2E_THROWAWAY=yes
 * Reads .e2e/credentials.env if present. Writes everything to .e2e/out/.
 */
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, appendFileSync, writeFileSync, existsSync, rmSync, openSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const execFileP = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const credFile = join(ROOT, '.e2e', 'credentials.env');
if (existsSync(credFile)) process.loadEnvFile(credFile);

const must = (name) => {
  const v = process.env[name];
  if (!v) {
    console.error(`e2e: ${name} is not set`);
    process.exit(64);
  }
  return v;
};

const MODE = process.env.E2E_MODE ?? 'full'; // full | smoke
const N8N_URL = must('E2E_N8N_URL').replace(/\/$/, '');
const n8nUrl = new URL(N8N_URL);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(n8nUrl.hostname) || process.env.E2E_THROWAWAY !== 'yes') {
  console.error('e2e: refusing to run. This script deletes every workflow on the instance.');
  console.error('     It only runs against a local address and with E2E_THROWAWAY=yes.');
  process.exit(64);
}
const ADMIN_KEY = must('E2E_ADMIN_KEY');
const RO_KEY = must('E2E_RO_KEY');
const N8N_DIR = must('E2E_N8N_DIR');
const NODE_BIN = must('E2E_NODE_BIN');
const DATA_DIR = must('E2E_DATA_DIR');
const OUT = resolve(process.env.E2E_OUT ?? join(ROOT, '.e2e', 'out'));
const TZ = 'Europe/Berlin';
const RECEIVER_PORT = 8378;
const STATUS_PORT = 8377;
const RECEIVER = `http://127.0.0.1:${RECEIVER_PORT}`;
const STATUS = `http://127.0.0.1:${STATUS_PORT}`;
const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => existsSync(p));

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'shots'), { recursive: true });
mkdirSync(join(OUT, 'frames'), { recursive: true });

// ---------------------------------------------------------------- logging
let t0 = Date.now();
const results = [];
const clock = () => {
  const s = Math.max(0, Math.round((Date.now() - t0) / 1000));
  return `+${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const log = (msg) => {
  const line = `[${clock()}] ${msg}`;
  console.log(line);
  appendFileSync(join(OUT, 'e2e.log'), line + '\n');
};
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
};

// ---------------------------------------------------------------- receiver
const received = [];
const flags = { invoicesDown: false, cartsEmpty: false };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function hookEvents() {
  return received
    .filter((r) => r.channel === 'webhook')
    .flatMap((r) => (r.body?.kind === 'digest' ? r.body.events.map((e) => ({ ...e, receivedAt: r.receivedAt })) : [{ ...r.body, receivedAt: r.receivedAt }]));
}

function inboxPage() {
  const rows = hookEvents()
    .map((e) => {
      const t = new Date(e.receivedAt).toLocaleTimeString('en-GB', { timeZone: TZ });
      const tone = e.kind === 'recovery' ? 'ok' : 'bad';
      return `<li class="${tone}"><div class="top"><b>${esc(e.title)}</b><time>${t}</time></div><p>${esc(e.message)}</p></li>`;
    })
    .join('');
  return `<!doctype html><meta charset="utf-8"><title>Alert receiver</title><style>
  body{margin:0;background:#f6f5f2;color:#1d1c1a;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  header{padding:22px 24px 14px;border-bottom:1px solid #dedbd3}
  header h1{margin:0;font-size:17px} header p{margin:4px 0 0;color:#6a665e;font-size:13px}
  ul{list-style:none;margin:0;padding:14px 16px}
  li{background:#fff;border:1px solid #dedbd3;border-left:4px solid #b3261e;border-radius:8px;padding:11px 14px;margin-bottom:10px}
  li.ok{border-left-color:#1f7a4d}
  .top{display:flex;justify-content:space-between;gap:12px} time{color:#6a665e;font-size:12px;white-space:nowrap}
  p{margin:5px 0 0;color:#45423c;font-size:13.5px}
  .empty{padding:26px 24px;color:#6a665e}
  </style><header><h1>Alert receiver</h1><p>What the watchdog has posted to the webhook</p></header>
  ${rows ? `<ul>${rows}</ul>` : '<p class="empty">Nothing received yet.</p>'}`;
}

const receiver = createServer((req, res) => {
  const url = new URL(req.url ?? '/', RECEIVER);
  if (req.method === 'GET') {
    if (url.pathname === '/upstream/invoices') {
      if (flags.invoicesDown) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end('{"error":"billing API is down"}');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"invoices":[{"id":101},{"id":102}]}');
    }
    if (url.pathname === '/upstream/carts') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ carts: flags.cartsEmpty ? [] : [{ id: 1 }, { id: 2 }, { id: 3 }] }));
    }
    if (url.pathname === '/inbox') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(inboxPage());
    }
    res.writeHead(404);
    return res.end();
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = raw;
    try {
      body = JSON.parse(raw);
    } catch {}
    const channel =
      url.pathname === '/hook' ? 'webhook' : url.pathname === '/slack' ? 'slack' : url.pathname === '/discord' ? 'discord' : /^\/bot[^/]+\/sendMessage$/.test(url.pathname) ? 'telegram' : 'other';
    const entry = { receivedAt: new Date().toISOString(), channel, path: url.pathname.replace(/\/bot[^/]+\//, '/bot<token>/'), body };
    received.push(entry);
    appendFileSync(join(OUT, 'received.jsonl'), JSON.stringify(entry) + '\n');
    if (channel === 'webhook') {
      for (const e of body.kind === 'digest' ? body.events : [body]) log(`received ${e.kind}: ${e.title}`);
    }
    if (channel === 'telegram') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true,"result":{"message_id":1}}');
    }
    if (channel === 'discord') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
});

// ---------------------------------------------------------------- processes
const children = new Set();
function track(child) {
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}
function killAll() {
  for (const c of children) {
    try {
      c.kill('SIGTERM');
    } catch {}
  }
}
process.on('exit', killAll);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    killAll();
    process.exit(130);
  });
}

let n8nProc = null;
async function startN8n() {
  const fd = openSync(join(OUT, 'n8n.log'), 'a');
  const env = {
    PATH: `${NODE_BIN}:${process.env.PATH}`,
    HOME: process.env.HOME,
    N8N_USER_FOLDER: DATA_DIR,
    N8N_PORT: n8nUrl.port,
    N8N_LISTEN_ADDRESS: '127.0.0.1',
    GENERIC_TIMEZONE: TZ,
    N8N_DIAGNOSTICS_ENABLED: 'false',
    N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
    N8N_TEMPLATES_ENABLED: 'false',
    N8N_PERSONALIZATION_ENABLED: 'false',
    N8N_HIRING_BANNER_ENABLED: 'false',
    N8N_SECURE_COOKIE: 'false',
    N8N_ENCRYPTION_KEY: must('E2E_ENCRYPTION_KEY'),
  };
  n8nProc = track(spawn(join(N8N_DIR, 'node_modules', '.bin', 'n8n'), ['start'], { cwd: N8N_DIR, env, stdio: ['ignore', fd, fd] }));
  const started = Date.now();
  for (;;) {
    try {
      // /healthz answers before the public API is mounted, so ask the API itself.
      const r = await fetch(`${N8N_URL}/api/v1/workflows?limit=1`, { headers: { 'X-N8N-API-KEY': ADMIN_KEY } });
      if (r.ok) break;
    } catch {}
    if (Date.now() - started > 90_000) throw new Error('n8n did not become ready in 90 s');
    await sleep(500);
  }
  return Math.round((Date.now() - started) / 1000);
}
async function stopN8n() {
  if (!n8nProc) return;
  const p = n8nProc;
  n8nProc = null;
  const gone = new Promise((r) => p.once('exit', r));
  p.kill('SIGTERM');
  const timer = setTimeout(() => p.kill('SIGKILL'), 20_000);
  await gone;
  clearTimeout(timer);
}

let dogProc = null;
function startWatchdog() {
  const fd = openSync(join(OUT, 'watchdog.log'), 'a');
  // The watchdog only ever gets the read-only key.
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    N8N_URL,
    N8N_API_KEY: RO_KEY,
    GQ_PORT: String(STATUS_PORT),
    GQ_HOST: '127.0.0.1',
    GQ_POLL_SECONDS: '10',
    GQ_GRACE_SECONDS: '30',
    GQ_ERROR_STREAK: '3',
    GQ_UNREACHABLE_AFTER: '6',
    GQ_TIMEZONE: TZ,
    GQ_MIN_SAMPLES: '8',
    GQ_OUTPUT_BASELINE_RUNS: '3',
    GQ_OUTPUT_CONSECUTIVE: '2',
    GQ_STATE_FILE: join(OUT, 'state.json'),
    GQ_PUBLIC_URL: STATUS,
    GQ_WEBHOOK_URL: `${RECEIVER}/hook`,
    GQ_SLACK_WEBHOOK_URL: `${RECEIVER}/slack`,
    GQ_DISCORD_WEBHOOK_URL: `${RECEIVER}/discord`,
    GQ_TELEGRAM_BOT_TOKEN: '000000:LOCAL-TEST-TOKEN',
    GQ_TELEGRAM_CHAT_ID: '-1000000000',
    GQ_TELEGRAM_API_BASE: RECEIVER,
  };
  dogProc = track(spawn(process.execPath, [join(ROOT, 'dist', 'src', 'cli.js')], { cwd: OUT, env, stdio: ['ignore', fd, fd] }));
}

// ---------------------------------------------------------------- n8n API (test harness, admin key)
async function api(method, path, body) {
  const res = await fetch(`${N8N_URL}/api/v1${path}`, {
    method,
    headers: { 'X-N8N-API-KEY': ADMIN_KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const schedule = (rule) => ({ id: 't1', name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.3, position: [0, 0], parameters: { rule: { interval: [rule] } } });
const webhook = (path) => ({ id: 't1', name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], webhookId: randomUUID(), parameters: { httpMethod: 'POST', path, options: {} } });
const setNode = { id: 'n1', name: 'Shape record', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [220, 0], parameters: { assignments: { assignments: [{ id: 'x1', name: 'ok', value: 'yes', type: 'string' }] }, options: {} } };
const http = (name, url) => ({ id: 'n1', name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [220, 0], parameters: { url, options: {} } });
const splitOut = { id: 'n2', name: 'One item per cart', type: 'n8n-nodes-base.splitOut', typeVersion: 1, position: [440, 0], parameters: { fieldToSplitOut: 'carts', options: {} } };
const chain = (...nodes) => {
  const connections = {};
  for (let i = 0; i < nodes.length - 1; i++) connections[nodes[i].name] = { main: [[{ node: nodes[i + 1].name, type: 'main', index: 0 }]] };
  return { nodes, connections, settings: { executionOrder: 'v1' } };
};

const WORKFLOWS = {
  leads: { name: 'Lead intake to CRM', ...chain(schedule({ field: 'minutes', minutesInterval: 1 }), setNode) },
  invoices: { name: 'Invoice reminders', ...chain(schedule({ field: 'minutes', minutesInterval: 1 }), http('Fetch unpaid invoices', `${RECEIVER}/upstream/invoices`)) },
  carts: { name: 'Abandoned cart emails', ...chain(schedule({ field: 'minutes', minutesInterval: 1 }), http('Fetch abandoned carts', `${RECEIVER}/upstream/carts`), splitOut) },
  inventory: { name: 'Inventory sync', ...chain(schedule({ field: 'minutes', minutesInterval: 2 }), setNode) },
  reviews: { name: 'Review requests', ...chain(schedule({ field: 'minutes', minutesInterval: 7 }), setNode) },
  digest: { name: 'Hourly support digest', ...chain(schedule({ field: 'hours', hoursInterval: 1, triggerAtMinute: 0 }), setNode) },
  backup: { name: 'Nightly database backup', ...chain(schedule({ field: 'days', daysInterval: 1, triggerAtHour: 2, triggerAtMinute: 30 }), setNode) },
  report: { name: 'Weekly revenue report', ...chain(schedule({ field: 'weeks', weeksInterval: 1, triggerAtDay: [1], triggerAtHour: 9, triggerAtMinute: 0 }), setNode) },
  close: { name: 'Month-end close', ...chain(schedule({ field: 'cronExpression', expression: '30 6 1 * *' }), setNode) },
  form: { name: 'Contact form to Slack', ...chain(webhook('gq-contact-form'), setNode) },
  refunds: { name: 'Refund to ledger', ...chain(webhook('gq-refund'), setNode) },
};
const ids = {};

async function resetInstance() {
  const existing = await api('GET', '/workflows?limit=250');
  for (const wf of existing.data) {
    if (wf.active) await api('POST', `/workflows/${wf.id}/deactivate`);
    // n8n answers 409 for a moment while the workflow is still being unpublished.
    for (let attempt = 0; ; attempt++) {
      try {
        await api('DELETE', `/workflows/${wf.id}`);
        break;
      } catch (err) {
        if (attempt >= 30 || !String(err).includes('409')) throw err;
        await sleep(500);
      }
    }
  }
  return existing.data.length;
}

async function createWorkflows() {
  for (const [key, def] of Object.entries(WORKFLOWS)) {
    const created = await api('POST', '/workflows', def);
    ids[key] = created.id;
    await api('POST', `/workflows/${created.id}/activate`);
  }
  // Opt one workflow into the empty-result check with a tag.
  const tags = await api('GET', '/tags?limit=100');
  let tag = tags.data.find((t) => t.name === 'gonequiet-output');
  if (!tag) tag = await api('POST', '/tags', { name: 'gonequiet-output' });
  await api('PUT', `/workflows/${ids.carts}/tags`, [{ id: tag.id }]);
}

const callWebhook = (path) => fetch(`${N8N_URL}/webhook/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"demo":true}' }).then((r) => r.status).catch(() => 0);

async function breakSchedule(workflowId) {
  // Reproduces the end state of n8n issue #43133: the scheduler's job row is
  // gone, the workflow still reports active, and it never fires again until
  // the main process restarts.
  const db = join(DATA_DIR, '.n8n', 'database.sqlite');
  const { stdout } = await execFileP('sqlite3', [db, '.timeout 8000', `delete from scheduled_job where ownerType='workflow' and ownerId='${workflowId}'; select changes();`]);
  return Number(stdout.trim().split('\n').pop());
}

/**
 * A restart that swallows a scheduled run is a real missed run, and the watchdog would say so.
 * To keep this script's expected alert list exact, restart only when no slow workflow is about to fire.
 */
async function waitForQuietWindow() {
  const slow = [
    ['inventory', 120_000],
    ['reviews', 420_000],
  ];
  for (let i = 0; i < 120; i++) {
    let clear = 3_600_000 - (Date.now() % 3_600_000) > 45_000; // not just before the hourly workflow
    for (const [key, every] of slow) {
      const page = await api('GET', `/executions?workflowId=${ids[key]}&limit=1`);
      const last = page.data[0] ? Date.parse(page.data[0].startedAt) : null;
      if (last !== null && last + every - Date.now() < 45_000) clear = false;
    }
    if (clear) return;
    await sleep(2_000);
  }
}

async function recordFixtures() {
  try {
    const { stdout } = await execFileP(process.execPath, [join(ROOT, 'scripts', 'record-fixtures.mjs'), join(OUT, 'fixtures')], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, N8N_URL, N8N_API_KEY: RO_KEY },
      timeout: 90_000,
    });
    for (const line of stdout.trim().split('\n')) log(`fixtures: ${line}`);
  } catch (err) {
    log(`fixture recording failed: ${String(err).slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------- screenshots
let shotQueue = Promise.resolve();
function shot(file, url, width, height, scale = 2) {
  if (!CHROME) return Promise.resolve();
  shotQueue = shotQueue.then(async () => {
    try {
      await execFileP(
        CHROME,
        ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(OUT, 'chrome-profile')}`, `--force-device-scale-factor=${scale}`, `--window-size=${width},${height}`, '--virtual-time-budget=1500', `--screenshot=${file}`, url],
        { timeout: 40_000 },
      );
    } catch (err) {
      log(`screenshot failed: ${String(err).slice(0, 160)}`);
    }
  });
  return shotQueue;
}
const PAGE_H = Number(process.env.E2E_PAGE_H ?? 1760);
async function keyShot(name) {
  await shot(join(OUT, 'shots', `${name}-light.png`), `${STATUS}/?theme=light`, 1280, PAGE_H);
  await shot(join(OUT, 'shots', `${name}-dark.png`), `${STATUS}/?theme=dark`, 1280, PAGE_H);
  try {
    const status = await fetch(`${STATUS}/api/status`).then((r) => r.json());
    writeFileSync(join(OUT, 'shots', `${name}.status.json`), JSON.stringify(status, null, 2));
  } catch {}
  log(`screenshot ${name}`);
}
let frameNo = 0;
let framing = false;
async function frameLoop() {
  while (framing) {
    const n = String(++frameNo).padStart(3, '0');
    const started = Date.now();
    await shot(join(OUT, 'frames', `status-${n}.png`), `${STATUS}/?theme=light`, 1000, 900, 1);
    await shot(join(OUT, 'frames', `inbox-${n}.png`), `${RECEIVER}/inbox`, 520, 900, 1); // headless Chrome lays out at 500 px minimum
    appendFileSync(join(OUT, 'frames', 'index.txt'), `${n} ${clock()}\n`);
    await sleep(Math.max(0, 10_000 - (Date.now() - started)));
  }
}

// ---------------------------------------------------------------- waiting
const isEvent = (kind, type, workflowKey) => (e) => e.kind === kind && e.type === type && (workflowKey ? e.workflow?.id === ids[workflowKey] : !e.workflow);
async function waitFor(label, pred, timeoutMs, since = 0) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const hit = hookEvents().find((e) => pred(e) && Date.parse(e.receivedAt) >= since);
    if (hit) {
      check(label, true, `${Math.round((Date.parse(hit.receivedAt) - (since || started)) / 1000)} s`);
      return hit;
    }
    await sleep(1000);
  }
  check(label, false, `nothing within ${Math.round(timeoutMs / 1000)} s`);
  return null;
}

// ---------------------------------------------------------------- run
async function main() {
  await new Promise((r) => receiver.listen(RECEIVER_PORT, '127.0.0.1', r));
  log(`mode ${MODE}; n8n ${N8N_URL}; watchdog ${STATUS}; receiver ${RECEIVER}`);
  log(`n8n ready ${await startN8n()} s after start`);
  log(`removed ${await resetInstance()} old workflow(s)`);
  await createWorkflows();
  log(`created and activated ${Object.keys(ids).length} workflows`);

  // Webhook traffic: enough history for a low-confidence learned cadence on
  // one workflow, and too little on the other so that it stays "learning".
  (async () => {
    for (let i = 0; i < 13; i++) {
      await callWebhook('gq-contact-form');
      if (i === 2 || i === 6 || i === 11) await callWebhook('gq-refund');
      await sleep(20_000);
    }
  })();

  t0 = Date.now();
  startWatchdog();
  log('watchdog started with the read-only key');

  if (MODE === 'smoke') {
    await sleep(Number(process.env.E2E_SMOKE_SECONDS ?? 150) * 1000);
    await keyShot('smoke');
    return;
  }

  // 1. Baseline.
  await sleep(330_000);
  check('no alert during the first 5.5 minutes', hookEvents().length === 0, `${hookEvents().length} event(s)`);
  await keyShot('01-all-green');

  // 2. Break one workflow: still active, never fires.
  framing = true;
  const frames = frameLoop();
  await sleep(25_000);
  const brokeAt = Date.now();
  const removed = await breakSchedule(ids.leads);
  log(`broke "${WORKFLOWS.leads.name}": removed ${removed} scheduler row (workflow still reports active)`);
  const stillActive = (await api('GET', `/workflows/${ids.leads}`)).active === true;
  check('broken workflow still reports active in the n8n API', stillActive);
  const missed = await waitFor('missed-run alert received', isEvent('alert', 'missed_run', 'leads'), 300_000, brokeAt);
  await sleep(12_000);
  await keyShot('02-gone-quiet');
  await sleep(20_000);
  framing = false;
  await frames;
  if (missed) writeFileSync(join(OUT, 'alert-missed-run.json'), JSON.stringify(missed, null, 2));

  // 3. Fix it the way the issue says it is fixed: restart n8n.
  await waitForQuietWindow();
  const restartAt = Date.now();
  await stopN8n();
  log(`n8n restarted, ready ${await startN8n()} s after start`);
  const recovered = await waitFor('recovery notice received after the fix', isEvent('recovery', 'missed_run', 'leads'), 240_000, restartAt);
  if (recovered) writeFileSync(join(OUT, 'recovery-missed-run.json'), JSON.stringify(recovered, null, 2));
  check('short restart did not raise an "unreachable" alert', !hookEvents().some((e) => e.type === 'unreachable'));
  await keyShot('03-recovered');

  // 4. Error streak and empty success.
  const upstreamAt = Date.now();
  flags.invoicesDown = true;
  flags.cartsEmpty = true;
  log('upstream: invoices API now returns 500, carts API now returns an empty list');
  const [failing, empty] = await Promise.all([
    waitFor('error-streak alert received', isEvent('alert', 'error_streak', 'invoices'), 360_000, upstreamAt),
    waitFor('empty-success alert received', isEvent('alert', 'empty_success', 'carts'), 360_000, upstreamAt),
  ]);
  if (failing) writeFileSync(join(OUT, 'alert-error-streak.json'), JSON.stringify(failing, null, 2));
  if (empty) writeFileSync(join(OUT, 'alert-empty-success.json'), JSON.stringify(empty, null, 2));
  await sleep(8_000);
  await keyShot('04-mixed');
  await recordFixtures();
  const healedAt = Date.now();
  flags.invoicesDown = false;
  flags.cartsEmpty = false;
  log('upstream: both APIs healthy again');
  await Promise.all([
    waitFor('error-streak recovery received', isEvent('recovery', 'error_streak', 'invoices'), 240_000, healedAt),
    waitFor('empty-success recovery received', isEvent('recovery', 'empty_success', 'carts'), 240_000, healedAt),
  ]);

  // 5. n8n itself goes away.
  const downAt = Date.now();
  await stopN8n();
  log('n8n stopped');
  const unreachable = await waitFor('unreachable alert received', isEvent('alert', 'unreachable', null), 180_000, downAt);
  if (unreachable) writeFileSync(join(OUT, 'alert-unreachable.json'), JSON.stringify(unreachable, null, 2));
  await sleep(6_000);
  await keyShot('05-unreachable');
  const upAt = Date.now();
  log(`n8n started again, ready ${await startN8n()} s after start`);
  const back = await waitFor('"n8n is back" notice received', isEvent('recovery', 'unreachable', null), 120_000, upAt);
  if (back) writeFileSync(join(OUT, 'recovery-unreachable.json'), JSON.stringify(back, null, 2));

  // 6. Quiet period: nothing else may be sent.
  const before = hookEvents().length;
  await sleep(200_000);
  check('no further alerts in the 200 s after the outage (no alert storm)', hookEvents().length === before, `${hookEvents().length - before} extra`);
  await keyShot('06-final');

  // Totals.
  const events = hookEvents();
  const tally = {};
  for (const e of events) {
    const k = `${e.kind} ${e.type}${e.workflow ? ' ' + e.workflow.name : ''}`;
    tally[k] = (tally[k] ?? 0) + 1;
  }
  const expected = [
    `alert missed_run ${WORKFLOWS.leads.name}`,
    `recovery missed_run ${WORKFLOWS.leads.name}`,
    `alert error_streak ${WORKFLOWS.invoices.name}`,
    `recovery error_streak ${WORKFLOWS.invoices.name}`,
    `alert empty_success ${WORKFLOWS.carts.name}`,
    `recovery empty_success ${WORKFLOWS.carts.name}`,
    'alert unreachable',
    'recovery unreachable',
  ];
  check('each alert and each recovery was sent exactly once', expected.every((k) => tally[k] === 1) && events.length === expected.length, JSON.stringify(tally));
  const perChannel = {};
  for (const r of received) perChannel[r.channel] = (perChannel[r.channel] ?? 0) + 1;
  check('webhook, Slack, Discord and Telegram mocks each got every message', ['webhook', 'slack', 'discord', 'telegram'].every((c) => perChannel[c] === perChannel.webhook), JSON.stringify(perChannel));
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ results, tally, perChannel, events }, null, 2));
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  log(`ERROR ${err?.stack ?? err}`);
} finally {
  framing = false;
  await shotQueue;
  if (dogProc) dogProc.kill('SIGTERM');
  await stopN8n().catch(() => {});
  receiver.close();
  const bad = results.filter((r) => !r.pass).length;
  log(`done: ${results.length - bad} passed, ${bad} failed${failed ? ', stopped early by an error' : ''}`);
  await sleep(500);
  process.exit(failed || bad ? 1 : 0);
}
