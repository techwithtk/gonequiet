import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Transition } from '../src/incidents.js';
import { buildEvent, channelsFromConfig, discordChannel, slackChannel, telegramChannel, VERSION, webhookChannel } from '../src/notify.js';
import type { AlertEvent, Incident } from '../src/types.js';
import { at, config, MIN } from './helpers.js';

const T0 = at('2026-12-08T10:00:00Z');
const cfg = config({ publicUrl: 'https://status.example.test' });

const incident = (over: Partial<Incident> = {}): Incident => ({
  key: 'missed_run:wf1',
  type: 'missed_run',
  workflowId: 'wf1',
  workflowName: 'Lead intake <prod> & co',
  openedAt: T0,
  summary: 'No run since 2026-12-08 09:45 UTC. The run due at 2026-12-08 09:50 UTC is 10 min overdue.',
  details: { expectedAt: '2026-12-08T09:50:00.000Z', lastRunAtOpen: 123 },
  ...over,
});
const build = (t: Transition, now = T0) => buildEvent(t, { cfg, now, status: () => undefined });

function capture() {
  const posts: { url: string; body: any }[] = [];
  return { posts, post: async (url: string, body: unknown) => void posts.push({ url, body }) };
}

test('alert event: title, message, links and no internal fields', () => {
  const e = build({ kind: 'opened', incident: incident() });
  assert.equal(e.kind, 'alert');
  assert.equal(e.type, 'missed_run');
  assert.equal(e.title, 'Missed run: Lead intake <prod> & co');
  assert.equal(e.message, incident().summary);
  assert.deepEqual(e.workflow, { id: 'wf1', name: 'Lead intake <prod> & co', url: 'http://n8n.test/workflow/wf1' });
  assert.equal(e.instance, 'n8n.test');
  assert.equal(e.statusPage, 'https://status.example.test');
  assert.equal(e.openedAt, '2026-12-08T10:00:00.000Z');
  assert.deepEqual(e.details, { expectedAt: '2026-12-08T09:50:00.000Z' });
});

test('recovery event: says how long the alert was open, and has its own id', () => {
  const opened = build({ kind: 'opened', incident: incident() });
  const closed = build({ kind: 'closed', incident: incident(), resolution: 'recovered' }, T0 + 42 * MIN);
  assert.equal(closed.kind, 'recovery');
  assert.equal(closed.title, 'Recovered: Lead intake <prod> & co');
  assert.match(closed.message, /open for 42 min/);
  assert.equal(closed.durationSeconds, 42 * 60);
  assert.equal(closed.details.resolution, 'recovered');
  assert.notEqual(closed.id, opened.id);
});

test('closing wording differs for a reset, a deactivation and an outage ending', () => {
  assert.match(build({ kind: 'closed', incident: incident(), resolution: 'reset' }).message, /No new run has been seen yet/);
  assert.equal(build({ kind: 'closed', incident: incident(), resolution: 'deactivated' }).title, 'Closed: Lead intake <prod> & co');
  const outage = incident({ key: 'unreachable:instance', type: 'unreachable', workflowId: null, workflowName: null, summary: 'No usable answer from n8n.' });
  assert.equal(build({ kind: 'opened', incident: outage }).title, 'n8n unreachable');
  const back = build({ kind: 'closed', incident: outage, resolution: 'recovered' }, T0 + 5 * MIN);
  assert.equal(back.title, 'n8n is back');
  assert.equal(back.workflow, null);
  assert.match(back.message, /^n8n\.test is answering again\. Runs missed/, 'no outage length is claimed when the last good answer is unknown');
});

test('"n8n is back" gives the time without an answer, not the shorter time the alert was open', () => {
  // Last good answer at 09:59, alert sent at 10:00, answering again at 10:05.
  const outage = incident({ key: 'unreachable:instance', type: 'unreachable', workflowId: null, workflowName: null, summary: 'No usable answer from n8n.', details: { lastOkAt: new Date(T0 - MIN).toISOString() } });
  const back = build({ kind: 'closed', incident: outage, resolution: 'recovered' }, T0 + 5 * MIN);
  assert.equal(back.message, 'n8n.test is answering again. It had not answered for 6 min. Runs missed while it was down are not held against workflows.');
  assert.equal(back.durationSeconds, 5 * 60, 'durationSeconds stays the time the alert was open, as for every other recovery');
});

