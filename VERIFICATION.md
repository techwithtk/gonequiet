# Verification

What was checked, how, and what was not. The results here are from 2026-12-09, on one machine (macOS on Apple silicon). Nothing below is estimated: the outputs are pasted from the runs, and the raw files are in `docs/verification/`.

No production n8n was contacted at any point. The n8n used was a throwaway local install of n8n 2.50.8 with its own empty data folder and test credentials made for this run. It was stopped and deleted afterwards.

## Summary

| What was checked | Result | Where the proof is |
|---|---|---|
| Unit tests, with a fake clock and recorded n8n responses | 147 of 147 pass | Section 1 |
| End-to-end run against a real n8n 2.50.8 | 14 of 14 checks pass | Section 2, `docs/verification/e2e.log` |
| A scheduled workflow stops firing: one alert, then one recovery | Received, once each | Section 2 |
| Error streak, empty success, n8n not answering | Alert and recovery received, once each | Section 2 |
| Status page with real data | Captured | Section 3, `docs/` |
| `npx gonequiet` from the packed tarball | Works | Section 4 |
| `docker compose up` against the same n8n | Works on one setup | Section 5 |
| `--once` and `--test-alert` | Work | Section 6 |
| Real Slack, Discord and Telegram delivery; other n8n versions; long runs | **Not verified** | Section 8 |

The end-to-end run exercised commit `f25a352`. One message string was changed afterwards in commit `2f9e2a3` (Section 7, item 3). `git diff f25a352 2f9e2a3 -- src` shows that change and nothing else. One more change came after that: if the status-page port is already taken, gonequiet now says so and how to fix it, instead of printing a stack trace. It has a unit test and was checked by hand against a running demo. It was not part of the end-to-end run.

The status page changed after a first read-only run against a real self-hosted n8n 2.49.7 (its workflows and data are not in this repo). There, many workflows were set to not save successful executions, and the page said "Everything is running" while most workflows could not be checked. Now the headline counts only what was checked; workflows that cannot be checked for missed runs are listed once, apart, with the n8n setting that fixes it; a failed run links to its execution; and times show in the reader's timezone. 150 unit tests pass after this change, including three new page tests, and the demo gained a workflow that does not save successful runs. The new page was checked by hand on that instance at desktop and phone width, and in the demo through the README images. No alert was sent from that instance, and the end-to-end run in section 2 was not repeated, so the screenshots in section 3 show the page as it was then. The README images now come from the demo, recorded by `scripts/readme-images.mjs`.

## 1. Unit tests

147 tests in 10 files, run with Node's built-in test runner. No test reaches beyond this machine or uses the real clock (four start a status page on a local port): time is a fake clock that the test moves, and n8n is either a small in-memory stand-in or responses recorded from the real n8n 2.50.8 used in Section 2 (`test/fixtures/n8n-2.50.8/`).

What had to be covered, and the tests that cover it:

| Area | Tests (names start with) |
|---|---|
| Cadence from cron | `cron cadence:`, `recurrence:`, `interval cadence:`, and 23 `cadence from the schedule matches n8n for ...` cases checked against what n8n 2.50.8's own Schedule Trigger code produces for each rule |
| Learned cadence | `learned cadence:`, `learned:` |
| Missed-run detection | `missed run:`, `watchdog: one alert when a scheduled workflow stops ...` |
| Error streak | `error streak:`, `watchdog: error streak alerts once ...` |
| Empty success | `empty success:`, `countOutputItems:`, `recorded n8n: output items are counted from real execution data` |
| Alert de-duplication and recovery | `de-duplication:`, `recovery:`, `watchdog: a restart of the watchdog does not repeat an alert ...`, `watchdog: n8n unreachable alerts once ...` |

Output of `npm test` on Node 25.7.0, complete and unedited:

