import { nextTick } from './cadence.js';
import type { ApiExecution, ApiWorkflow, ExecutionPage, N8nApi } from './n8nClient.js';
import { describeTrigger, type N8nNode } from './triggers.js';
import type { Clock } from './types.js';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The demo tells the same story every six minutes. */
export const DEMO_CYCLE_MS = 6 * MIN;
export const DEMO_URL = 'http://simulated-n8n.invalid';
export const DEMO_NOTICE =
  'Demo: these workflows are simulated on a fast clock, and no n8n is contacted. Every 6 minutes one workflow stops firing, one starts failing and one returns nothing, then all three recover.';

interface Sim {
  id: string;
  name: string;
  nodes: N8nNode[];
  mode: 'trigger' | 'webhook';
  tags?: string[];
  /** How far back the simulated history goes. */
  historyMs: number;
  /** Seconds into the cycle → what the run does. Null = it does not run at all. History is always healthy. */
  outcome?: (phaseSec: number) => 'success' | 'error' | null;
  items?: (phaseSec: number | null, n: number) => number;
  /** False: set to not save successful executions, as many real instances are. Only failed runs reach the list. */
  savesSuccess?: false;
}

const schedule = (rule: Record<string, unknown>): N8nNode[] => [
  { id: 'trigger', name: 'Schedule Trigger', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.3, parameters: { rule: { interval: [rule] } } },
];
const webhook = (path: string): N8nNode[] => [{ id: 'trigger', name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path, httpMethod: 'POST' } }];
const every30s = { field: 'seconds', secondsInterval: 30 };

const SIMS: Sim[] = [
  { id: 'demo1', name: 'Lead intake to CRM', nodes: schedule(every30s), mode: 'trigger', historyMs: 40 * MIN, outcome: (p) => (p >= 45 && p < 195 ? null : 'success') },
  { id: 'demo2', name: 'Invoice reminders', nodes: schedule(every30s), mode: 'trigger', historyMs: 40 * MIN, outcome: (p) => (p >= 60 && p < 240 ? 'error' : 'success') },
  {
    id: 'demo3',
    name: 'Abandoned cart emails',
    nodes: schedule(every30s),
    mode: 'trigger',
    tags: ['gonequiet-output'],
    historyMs: 40 * MIN,
    items: (p, n) => (p !== null && p >= 120 && p < 270 ? 0 : 6 + (n % 7)),
  },
  { id: 'demo4', name: 'Hourly support digest', nodes: schedule({ field: 'hours', hoursInterval: 1 }), mode: 'trigger', historyMs: 3 * DAY },
  { id: 'demo5', name: 'Nightly database backup', nodes: schedule({ field: 'days', daysInterval: 1, triggerAtHour: 2, triggerAtMinute: 30 }), mode: 'trigger', historyMs: 30 * DAY },
  { id: 'demo6', name: 'Weekly revenue report', nodes: schedule({ field: 'weeks', weeksInterval: 1, triggerAtDay: [1], triggerAtHour: 9 }), mode: 'trigger', historyMs: 70 * DAY },
  { id: 'demo7', name: 'Contact form to Slack', nodes: webhook('contact-form'), mode: 'webhook', historyMs: 16 * DAY },
  { id: 'demo8', name: 'Refund to ledger', nodes: webhook('refund'), mode: 'webhook', historyMs: 2 * DAY },
  {
    id: 'demo9',
    name: 'Daily social post',
    nodes: schedule({ field: 'days', daysInterval: 1, triggerAtHour: 9, triggerAtMinute: 0 }),
    mode: 'trigger',
    historyMs: 30 * DAY,
    savesSuccess: false,
  },
];

/** Small deterministic generator, so the demo looks the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A simulated n8n for `gonequiet --demo`. It answers the same three read calls as the real API,
 * from memory: no network, no real data. The watchdog on top of it is the real one.
 */
export class DemoN8n implements N8nApi {
  private readonly startedAt: number;
  private generatedTo: number;
  private readonly executions: ApiExecution[] = []; // ascending by id
  private readonly items = new Map<number, number>();
  private readonly webhookArrivals = new Map<string, number[]>();
  private readonly counters = new Map<string, number>();
  private readonly rand = prng(20261208);
  private seq = 41_000;

  constructor(
    private readonly clock: Clock,
    private readonly timezone: string,
  ) {
    this.startedAt = clock.now();
    for (const sim of SIMS) if (sim.mode === 'webhook') this.webhookArrivals.set(sim.id, this.arrivals(sim));
    this.generatedTo = Math.min(...SIMS.map((s) => this.startedAt - s.historyMs));
    this.generate(this.startedAt);
  }

