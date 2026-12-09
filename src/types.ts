export type RunStatus =
  | 'success'
  | 'error'
  | 'crashed'
  | 'canceled'
  | 'running'
  | 'waiting'
  | 'new'
  | 'unknown';

/** One n8n execution, reduced to what the watchdog needs. */
export interface Run {
  id: number;
  startedAt: number; // epoch ms
  stoppedAt: number | null;
  status: RunStatus;
  mode: string; // trigger | webhook | manual | retry | ...
  /**
   * Items emitted by the last executed node.
   * undefined = not measured yet, null = measured but unknown (data pruned or too large).
   */
  items?: number | null;
}

export interface ScheduleRule {
  /** Cron expression, 5 or 6 fields, as n8n would schedule it. Null for a plain interval rule. */
  cron: string | null;
  /**
   * "Every N seconds / minutes": the next run is this long after the previous one. Depending on its
   * version and settings n8n runs these on the clock (cron) or counted from activation (interval);
   * either way consecutive runs are this far apart, so that is what is checked.
   */
  everyMs?: number;
  /** A run may start this long after the expected moment before it counts as late. */
  slackMs: number;
  /** For "every N days / weeks" style rules: the next run is at least this long after the last one. */
  minGapMs?: number;
  /** Weekly rules with several weekdays also fire again within the same (Sunday-start) week. */
  sameWeekOk?: boolean;
  label: string;
}

export interface TriggerInfo {
  kind: 'schedule' | 'event';
  /** Human label, e.g. "Schedule Trigger" or "Webhook". */
  label: string;
  rules: ScheduleRule[];
  notes: string[];
  /** Changes whenever the trigger definition changes; used to re-anchor expectations. */
  signature: string;
}

export interface WorkflowRecord {
  id: string;
  name: string;
  active: boolean;
  firstSeenAt: number;
  /**
   * Set to "now" when the watchdog sees the workflow re-activated or its trigger definition changed.
   * Expectations are never anchored before this moment. 0 = nothing observed.
   */
  anchorFloor: number;
  /** The workflow's updatedAt from n8n, epoch ms (0 when unknown). */
  updatedAtMs: number;
  trigger: TriggerInfo;
  /** Workflow-level timezone override, when set in the workflow settings. */
  timezone: string | null;
  /** false when the workflow is set to not save successful executions. */
  savesSuccess: boolean;
  tags: string[];
  /** Ascending by startedAt, capped. */
  runs: Run[];
  backfilled: boolean;
}

export type Confidence = 'exact' | 'high' | 'medium' | 'low' | 'learning' | 'none';

export interface Cadence {
  source: 'schedule' | 'learned' | 'none';
  confidence: Confidence;
  label: string;
  nextExpectedAt: number | null;
  /** After this moment a run counts as missed. */
  deadlineAt: number | null;
  typicalGapMs: number | null;
  samples: number;
  note?: string;
}

export type AlertType = 'missed_run' | 'error_streak' | 'empty_success' | 'unreachable';

export interface Condition {
  type: AlertType;
  workflowId: string | null;
  workflowName: string | null;
  summary: string;
  details: Record<string, unknown>;
}

export type State = 'ok' | 'late' | 'down' | 'learning' | 'unknown';

export interface WorkflowStatus {
  id: string;
  name: string;
  url: string;
  state: State;
  reason: string;
  triggerLabel: string;
  cadence: Cadence;
  lastRun: Run | null;
  lastSuccessAt: number | null;
  errorStreak: number;
  openAlerts: AlertType[];
  /** Most recent production runs, oldest first. */
  recent: Run[];
  outputCheck: boolean;
  /** False when the workflow is set to not save successful executions: only failed runs are on record. */
  savesSuccess: boolean;
}

export interface Incident {
  key: string;
  type: AlertType;
  workflowId: string | null;
  workflowName: string | null;
  openedAt: number;
  summary: string;
  details: Record<string, unknown>;
}

export interface AlertEvent {
  id: string;
  kind: 'alert' | 'recovery';
  type: AlertType;
  workflow: { id: string; name: string; url: string } | null;
  instance: string;
  title: string;
  message: string;
  openedAt: string;
  at: string;
  durationSeconds?: number;
  details: Record<string, unknown>;
  statusPage?: string;
}

export interface InstanceState {
  reachable: boolean;
  consecutiveFailures: number;
  lastOkAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  /** When n8n last came back after an outage the watchdog saw. Runs missed before this are not held against workflows. */
  outageEndedAt: number | null;
  /** True once any saved successful production execution has been seen. */
  sawSavedSuccess: boolean;
}

export interface PersistedState {
  version: 1;
  instance: InstanceState;
  lastSeenExecutionId: number | null;
  workflows: Record<string, WorkflowRecord>;
  incidents: Record<string, Incident>;
  /** Notifications not delivered yet, one entry per event and channel. */
  outbox: { event: AlertEvent; channel: string; attempts: number }[];
  events: AlertEvent[];
  lastTickAt: number | null;
}

export interface Clock {
  now(): number;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}
