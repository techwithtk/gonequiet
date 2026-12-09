# gonequiet

**n8n tells you when a workflow fails. It does not tell you when a workflow stops running. gonequiet does.**

![The gonequiet status page: one workflow has gone quiet, the others are on time](docs/status-page.png)

```bash
npx gonequiet --demo
```

That runs the real watchdog against a simulated n8n, with no setup, and serves a status page at http://localhost:8377. To point it at your own n8n:

```bash
N8N_URL=http://localhost:5678 N8N_API_KEY=your-key npx gonequiet
```

It runs outside n8n, reads through the public API with a read-only key, and you add nothing to your workflows.

*Version 0.1, tested end to end against n8n 2.50.8 only. An unofficial community project, not affiliated with or endorsed by n8n.*

## What it catches

![A workflow going from on time to gone quiet, and the alert arriving](docs/green-to-red.gif)

| Alert | When it fires |
|---|---|
| **Missed run** | A workflow that should have run did not. The schedule is read from the Schedule Trigger; for webhooks and other triggers the rhythm is learned from history. |
| **Error streak** | Several runs in a row failed (3 by default). |
| **Empty success** | Runs keep succeeding but return 0 items when they normally return some. Off unless you switch it on for a workflow. |
| **n8n not answering** | The n8n API itself stopped responding. |

Each alert is sent once. When the problem ends you get one recovery notice. If more than five things change in one check, they go out as one combined message.

## How it decides what "should have run" means

- **Schedule Trigger workflows:** the expected time comes from the trigger definition, so it is exact. With the default settings a missed run is reported 4 to 5 minutes after it was due: up to 1 minute of built-in tolerance, because n8n starts each schedule at its own second within the minute, then one check interval and a 2-minute grace period. The check interval and the grace period are settings.
- **Everything else (webhooks, app triggers, polling):** the usual gap between runs is learned from execution history and shown with a confidence level. The limit is built from the longest quiet spell already in the history, so nights and weekends that have happened before do not alert.
- **Not enough history:** the workflow is shown as "learning" and never alerts.

The status page shows, for every active workflow: its state, a tape of recent runs, the last run and the next expected one.

## Run it

You need Node.js 20.12 or newer, or Docker.

### 1. Create a read-only API key in n8n

Settings, n8n API, Create an API key. These four scopes are enough:

`workflow:list` `workflow:read` `execution:list` `execution:read`

### 2a. With npx

```bash
N8N_URL=http://localhost:5678 N8N_API_KEY=your-key GQ_TIMEZONE=Europe/Berlin npx gonequiet
```

A `.env` file in the current folder is read automatically, so you can put the settings there instead.

### 2b. With Docker

```bash
git clone https://github.com/techwithtk/gonequiet && cd gonequiet
cp .env.example .env    # set N8N_URL and N8N_API_KEY
docker compose up -d
```

If n8n runs on the same machine, use `N8N_URL=http://host.docker.internal:5678` in `.env`.

### 3. Open the status page

http://localhost:8377

Set `GQ_TIMEZONE` to the timezone your n8n uses (its `GENERIC_TIMEZONE`). The n8n API does not expose it. If it is wrong and a workflow has at least three runs on record, the page says that recent runs do not line up with the schedule and falls back to the learned rhythm. A workflow with fewer runs can raise a false missed-run alert, so set it.

## Alerts

Set any of these; none is required.

| Setting | Where alerts go |
|---|---|
| `GQ_WEBHOOK_URL` | A JSON `POST` to any URL (example below) |
| `GQ_SLACK_WEBHOOK_URL` | A Slack incoming webhook |
| `GQ_DISCORD_WEBHOOK_URL` | A Discord webhook |
| `GQ_TELEGRAM_BOT_TOKEN` + `GQ_TELEGRAM_CHAT_ID` | A Telegram chat |

Check a channel with `npx gonequiet --test-alert`.

A webhook alert, as captured in the end-to-end test:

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

## Settings

Everything is an environment variable. Only the first two are required. `.env.example` has the same list with comments.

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

Other commands: `gonequiet --once` checks once, prints one line per workflow and exits with 1 if anything needs attention. `gonequiet --help` lists the options.

The page has a JSON twin at `/api/status` and a `/healthz` endpoint that reports whether the watchdog's own loop is alive. Point an uptime checker at `/healthz` so something watches the watchdog.

## What it does not do

- It does not fix or restart anything. It never writes to n8n.
- It cannot verify workflows that are set to not save successful executions. They are shown as "cannot be verified"; failed runs are still watched.
- Legacy Cron and Interval nodes and polling triggers are not parsed. Their rhythm is learned from history instead.
- A learned rhythm can raise a false alarm the first time a workflow is quiet for longer than it has ever been.
- Started right after n8n itself was down, it reports the runs n8n skipped during that time as missed. They are true, and they close when the workflows run again.
- One n8n instance per process. No user accounts, no history charts.
- It was tested end to end on n8n 2.50.8 only.

## How it was built and tested

gonequiet was written with an AI coding assistant (Claude Code). So that you do not have to take that on trust, [`VERIFICATION.md`](VERIFICATION.md) has the real output: the unit tests, and an end-to-end run against a throwaway n8n in which a scheduled workflow was broken, the alert was captured, the workflow was repaired and the recovery was captured. It also lists what was not verified.

```bash
npm install
npm test
```

## Why this exists

n8n's error workflow fires when a run fails. Nothing fires when a run never starts: the workflow still says active, there is no execution and no error. The question keeps coming up on the n8n forum, for example in [How do you catch a workflow that stops triggering entirely (no error, just no executions)?](https://community.n8n.io/t/how-do-you-catch-a-workflow-that-stops-triggering-entirely-no-error-just-no-executions/316953) and [Schedule Trigger silently stops firing after several days](https://community.n8n.io/t/schedule-trigger-silently-stops-firing-after-several-days-kubernetes-queue-mode/303072).

## Why not a heartbeat node in each workflow?

That works, and it is the usual advice. It has to be added to every workflow, and it cannot warn you about a workflow nobody remembered to instrument. gonequiet reads the execution list, so every active workflow is covered from the first check.

## False alarms and missed problems

This is a first version. If it alerts when nothing was wrong, or stays quiet when something was, please [open an issue](https://github.com/techwithtk/gonequiet/issues) with the workflow's trigger type and what the status page showed for it.

## Licence

MIT. See [`LICENSE`](LICENSE).