  /** Webhook calls arrive at irregular times: hours apart for the busy one, three in total for the new one. */
  private arrivals(sim: Sim): number[] {
    const out: number[] = [];
    if (sim.id === 'demo8') return [this.startedAt - 26 * HOUR, this.startedAt - 9 * HOUR, this.startedAt - 47 * MIN];
    let t = this.startedAt - (5 + this.rand() * 40) * MIN;
    while (t > this.startedAt - sim.historyMs) {
      out.push(Math.round(t));
      t -= (1 + this.rand() * 6) * HOUR;
    }
    out.reverse();
    let next = out.at(-1)! + (1 + this.rand() * 6) * HOUR;
    while (next < this.startedAt + 2 * DAY) {
      out.push(Math.round(next));
      next += (1 + this.rand() * 6) * HOUR;
    }
    return out;
  }

  /** Start times of one simulated workflow in (from, to]. */
  private starts(sim: Sim, from: number, to: number): number[] {
    const lower = Math.max(from, this.startedAt - sim.historyMs);
    if (sim.mode === 'webhook') return (this.webhookArrivals.get(sim.id) ?? []).filter((t) => t > lower && t <= to);
    const rule = describeTrigger(sim.nodes).rules[0];
    if (!rule) return [];
    const out: number[] = [];
    if (rule.everyMs !== undefined) {
      // A fixed grid through the moment the demo started.
      let k = Math.floor((lower - this.startedAt) / rule.everyMs) + 1;
      for (let t = this.startedAt + k * rule.everyMs; t <= to; t = this.startedAt + ++k * rule.everyMs) out.push(t);
      return out;
    }
    for (let t = nextTick(rule, lower, this.timezone); t !== null && t <= to; t = nextTick(rule, t, this.timezone)) out.push(t);
    return out;
  }

  /** Bring the simulated execution list up to `now`. */
  private generate(now: number): void {
    if (now <= this.generatedTo) return;
    const fresh: { sim: Sim; at: number }[] = [];
    for (const sim of SIMS) for (const at of this.starts(sim, this.generatedTo, now)) fresh.push({ sim, at });
    fresh.sort((a, b) => a.at - b.at);
    for (const { sim, at } of fresh) {
      const phase = at >= this.startedAt ? ((at - this.startedAt) % DEMO_CYCLE_MS) / SEC : null;
      const status = phase === null ? 'success' : sim.outcome ? sim.outcome(phase) : 'success';
      if (status === null) continue; // this run never happens: the silent failure
      const n = (this.counters.get(sim.id) ?? 0) + 1;
      this.counters.set(sim.id, n);
      if (status === 'success' && sim.savesSuccess === false) continue; // it ran, but n8n kept no record of it
      const id = ++this.seq;
      const startedAt = at + Math.floor(this.rand() * 400);
      const took = status === 'error' ? 300 + Math.floor(this.rand() * 500) : 600 + Math.floor(this.rand() * 2400);
      this.executions.push({
        id: String(id),
        workflowId: sim.id,
        mode: sim.mode,
        status,
        finished: status === 'success',
        startedAt: new Date(startedAt).toISOString(),
        stoppedAt: new Date(startedAt + took).toISOString(),
      });
      if (sim.items && status === 'success') this.items.set(id, sim.items(phase, n));
    }
    this.generatedTo = now;
  }

  async listActiveWorkflows(): Promise<ApiWorkflow[]> {
    const updatedAt = new Date(this.startedAt - 90 * DAY).toISOString();
    return SIMS.map((s) => ({ id: s.id, name: s.name, active: true, nodes: s.nodes, activeVersion: { nodes: s.nodes }, settings: s.savesSuccess === false ? { saveDataSuccessExecution: 'none' } : {}, tags: (s.tags ?? []).map((name) => ({ name })), updatedAt }));
  }

  async listExecutions(opts: { workflowId?: string; limit: number; cursor?: string }): Promise<ExecutionPage> {
    this.generate(this.clock.now());
    let list = [...this.executions].reverse(); // newest first, like n8n
    if (opts.workflowId) list = list.filter((e) => e.workflowId === opts.workflowId);
    const start = opts.cursor ? Number(opts.cursor) : 0;
    return { data: list.slice(start, start + opts.limit), nextCursor: start + opts.limit < list.length ? String(start + opts.limit) : null };
  }

  async getOutputItems(executionId: number): Promise<number | null> {
    return this.items.get(executionId) ?? null;
  }
}
