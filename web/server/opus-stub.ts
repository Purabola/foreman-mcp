// The seam between the dashboard server and the Opus session manager.
//
// Phase 1 ships the stub below: every project is offline, no permission is
// waiting, usage is zero and every action rejects with a 501 the HTTP layer
// turns into { error: "Opus is not built yet" }. The real manager (a later
// task) implements the same interface, so neither store.ts nor http.ts
// changes when it lands.
import type {
  Attachment,
  OpusEffort,
  OpusPermissionMode,
  OpusSessionInfo,
  OpusState,
  PermissionRequest,
  ProjectKey,
  ServerEvent,
  Tokens,
  Usage,
  UsageBucket,
} from "../shared/types.ts";

// What POST /api/opus/:project/settings accepts.
export interface OpusSettings {
  model?: string;
  effort?: OpusEffort;
  permissionMode?: OpusPermissionMode;
}

export interface OpusProvider {
  states(projects: ProjectKey[]): OpusState[];
  permissions(): PermissionRequest[];
  usage(): Usage["opus"];
  sessions(project: ProjectKey): OpusSessionInfo[];
  send(project: ProjectKey, text: string, attachments?: Attachment[]): Promise<string>;
  setSettings(project: ProjectKey, settings: OpusSettings): Promise<string>;
  newSession(project: ProjectKey): Promise<string>;
  interrupt(project: ProjectKey): Promise<string>;
  resolvePermission(id: string, allow: boolean, message?: string): Promise<string>;
  subscribe(fn: (e: ServerEvent) => void): () => void;
}

export const OPUS_NOT_BUILT = "Opus is not built yet";

// The 501 marker: http.ts looks for this class or for a status of 501, so a
// future provider can throw a plain object if it has to.
export class OpusUnavailableError extends Error {
  status = 501;

  constructor(message: string = OPUS_NOT_BUILT) {
    super(message);
    this.name = "OpusUnavailableError";
  }
}

export function isOpusUnavailable(value: unknown): boolean {
  if (value instanceof OpusUnavailableError) return true;
  return typeof value === "object" && value !== null && (value as { status?: unknown }).status === 501;
}

export function zeroTokens(): Tokens {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

export function zeroUsageBucket(): UsageBucket {
  return { tokens: zeroTokens(), costUsd: 0 };
}

export function zeroOpusUsage(): Usage["opus"] {
  return { today: zeroUsageBucket(), month: zeroUsageBucket(), byProject: {}, avgTokPerSec: null };
}

export function createOpusStub(): OpusProvider {
  const since = Date.now();
  const unavailable = async (): Promise<string> => {
    throw new OpusUnavailableError();
  };
  return {
    states: (projects: ProjectKey[]): OpusState[] =>
      projects.map((project) => ({
        project,
        sessionId: null,
        phase: "offline",
        since,
        model: null,
        tokens: zeroTokens(),
        apiEquivCostUsd: 0,
        speed: { avgTokPerSec: null, recentTokPerSec: null },
        contextTokens: null,
        processAlive: false,
        effort: "high",
        permissionMode: "auto",
        live: null,
        context: null,
      })),
    permissions: () => [],
    usage: zeroOpusUsage,
    sessions: () => [],
    send: unavailable,
    setSettings: unavailable,
    newSession: unavailable,
    interrupt: unavailable,
    resolvePermission: unavailable,
    subscribe: () => () => {},
  };
}