```text
> gonequiet@0.1.0 test
> npm run build && node --test "dist/test/*.test.js"


> gonequiet@0.1.0 build
> tsc -p tsconfig.json

✔ cron cadence: a daily rule is evaluated in the instance timezone, across daylight saving (19.927917ms)
✔ cron cadence: a 5-field custom expression skips the weekend (0.420459ms)
✔ cron cadence: a 6-field custom expression with seconds works (0.271791ms)
✔ cron cadence: an invalid expression is reported, not thrown (0.186167ms)
✔ interval cadence: "every 5 minutes" is expected 5 minutes after the last run (0.075667ms)
✔ interval cadence: with no run yet, the first one is expected one interval after the floor (0.054708ms)
✔ interval cadence: a floor newer than the last run restarts the count (0.046542ms)
✔ recurrence: "every 3 days at 06:00" waits three days from the last run (0.435084ms)
✔ recurrence: "every 5 hours" on a clock that does not divide (0.351792ms)
✔ recurrence: "every 2 weeks on Mon and Thu" fires twice in a firing week, then skips a week (1.65825ms)
✔ several rules: the earliest next run wins (0.209167ms)
✔ a run stamped a moment before its tick still belongs to that tick (0.118167ms)
✔ weekIndex uses Sunday-start weeks in the given timezone (0.243167ms)
✔ history check: runs that line up with the schedule match, a wrong timezone does not (0.994542ms)
✔ history check: interval rules have no clock time to disagree with (0.042041ms)
✔ learned cadence: too little history stays "learning" (0.087708ms)
✔ learned cadence: a short steady history is low confidence, with a limit of three typical gaps (0.044791ms)
✔ learned cadence: a week of history is medium, two weeks with 50 gaps is high (0.06575ms)
✔ learned cadence: nights already seen in the history set the limit, so a normal night is not an alert (0.080375ms)
✔ learned cadence: very frequent workflows never get a limit under five minutes (0.030792ms)
✔ confidence levels are ordered (0.02925ms)
✔ client: only ever sends GET, with the API key header, to /api/v1 (34.40925ms)
✔ client: follows the cursor across pages and drops archived or inactive workflows (0.471209ms)
✔ client: explains a rejected key, a missing scope and a wrong URL (1.840708ms)
✔ client: a connection failure names the cause (0.22175ms)
✔ client: a non-JSON answer (wrong host, login page) is an error, not an empty list (0.223375ms)
✔ client: waits and retries once when rate-limited, then gives up (0.55175ms)
✔ countOutputItems: counts the items of the last executed node, over all runs and outputs (0.184417ms)
✔ countOutputItems: an empty output is zero (0.158916ms)
✔ countOutputItems: missing, oversized or redacted data is unknown, never zero (0.148667ms)
✔ demo: one full cycle raises each alert once and recovers each once (117.94425ms)
✔ demo: the simulated history is stable and newest-first like n8n (3.737417ms)
✔ missed run: an every-5-minutes workflow goes on time -> late -> gone quiet, at the documented moments (18.381458ms)
✔ missed run: a daily cron workflow is checked against the clock (2.183833ms)
✔ missed run: a run that arrives clears the condition (0.296375ms)
✔ missed run: a workflow that has never run is expected one interval after it was first seen (0.191ms)
✔ missed run: a manual test run does not prove the schedule works (0.203042ms)
✔ missed run: not alerted before any saved successful execution has been seen on the instance (0.093ms)
✔ missed run: a workflow set to not save successful executions is "cannot verify", never an alert (0.093916ms)
✔ missed run: the clock restarts after a re-activation, an edit, or an n8n outage (0.450792ms)
✔ missed run: when runs do not line up with the schedule (wrong timezone), the schedule is not trusted (0.401291ms)
✔ missed run: a workflow-level timezone overrides the instance timezone (0.332792ms)
✔ learned: an event-driven workflow with too little history is "learning" and never alerts (1.02475ms)
✔ learned: with medium confidence, a silence far longer than any seen before is a missed run (0.624709ms)
✔ learned: low confidence shows amber on the page but sends no alert (0.40425ms)
✔ learned: a schedule that cannot be read statically falls back to history (0.135584ms)
✔ error streak: three failures in a row alert, two do not (0.237167ms)
✔ error streak: a success in between resets the count (0.195958ms)
✔ error streak: crashed runs count, running and canceled runs are skipped over (0.292459ms)
✔ error streak: the threshold is a setting (0.423583ms)
✔ error streak: still watched when successful executions are not saved (0.157667ms)
✔ empty success: opt-in by tag; two empty runs after a healthy baseline alert (0.185917ms)
✔ empty success: opt-in by id or name through GQ_OUTPUT_CHECK (0.165875ms)
✔ empty success: one empty run is not enough, and items coming back clears it (0.095083ms)
✔ empty success: needs a baseline first (0.08625ms)
✔ empty success: a workflow that is often empty anyway needs a longer run of zeros (0.203833ms)
✔ empty success: unknown item counts (pruned or oversized data) are never treated as zero (0.115583ms)
✔ status carries what the page shows: trigger, cadence, last run, recent runs (0.089083ms)
✔ de-duplication: a condition that stays true opens one incident and then stays silent (2.349375ms)
✔ recovery: when the condition clears, exactly one closing transition, then nothing (0.108916ms)
✔ recovery: an alert that comes back after recovering is a new incident (0.067666ms)
✔ different problems on one workflow, and the same problem on two workflows, are separate incidents (0.072167ms)
✔ the open incident keeps its description fresh without alerting (0.049167ms)
✔ missed run closed without a new run (edited or re-activated) is a reset, not a recovery (0.047708ms)
✔ a workflow that was deactivated closes its incidents as deactivated (0.049875ms)
✔ while n8n is unreachable, workflow incidents are frozen: no false recoveries, no new alerts (0.073792ms)
✔ incident keys (0.050625ms)
✔ alert event: title, message, links and no internal fields (2.685041ms)
✔ recovery event: says how long the alert was open, and has its own id (0.416084ms)
✔ closing wording differs for a reset, a deactivation and an outage ending (0.231459ms)
✔ "n8n is back" gives the time without an answer, not the shorter time the alert was open (0.155417ms)
✔ generic webhook: the event as JSON with a source and version (0.225208ms)
✔ generic webhook: several events arrive as one digest (0.145459ms)
✔ Slack: mrkdwn text with escaped workflow names and both links (0.350167ms)
✔ Discord: one embed per event, red or green, and mentions switched off (2.8725ms)
✔ Telegram: sendMessage with HTML that is escaped (0.240958ms)
✔ channels are built from the settings that are present (0.287125ms)
✔ page: all healthy reads as one sentence (15.119792ms)
✔ page: a quiet workflow is the headline, sorted first, with the reason (7.694125ms)
✔ page: workflow names and errors are escaped (0.322375ms)
✔ page: n8n not answering takes over the headline (0.220167ms)
✔ page: says it is unofficial, and forces a theme when asked (0.161375ms)
✔ server: page, JSON twin, health check; read-only methods (20.50625ms)
✔ server: a port that is already taken gives a clear message, not a stack trace (2.307916ms)
✔ server: health check fails when the poll loop is stale (2.639209ms)
✔ server: optional basic auth protects the page and JSON, not the health check (3.550583ms)
✔ config: N8N_URL and N8N_API_KEY are required; everything else has a default (0.305ms)
✔ config: bad values are rejected with the variable name (0.342417ms)
✔ config: instance timezone falls back to GENERIC_TIMEZONE, lists are split (0.717ms)
✔ store: state survives a round trip through the JSON file, written atomically (1.213125ms)
✔ formatting: durations and timestamps (0.269ms)
✔ recorded n8n: every workflow in the list is read with the right trigger (4.111167ms)
✔ recorded n8n: the execution list maps to runs without losing any (0.480167ms)
✔ recorded n8n: output items are counted from real execution data (0.164875ms)
✔ recorded n8n: the real client and watchdog replay the recording to the states seen live (42.873833ms)
✔ recorded fixture has the cases this suite expects (0.73325ms)
✔ cadence from the schedule matches n8n for {} (0.205292ms)
✔ cadence from the schedule matches n8n for {"field":"seconds"} (0.788958ms)
✔ cadence from the schedule matches n8n for {"field":"seconds","secondsInterval":10} (0.061709ms)
✔ cadence from the schedule matches n8n for {"field":"minutes"} (0.038833ms)
✔ cadence from the schedule matches n8n for {"field":"minutes","minutesInterval":1} (0.029417ms)
✔ cadence from the schedule matches n8n for {"field":"minutes","minutesInterval":15} (0.034459ms)
✔ cadence from the schedule matches n8n for {"field":"minutes","minutesInterval":7} (0.027125ms)
✔ cadence from the schedule matches n8n for {"field":"minutes","minutesInterval":45} (0.033958ms)
✔ cadence from the schedule matches n8n for {"field":"hours"} (0.132375ms)
✔ cadence from the schedule matches n8n for {"field":"hours","hoursInterval":6,"triggerAtMinute":30} (0.042125ms)
✔ cadence from the schedule matches n8n for {"field":"hours","hoursInterval":5} (0.049125ms)
✔ cadence from the schedule matches n8n for {"field":"days"} (0.027166ms)
✔ cadence from the schedule matches n8n for {"field":"days","triggerAtHour":9,"triggerAtMinute":15} (0.026417ms)
✔ cadence from the schedule matches n8n for {"field":"days","daysInterval":3,"triggerAtHour":6} (0.038208ms)
✔ cadence from the schedule matches n8n for {"field":"weeks"} (0.044958ms)
✔ cadence from the schedule matches n8n for {"field":"weeks","triggerAtDay":[1,2,3,4,5],"triggerAtHour":8} (0.02975ms)
✔ cadence from the schedule matches n8n for {"field":"weeks","weeksInterval":2,"triggerAtDay":[1,4],"triggerAtHour":9} (0.025125ms)
✔ cadence from the schedule matches n8n for {"field":"months"} (0.02225ms)
✔ cadence from the schedule matches n8n for {"field":"months","triggerAtDayOfMonth":15,"triggerAtHour":7} (0.027708ms)
✔ cadence from the schedule matches n8n for {"field":"months","monthsInterval":3} (0.027167ms)
✔ cadence from the schedule matches n8n for {"field":"months","monthsInterval":5} (0.027708ms)
✔ cadence from the schedule matches n8n for {"field":"cronExpression","expression":"0 9 * * 1-5"} (0.023375ms)
✔ cadence from the schedule matches n8n for {"field":"cronExpression","expression":"0 */10 * * * *"} (0.0305ms)
✔ a rule that uses an n8n expression cannot be read, so it is not guessed (0.060792ms)
✔ out-of-range values are rejected (0.033625ms)
✔ numbers stored as strings are accepted (0.028958ms)
✔ describeTrigger: a schedule workflow is read from its definition (1.159542ms)
✔ describeTrigger: an empty rule list falls back to n8n defaults (daily at midnight) (0.168875ms)
✔ describeTrigger: a webhook workflow is event-driven (0.095875ms)
✔ describeTrigger: one unreadable schedule rule makes the whole schedule untrusted (0.078791ms)
✔ describeTrigger: disabled triggers and manual triggers are ignored (0.0745ms)
✔ describeTrigger: the signature changes when the schedule changes, and only then (0.138375ms)
✔ isTriggerType recognises app triggers, webhooks and legacy nodes (0.076833ms)
✔ watchdog: one alert when a scheduled workflow stops, silence while it stays broken, one recovery when it runs again (27.791542ms)
✔ watchdog: a restart of the watchdog does not repeat an alert that is already open (2.533792ms)
✔ watchdog: error streak alerts once at the threshold and recovers on the next success (1.297541ms)
✔ watchdog: a run first seen as "running" is re-read until it has a final status (0.736708ms)
✔ watchdog: empty success reads item counts only for opted-in workflows (1.526875ms)
✔ watchdog: n8n unreachable alerts once after N failed checks, then one "back" notice, and no storm afterwards (5.519458ms)
✔ watchdog: a workflow that stays dead after an outage is still caught (0.773625ms)
✔ watchdog: many alerts in one poll go out as a single digest per channel (3.216334ms)
✔ watchdog: a failed delivery is retried on later polls and delivered once (1.190875ms)
✔ watchdog: deactivating a broken workflow closes its alert with a "closed" notice (0.885917ms)
✔ watchdog: a workflow paused for hours and re-activated is not alerted for the pause (2.671291ms)
✔ watchdog: changing the schedule restarts the clock (3.857625ms)
✔ watchdog: the published version decides the trigger, not the unpublished draft (0.162959ms)
✔ watchdog: ignored workflows are not watched (0.180792ms)
✔ watchdog: event-driven workflows with little history are shown as learning and never alerted (246.732208ms)
✔ watchdog: history is read once per workflow, then one incremental page per poll (1.013708ms)
✔ watchdog: a long gap in its own polling triggers a fresh read of history instead of false alerts (0.369584ms)
✔ toRun: maps API executions, and skips ones that have not started (0.07925ms)
ℹ tests 147
ℹ suites 0
ℹ pass 147
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 495.484917
```

