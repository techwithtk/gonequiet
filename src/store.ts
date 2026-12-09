import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PersistedState } from './types.js';

export function emptyState(): PersistedState {
  return {
    version: 1,
    instance: {
      reachable: true,
      consecutiveFailures: 0,
      lastOkAt: null,
      lastError: null,
      lastErrorAt: null,
      outageEndedAt: null,
      sawSavedSuccess: false,
    },
    lastSeenExecutionId: null,
    workflows: {},
    incidents: {},
    outbox: [],
    events: [],
    lastTickAt: null,
  };
}

export interface Store {
  load(): PersistedState;
  save(state: PersistedState): void;
}

/** State in one JSON file, written atomically (temp file + rename). */
export class JsonFileStore implements Store {
  constructor(private readonly path: string) {}

  load(): PersistedState {
    let raw: string;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw err;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (parsed.version !== 1) throw new Error(`State file ${this.path} has an unknown version; move it away to start fresh.`);
    return { ...emptyState(), ...parsed, instance: { ...emptyState().instance, ...parsed.instance } } as PersistedState;
  }

  save(state: PersistedState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, this.path);
  }
}

export class MemoryStore implements Store {
  private state: PersistedState = emptyState();
  load(): PersistedState {
    return structuredClone(this.state);
  }
  save(state: PersistedState): void {
    this.state = structuredClone(state);
  }
}
