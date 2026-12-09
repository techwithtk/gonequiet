<div align="center">

<img src="docs/icon.svg" width="128" alt="gonequiet icon">

# gonequiet

**Know when an n8n workflow stops running.**

A read-only watchdog that runs next to your self-hosted n8n. It alerts you when a workflow misses its schedule, keeps failing, or quietly returns nothing.

[![npm](https://img.shields.io/npm/v/gonequiet?color=3ecf8e)](https://www.npmjs.com/package/gonequiet)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2020.12-339933?logo=node.js&logoColor=white)](#quick-start)
[![Docker](https://img.shields.io/badge/docker-compose%20up-2496ED?logo=docker&logoColor=white)](#docker)
[![n8n access](https://img.shields.io/badge/n8n%20access-read--only-555)](#privacy-and-security)
[![Tested on](https://img.shields.io/badge/tested%20on-n8n%202.50.8-ea4b71)](VERIFICATION.md)

[Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [Alerts](#alerts) · [Configuration](#configuration) · [Limits](#limits) · [FAQ](#faq)

<br>

<img src="docs/demo.gif" width="780" alt="The status page in the demo: all workflows on time, then one goes quiet, one starts failing and one returns nothing">

<sub>Recorded from <code>gonequiet --demo</code>: 3½ minutes of a simulated n8n, sped up.</sub>

</div>

---

n8n's error workflow fires when a run **fails**. Nothing fires when a run **never starts**: the workflow still says active, and there is no execution and no error. gonequiet watches for exactly that, plus the failures and empty results around it.

## Quick start

**Try it with no n8n at all.** The real watchdog runs against a simulated n8n, and the first alert shows up after about 90 seconds:

```bash
npx gonequiet --demo
```

Open http://localhost:8377.

**Point it at your own n8n:**

1. In n8n, open **Settings → n8n API → Create an API key** and give it these four scopes: `workflow:list` `workflow:read` `execution:list` `execution:read`
2. Run:

```bash
N8N_URL=https://n8n.example.com N8N_API_KEY=your-key GQ_TIMEZONE=Europe/Berlin npx gonequiet
```

Set `GQ_TIMEZONE` to your n8n's `GENERIC_TIMEZONE`. A `.env` file in the current folder is read too ([`.env.example`](.env.example)).

### Docker

```bash
git clone https://github.com/techwithtk/gonequiet && cd gonequiet
cp .env.example .env        # set N8N_URL and N8N_API_KEY
docker compose up -d
```

If n8n runs on the same machine, use `N8N_URL=http://host.docker.internal:5678`.

## Features

<p align="center">
  <img src="docs/page-quiet.png" width="420" alt="Status page, light theme: one workflow has gone quiet and one has a failed run">
  <img src="docs/page-mixed-dark.png" width="420" alt="Status page, dark theme: gone quiet, failing and empty results at once, and one workflow that cannot be checked">
</p>

### ⏰ Missed runs, from the schedule itself
For Schedule Trigger workflows the next run time is read from the trigger, so "should have run by now" is exact: cron expressions, intervals, and daily, weekly and monthly rules.

### 🧠 A learned rhythm for everything else
Webhooks, app triggers and polling have no schedule, so their usual gap is learned from execution history and shown with a confidence level. Quiet nights and weekends that already happened do not alert. Until there is enough history, the workflow shows as "learning" and never alerts.

### 🔁 Error streaks
Several failed runs in a row (3 by default) raise one alert, not one per failure.

### 🫙 Empty successes
Runs that succeed but return 0 items when they normally return some. Opt-in per workflow, by tag or by name.

### 📡 n8n itself down
If the n8n API stops answering, you get one "n8n is not answering" alert, and the missed runs during the outage are not held against your workflows.

### 🔕 One alert, one recovery
Each problem is sent once and closed once. A restart of gonequiet does not repeat an open alert. More than five changes in one check go out as one combined message.

### 📊 One status page
Every active workflow with its state, a tape of recent runs, the last run and the next expected one. A failed run links straight to that execution in n8n. Workflows that cannot be checked for missed runs are listed apart, with the n8n setting that fixes it, and the headline never counts them as on time. Times show in your own timezone. Light and dark themes, a JSON twin at `/api/status`, and `/healthz` for an uptime checker.

## How it works

```text
                     GET /api/v1/workflows?active=true
  ┌────────────────┐ GET /api/v1/executions             ┌──────────────────┐
  │   gonequiet    │ ─────────────────────────────────▶ │    your n8n      │
  │  (outside n8n) │ ◀───────────────────────────────── │  read-only key   │
  └───────┬────────┘     workflows, triggers, runs      └──────────────────┘
          │  every 60 s: compare "should have run" with "did run"
          ├──▶ status page   http://localhost:8377
          └──▶ alerts        Slack · Discord · Telegram · any webhook
```

1. Every check, it lists your active workflows and reads each one's trigger.
2. It works out when each workflow should run next: from the schedule when there is one, from the learned rhythm when there is not.
3. It reads the latest executions and compares. A run that is overdue past the grace period opens a **missed run** incident.
4. Each incident is keyed by type and workflow, so it is sent once. When the workflow runs again, one recovery notice closes it.

With the default settings a missed scheduled run is reported 4 to 5 minutes after it was due: up to 1 minute of tolerance for n8n's start-up jitter, one 60 s check interval, and a 2-minute grace period.

## Alerts

Set any of these. None is required; without one, alerts appear on the status page and in the log.

| Setting | Where alerts go |
|---|---|
| `GQ_WEBHOOK_URL` | A JSON `POST` to any URL |
| `GQ_SLACK_WEBHOOK_URL` | A Slack incoming webhook |
| `GQ_DISCORD_WEBHOOK_URL` | A Discord webhook |
| `GQ_TELEGRAM_BOT_TOKEN` + `GQ_TELEGRAM_CHAT_ID` | A Telegram chat |

Check a channel with `npx gonequiet --test-alert`.

<details>
<summary><b>Webhook payload</b>, as captured in the end-to-end test</summary>

```json
{
  "source": "gonequiet",
  "version": "0.1.0",
  "id": "missed_run:ghI5FE3cK6fluAmN:1796811980299:alert",
  "kind": "alert",
  "title": "Missed run: Lead intake to CRM",
  "message": "No run since 2026-12-09 11:23 CET. The run due at 2026-12-09 11:24 CET is 2 min overdue.",
  "type": "missed_run",
  "workflow": {
    "id": "ghI5FE3cK6fluAmN",
    "name": "Lead intake to CRM",
    "url": "http://127.0.0.1:5699/workflow/ghI5FE3cK6fluAmN"
  },
  "instance": "127.0.0.1:5699",
  "openedAt": "2026-12-09T10:26:20.299Z",
  "at": "2026-12-09T10:26:20.299Z",
  "details": {
    "expectedAt": "2026-12-09T10:24:37.818Z",
    "overdueSeconds": 102,
    "lastRunAt": "2026-12-09T10:23:37.818Z",
    "cadence": "every minute",
    "confidence": "exact",
    "timezone": "Europe/Berlin"
  },
  "statusPage": "http://127.0.0.1:8377"
}
```

The recovery notice has `"kind": "recovery"`, the same `type` and `workflow`, and a `durationSeconds`.

</details>

## Configuration

Everything is an environment variable. Only `N8N_URL` and `N8N_API_KEY` are required.

<details>
<summary><b>All settings</b></summary>

| Variable | Default | What it does |
|---|---|---|
| `N8N_URL` | | Base URL of your n8n |
| `N8N_API_KEY` | | n8n API key; read scopes are enough |
| `GQ_TIMEZONE` | `America/New_York` | Timezone your n8n runs schedules in (n8n's own default) |
| `GQ_N8N_PUBLIC_URL` | `N8N_URL` | Base URL for the workflow links in alerts |
| `GQ_PORT` / `GQ_HOST` | `8377` / `0.0.0.0` | Where the status page listens |
| `GQ_BASIC_AUTH` | | `user:password` to put the page behind a login |
| `GQ_PUBLIC_URL` | | Public address of the page, linked from alerts |
| `GQ_POLL_SECONDS` | `60` | Seconds between checks |
| `GQ_GRACE_SECONDS` | `120` | How overdue a run may be before it counts as missed |
| `GQ_ERROR_STREAK` | `3` | Failed runs in a row before alerting |
| `GQ_UNREACHABLE_AFTER` | `3` | Failed checks of n8n in a row before "n8n is not answering" |
| `GQ_MIN_CONFIDENCE` | `medium` | How sure a learned rhythm must be before it can alert: `low`, `medium`, `high` |
| `GQ_MIN_SAMPLES` | `8` | Gaps between runs needed before a rhythm is trusted |
| `GQ_OUTPUT_CHECK` | | Workflow ids or names to watch for empty results, comma separated, or `*` |
| `GQ_OUTPUT_CHECK_TAG` | `gonequiet-output` | Tag a workflow with this in n8n to switch the empty-result check on |
| `GQ_OUTPUT_BASELINE_RUNS` | `5` | Runs with items needed before empty runs mean anything |
| `GQ_OUTPUT_CONSECUTIVE` | `2` | Empty runs in a row before alerting |
| `GQ_IGNORE` | | Workflow ids or names to leave out |
| `GQ_IGNORE_TAG` | `gonequiet-ignore` | Tag a workflow with this in n8n to leave it out |
| `GQ_STATE_FILE` | `./data/state.json` | Where the watchdog keeps what it has seen |
| `GQ_BACKFILL` | `100` | Executions read per workflow on first sight (max 250) |
| `GQ_DIGEST_OVER` | `5` | More alerts than this in one check go out as one message |

</details>

Other commands: `gonequiet --once` checks once, prints one line per workflow and exits with 1 if anything needs attention. `gonequiet --help` lists the options.

## Privacy and security

- **Read-only.** The four scopes above are all it needs. It never writes to n8n.
- **No telemetry.** It talks to your n8n and to the alert channels you configure. Nothing else. The status page loads no outside fonts or scripts.
- **The page listens on all interfaces by default.** Set `GQ_HOST=127.0.0.1` to keep it local, or `GQ_BASIC_AUTH=user:password` to put it behind a login.
- **State is one JSON file** (`./data/state.json`, or the `/data` volume in Docker).

## Limits

- It does not fix or restart anything.
- Workflows set to not save successful executions cannot be checked for missed runs. They are listed under "Cannot be checked for missed runs"; their failures are still watched. In n8n, set the workflow's "Save successful production executions" setting to "Save" to have them checked.
- Legacy Cron and Interval nodes and polling triggers are not parsed. Their rhythm is learned instead.
- A learned rhythm can raise a false alarm the first time a workflow is quiet for longer than it has ever been.
- Started right after n8n itself was down, it reports the runs n8n skipped during that time as missed. They are true, and they close when the workflows run again.
- One n8n instance per process.
- Tested end to end on n8n 2.50.8, single instance, SQLite. Queue mode, Postgres and other versions are untested.

## Tested

147 unit tests with a fake clock and recorded n8n responses, and an end-to-end run against a real n8n 2.50.8 in which a scheduled workflow was broken, the alert was captured, the workflow was fixed and the recovery was captured: 14 of 14 checks passed. [`VERIFICATION.md`](VERIFICATION.md) has the raw output, the captured payloads and the list of what was **not** verified.

## FAQ

<details>
<summary><b>Why not add a heartbeat node to every workflow?</b></summary>

That works, and it is the usual advice. It has to be added to every workflow, and it cannot warn you about a workflow nobody remembered to instrument. gonequiet reads the execution list, so every active workflow is covered from the first check.

</details>

<details>
<summary><b>Does it change anything in my n8n?</b></summary>

No. It only makes `GET` requests with a key that has read scopes. You add nothing to your workflows.

</details>

<details>
<summary><b>Will it alert at night when nothing is supposed to run?</b></summary>

Not for scheduled workflows: their next run time comes from the schedule. For learned rhythms, the limit is built from the longest quiet spell already in the history, so a night or weekend that has happened before does not alert.

</details>

<details>
<summary><b>Does it work with n8n Cloud?</b></summary>

Untested. It needs the n8n public API and an API key. Only self-hosted n8n 2.50.8 was tested.

</details>

<details>
<summary><b>Is this an official n8n project?</b></summary>

No. It is an unofficial community project, not affiliated with or endorsed by n8n.

</details>

<details>
<summary><b>Was it built with AI?</b></summary>

Yes, with Claude Code. That is why [`VERIFICATION.md`](VERIFICATION.md) exists: it shows what was tested against a real n8n and what was not.

</details>

## Contributing

A false alarm or a missed problem is the most useful report. [Open an issue](https://github.com/techwithtk/gonequiet/issues) with the workflow's trigger type and what the status page showed for it.

```bash
npm install
npm test
```

The end-to-end script, `scripts/e2e.mjs`, deletes every workflow on the n8n it is pointed at. It only runs against a local throwaway instance with `E2E_THROWAWAY=yes`; its header lists what it needs.

## License

[MIT](LICENSE)