An earlier build with 146 of these tests was also run on Node 24.24.0: 146 pass, 0 fail. The test added since (`server: a port that is already taken ...`) ran on Node 25.7.0 only.

## 2. End-to-end run against a real n8n

### Setup

- **n8n 2.50.8**, installed from npm into a temporary folder, started on `127.0.0.1:5699` with an empty data folder, SQLite, and its default scheduler. It ran on Node 24.24.0.
- **11 workflows**, created and activated through the n8n API by the test script (`scripts/e2e.mjs`): five on a schedule of 1, 2 or 7 minutes, four on hourly, daily, weekly and monthly schedules, and two webhooks. Two of the every-minute workflows call a local stand-in for an upstream API, so the test can make one fail and one return nothing.
- **gonequiet 0.1.0** as its own process, on Node 25.7.0, given an API key with only these scopes: `workflow:list`, `workflow:read`, `execution:list`, `execution:read`. The test script used a second key to create the workflows. gonequiet never had that key.
- **A local receiver** on `127.0.0.1:8378` that records every request. Four of its paths stand in for a generic webhook, a Slack webhook, a Discord webhook and the Telegram API.
- **Faster settings than the defaults**, so the run fits in 20 minutes: check every 10 s (default 60), grace period 30 s (default 120), "not answering" after 6 failed checks (default 3), empty-result baseline of 3 runs (default 5). The default timings are covered by the unit tests only.

