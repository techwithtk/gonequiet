#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { ConfigError, loadConfig } from './config.js';
import { DEMO_NOTICE, DEMO_URL, DemoN8n } from './demo.js';
import { humanDuration } from './format.js';
import { N8nClient } from './n8nClient.js';
import { channelsFromConfig, VERSION } from './notify.js';
import { createStatusServer } from './server.js';
import { JsonFileStore, MemoryStore } from './store.js';
import type { AlertEvent, Logger } from './types.js';
import { Watchdog } from './watchdog.js';

const HELP = `gonequiet ${VERSION}
Watches a self-hosted n8n from the outside and alerts when a workflow goes quiet.

Usage
  gonequiet               run the watchdog and serve the status page
  gonequiet --demo        try it with a simulated n8n: no setup, nothing is contacted
  gonequiet --once        check once, print the result, exit 1 if anything needs attention
  gonequiet --test-alert  send a test message to every configured alert channel
  gonequiet --help | --version

Required
  N8N_URL                 base URL of your n8n, for example http://localhost:5678
  N8N_API_KEY             n8n API key (Settings > n8n API). Read scopes are enough:
                          workflow:list, workflow:read, execution:list, execution:read

Common options (all optional)
  GQ_TIMEZONE             your n8n instance timezone (default America/New_York, as in n8n)
  GQ_PORT                 status page port (default 8377)
  GQ_POLL_SECONDS         how often to check (default 60)
  GQ_GRACE_SECONDS        how long past the expected time before a run counts as missed (default 120)
  GQ_ERROR_STREAK         failed runs in a row before alerting (default 3)
  GQ_OUTPUT_CHECK         workflow ids or names to watch for empty results, comma separated, or *
  GQ_WEBHOOK_URL          POST alerts as JSON to this URL
  GQ_SLACK_WEBHOOK_URL    Slack incoming webhook
  GQ_DISCORD_WEBHOOK_URL  Discord webhook
  GQ_TELEGRAM_BOT_TOKEN, GQ_TELEGRAM_CHAT_ID

A .env file in the current folder is read automatically. Full list: README.md
`;

const log: Logger = {
  info: (m) => console.log(`${new Date().toISOString()} ${m}`),
  warn: (m) => console.warn(`${new Date().toISOString()} WARN ${m}`),
  error: (m) => console.error(`${new Date().toISOString()} ERROR ${m}`),
};

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log(HELP);
    return 0;
  }
  if (args.has('--version') || args.has('-v')) {
    console.log(VERSION);
    return 0;
  }
  const demo = args.has('--demo');
  if (demo) {
    // The demo never reads .env and never sends alerts anywhere: it shows them on the page and in this log.
    const own = (k: string, def: string) => process.env[k] ?? def;
    process.env = {
      N8N_URL: DEMO_URL,
      N8N_API_KEY: 'demo',
      GQ_PORT: own('GQ_PORT', '8377'),
      GQ_HOST: own('GQ_HOST', '127.0.0.1'),
      GQ_TIMEZONE: own('GQ_TIMEZONE', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
      GQ_POLL_SECONDS: '5',
      GQ_GRACE_SECONDS: '10',
    };
  } else if (existsSync('.env')) process.loadEnvFile('.env');

  const cfg = loadConfig(process.env);
  const channels = demo ? [] : channelsFromConfig(cfg);

  if (args.has('--test-alert')) {
    if (channels.length === 0) {
      console.error('No alert channel is configured. Set GQ_WEBHOOK_URL, GQ_SLACK_WEBHOOK_URL, GQ_DISCORD_WEBHOOK_URL or the Telegram pair.');
      return 1;
    }
    const now = new Date().toISOString();
    const event: AlertEvent = {
      id: `test:${now}`,
      kind: 'alert',
      type: 'missed_run',
      workflow: null,
      instance: cfg.n8nPublicUrl.replace(/^https?:\/\//, ''),
      title: 'Test alert from gonequiet',
      message: 'If you can read this, alerts will reach this channel. Nothing is wrong.',
      openedAt: now,
      at: now,
      details: { test: true },
    };
    let failed = 0;
    for (const ch of channels) {
      try {
        await ch.send([event]);
        console.log(`sent to ${ch.name}`);
      } catch (err) {
        failed += 1;
        console.error(`${ch.name} failed: ${(err as Error).message}`);
      }
    }
    return failed === 0 ? 0 : 1;
  }

  const once = args.has('--once');
  const clock = { now: () => Date.now() };
  const api = demo ? new DemoN8n(clock, cfg.timezone) : new N8nClient(cfg.n8nUrl, cfg.n8nApiKey);
  const store = once || demo ? new MemoryStore() : new JsonFileStore(cfg.stateFile);
  const dog = new Watchdog(cfg, api, store, once ? [] : channels, clock, log, VERSION);
  if (demo) dog.notice = DEMO_NOTICE;

  if (once) {
    await dog.tick();
    const s = dog.snapshot();
    if (!s.n8n.reachable) {
      console.error(`n8n is not answering: ${s.n8n.lastError}`);
      return 2;
    }
    for (const w of s.workflows) {
      const last = w.lastRun ? `${humanDuration(s.generatedAt - w.lastRun.startedAt)} ago` : 'never';
      console.log(`${w.state.padEnd(8)} ${w.name}  |  ${w.triggerLabel}, ${w.cadence.label}  |  last run ${last}${w.state === 'ok' ? '' : `  |  ${w.reason}`}`);
    }
    if (s.workflows.length === 0) console.log('No active workflows found.');
    return s.workflows.some((w) => w.state === 'down') ? 1 : 0;
  }

  if (demo) {
    log.info(`gonequiet ${VERSION} demo: a simulated n8n, checked every ${cfg.pollSeconds} s. No n8n is contacted and no alert leaves this terminal.`);
    log.info('What to expect: all green, then at about 1:30 a missed run, 2:00 an error streak, 2:30 an empty result, and from 3:30 the recoveries. It repeats every 6 minutes.');
  } else {
    log.info(`gonequiet ${VERSION} watching ${cfg.n8nUrl} every ${cfg.pollSeconds} s (timezone ${cfg.timezone})`);
    if (channels.length === 0) log.warn('No alert channel is configured: alerts will only appear on the status page and in this log.');
    else log.info(`Alerts go to: ${channels.map((c) => c.name).join(', ')}`);
  }

  const server = createStatusServer(cfg, () => dog.snapshot());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, resolve);
  });
  log.info(`Status page: http://${cfg.host === '0.0.0.0' ? 'localhost' : cfg.host}:${cfg.port}/`);

  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const loop = async () => {
    try {
      await dog.tick();
    } catch (err) {
      log.error(`Check failed unexpectedly: ${(err as Error).stack ?? err}`);
    }
    if (!stopping) timer = setTimeout(loop, cfg.pollSeconds * 1000);
  };
  const stop = () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    server.close();
    log.info('Stopped.');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  void loop();
  return -1; // keep running
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err) => {
    if (err instanceof ConfigError) console.error(`Configuration problem: ${err.message}\nRun "gonequiet --help" for the options.`);
    else console.error(err);
    process.exit(1);
  },
);
