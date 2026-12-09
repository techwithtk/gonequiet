import type { N8nNode } from './triggers.js';

export interface ApiWorkflow {
  id: string;
  name: string;
  active: boolean;
  isArchived?: boolean;
  updatedAt?: string;
  nodes?: N8nNode[];
  /** n8n 2.x: the published version. Triggers run from this, not from the draft in `nodes`. */
  activeVersion?: { nodes?: N8nNode[] } | null;
  settings?: Record<string, unknown> | null;
  tags?: { id?: string; name: string }[];
}

export interface ApiExecution {
  id: string | number;
  finished?: boolean;
  mode?: string;
  status?: string;
  startedAt?: string | null;
  stoppedAt?: string | null;
  workflowId?: string | number | null;
  waitTill?: string | null;
  data?: unknown;
  dataTooLargeToDisplay?: boolean;
}

export interface ExecutionPage {
  data: ApiExecution[];
  nextCursor: string | null;
}

/** The only calls the watchdog makes to n8n. All of them are GET requests. */
export interface N8nApi {
  listActiveWorkflows(): Promise<ApiWorkflow[]>;
  listExecutions(opts: { workflowId?: string; limit: number; cursor?: string }): Promise<ExecutionPage>;
  /** Items emitted by the last executed node of one execution, or null when that cannot be known. */
  getOutputItems(executionId: number): Promise<number | null>;
}

export class N8nApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'N8nApiError';
  }
}

type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/**
 * Count the items the last executed node produced.
 * Returns null (unknown) rather than 0 whenever the data is missing, too large or redacted,
 * so that missing data is never mistaken for an empty result.
 */
export function countOutputItems(execution: ApiExecution): number | null {
  if (execution.dataTooLargeToDisplay) return null;
  const data = execution.data as
    | { redactionInfo?: { isRedacted?: boolean }; resultData?: { lastNodeExecuted?: unknown; runData?: Record<string, unknown> } }
    | null
    | undefined;
  if (!data || typeof data !== 'object') return null;
  if (data.redactionInfo?.isRedacted) return null;
  const last = data.resultData?.lastNodeExecuted;
  const runs = typeof last === 'string' ? data.resultData?.runData?.[last] : undefined;
  if (!Array.isArray(runs)) return null;
  let count = 0;
  let sawOutput = false;
  for (const run of runs as { data?: { main?: unknown } }[]) {
    const main = run?.data?.main;
    if (!Array.isArray(main)) continue;
    sawOutput = true;
    for (const output of main) if (Array.isArray(output)) count += output.length;
  }
  return sawOutput ? count : null;
}

export class N8nClient implements N8nApi {
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly timeoutMs = 20_000,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.base = `${baseUrl.replace(/\/+$/, '')}/api/v1`;
  }

  /** Every request goes through here, and it can only send GET. */
  private async get(path: string, params: Record<string, string | number | undefined>): Promise<unknown> {
    const query = Object.entries(params)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    const url = `${this.base}${path}${query ? `?${query}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { 'X-N8N-API-KEY': this.apiKey, accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const cause = (err as { cause?: { code?: string } }).cause?.code;
        const name = (err as Error).name;
        const why = name === 'TimeoutError' ? `no answer within ${this.timeoutMs / 1000} s` : cause ?? (err as Error).message;
        throw new N8nApiError(0, `Cannot reach n8n at ${this.base} (${why})`);
      }
      if (res.status === 429 && attempt === 0) {
        // n8n 2.47+ can rate-limit API keys; wait as told, once.
        const retryAfter = Number(res.headers.get('retry-after') ?? '5');
        await this.sleep((Math.min(Number.isFinite(retryAfter) ? retryAfter : 5, 30) + Math.random() * 2) * 1000);
        continue;
      }
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 200);
        const hint =
          res.status === 401
            ? ' (API key rejected)'
            : res.status === 403
              ? ' (API key lacks a scope; it needs workflow:list, workflow:read, execution:list, execution:read)'
              : res.status === 404
                ? ' (is the public API enabled, and is N8N_URL the base URL without /api/v1?)'
                : '';
        throw new N8nApiError(res.status, `n8n answered ${res.status}${hint} for GET ${path}${body ? `: ${body}` : ''}`);
      }
      try {
        return await res.json();
      } catch {
        throw new N8nApiError(res.status, `n8n answered ${res.status} for GET ${path} but the body was not JSON (is N8N_URL pointing at n8n?)`);
      }
    }
  }

  async listActiveWorkflows(): Promise<ApiWorkflow[]> {
    const all: ApiWorkflow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 40; page++) {
      const res = (await this.get('/workflows', { active: 'true', limit: 250, excludePinnedData: 'true', cursor })) as {
        data?: ApiWorkflow[];
        nextCursor?: string | null;
      };
      all.push(...(res.data ?? []));
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return all.filter((w) => w.active && !w.isArchived);
  }

  async listExecutions(opts: { workflowId?: string; limit: number; cursor?: string }): Promise<ExecutionPage> {
    const res = (await this.get('/executions', { workflowId: opts.workflowId, limit: Math.min(opts.limit, 250), cursor: opts.cursor })) as {
      data?: ApiExecution[];
      nextCursor?: string | null;
    };
    return { data: res.data ?? [], nextCursor: res.nextCursor ?? null };
  }

  async getOutputItems(executionId: number): Promise<number | null> {
    const res = (await this.get(`/executions/${executionId}`, { includeData: 'true' })) as ApiExecution;
    return countOutputItems(res);
  }
}