### How the workflow was broken

The test deletes that workflow's row from the `scheduled_job` table in n8n's own SQLite database. From then on the n8n API still reports the workflow as `active: true`. One run that n8n had already queued went out about 4 seconds later (10:23:37 UTC), and then nothing until n8n was restarted: the next run is at 10:28:44. Those times are in the recorded execution list, `test/fixtures/n8n-2.50.8/executions.page.json`.

This reproduces the symptom people report (active, no runs, no error). It does not reproduce the cause of any particular n8n bug. The fix in the test is the one users describe: restart n8n, which creates the row again.

### The run

The script's log, complete. Times are minutes and seconds from the start (10:17:38 UTC).

```text
[+00:00] mode full; n8n http://127.0.0.1:5699; watchdog http://127.0.0.1:8377; receiver http://127.0.0.1:8378
[+00:03] n8n ready 3 s after start
[+00:03] removed 0 old workflow(s)
[+00:04] created and activated 11 workflows
[+00:00] watchdog started with the read-only key
[+05:30] PASS  no alert during the first 5.5 minutes  (0 event(s))
[+05:31] screenshot 01-all-green
[+05:56] broke "Lead intake to CRM": removed 1 scheduler row (workflow still reports active)
[+05:56] PASS  broken workflow still reports active in the n8n API
[+08:42] received alert: Missed run: Lead intake to CRM
[+08:43] PASS  missed-run alert received  (166 s)
[+08:56] screenshot 02-gone-quiet
[+10:04] n8n restarted, ready 4 s after start
[+11:13] received recovery: Recovered: Lead intake to CRM
[+11:13] PASS  recovery notice received after the fix  (73 s)
[+11:13] PASS  short restart did not raise an "unreachable" alert
[+11:15] screenshot 03-recovered
[+11:15] upstream: invoices API now returns 500, carts API now returns an empty list
[+13:03] received alert: Empty results: Abandoned cart emails
[+13:04] PASS  empty-success alert received  (108 s)
[+14:03] received alert: Failing: Invoice reminders
[+14:04] PASS  error-streak alert received  (168 s)
[+14:14] screenshot 04-mixed
[+14:14] fixtures: with-items: execution 50, 3 item(s)
[+14:14] fixtures: empty: execution 60, 0 item(s)
[+14:14] fixtures: failed: execution 59, 0 item(s)
[+14:14] fixtures: saved to .e2e/out/fixtures: 11 workflows, 63 executions
[+14:14] upstream: both APIs healthy again
[+15:04] received recovery: Recovered: Abandoned cart emails
[+15:04] received recovery: Recovered: Invoice reminders
[+15:04] PASS  error-streak recovery received  (50 s)
[+15:04] PASS  empty-success recovery received  (50 s)
[+15:04] n8n stopped
[+16:04] received alert: n8n unreachable
[+16:04] PASS  unreachable alert received  (60 s)
[+16:12] screenshot 05-unreachable
[+16:17] n8n started again, ready 5 s after start
[+16:24] received recovery: n8n is back
[+16:24] PASS  "n8n is back" notice received  (12 s)
[+19:44] PASS  no further alerts in the 200 s after the outage (no alert storm)  (0 extra)
[+19:45] screenshot 06-final
[+19:45] PASS  each alert and each recovery was sent exactly once  ({"alert missed_run Lead intake to CRM":1,"recovery missed_run Lead intake to CRM":1,"alert empty_success Abandoned cart emails":1,"alert error_streak Invoice reminders":1,"recovery empty_success Abandoned cart emails":1,"recovery error_streak Invoice reminders":1,"alert unreachable":1,"recovery unreachable":1})
[+19:45] PASS  webhook, Slack, Discord and Telegram mocks each got every message  ({"webhook":8,"slack":8,"discord":8,"telegram":8})
[+19:45] done: 14 passed, 0 failed
```