const alert: AlertEvent = build({ kind: 'opened', incident: incident() });
const recovery: AlertEvent = build({ kind: 'closed', incident: incident(), resolution: 'recovered' }, T0 + 42 * MIN);

test('generic webhook: the event as JSON with a source and version', async () => {
  const c = capture();
  await webhookChannel('https://hooks.example.test/in', c.post).send([alert]);
  assert.equal(c.posts[0]!.url, 'https://hooks.example.test/in');
  assert.deepEqual(c.posts[0]!.body, { source: 'gonequiet', version: VERSION, ...alert });
});

test('generic webhook: several events arrive as one digest', async () => {
  const c = capture();
  await webhookChannel('https://hooks.example.test/in', c.post).send([alert, alert, recovery]);
  assert.equal(c.posts.length, 1);
  assert.equal(c.posts[0]!.body.kind, 'digest');
  assert.equal(c.posts[0]!.body.count, 3);
  assert.equal(c.posts[0]!.body.title, '3 changes at once: 2 alerts, 1 recovery');
  assert.equal(c.posts[0]!.body.events.length, 3);
});

test('Slack: mrkdwn text with escaped workflow names and both links', async () => {
  const c = capture();
  await slackChannel('https://hooks.slack.test/services/x', c.post).send([alert]);
  const text: string = c.posts[0]!.body.text;
  assert.deepEqual(Object.keys(c.posts[0]!.body), ['text']);
  assert.match(text, /^🔴 \*Missed run: Lead intake &lt;prod&gt; &amp; co\*\n/);
  assert.match(text, /<http:\/\/n8n\.test\/workflow\/wf1\|Open workflow>/);
  assert.match(text, /<https:\/\/status\.example\.test\|Status page>/);
  await slackChannel('https://hooks.slack.test/services/x', c.post).send([recovery]);
  assert.match(c.posts[1]!.body.text, /^🟢 \*Recovered: /);
});

test('Discord: one embed per event, red or green, and mentions switched off', async () => {
  const c = capture();
  await discordChannel('https://discord.test/api/webhooks/x', c.post).send([alert]);
  const body = c.posts[0]!.body;
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.equal(body.embeds.length, 1);
  assert.equal(body.embeds[0].title, '🔴 Missed run: Lead intake <prod> & co');
  assert.equal(body.embeds[0].color, 0xe5484d);
  assert.match(body.embeds[0].description, /\[Open workflow\]\(http:\/\/n8n\.test\/workflow\/wf1\)/);
  await discordChannel('https://discord.test/api/webhooks/x', c.post).send([recovery]);
  assert.equal(c.posts[1]!.body.embeds[0].color, 0x30a46c);
});

test('Telegram: sendMessage with HTML that is escaped', async () => {
  const c = capture();
  await telegramChannel('https://api.telegram.test', '123:ABC', '-100200', c.post).send([alert]);
  assert.equal(c.posts[0]!.url, 'https://api.telegram.test/bot123:ABC/sendMessage');
  const body = c.posts[0]!.body;
  assert.equal(body.chat_id, '-100200');
  assert.equal(body.parse_mode, 'HTML');
  assert.match(body.text, /^🔴 <b>Missed run: Lead intake &lt;prod&gt; &amp; co<\/b>\n/);
  assert.match(body.text, /<a href="http:\/\/n8n\.test\/workflow\/wf1">Open workflow<\/a>/);
});

test('channels are built from the settings that are present', () => {
  assert.deepEqual(channelsFromConfig(config()).map((c) => c.name), []);
  const all = config({ webhookUrl: 'https://a.test', slackWebhookUrl: 'https://b.test', discordWebhookUrl: 'https://c.test', telegramBotToken: '1:2', telegramChatId: '3' });
  assert.deepEqual(channelsFromConfig(all).map((c) => c.name), ['webhook', 'slack', 'discord', 'telegram']);
});
