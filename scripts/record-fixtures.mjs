#!/usr/bin/env node
/**
 * Record API responses from an n8n instance as test fixtures.
 * Read-only: three GET endpoints, the same ones the watchdog uses.
 * Scrubs owner and project data and anything that looks like a secret.
 *
 *   N8N_URL=http://127.0.0.1:5699 N8N_API_KEY=... node scripts/record-fixtures.mjs <out-dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const base = (process.env.N8N_URL ?? '').replace(/\/$/, '');
const key = process.env.N8N_API_KEY ?? '';
const out = resolve(process.argv[2] ?? 'fixtures-out');
if (!base || !key) {
  console.error('record-fixtures: set N8N_URL and N8N_API_KEY');
  process.exit(64);
}
mkdirSync(out, { recursive: true });

const DROP = new Set(['shared', 'homeProject', 'staticData', 'pinData', 'meta', 'resumeToken', 'workflowPublishHistory', 'nodeGroups', 'scopes', 'authors']);
const SECRET = /token|secret|password|apikey|api_key|authorization|email|cookie/i;
function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(value)) {
      if (DROP.has(k) || SECRET.test(k)) continue;
      o[k] = scrub(v);
    }
    return o;
  }
  return value;
}

async function get(path) {
  const res = await fetch(`${base}/api/v1${path}`, { method: 'GET', headers: { 'X-N8N-API-KEY': key, accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
}
const save = (name, data) => writeFileSync(join(out, name), JSON.stringify(scrub(data), null, 2) + '\n');

const workflows = await get('/workflows?active=true&limit=250&excludePinnedData=true');
save('workflows.active.json', workflows);

const executions = await get('/executions?limit=100');
save('executions.page.json', executions);

const byName = Object.fromEntries(workflows.data.map((w) => [w.name, w.id]));
const pick = async (label, workflowName, status, want) => {
  const id = byName[workflowName];
  if (!id) return;
  const page = await get(`/executions?workflowId=${id}&status=${status}&limit=30`);
  for (const e of page.data) {
    const full = await get(`/executions/${e.id}?includeData=true`);
    const last = full.data?.resultData?.lastNodeExecuted;
    const runs = last ? full.data.resultData.runData?.[last] : null;
    let items = 0;
    for (const run of runs ?? []) for (const branch of run?.data?.main ?? []) items += branch?.length ?? 0;
    if (want(items)) {
      save(`execution.${label}.json`, full);
      console.log(`${label}: execution ${e.id}, ${items} item(s)`);
      return;
    }
  }
  console.log(`${label}: nothing matching found`);
};
await pick('with-items', 'Abandoned cart emails', 'success', (n) => n > 0);
await pick('empty', 'Abandoned cart emails', 'success', (n) => n === 0);
await pick('failed', 'Invoice reminders', 'error', () => true);
console.log(`saved to ${out}: ${workflows.data.length} workflows, ${executions.data.length} executions`);