gonequiet's own log for the same run (`docs/verification/watchdog.log`):

```text
2026-12-09T10:17:38.411Z gonequiet 0.1.0 watching http://127.0.0.1:5699 every 10 s (timezone Europe/Berlin)
2026-12-09T10:17:38.411Z Alerts go to: webhook, slack, discord, telegram
2026-12-09T10:17:38.416Z Status page: http://127.0.0.1:8377/
2026-12-09T10:26:20.334Z ALERT Missed run: Lead intake to CRM | No run since 2026-12-09 11:23 CET. The run due at 2026-12-09 11:24 CET is 2 min overdue.
2026-12-09T10:27:40.617Z WARN n8n check failed (1 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:28:50.963Z RECOVERY Recovered: Lead intake to CRM | Ran again at 2026-12-09 11:28 CET. The alert was open for 3 min.
2026-12-09T10:30:41.414Z ALERT Empty results: Abandoned cart emails | The last 2 successful runs returned 0 items. It normally returns about 3 (median of the 11 runs before).
2026-12-09T10:31:41.650Z ALERT Failing: Invoice reminders | 3 runs in a row have failed since 2026-12-09 11:29 CET.
2026-12-09T10:32:41.896Z RECOVERY Recovered: Abandoned cart emails | The latest successful run returned 3 items again. The alert was open for 2 min.
2026-12-09T10:32:41.896Z RECOVERY Recovered: Invoice reminders | The latest run succeeded. The alert was open for 60 s.
2026-12-09T10:32:51.903Z WARN n8n check failed (1 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:33:01.904Z WARN n8n check failed (2 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:33:11.906Z WARN n8n check failed (3 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:33:21.909Z WARN n8n check failed (4 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:33:31.910Z WARN n8n check failed (5 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:33:41.911Z WARN n8n check failed (6 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:33:41.911Z ALERT n8n unreachable | No usable answer from n8n since 2026-12-09 11:32 CET (6 checks in a row). Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED). Workflow checks are paused until it answers.
2026-12-09T10:33:51.916Z WARN n8n check failed (7 in a row): Cannot reach n8n at http://127.0.0.1:5699/api/v1 (ECONNREFUSED)
2026-12-09T10:34:01.958Z RECOVERY n8n is back | 127.0.0.1:5699 answered again after 20 s. Runs missed while it was down are not held against workflows.
2026-12-09T10:37:23.551Z Stopped.
```

