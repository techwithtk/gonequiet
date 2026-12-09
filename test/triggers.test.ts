import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeTrigger, isTriggerType, ruleToSchedule } from '../src/triggers.js';
import { fixture, MIN, scheduleNodes, SEC, webhookNodes } from './helpers.js';

interface Recorded {
  source: string;
  cases: { stored: Record<string, unknown>; n8nCron: string; recurrence: { activated: boolean; intervalSize?: number; typeInterval?: string } }[];
}

// Recorded by running n8n's own Schedule Trigger code (n8n-nodes-base 2.50.8) on each stored rule.
const recorded = fixture<Recorded>('schedule-crons.n8n-2.50.8.json');

test('recorded fixture has the cases this suite expects', () => {
  assert.match(recorded.source, /n8n-nodes-base 2\.50\.8/);
  assert.equal(recorded.cases.length, 23);
});

for (const c of recorded.cases) {
  const field = (c.stored.field as string | undefined) ?? 'days';
  test(`cadence from the schedule matches n8n for ${JSON.stringify(c.stored)}`, () => {
    const rule = ruleToSchedule(c.stored);
    assert.ok(rule, 'rule should be readable');

    if (field === 'seconds' || field === 'minutes') {
      // n8n runs these as "every N" (clock-aligned cron or plain interval, depending on version).
      const size = c.recurrence.activated ? c.recurrence.intervalSize! : Number(/\*\/(\d+)/.exec(c.n8nCron)![1]);
      assert.equal(rule.cron, null);
      assert.equal(rule.everyMs, size * (field === 'seconds' ? SEC : MIN));
      return;
    }

    if (field === 'cronExpression') {
      assert.equal(rule.cron, c.n8nCron);
      assert.equal(rule.slackMs, 0);
      return;
    }

    // n8n puts a per-node jitter second in the first field; the watchdog uses second 0 plus 60 s of slack.
    const normalised = c.n8nCron.replace(/^\d+ /, '0 ');
    assert.equal(rule.cron, normalised);
    assert.equal(rule.slackMs, 60 * SEC);

    // When n8n's cron alone does not enforce the interval, n8n adds a recurrence check; so do we.
    const cronEnforcesIt = c.recurrence.activated && c.n8nCron.includes(`*/${c.recurrence.intervalSize}`);
    const needsGap = c.recurrence.activated && !cronEnforcesIt;
    assert.equal(rule.minGapMs !== undefined, needsGap, `minGapMs for ${c.n8nCron}`);
    if (c.recurrence.typeInterval === 'weeks' && needsGap) assert.equal(rule.sameWeekOk, true);
  });
}

test('a rule that uses an n8n expression cannot be read, so it is not guessed', () => {
  assert.equal(ruleToSchedule({ field: 'minutes', minutesInterval: '={{ $json.every }}' }), null);
  assert.equal(ruleToSchedule({ field: 'cronExpression', expression: '={{ $vars.cron }}' }), null);
  assert.equal(ruleToSchedule({ field: 'hours', hoursInterval: 2, triggerAtMinute: '={{ 5 }}' }), null);
});

test('out-of-range values are rejected', () => {
  assert.equal(ruleToSchedule({ field: 'minutes', minutesInterval: 0 }), null);
  assert.equal(ruleToSchedule({ field: 'hours', hoursInterval: 30 }), null);
  assert.equal(ruleToSchedule({ field: 'weeks', triggerAtDay: [9] }), null);
});

test('numbers stored as strings are accepted', () => {
  assert.equal(ruleToSchedule({ field: 'minutes', minutesInterval: '15' })?.everyMs, 15 * MIN);
});

test('describeTrigger: a schedule workflow is read from its definition', () => {
  const t = describeTrigger(scheduleNodes({ field: 'days', triggerAtHour: 9 }));
  assert.equal(t.kind, 'schedule');
  assert.equal(t.label, 'Schedule Trigger');
  assert.deepEqual(t.rules.map((r) => r.cron), ['0 0 9 * * *']);
  assert.equal(t.rules[0]!.label, 'daily at 09:00');
});

test('describeTrigger: an empty rule list falls back to n8n defaults (daily at midnight)', () => {
  const t = describeTrigger([{ name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger', parameters: {} }]);
  assert.equal(t.kind, 'schedule');
  assert.equal(t.rules[0]!.cron, '0 0 0 * * *');
});

test('describeTrigger: a webhook workflow is event-driven', () => {
  const t = describeTrigger(webhookNodes());
  assert.equal(t.kind, 'event');
  assert.equal(t.label, 'Webhook');
  assert.deepEqual(t.rules, []);
});

test('describeTrigger: one unreadable schedule rule makes the whole schedule untrusted', () => {
  const t = describeTrigger(scheduleNodes({ field: 'hours', hoursInterval: 1 }, { field: 'cronExpression', expression: '={{ $vars.cron }}' }));
  assert.equal(t.kind, 'event');
  assert.equal(t.notes.length, 1);
});

test('describeTrigger: disabled triggers and manual triggers are ignored', () => {
  const t = describeTrigger([
    { name: 'Run by hand', type: 'n8n-nodes-base.manualTrigger' },
    { name: 'Old schedule', type: 'n8n-nodes-base.scheduleTrigger', disabled: true, parameters: { rule: { interval: [{ field: 'hours' }] } } },
    { name: 'Hook', type: 'n8n-nodes-base.webhook' },
  ]);
  assert.equal(t.kind, 'event');
  assert.equal(t.label, 'Webhook');
});

test('describeTrigger: the signature changes when the schedule changes, and only then', () => {
  const a = describeTrigger(scheduleNodes({ field: 'hours', hoursInterval: 1 }));
  const b = describeTrigger(scheduleNodes({ field: 'hours', hoursInterval: 1 }));
  const c = describeTrigger(scheduleNodes({ field: 'hours', hoursInterval: 2 }));
  assert.equal(a.signature, b.signature);
  assert.notEqual(a.signature, c.signature);
});

test('isTriggerType recognises app triggers, webhooks and legacy nodes', () => {
  assert.equal(isTriggerType('n8n-nodes-base.gmailTrigger'), true);
  assert.equal(isTriggerType('n8n-nodes-base.webhook'), true);
  assert.equal(isTriggerType('n8n-nodes-base.cron'), true);
  assert.equal(isTriggerType('n8n-nodes-base.httpRequest'), false);
});
