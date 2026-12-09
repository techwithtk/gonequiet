import assert from 'node:assert/strict';
import { test } from 'node:test';
import { incidentKey, reconcile, type ReconcileInput } from '../src/incidents.js';
import type { Condition, Incident } from '../src/types.js';

const missed = (id = 'wf1'): Condition => ({ type: 'missed_run', workflowId: id, workflowName: `Workflow ${id}`, summary: 'No run since 10:00.', details: { expectedAt: 'x' } });
const failing = (id = 'wf1'): Condition => ({ type: 'error_streak', workflowId: id, workflowName: `Workflow ${id}`, summary: '3 runs failed.', details: {} });
const unreachable: Condition = { type: 'unreachable', workflowId: null, workflowName: null, summary: 'No answer.', details: {} };

function step(open: Record<string, Incident>, conditions: Condition[], over: Partial<ReconcileInput> = {}) {
  return reconcile({ open, conditions, now: 1000, scope: 'all', activeWorkflowIds: new Set(['wf1', 'wf2']), lastRunAt: () => 500, ...over });
}
const kinds = (r: ReturnType<typeof reconcile>) => r.transitions.map((t) => `${t.kind}:${t.incident.key}${t.resolution ? `:${t.resolution}` : ''}`);

test('de-duplication: a condition that stays true opens one incident and then stays silent', () => {
  let r = step({}, [missed()]);
  assert.deepEqual(kinds(r), ['opened:missed_run:wf1']);
  for (let poll = 0; poll < 50; poll++) {
    r = step(r.open, [missed()], { now: 2000 + poll });
    assert.deepEqual(kinds(r), [], `poll ${poll} must not alert again`);
  }
  assert.equal(Object.keys(r.open).length, 1);
  assert.equal(r.open['missed_run:wf1']!.openedAt, 1000, 'the opening time is kept');
});

test('recovery: when the condition clears, exactly one closing transition, then nothing', () => {
  const opened = step({}, [missed()]);
  const closed = step(opened.open, [], { lastRunAt: () => 900 }); // a newer run than at opening (500)
  assert.deepEqual(kinds(closed), ['closed:missed_run:wf1:recovered']);
  assert.deepEqual(closed.open, {});
  assert.deepEqual(kinds(step(closed.open, [])), []);
});

test('recovery: an alert that comes back after recovering is a new incident', () => {
  const a = step({}, [failing()]);
  const b = step(a.open, []);
  const c = step(b.open, [failing()], { now: 5000 });
  assert.deepEqual(kinds(c), ['opened:error_streak:wf1']);
  assert.equal(c.open['error_streak:wf1']!.openedAt, 5000);
});

test('different problems on one workflow, and the same problem on two workflows, are separate incidents', () => {
  const r = step({}, [missed('wf1'), failing('wf1'), missed('wf2')]);
  assert.deepEqual(kinds(r).sort(), ['opened:error_streak:wf1', 'opened:missed_run:wf1', 'opened:missed_run:wf2']);
  const one = step(r.open, [failing('wf1'), missed('wf2')], { lastRunAt: () => 900 });
  assert.deepEqual(kinds(one), ['closed:missed_run:wf1:recovered']);
});

test('the open incident keeps its description fresh without alerting', () => {
  const a = step({}, [missed()]);
  const b = step(a.open, [{ ...missed(), summary: 'No run since 10:00. Now 2 h overdue.' }]);
  assert.deepEqual(kinds(b), []);
  assert.equal(b.open['missed_run:wf1']!.summary, 'No run since 10:00. Now 2 h overdue.');
});

test('missed run closed without a new run (edited or re-activated) is a reset, not a recovery', () => {
  const a = step({}, [missed()], { lastRunAt: () => 500 });
  const b = step(a.open, [], { lastRunAt: () => 500 });
  assert.deepEqual(kinds(b), ['closed:missed_run:wf1:reset']);
});

test('a workflow that was deactivated closes its incidents as deactivated', () => {
  const a = step({}, [missed(), failing()]);
  const b = step(a.open, [], { activeWorkflowIds: new Set(['wf2']) });
  assert.deepEqual(kinds(b).sort(), ['closed:error_streak:wf1:deactivated', 'closed:missed_run:wf1:deactivated']);
});

test('while n8n is unreachable, workflow incidents are frozen: no false recoveries, no new alerts', () => {
  const a = step({}, [missed('wf1')]);
  // n8n goes away: only the instance condition is known.
  const b = step(a.open, [unreachable], { scope: 'instance' });
  assert.deepEqual(kinds(b), ['opened:unreachable:instance']);
  assert.ok(b.open['missed_run:wf1'], 'the workflow incident is still open');
  // Workflow conditions passed in by mistake while unreachable are ignored too.
  const c = step(b.open, [unreachable, missed('wf2')], { scope: 'instance' });
  assert.deepEqual(kinds(c), []);
  // n8n is back, the workflow is still quiet: only the outage closes.
  const d = step(c.open, [missed('wf1')]);
  assert.deepEqual(kinds(d), ['closed:unreachable:instance:recovered']);
});

test('incident keys', () => {
  assert.equal(incidentKey('missed_run', 'abc'), 'missed_run:abc');
  assert.equal(incidentKey('unreachable', null), 'unreachable:instance');
});
