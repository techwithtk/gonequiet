import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countOutputItems, N8nApiError, N8nClient } from '../src/n8nClient.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function fakeFetch(responder: (url: URL, n: number) => { status?: number; body?: unknown; headers?: Record<string, string>; throws?: Error }) {
  const calls: Call[] = [];
  const impl = async (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }) => {
    calls.push({ url, method: init.method, headers: init.headers });
    const r = responder(new URL(url), calls.length);
    if (r.throws) throw r.throws;
    const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
    return new Response(body, { status: r.status ?? 200, headers: { 'content-type': 'application/json', ...r.headers } });
  };
  return { calls, impl };
}

test('client: only ever sends GET, with the API key header, to /api/v1', async () => {
  const f = fakeFetch(() => ({ body: { data: [], nextCursor: null } }));
  const client = new N8nClient('http://n8n.test/', 'secret-key', f.impl);
  await client.listActiveWorkflows();
  await client.listExecutions({ limit: 50 });
  await client.listExecutions({ workflowId: 'abc', limit: 999 });
  await client.getOutputItems(7);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ['GET', 'GET', 'GET', 'GET'],
  );
  for (const c of f.calls) assert.equal(c.headers['X-N8N-API-KEY'], 'secret-key');
  assert.deepEqual(
    f.calls.map((c) => c.url),
    [
      'http://n8n.test/api/v1/workflows?active=true&limit=250&excludePinnedData=true',
      'http://n8n.test/api/v1/executions?limit=50',
      'http://n8n.test/api/v1/executions?workflowId=abc&limit=250', // n8n caps a page at 250
      'http://n8n.test/api/v1/executions/7?includeData=true',
    ],
  );
});

test('client: follows the cursor across pages and drops archived or inactive workflows', async () => {
  const f = fakeFetch((url) =>
    url.searchParams.get('cursor') === 'page2'
      ? { body: { data: [{ id: '3', name: 'C', active: true }, { id: '4', name: 'D', active: true, isArchived: true }], nextCursor: null } }
      : { body: { data: [{ id: '1', name: 'A', active: true }, { id: '2', name: 'B', active: false }], nextCursor: 'page2' } },
  );
  const client = new N8nClient('http://n8n.test', 'k', f.impl);
  const workflows = await client.listActiveWorkflows();
  assert.deepEqual(workflows.map((w) => w.id), ['1', '3']);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1]!.url, /cursor=page2/);
});

test('client: explains a rejected key, a missing scope and a wrong URL', async () => {
  const status = (code: number) => new N8nClient('http://n8n.test', 'k', fakeFetch(() => ({ status: code, body: { message: 'nope' } })).impl).listActiveWorkflows();
  await assert.rejects(status(401), (e: N8nApiError) => e.status === 401 && /API key rejected/.test(e.message));
  await assert.rejects(status(403), (e: N8nApiError) => /workflow:list, workflow:read, execution:list, execution:read/.test(e.message));
  await assert.rejects(status(404), (e: N8nApiError) => /without \/api\/v1/.test(e.message));
});

test('client: a connection failure names the cause', async () => {
  const boom = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const client = new N8nClient('http://n8n.test', 'k', fakeFetch(() => ({ throws: boom })).impl);
  await assert.rejects(client.listActiveWorkflows(), (e: N8nApiError) => e.status === 0 && /Cannot reach n8n .*ECONNREFUSED/.test(e.message));
});

test('client: a non-JSON answer (wrong host, login page) is an error, not an empty list', async () => {
  const client = new N8nClient('http://n8n.test', 'k', fakeFetch(() => ({ body: '<html>login</html>' })).impl);
  await assert.rejects(client.listActiveWorkflows(), /not JSON/);
});

test('client: waits and retries once when rate-limited, then gives up', async () => {
  const slept: number[] = [];
  const sleep = async (ms: number) => void slept.push(ms);
  const once = fakeFetch((_url, n) => (n === 1 ? { status: 429, headers: { 'retry-after': '2' }, body: {} } : { body: { data: [], nextCursor: null } }));
  await new N8nClient('http://n8n.test', 'k', once.impl, 20_000, sleep).listActiveWorkflows();
  assert.equal(once.calls.length, 2);
  assert.ok(slept[0]! >= 2000 && slept[0]! < 4100, `slept ${slept[0]} ms`);

  const always = fakeFetch(() => ({ status: 429, headers: { 'retry-after': '1' }, body: {} }));
  await assert.rejects(new N8nClient('http://n8n.test', 'k', always.impl, 20_000, sleep).listActiveWorkflows(), (e: N8nApiError) => e.status === 429);
  assert.equal(always.calls.length, 2);
});

// ---- counting output items ---------------------------------------------------

const execution = (lastNode: string, runData: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: '1', data: { resultData: { lastNodeExecuted: lastNode, runData }, ...extra } });

test('countOutputItems: counts the items of the last executed node, over all runs and outputs', () => {
  const e = execution('Split', {
    Fetch: [{ data: { main: [[{ json: {} }]] } }],
    Split: [{ data: { main: [[{ json: {} }, { json: {} }], [{ json: {} }]] } }, { data: { main: [[{ json: {} }]] } }],
  });
  assert.equal(countOutputItems(e), 4);
});

test('countOutputItems: an empty output is zero', () => {
  assert.equal(countOutputItems(execution('Split', { Split: [{ data: { main: [[]] } }] })), 0);
  assert.equal(countOutputItems(execution('Split', { Split: [{ data: { main: [null] } }] })), 0);
});

test('countOutputItems: missing, oversized or redacted data is unknown, never zero', () => {
  assert.equal(countOutputItems({ id: '1' }), null);
  assert.equal(countOutputItems({ id: '1', data: null }), null);
  assert.equal(countOutputItems({ id: '1', dataTooLargeToDisplay: true, data: { resultData: { lastNodeExecuted: 'A', runData: { A: [{ data: { main: [[]] } }] } } } }), null);
  assert.equal(countOutputItems(execution('A', { A: [{ data: { main: [[]] } }] }, { redactionInfo: { isRedacted: true } })), null);
  assert.equal(countOutputItems(execution('Gone', { A: [{ data: { main: [[]] } }] })), null);
  assert.equal(countOutputItems(execution('A', { A: [{ error: { message: 'failed' } }] })), null);
});
