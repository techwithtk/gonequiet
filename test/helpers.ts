import { readFileSync } from 'node:fs';
import { loadConfig, type Config } from '../src/config.js';
import type { EvalContext } from '../src/evaluate.js';
import type { ApiExecution, ApiWorkflow, ExecutionPage, N8nApi } from '../src/n8nClient.js';
import { N8nApiError } from '../src/n8nClient.js';
import type { Channel } from '../src/notify.js';
import { describeTrigger, type N8nNode } from '../src/triggers.js';
import type { AlertEvent, Clock, Logger, Run, RunStatus, WorkflowRecord } from '../src/types.js';

export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export const at = (iso: string) => Date.parse(iso);
export const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/** Recorded API responses and n8n outputs live in test/fixtures (two levels up from dist/test). */
export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), 'utf8')) as T;
}

export function config(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ N8N_URL: 'http://n8n.test', N8N_API_KEY: 'test-key', GQ_TIMEZONE: 'UTC' }), ...over };
}

export class FakeClock implements Clock {
  constructor(public t: number) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }
}

export const quiet: Logger = { info() {}, warn() {}, error() {} };

export const scheduleNodes = (...rules: Record<string, unknown>[]): N8nNode[] => [
  { id: 't1', name: 'Schedule', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: rules } } },
];
export const webhookNodes = (): N8nNode[] => [{ id: 't1', name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'hook' } }];

let runId = 1;
export function run(startedAt: number, status: RunStatus = 'success', extra: Partial<Run> = {}): Run {
  return { id: runId++, startedAt, stoppedAt: startedAt + 1500, status, mode: 'trigger', ...extra };
}

/** A workflow record as the watchdog keeps it. Defaults to "every 5 minutes", active, history readable. */
export function wf(over: Partial<WorkflowRecord> = {}, nodes: N8nNode[] = scheduleNodes({ field: 'minutes', minutesInterval: 5 })): WorkflowRecord {
  return {
    id: 'wf1',
    name: 'Test workflow',
    active: true,
    firstSeenAt: 0,
    anchorFloor: 0,
    updatedAtMs: 0,
    trigger: describeTrigger(nodes),
    timezone: null,
    savesSuccess: true,
    tags: [],
    runs: [],
    backfilled: true,
    ...over,
  };
}

export function ctx(now: number, cfg: Config = config(), instance: Partial<EvalContext['instance']> = {}): EvalContext {
  return { now, cfg, instance: { sawSavedSuccess: true, outageEndedAt: null, ...instance } };
}

/** An in-memory n8n: the three read calls the watchdog makes, nothing else. */
export class FakeN8n implements N8nApi {
  workflows: ApiWorkflow[] = [];
  executions: ApiExecution[] = [];
  outputs = new Map<number, number | null>();
  down: string | null = null;
  calls = { workflows: 0, executions: 0, outputs: 0 };
  private seq = 0;

  addWorkflow(id: string, name: string, nodes: N8nNode[], extra: Partial<ApiWorkflow> = {}): ApiWorkflow {
    const w: ApiWorkflow = { id, name, active: true, nodes, activeVersion: { nodes }, settings: {}, tags: [], updatedAt: '2026-01-01T00:00:00.000Z', ...extra };
    this.workflows.push(w);
    return w;
  }

  addRun(workflowId: string, startedAt: number, status = 'success', extra: Partial<ApiExecution> = {}): number {
    const id = ++this.seq;
    const finished = status === 'success' || status === 'error' || status === 'crashed' || status === 'canceled';
    this.executions.push({
      id: String(id),
      workflowId,
      mode: 'trigger',
      status,
      finished: status === 'success',
      startedAt: new Date(startedAt).toISOString(),
      stoppedAt: finished ? new Date(startedAt + 1200).toISOString() : null,
      ...extra,
    });
    return id;
  }

  finish(id: number, status: string): void {
    const e = this.executions.find((x) => Number(x.id) === id);
    if (!e) throw new Error(`no execution ${id}`);
    e.status = status;
    e.finished = status === 'success';
    e.stoppedAt = new Date(Date.parse(e.startedAt ?? '') + 5000).toISOString();
  }

  private guard(): void {
    if (this.down) throw new N8nApiError(0, this.down);
  }

  async listActiveWorkflows(): Promise<ApiWorkflow[]> {
    this.calls.workflows += 1;
    this.guard();
    return structuredClone(this.workflows.filter((w) => w.active));
  }

  async listExecutions(opts: { workflowId?: string; limit: number; cursor?: string }): Promise<ExecutionPage> {
    this.calls.executions += 1;
    this.guard();
    let list = [...this.executions].sort((a, b) => Number(b.id) - Number(a.id)); // newest first, like n8n
    if (opts.workflowId) list = list.filter((e) => e.workflowId === opts.workflowId);
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const data = structuredClone(list.slice(start, start + opts.limit));
    return { data, nextCursor: start + opts.limit < list.length ? String(start + opts.limit) : null };
  }

  async getOutputItems(executionId: number): Promise<number | null> {
    this.calls.outputs += 1;
    this.guard();
    return this.outputs.get(executionId) ?? null;
  }
}

/** A notifier that records what it was asked to send, and can be told to fail. */
export class RecordingChannel implements Channel {
  readonly name: string;
  batches: AlertEvent[][] = [];
  failNext = 0;
  constructor(name = 'test') {
    this.name = name;
  }
  async send(events: AlertEvent[]): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('HTTP 503');
    }
    this.batches.push(events);
  }
  get events(): AlertEvent[] {
    return this.batches.flat();
  }
  get lines(): string[] {
    return this.events.map((e) => `${e.kind} ${e.type}${e.workflow ? ` ${e.workflow.id}` : ''}`);
  }
}
