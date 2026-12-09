import { confidenceAtLeast, learnCadence, nextScheduled, scheduleMatchesHistory } from './cadence.js';
import { matchesList, type Config } from './config.js';
import { humanDuration, stamp } from './format.js';
import type { Cadence, Condition, InstanceState, Run, State, WorkflowRecord, WorkflowStatus } from './types.js';

/** Runs in these modes do not prove that the workflow's own trigger works. */
export const NON_PRODUCTION_MODES = new Set(['manual', 'retry', 'evaluation', 'cli', 'internal']);

const isFailure = (r: Run) => r.status === 'error' || r.status === 'crashed';
const isSettled = (r: Run) => r.status === 'success' || isFailure(r);

export interface EvalContext {
  now: number;
  cfg: Config;
  instance: Pick<InstanceState, 'sawSavedSuccess'> & { outageEndedAt: number | null };
}

export function outputCheckEnabled(wf: Pick<WorkflowRecord, 'id' | 'name' | 'tags'>, cfg: Config): boolean {
  return matchesList(cfg.outputCheck, wf) || wf.tags.includes(cfg.outputCheckTag);
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function evaluateWorkflow(wf: WorkflowRecord, ctx: EvalContext): { status: WorkflowStatus; conditions: Condition[] } {
  const { now, cfg } = ctx;
  const tz = wf.timezone ?? cfg.timezone;
  const pollMs = cfg.pollSeconds * 1000;
  const graceMs = cfg.graceSeconds * 1000;
  const prod = wf.runs.filter((r) => !NON_PRODUCTION_MODES.has(r.mode));
  const lastRun = prod.at(-1) ?? null;
  const lastSuccess = [...prod].reverse().find((r) => r.status === 'success') ?? null;
  const conditions: Condition[] = [];
  const base = { workflowId: wf.id, workflowName: wf.name };

  // Expectations never reach back past a change we know about, or past an n8n outage.
  const floor = Math.max(wf.anchorFloor, wf.updatedAtMs, ctx.instance.outageEndedAt ?? 0);
  const canVerify = wf.savesSuccess && (ctx.instance.sawSavedSuccess || prod.some((r) => r.status === 'success'));

  // ---- error streak -------------------------------------------------------
  let streak = 0;
  let streakSince: number | null = null;
  let lastFailed: Run | null = null;
  for (let i = prod.length - 1; i >= 0; i--) {
    const r = prod[i]!;
    if (!isSettled(r)) continue; // still running, waiting or canceled: says nothing either way
    if (!isFailure(r)) break;
    streak += 1;
    streakSince = r.startedAt;
    lastFailed ??= r;
  }
  if (streak >= cfg.errorStreak && lastFailed && streakSince !== null) {
    conditions.push({
      ...base,
      type: 'error_streak',
      summary: `${streak} runs in a row have failed since ${stamp(streakSince, tz)}.`,
      details: {
        streak,
        since: new Date(streakSince).toISOString(),
        lastExecutionId: lastFailed.id,
        lastExecutionUrl: `${cfg.n8nPublicUrl}/workflow/${wf.id}/executions/${lastFailed.id}`,
      },
    });
  }

  // ---- cadence and missed runs --------------------------------------------
  let cadence: Cadence = { source: 'none', confidence: 'none', label: 'unknown', nextExpectedAt: null, deadlineAt: null, typicalGapMs: null, samples: 0 };
  let late = false;
  let lateReason = '';
  let useLearned = wf.trigger.kind !== 'schedule';
  let scheduleNote: string | undefined;

  if (!wf.savesSuccess) {
    cadence.label = wf.trigger.kind === 'schedule' ? wf.trigger.rules.map((r) => r.label).join(' · ') : 'event-driven';
    cadence.note = 'This workflow is set to not save successful executions, so a missed run cannot be told apart from a normal one. Failed runs are still watched.';
    useLearned = false;
  } else if (wf.trigger.kind === 'schedule') {
    const triggerRuns = prod.filter((r) => r.mode === 'trigger');
    const lastTrigger = triggerRuns.at(-1) ?? null;
    const sinceChange = triggerRuns.filter((r) => r.startedAt >= wf.anchorFloor).slice(-10);
    const cal = scheduleMatchesHistory(wf.trigger.rules, sinceChange.map((r) => r.startedAt), tz);
    const mismatch = cal.checked >= 3 && cal.matched * 2 < cal.checked;
    // With no run on record, the first one is expected counting from when the watchdog first saw the workflow.
    const from = lastTrigger ? floor : Math.max(floor, wf.firstSeenAt);
    const next = mismatch ? null : nextScheduled(wf.trigger.rules, lastTrigger?.startedAt ?? null, from, tz);

    if (mismatch) {
      useLearned = true;
      scheduleNote = `Recent runs do not line up with the schedule in timezone ${tz} (${cal.matched} of ${cal.checked} matched). Check GQ_TIMEZONE. Cadence is learned from history until they do.`;
    } else if (!next) {
      useLearned = true;
      scheduleNote = 'The schedule could not be evaluated; cadence is learned from history instead.';
    } else {
      const labels = wf.trigger.rules.map((r) => r.label);
      const lateAt = next.at + next.rule.slackMs + pollMs;
      const deadlineAt = lateAt + graceMs;
      const gapRule = wf.trigger.rules.some((r) => r.minGapMs !== undefined);
      cadence = {
        source: 'schedule',
        confidence: gapRule ? 'high' : 'exact',
        label: labels.slice(0, 2).join(' · ') + (labels.length > 2 ? ` +${labels.length - 2} more` : ''),
        nextExpectedAt: next.at,
        deadlineAt,
        typicalGapMs: null,
        samples: cal.checked,
      };
      if (gapRule || next.rule.everyMs !== undefined) cadence.note = 'n8n counts this interval from the previous run, so the expected time follows the last run.';
      if (now > deadlineAt) {
        if (canVerify) {
          conditions.push({
            ...base,
            type: 'missed_run',
            summary: lastTrigger
              ? `No run since ${stamp(lastTrigger.startedAt, tz)}. The run due at ${stamp(next.at, tz)} is ${humanDuration(now - next.at)} overdue.`
              : `No run seen yet. The run due at ${stamp(next.at, tz)} is ${humanDuration(now - next.at)} overdue.`,
            details: {
              expectedAt: new Date(next.at).toISOString(),
              overdueSeconds: Math.round((now - next.at) / 1000),
              lastRunAt: lastTrigger ? new Date(lastTrigger.startedAt).toISOString() : null,
              cadence: cadence.label,
              confidence: cadence.confidence,
              timezone: tz,
            },
          });
        } else {
          late = true;
          lateReason = 'A scheduled run looks overdue, but no saved successful execution has been seen on this instance yet, so it is not alerted.';
        }
      } else if (now > lateAt) {
        late = true;
        lateReason = `The run due at ${stamp(next.at, tz)} has not started yet.`;
      }
    }
  }

  if (useLearned) {
    const starts = prod.slice(-200).map((r) => r.startedAt);
    const learned = learnCadence(starts, cfg.minSamples);
    if (learned.confidence === 'learning' || learned.medianMs === null || learned.limitMs === null || !lastRun) {
      cadence = {
        source: 'learned',
        confidence: 'learning',
        label: 'learning its rhythm',
        nextExpectedAt: null,
        deadlineAt: null,
        typicalGapMs: null,
        samples: starts.length,
        note: `${starts.length} of ${cfg.minSamples + 1} runs needed before a rhythm is trusted.`,
      };
    } else {
      const deadlineAt = Math.max(lastRun.startedAt, floor) + learned.limitMs + pollMs;
      cadence = {
        source: 'learned',
        confidence: learned.confidence,
        label: `about every ${humanDuration(learned.medianMs)}`,
        nextExpectedAt: lastRun.startedAt + learned.medianMs,
        deadlineAt,
        typicalGapMs: learned.medianMs,
        samples: starts.length,
        note: `Learned from ${starts.length} runs over ${humanDuration(learned.spanMs)}. Longest quiet spell so far: ${humanDuration(learned.maxMs ?? 0)}.`,
      };
      if (now > deadlineAt) {
        const quiet = humanDuration(now - lastRun.startedAt);
        if (canVerify && confidenceAtLeast(learned.confidence, cfg.minConfidence)) {
          conditions.push({
            ...base,
            type: 'missed_run',
            summary: `No run since ${stamp(lastRun.startedAt, tz)} (${quiet}). It usually runs about every ${humanDuration(learned.medianMs)} and has never been quiet for more than ${humanDuration(learned.maxMs ?? 0)}.`,
            details: {
              expectedAt: new Date(lastRun.startedAt + learned.medianMs).toISOString(),
              overdueSeconds: Math.round((now - (lastRun.startedAt + learned.medianMs)) / 1000),
              lastRunAt: new Date(lastRun.startedAt).toISOString(),
              cadence: cadence.label,
              confidence: learned.confidence,
              longestQuietSeconds: Math.round((learned.maxMs ?? 0) / 1000),
            },
          });
        } else {
          late = true;
          lateReason = `Quiet for ${quiet}, longer than usual. Confidence is ${learned.confidence}, below the alert level (${cfg.minConfidence}), so no alert is sent.`;
        }
      }
    }
    if (scheduleNote) cadence.note = scheduleNote;
  }

  // ---- empty success ------------------------------------------------------
  const outputCheck = outputCheckEnabled(wf, cfg);
  if (outputCheck) {
    const measured = prod.filter((r) => r.status === 'success' && typeof r.items === 'number');
    let zeros = 0;
    for (let i = measured.length - 1; i >= 0 && measured[i]!.items === 0; i--) zeros += 1;
    const baseline = measured.slice(0, measured.length - zeros).slice(-20);
    if (zeros > 0 && baseline.length >= cfg.outputBaselineRuns) {
      const items = baseline.map((r) => r.items as number);
      const med = median(items);
      const zeroShare = items.filter((n) => n === 0).length / items.length;
      if (med >= 1) {
        // If this workflow sometimes returns nothing anyway, wait until a run of zeros would be a <1% event.
        const byChance = zeroShare > 0 ? Math.ceil(Math.log(0.01) / Math.log(zeroShare)) : 1;
        const needed = Math.max(cfg.outputConsecutive, byChance);
        if (zeros >= needed) {
          const firstZero = measured[measured.length - zeros]!;
          conditions.push({
            ...base,
            type: 'empty_success',
            summary: `The last ${zeros} successful runs returned 0 items. It normally returns about ${med} (median of the ${baseline.length} runs before).`,
            details: {
              emptyRuns: zeros,
              baselineMedianItems: med,
              baselineRuns: baseline.length,
              since: new Date(firstZero.startedAt).toISOString(),
              lastExecutionId: measured.at(-1)!.id,
            },
          });
        }
      }
    }
  }

  // ---- state --------------------------------------------------------------
  let state: State = 'ok';
  let reason = cadence.source === 'schedule' ? 'Running on schedule.' : 'Running at its usual rhythm.';
  if (conditions.length > 0) {
    state = 'down';
    reason = conditions[0]!.summary;
  } else if (late) {
    state = 'late';
    reason = lateReason;
  } else if (streak > 0) {
    state = 'late';
    reason = `Last ${streak === 1 ? 'run' : `${streak} runs`} failed. Alerts at ${cfg.errorStreak} in a row.`;
  } else if (!wf.savesSuccess) {
    state = 'unknown';
    reason = cadence.note ?? '';
  } else if (cadence.confidence === 'learning') {
    state = 'learning';
    reason = cadence.note ?? 'Learning its rhythm.';
  } else if (!canVerify) {
    state = 'unknown';
    reason = 'Waiting for the first saved successful execution on this instance before trusting the schedule.';
  }

  return {
    conditions,
    status: {
      id: wf.id,
      name: wf.name,
      url: `${cfg.n8nPublicUrl}/workflow/${wf.id}`,
      state,
      reason,
      triggerLabel: wf.trigger.label,
      cadence,
      lastRun,
      lastSuccessAt: lastSuccess?.startedAt ?? null,
      errorStreak: streak,
      openAlerts: conditions.map((c) => c.type),
      recent: prod.slice(-30),
      outputCheck,
      savesSuccess: wf.savesSuccess,
    },
  };
}