Reading the timings: the workflow was broken at +05:56 and the alert arrived at +08:42, 166 s later. With these settings that is one missed minute, then 60 s of tolerance, one 10 s check and the 30 s grace period. With the default settings the same alert would arrive 4 to 5 minutes after the missed run.

### The alert, as the webhook receiver got it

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

### The recovery, as received

```json
{
  "source": "gonequiet",
  "version": "0.1.0",
  "id": "missed_run:ghI5FE3cK6fluAmN:1796811980299:recovery",
  "kind": "recovery",
  "title": "Recovered: Lead intake to CRM",
  "message": "Ran again at 2026-12-09 11:28 CET. The alert was open for 3 min.",
  "durationSeconds": 151,
  "type": "missed_run",
  "workflow": {
    "id": "ghI5FE3cK6fluAmN",
    "name": "Lead intake to CRM",
    "url": "http://127.0.0.1:5699/workflow/ghI5FE3cK6fluAmN"
  },
  "instance": "127.0.0.1:5699",
  "openedAt": "2026-12-09T10:26:20.299Z",
  "at": "2026-12-09T10:28:50.928Z",
  "details": {
    "expectedAt": "2026-12-09T10:24:37.818Z",
    "overdueSeconds": 243,
    "lastRunAt": "2026-12-09T10:23:37.818Z",
    "cadence": "every minute",
    "confidence": "exact",
    "timezone": "Europe/Berlin",
    "resolution": "recovered"
  },
  "statusPage": "http://127.0.0.1:8377"
}
```

### The same alert in the other three formats

These went to local stand-ins, not to Slack, Discord or Telegram.

Slack:

```json
{
  "text": "🔴 *Missed run: Lead intake to CRM*\nNo run since 2026-12-09 11:23 CET. The run due at 2026-12-09 11:24 CET is 2 min overdue.\n<http://127.0.0.1:5699/workflow/ghI5FE3cK6fluAmN|Open workflow>  ·  <http://127.0.0.1:8377|Status page>"
}
```

Discord:

```json
{
  "embeds": [
    {
      "title": "🔴 Missed run: Lead intake to CRM",
      "description": "No run since 2026-12-09 11:23 CET. The run due at 2026-12-09 11:24 CET is 2 min overdue.\n[Open workflow](http://127.0.0.1:5699/workflow/ghI5FE3cK6fluAmN) · [Status page](http://127.0.0.1:8377)",
      "color": 15026253,
      "timestamp": "2026-12-09T10:26:20.299Z"
    }
  ],
  "allowed_mentions": {
    "parse": []
  }
}
```

Telegram (`sendMessage`):

```json
{
  "chat_id": "-1000000000",
  "text": "🔴 <b>Missed run: Lead intake to CRM</b>\nNo run since 2026-12-09 11:23 CET. The run due at 2026-12-09 11:24 CET is 2 min overdue.\n<a href=\"http://127.0.0.1:5699/workflow/ghI5FE3cK6fluAmN\">Open workflow</a> · <a href=\"http://127.0.0.1:8377\">Status page</a>",
  "parse_mode": "HTML",
  "disable_web_page_preview": true
}
```

### Each message once

Messages received on the webhook path over the whole run:

```text
1  alert missed_run Lead intake to CRM
1  recovery missed_run Lead intake to CRM
1  alert empty_success Abandoned cart emails
1  alert error_streak Invoice reminders
1  recovery empty_success Abandoned cart emails
1  recovery error_streak Invoice reminders
1  alert unreachable
1  recovery unreachable
```

Requests per channel: webhook 8, slack 8, discord 8, telegram 8. Eight events, each delivered once to each of the four channels, and nothing in the 200 seconds after the last one.

