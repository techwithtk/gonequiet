import { isValidTimezone, matchesList, type Config } from './config.js';
import { evaluateWorkflow, NON_PRODUCTION_MODES, outputCheckEnabled } from './evaluate.js';
import { stamp } from './format.js';
import { reconcile } from './incidents.js';
import type { ApiExecution, ApiWorkflow, N8nApi } from './n8nClient.js';
import { buildEvent, type Channel } from './notify.js';
import type { Store } from './store.js';
import { describeTrigger } from './triggers.js';
import type { AlertEvent, Clock, Condition, Incident, Logger, PersistedState, Run, RunStatus, WorkflowRecord, WorkflowStatus } from './types.js';

const MAX_RUNS = 300;
const MAX_EVENTS = 50;
const MAX_ATTEMPTS = 10;
const KNOWN_STATUSES = new Set<RunStatus>(['success', 'error', 'crashed', 'canceled', 'running', 'waiting', 'new', 'unknown']);
const OPEN_STATUSES = new Set<RunStatus>(['running', 'waiting', 'new']);
const STATE_ORDER: Record<WorkflowStatus['state'], number> = { down: 0, late: 1, unknown: 2, learning: 3, ok: 4 };

export interface Snapshot {
  generatedAt: number;
  version: string;
  n8n: { url: string; reachable: boolean; lastOkAt: number | null; lastError: string | null; consecutiveFailures: number };
  timezone: string;
  pollSeconds: number;
  lastTickAt: number | null;
  workflows: WorkflowStatus[];
  incidents: Incident[];
  events: AlertEvent[];
  channels: string[];
  /** Shown under the headline when set (used by the demo, so simulated data is never mistaken for real). */
  notice?: string;
}

export function toRun(e: ApiExecution): Run | null {
  const id = Number(e.id);
  const startedAt = Date.parse(e.startedAt ?? '');
  if (!Number.isFinite(id) || !Number.isFinite(startedAt)) return null; // queued, not started yet
  const stopped = Date.parse(e.stoppedAt ?? '');
  let status = (e.status ?? '') as RunStatus;
  if (!KNOWN_STATUSES.has(status)) status = e.finished ? 'success' : Number.isFinite(stopped) ? 'error' : 'running';
  return { id, startedAt, stoppedAt: Number.isFinite(stopped) ? stopped : null, status, mode: e.mode ?? 'unknown' };
}

export class Watchdog {
  private state: PersistedState;
  private statuses: WorkflowStatus[] = [];
  notice: string | null = null;

  constructor(
    private readonly cfg: Config,
    private readonly api: N8nApi,
    private readonly store: Store,
    private readonly channels: Channel[],
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly version = '0.1.0',
  ) {
    this.state = store.load();
  }

