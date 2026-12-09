# Decisions

Written 2026-12-08 and 2026-12-09. Everything here was checked on those dates; nothing is from memory.

## 1. Demand check: build it

**Verdict: build.** People ask for this often, pay for hosted versions of it, and no maintained open-source tool does it. The opening is "free, self-hosted, open source", not "first".

### For

- **The question keeps being asked on the n8n forum.** View and post counts read from the forum on 2026-12-09:

  | Views | Posts | Started | Thread |
  |---:|---:|---|---|
  | 2,144 | 25 | 2026-06-23 | [How do you monitor n8n workflows in production and detect failures early?](https://community.n8n.io/t/how-do-you-monitor-n8n-workflows-in-production-and-detect-failures-early/300723) |
  | 1,268 | 31 | 2026-08-21 | [Silent Failures in Production: … 20+ n8n Workflows?](https://community.n8n.io/t/silent-failures-in-production-how-do-you-handle-observability-global-error-handling-for-20-n8n-workflows/308805) |
  | 932 | 9 | 2026-06-30 | [How is everyone monitoring workflow executions?](https://community.n8n.io/t/how-is-everyone-monitoring-workflow-executions/301523) |
  | 801 | 28 | 2026-08-11 | [The silent failure: when your n8n workflow succeeds but does nothing](https://community.n8n.io/t/the-silent-failure-when-your-n8n-workflow-succeeds-but-does-nothing/307116) |
  | 510 | 6 | 2026-02-24 | [Live published workflows not triggering](https://community.n8n.io/t/live-published-workflows-not-triggering/269489) |
  | 417 | 14 | 2026-09-27 | [How do you catch a workflow that stops triggering entirely (no error, just no executions)?](https://community.n8n.io/t/how-do-you-catch-a-workflow-that-stops-triggering-entirely-no-error-just-no-executions/316953) |
  | 352 | 6 | 2026-07-13 | [Schedule Trigger silently stops firing after several days](https://community.n8n.io/t/schedule-trigger-silently-stops-firing-after-several-days-kubernetes-queue-mode/303072) |

  Eleven more forum threads on the same problem have between 72 and 435 views each.
- **People pay for it.** Four hosted monitors sell exactly this, at the prices on their sites on 2026-12-08: FlowWatch ($29 to $199 a month), stillrunning.dev (free to $199), runheartbeat (free to $99), Silent Fail Alerts ($29).
- **The cause is real and documented.** n8n's own tracker has issues about triggers that stop firing while the workflow still shows as active: #23711 (19 comments), #31100 (19), #27071 (10), #36388 (6), #31326 (3), #43133.
- **No maintained open-source tool does it.** The two closest:
  - `moneywithjjcom-del/ranfine-`: a single MIT Python script, 0 stars, last push 2026-09-11.
  - `Mfrostbutter/ageniusdesk-ce`: 32 stars, a broader dashboard; no missed-run detection found in it.

### Against

- **The category is not empty.** Four paid tools already exist, and people who build monitors post in the same forum threads. Three of those tool threads have 0 likes (72, 153 and 383 views), so a tool announcement alone does not land there.
- **A free workaround exists and is the common advice:** add a Healthchecks.io or Uptime Kuma heartbeat node to each workflow. It works, but it has to be added to every workflow and it cannot see a workflow nobody remembered to instrument.
- **n8n is fixing causes.** n8n 2.x has a durable scheduler with a misfire policy, and #43133 is closed. Each fix removes one way a workflow can go quiet. It does not remove the need to be told when one does.

### What this means for positioning

"The free, self-hosted alternative to a $29-a-month monitor. Point it at your n8n with a read-only key; nothing to add to your workflows." It should not claim to be the first or the only one.

## 2. Name: `gonequiet`

- Free on npm (`npm view gonequiet` returned 404) and no GitHub repository, user or organisation with that exact name, checked 2026-12-08. Check again on the day of publishing.
- It contains no "n8n". No official rule on using "n8n" in a third-party project name was found; a [forum answer from 2026-01-30](https://community.n8n.io/t/question-about-using-n8n-in-a-project-domain-name/258287) notes that "n8n" is a trademark and that the docs give no explicit guidance. To stay clear of the question: no "n8n" in the name, no n8n logo, no n8n pink, and the line "unofficial community project, not affiliated with n8n" in the README, the package description and the status page footer.
- It describes the failure in the user's words ("it's gone quiet") and it is the status word on the page.

## 3. What v0.1 does, and what was cut

Does:

1. One Node.js process outside n8n. It makes three kinds of GET request to the n8n public API and nothing else. An API key with four read scopes is enough (`workflow:list`, `workflow:read`, `execution:list`, `execution:read`); the end-to-end run uses exactly such a key.
2. Expected cadence per active workflow: read from the Schedule Trigger definition where there is one, learned from execution history otherwise, each with a visible confidence level. Too little history shows as "learning" and never alerts.
3. Four alerts: missed run, error streak, empty success (opt-in per workflow), n8n not answering. Each fires once and is followed by one recovery notice.
4. Four alert channels: generic webhook, Slack, Discord, Telegram.
5. One status page, a JSON twin at `/api/status`, and `/healthz`.
6. `--demo`: the real watchdog on a simulated n8n, for trying it with no setup.

Cut, with the reason:

| Cut | Why | Effect |
|---|---|---|
| SQLite | A JSON file written atomically is enough for one process and removes a native dependency, which keeps `npx` installs to two packages. | State is one readable file. |
| Legacy Cron and Interval nodes, polling triggers (Gmail, RSS and similar) | Their timing is not in one parseable place. | They use the learned cadence. |
| Reminder re-alerts ("still down after 6 h") | "Fires once" was the brief. | One alert, then silence until recovery. |
| "Workflow was deactivated" alert | Deactivation is a deliberate act in n8n. | An open alert on a deactivated workflow closes with a "closed" notice. |
| Reading the instance timezone | The public API does not expose it. | `GQ_TIMEZONE` must be set. If recent runs do not match the schedule in that timezone, the page says so and the workflow falls back to learned cadence instead of alerting wrongly. |
| Workflows that do not save successful executions | A missed run cannot be told from a normal one. | Shown as "cannot be verified"; error streaks are still watched. |
| Multi-instance, users, history charts | Not needed to prove the idea. | One n8n per process. |

Known limits that are not cuts:

- A learned cadence can raise a false alarm the first time a workflow is quiet for longer than it has ever been.
- A workflow paused and re-activated while the watchdog was not running can raise one missed-run alert when it is first seen again.
- If n8n restarts and skips a scheduled run, that is reported as a missed run. It is one.
- Empty success counts the items of the last executed node only.

## 4. n8n API, as verified

Checked against docs.n8n.io and against the `openapi.yml` served by a running n8n 2.50.8 on 2026-12-08:

- Header `X-N8N-API-KEY`. `GET /workflows?active=true`, `GET /executions`, `GET /executions/{id}?includeData=true`. Pages of up to 250 with `cursor` / `nextCursor`.
- Available on self-hosted editions and paid Cloud plans, not on the Cloud free trial. Scoped API keys on all plans from n8n 2.14.0. API rate limiting exists from 2.47.0 and is off by default; the client honours `429` and `Retry-After`.
- n8n 2.x returns the published version of a workflow in `activeVersion`. Triggers run from that, not from the draft in `nodes`, so that is what the watchdog reads.
- Activating or deactivating a workflow does not change its `updatedAt`.
- `/healthz` answers a few seconds before the public API is mounted, so a restart briefly returns 404 on `/api/v1`. The watchdog treats that as "not answering" and needs several failed checks in a row before it alerts.

## 5. How n8n actually schedules, and why it matters

Found by reading the n8n 2.50.8 source and confirmed by a false alert in the first smoke run:

- n8n 2.50.8 defaults to a durable scheduler (`N8N_SCHEDULER_TRIGGER_NODE_MODE=new`). In it, "every N seconds" and "every N minutes" are **intervals counted from activation**, not clock-aligned cron ticks. A workflow set to "every 7 minutes" and activated at 10:03 runs at 10:10, 10:17 and so on.
- The first version of the watchdog modelled these as cron and reported a healthy "every 7 minutes" workflow as missed. It now expects the next run N after the previous one, which is correct in both scheduler modes.
- Hours, days, weeks, months and custom cron expressions are evaluated as cron in the instance timezone. The conversion is checked against 23 cases recorded from n8n's own code (`test/fixtures/schedule-crons.n8n-2.50.8.json`).
- "Every N hours/days/weeks/months" where N does not divide evenly is cron plus a minimum gap, as n8n does it.

This was verified on n8n 2.50.8 only. Older 1.x versions were not run.

## 6. Other choices

- **Alert once, recover once.** An incident has a key (`type:workflow`). While it is open nothing more is sent. State is saved after every check, so a restart of the watchdog does not repeat an open alert.
- **No alert storms.** More than five changes in one check go out as one combined message. When n8n itself is down, workflow checks pause, and after it returns the clock for each workflow restarts from that moment.
- **Missing data is never read as zero.** If an execution's data is pruned, redacted or too large, the item count is "unknown", not 0.
- **The demo never sends anything.** `--demo` ignores `.env` and all alert channels, and labels the page as simulated.