The other captured payloads (error streak, empty success, n8n not answering and its recovery) are in `docs/verification/`, with every request the receiver got in `received.jsonl`.

## 3. The status page, with real data

Taken by headless Chrome during the run above. The data is the throwaway n8n's.

One workflow gone quiet (`docs/status-page.png`, full page in `docs/status-page-full.png`):

![Status page: one workflow has gone quiet](docs/status-page.png)

Three states at once, dark theme (`docs/status-page-mixed-dark.png`):

![Status page in the dark theme: empty results, failing, quieter than usual](docs/status-page-mixed-dark.png)

Green to red, and the alert arriving (`docs/green-to-red.gif`):

![A workflow going from on time to gone quiet while the alert arrives](docs/green-to-red.gif)

How the GIF was made: one screenshot of the status page and one of the receiver's inbox every 10 seconds, joined side by side with ffmpeg and played at 0.6 s per frame, so 3 minutes 20 seconds of real time play in about 13 seconds. Two things to know about it:

- It uses the first 21 of the 23 captured frames. In the last two, the webhook workflow "Contact form to Slack" also turns amber ("Quieter than usual"), because the test had stopped calling it. That is correct behaviour and is visible in the dark screenshot above, but it distracts from the one thing the GIF is showing.
- The right-hand panel is cut off by 60 pixels (the timestamp on the alert card is clipped). The capture window was narrower than the page. The script is fixed for the next run; these frames were not retouched.

## 4. `npx`

The package is not on npm, so `npx gonequiet` was tested from the tarball that `npm pack` produces from the source of commit `2f9e2a3`, installed into a new, empty folder.

```text
$ npm pack
filename: gonequiet-0.1.0.tgz   package size: 34.7 kB   unpacked size: 107.9 kB   total files: 19

$ npm install ../pack/gonequiet-0.1.0.tgz        (in a new, empty folder)
added 2 packages in 559ms

$ npx gonequiet --version
0.1.0

$ GQ_PORT=8391 npx gonequiet --demo              (stopped by the test after 175 s)
2026-12-09T10:44:51.372Z gonequiet 0.1.0 demo: a simulated n8n, checked every 5 s. No n8n is contacted and no alert leaves this terminal.
2026-12-09T10:44:51.372Z What to expect: all green, then at about 1:30 a missed run, 2:00 an error streak, 2:30 an empty result, and from 3:30 the recoveries. It repeats every 6 minutes.
2026-12-09T10:44:51.377Z Status page: http://127.0.0.1:8391/
2026-12-09T10:46:21.463Z ALERT Missed run: Lead intake to CRM | No run since 2026-12-09 02:45 GMT-8. The run due at 2026-12-09 02:45 GMT-8 is 30 s overdue.
2026-12-09T10:46:51.493Z ALERT Failing: Invoice reminders | 3 runs in a row have failed since 2026-12-09 02:45 GMT-8.
2026-12-09T10:47:21.517Z ALERT Empty results: Abandoned cart emails | The last 2 successful runs returned 0 items. It normally returns about 9 (median of the 20 runs before).
2026-12-09T10:47:47.702Z Stopped.
```

The two packages are gonequiet and its one dependency, `croner`. The three demo alerts came 1:30, 2:00 and 2:30 after the start, as the demo says they will. At 175 s the page's JSON listed 8 workflows with those three open. The demo's workflows are simulated; it contacts no n8n and sends no alerts.

Not verified: `npx gonequiet` straight from the npm registry. It cannot be, until the package is published.

## 5. Docker

Run on colima (a Linux VM, arm64) on the same Mac, against the same throwaway n8n, with `N8N_URL=http://host.docker.internal:5699` in `.env`.

