import type { AlertType, Condition, Incident } from './types.js';

export function incidentKey(type: AlertType, workflowId: string | null): string {
  return `${type}:${workflowId ?? 'instance'}`;
}

export type Resolution = 'recovered' | 'reset' | 'deactivated';

export interface Transition {
  kind: 'opened' | 'closed';
  incident: Incident;
  resolution?: Resolution;
}

export interface ReconcileInput {
  open: Record<string, Incident>;
  conditions: Condition[];
  now: number;
  /**
   * 'instance' while n8n cannot be reached: workflow incidents are frozen as they are, because
   * nothing can be known about them. 'all' otherwise.
   */
  scope: 'all' | 'instance';
  /** Workflows that are active right now. An open incident for any other workflow is closed. */
  activeWorkflowIds: Set<string>;
  /** Start time of the newest production run per workflow, to tell a real recovery from a reset. */
  lastRunAt: (workflowId: string) => number | null;
}

/**
 * Turn "what is wrong right now" into "what changed": one `opened` the first time a condition
 * appears, one `closed` when it goes away, nothing in between. This is the only place alerts are
 * created, which is what keeps a broken workflow from alerting on every poll.
 */
export function reconcile(input: ReconcileInput): { open: Record<string, Incident>; transitions: Transition[] } {
  const { conditions, now, scope } = input;
  const open: Record<string, Incident> = { ...input.open };
  const transitions: Transition[] = [];
  const inScope = (workflowId: string | null) => scope === 'all' || workflowId === null;
  const current = new Map<string, Condition>();
  for (const c of conditions) {
    if (inScope(c.workflowId)) current.set(incidentKey(c.type, c.workflowId), c);
  }

  for (const [key, c] of current) {
    const existing = open[key];
    if (existing) {
      // Still wrong: refresh the description, send nothing.
      open[key] = { ...existing, workflowName: c.workflowName, summary: c.summary, details: { ...c.details, lastRunAtOpen: existing.details.lastRunAtOpen } };
      continue;
    }
    const incident: Incident = {
      key,
      type: c.type,
      workflowId: c.workflowId,
      workflowName: c.workflowName,
      openedAt: now,
      summary: c.summary,
      details: { ...c.details, lastRunAtOpen: c.workflowId ? input.lastRunAt(c.workflowId) : null },
    };
    open[key] = incident;
    transitions.push({ kind: 'opened', incident });
  }

  for (const [key, incident] of Object.entries(open)) {
    if (current.has(key) || !inScope(incident.workflowId)) continue;
    let resolution: Resolution = 'recovered';
    if (incident.workflowId !== null) {
      if (!input.activeWorkflowIds.has(incident.workflowId)) {
        resolution = 'deactivated';
      } else if (incident.type === 'missed_run') {
        const before = typeof incident.details.lastRunAtOpen === 'number' ? incident.details.lastRunAtOpen : 0;
        const latest = input.lastRunAt(incident.workflowId) ?? 0;
        resolution = latest > before ? 'recovered' : 'reset';
      }
    }
    delete open[key];
    transitions.push({ kind: 'closed', incident, resolution });
  }

  return { open, transitions };
}