  /** One poll: read n8n, work out what changed, send what needs sending. */
  async tick(): Promise<void> {
    const now = this.clock.now();
    const st = this.state;

    // After a long gap in our own polling, re-read history instead of trusting the incremental scan.
    if (st.lastTickAt !== null && now - st.lastTickAt > 30 * 60_000) {
      for (const rec of Object.values(st.workflows)) rec.backfilled = false;
      st.lastSeenExecutionId = null;
    }

    let failure: string | null = null;
    try {
      const workflows = await this.api.listActiveWorkflows();
      this.syncWorkflows(workflows, now);
      await this.fetchExecutions(now);
      await this.measureOutputs();
    } catch (err) {
      failure = (err as Error).message;
    }

    const active = Object.values(st.workflows).filter((w) => w.active);
    const activeIds = new Set(active.map((w) => w.id));
    const lastRunAt = (id: string) => {
      const runs = st.workflows[id]?.runs.filter((r) => !NON_PRODUCTION_MODES.has(r.mode)) ?? [];
      return runs.at(-1)?.startedAt ?? null;
    };

    let conditions: Condition[] = [];
    if (failure === null) {
      const wasOut = st.incidents['unreachable:instance'] !== undefined;
      if (wasOut) st.instance.outageEndedAt = now;
      st.instance.reachable = true;
      st.instance.consecutiveFailures = 0;
      st.instance.lastOkAt = now;
      st.instance.sawSavedSuccess ||= active.some((w) => w.runs.some((r) => r.status === 'success' && !NON_PRODUCTION_MODES.has(r.mode)));

      const ctx = { now, cfg: this.cfg, instance: st.instance };
      const results = active.map((w) => evaluateWorkflow(w, ctx));
      this.statuses = results.map((r) => r.status).sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name));
      conditions = results.flatMap((r) => r.conditions);
    } else {
      st.instance.reachable = false;
      st.instance.consecutiveFailures += 1;
      st.instance.lastError = failure;
      st.instance.lastErrorAt = now;
      this.log.warn(`n8n check failed (${st.instance.consecutiveFailures} in a row): ${failure}`);
      if (st.instance.consecutiveFailures >= this.cfg.unreachableAfter) {
        const since = st.instance.lastOkAt !== null ? `since ${stamp(st.instance.lastOkAt, this.cfg.timezone)}` : 'since the watchdog started';
        conditions = [
          {
            type: 'unreachable',
            workflowId: null,
            workflowName: null,
            summary: `No usable answer from n8n ${since} (${st.instance.consecutiveFailures} checks in a row). ${failure}. Workflow checks are paused until it answers.`,
            details: { consecutiveFailures: st.instance.consecutiveFailures, lastOkAt: st.instance.lastOkAt ? new Date(st.instance.lastOkAt).toISOString() : null, error: failure },
          },
        ];
      }
    }

    const { open, transitions } = reconcile({
      open: st.incidents,
      conditions,
      now,
      scope: failure === null ? 'all' : 'instance',
      activeWorkflowIds: activeIds,
      lastRunAt,
    });
    st.incidents = open;

    const statusById = new Map(this.statuses.map((s) => [s.id, s]));
    for (const t of transitions) {
      const event = buildEvent(t, { cfg: this.cfg, now, status: (id) => statusById.get(id) });
      st.events.push(event);
      this.log.info(`${event.kind === 'alert' ? 'ALERT' : 'RECOVERY'} ${event.title} | ${event.message}`);
      for (const ch of this.channels) st.outbox.push({ event, channel: ch.name, attempts: 0 });
    }
    if (st.events.length > MAX_EVENTS) st.events = st.events.slice(-MAX_EVENTS);

    await this.flushOutbox();
    st.lastTickAt = now;
    this.store.save(st);
  }

  private syncWorkflows(workflows: ApiWorkflow[], now: number): void {
    const st = this.state;
    const seen = new Set<string>();
    for (const w of workflows) {
      const tags = (w.tags ?? []).map((t) => t.name);
      if (matchesList(this.cfg.ignore, w) || tags.includes(this.cfg.ignoreTag)) continue;
      seen.add(w.id);
      const trigger = describeTrigger(w.activeVersion?.nodes ?? w.nodes ?? []);
      const settings = w.settings ?? {};
      const tz = settings.timezone;
      const timezone = typeof tz === 'string' && tz !== 'DEFAULT' && isValidTimezone(tz) ? tz : null;
      const savesSuccess = settings.saveDataSuccessExecution !== 'none';
      const updatedAtMs = Date.parse(w.updatedAt ?? '') || 0;
      const rec = st.workflows[w.id];
      if (!rec) {
        st.workflows[w.id] = { id: w.id, name: w.name, active: true, firstSeenAt: now, anchorFloor: 0, updatedAtMs, trigger, timezone, savesSuccess, tags, runs: [], backfilled: false };
        continue;
      }
      // A workflow we watched come back, or whose trigger changed, starts with a clean clock.
      if (!rec.active || rec.trigger.signature !== trigger.signature) rec.anchorFloor = now;
      Object.assign(rec, { name: w.name, active: true, updatedAtMs, trigger, timezone, savesSuccess, tags });
    }
    for (const rec of Object.values(st.workflows)) {
      if (!seen.has(rec.id) && rec.active) {
        rec.active = false;
        rec.runs = rec.runs.slice(-30);
      }
    }
  }

  private merge(rec: WorkflowRecord, executions: ApiExecution[]): void {
    let changed = false;
    for (const e of executions) {
      const run = toRun(e);
      if (!run) continue;
      const existing = rec.runs.find((r) => r.id === run.id);
      if (existing) {
        existing.status = run.status;
        existing.stoppedAt = run.stoppedAt;
      } else {
        rec.runs.push(run);
        changed = true;
      }
    }
    if (changed) {
      rec.runs.sort((a, b) => a.startedAt - b.startedAt || a.id - b.id);
      if (rec.runs.length > MAX_RUNS) rec.runs = rec.runs.slice(-MAX_RUNS);
    }
  }

  private async fetchExecutions(now: number): Promise<void> {
    const st = this.state;
    const active = Object.values(st.workflows).filter((w) => w.active);

    for (const rec of active) {
      if (rec.backfilled) continue;
      const page = await this.api.listExecutions({ workflowId: rec.id, limit: this.cfg.backfill });
      this.merge(rec, page.data);
      rec.backfilled = true;
    }

    const knownMax = Math.max(0, ...active.flatMap((w) => w.runs.map((r) => r.id)));
    if (st.lastSeenExecutionId === null) {
      st.lastSeenExecutionId = knownMax; // first poll: the per-workflow backfill already covers history
      return;
    }

    // Re-read from the oldest run that had not finished, so its final status is picked up.
    const openIds = active.flatMap((w) => w.runs.filter((r) => OPEN_STATUSES.has(r.status) && now - r.startedAt < 6 * 3_600_000).map((r) => r.id));
    const floor = Math.min(st.lastSeenExecutionId, ...openIds.map((id) => id - 1));
    let maxId = st.lastSeenExecutionId;
    let cursor: string | undefined;
    for (let pages = 0; pages < 20; pages++) {
      const page = await this.api.listExecutions({ limit: 250, cursor });
      let reachedFloor = false;
      const byWorkflow = new Map<string, ApiExecution[]>();
      for (const e of page.data) {
        const id = Number(e.id);
        if (!Number.isFinite(id)) continue;
        if (id <= floor) {
          reachedFloor = true;
          continue;
        }
        maxId = Math.max(maxId, id);
        const wfId = String(e.workflowId ?? '');
        const list = byWorkflow.get(wfId) ?? [];
        list.push(e);
        byWorkflow.set(wfId, list);
      }
      for (const [wfId, list] of byWorkflow) {
        const rec = st.workflows[wfId];
        if (rec?.active) this.merge(rec, list);
      }
      if (reachedFloor || !page.nextCursor || page.data.length === 0) break;
      cursor = page.nextCursor;
    }
    st.lastSeenExecutionId = maxId;
  }

  /** For workflows with the output check on, read how many items recent successful runs produced. */
  private async measureOutputs(): Promise<void> {
    for (const rec of Object.values(this.state.workflows)) {
      if (!rec.active || !outputCheckEnabled(rec, this.cfg)) continue;
      const pending = rec.runs.filter((r) => r.status === 'success' && r.items === undefined && !NON_PRODUCTION_MODES.has(r.mode)).slice(-8);
      for (const run of pending) run.items = await this.api.getOutputItems(run.id);
    }
  }

  /** Deliver pending notifications. A failed delivery stays queued and is retried on the next poll. */
  private async flushOutbox(): Promise<void> {
    const st = this.state;
    if (st.outbox.length === 0) return;
    const remaining: PersistedState['outbox'] = [];
    for (const ch of this.channels) {
      const mine = st.outbox.filter((o) => o.channel === ch.name);
      if (mine.length === 0) continue;
      // Many changes in one poll go out as a single message, so a bad night is one ping, not thirty.
      const batches = mine.length > this.cfg.digestOver ? [mine] : mine.map((o) => [o]);
      for (const batch of batches) {
        try {
          await ch.send(batch.map((o) => o.event));
        } catch (err) {
          for (const o of batch) {
            o.attempts += 1;
            if (o.attempts < MAX_ATTEMPTS) remaining.push(o);
            else this.log.error(`Giving up on ${ch.name} delivery of "${o.event.title}" after ${MAX_ATTEMPTS} tries: ${(err as Error).message}`);
          }
          this.log.warn(`Could not deliver to ${ch.name} (will retry): ${(err as Error).message}`);
        }
      }
    }
    st.outbox = remaining;
  }

  snapshot(): Snapshot {
    const st = this.state;
    return {
      generatedAt: this.clock.now(),
      version: this.version,
      n8n: {
        url: this.cfg.n8nPublicUrl,
        reachable: st.instance.reachable,
        lastOkAt: st.instance.lastOkAt,
        lastError: st.instance.lastError,
        consecutiveFailures: st.instance.consecutiveFailures,
      },
      timezone: this.cfg.timezone,
      pollSeconds: this.cfg.pollSeconds,
      lastTickAt: st.lastTickAt,
      workflows: this.statuses,
      incidents: Object.values(st.incidents).sort((a, b) => a.openedAt - b.openedAt),
      events: st.events.slice(-12).reverse(),
      channels: this.channels.map((c) => c.name),
      ...(this.notice ? { notice: this.notice } : {}),
    };
  }
}