- `docker compose build`: built in 26 s.
- `docker compose up -d`: the container started, reached n8n on the host, and the status page on `http://localhost:8377` listed all 11 workflows on the first check.
- `docker inspect` reported the container `healthy` (the image's health check calls `/healthz`).
- The process runs as the unprivileged `node` user on Node 22.23.5, and its state file was written to the `/data` volume.
- `docker compose down -v` removed the container and volume. The images built for the check were removed and the VM was stopped again.

One thing this check showed, which is worth knowing before you point it at a real instance: the n8n had been stopped for a little over 2 minutes just before, and it did not catch up on the runs it skipped while it was down. gonequiet, starting fresh, reported those skipped runs straight away: four missed-run alerts on the first check and one more 30 seconds later. Four recovered within two minutes as the schedules resumed. The fifth, a workflow that runs every 7 minutes, was still open when the check ended. These alerts were true (the runs did not happen), and no alert channel was configured, so they only went to the container log.

Not verified: Docker Desktop, Docker on a Linux host, and amd64. The `host.docker.internal` line in `docker-compose.yml` is there for Linux hosts and was not exercised on one.

## 6. Other commands

Run against the same throwaway n8n:

- `gonequiet --once` printed one line per workflow and exited with code 1 because three workflows needed attention at that moment. With a wrong API key it printed `n8n answered 401 (API key rejected)` and exited with code 2.
- `gonequiet --test-alert`, with `GQ_WEBHOOK_URL` pointing at a local receiver, printed `sent to webhook`, exited with code 0, and the receiver got a message titled "Test alert from gonequiet".
- `gonequiet --demo` starts, serves the page with 8 simulated workflows and the demo notice, and stops cleanly. Its full cycle is also a unit test (`demo: one full cycle raises each alert once and recovers each once`).

## 7. Problems that testing found

1. **A false missed-run alert, found by the first short run against real n8n (2026-12-08) and fixed.** The first version treated "every 7 minutes" as a clock-aligned cron (minutes 0, 7, 14 and so on). n8n 2.50.8 counts the interval from when the workflow was activated, so gonequiet expected a run at a time n8n never intended and alerted. The model was changed to "N minutes after the previous run", and the 23 `cadence from the schedule matches n8n` tests compare every rule type with what n8n's own Schedule Trigger code produces. The unit tests of the time had the same wrong assumption built in, so they passed.
2. **Two unit tests were wrong, not the code.** One expected the alert one check later than the arithmetic gives. The other gave a workflow that was meant to be healthy a run just before its scheduled time instead of on it. Both tests were corrected.
3. **A misleading recovery message, found in this run and fixed afterwards.** When n8n came back, the notice said "answered again after 20 s". n8n had been down for 80 s; 20 s was how long the alert had been open. The message now reads "is answering again. It had not answered for ...". This is one string in `src/notify.ts`, covered by a unit test, and was **not** re-run end to end. The captured payload in `docs/verification/recovery-unreachable.json` still shows the old wording.
4. **Test-script problems, not product problems:** n8n's health endpoint answers before its API is mounted, and n8n refuses to delete a workflow for a moment after deactivating it. The script now waits for both.

## 8. What was not verified

- **Real delivery to Slack, Discord and Telegram.** Only local stand-ins that record the request. The formats follow each service's documentation, but no real message was sent to any of them.
- **Any n8n version other than 2.50.8.** No 1.x, no earlier 2.x, no n8n Cloud. Not the older scheduler mode either.
- **n8n in queue mode, with workers, or on Postgres.** Only a single n8n process on SQLite.
- **The real causes of workflows going quiet.** The break was simulated by deleting a scheduler row (Section 2).
- **The default timings, end to end.** The run used a 10 s check and a 30 s grace period. The defaults (60 s and 120 s) are covered by unit tests with a fake clock.
- **Learned rhythms on real traffic.** The busier of the two webhook workflows in the run had 13 runs over 4 minutes, which is "low confidence" and by design never alerts; the other had 3 and stayed "learning". Whether learned rhythms raise false alarms on real webhook traffic over days and weeks is unknown. All evidence for that part is unit tests on made-up histories.
- **Anything longer than 20 minutes.** No multi-day run, and memory use over time was not measured.
- **More than 11 workflows.** Not tried with hundreds, and n8n's API rate limit was only simulated in a unit test.
- **More than one complete end-to-end run.** One full run is reported here. An earlier full run on 2026-12-08 was cut off before it finished and produced no result.
- **Node 20.** `package.json` says Node 20.12 or newer. The tests ran on 24.24.0 and 25.7.0, and the app ran on 22.23.5 in Docker.
- **Windows and Linux hosts.** Everything ran on one Mac.
- **A wrong `GQ_TIMEZONE` against real n8n.** The mismatch detection is unit-tested only.
- **The `GQ_BASIC_AUTH` login in a browser.** Unit-tested at the HTTP level only.
- **Posting rules of the communities considered for an announcement.** Some could only be read second-hand.
- **The demand numbers in `DECISIONS.md`** are forum view counts read on 2026-12-09. They show the problem is discussed. They do not show that anyone will install this.

## Run it again

```bash
npm install
npm test
```

The end-to-end script is `scripts/e2e.mjs`. It deletes every workflow on the n8n it is pointed at, so it refuses to run unless that n8n is on a local address and `E2E_THROWAWAY=yes` is set.

To run it you need a throwaway n8n of your own: `npm install n8n` into an empty folder, start it once on a spare port with an empty data folder, create the owner account, and create two API keys (one with the four read scopes, one with full access for the script). Put the values the script's header lists into `.e2e/credentials.env`, which git ignores. A full run takes about 20 minutes. The instance used for this document no longer exists, so its keys are gone too.
