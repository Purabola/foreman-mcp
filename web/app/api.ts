// Typed helpers for every endpoint in web/shared/types.ts.
// Non-2xx responses throw Error(<server's `error` text>).
import type {
  Action,
  ActionKind,
  Actor,
  AddProjectRequest,
  Attachment,
  OkResult,
  OpusEffort,
  Project,
  OpusSessionInfo,
  ProjectKey,
  Snapshot,
  TaskDetail,
  TaskDiff,
} from "../shared/types.ts";

const BASE = "/api";

interface ErrorBody {
  error?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as ErrorBody;
      if (typeof body.error === "string" && body.error.length > 0) message = body.error;
    } catch {
      // Not JSON. Keep the status line.
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body ?? {}),
  });
}

export interface ActionQuery {
  project?: ProjectKey;
  task?: string;
  actor?: Actor;
  kind?: ActionKind;
  before?: number;
  limit?: number;
}

export function getSnapshot(): Promise<Snapshot> {
  return request<Snapshot>(`${BASE}/snapshot`);
}

export function getActions(query: ActionQuery = {}): Promise<Action[]> {
  const params = new URLSearchParams();
  if (query.project !== undefined) params.set("project", query.project);
  if (query.task !== undefined) params.set("task", query.task);
  if (query.actor !== undefined) params.set("actor", query.actor);
  if (query.kind !== undefined) params.set("kind", query.kind);
  if (query.before !== undefined) params.set("before", String(query.before));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const suffix = params.toString();
  return request<Action[]>(`${BASE}/actions${suffix.length > 0 ? `?${suffix}` : ""}`);
}

export function getTask(id: string): Promise<TaskDetail> {
  return request<TaskDetail>(`${BASE}/tasks/${encodeURIComponent(id)}`);
}

export function getTaskDiff(id: string): Promise<TaskDiff> {
  return request<TaskDiff>(`${BASE}/tasks/${encodeURIComponent(id)}/diff`);
}

export function stopTask(id: string): Promise<OkResult> {
  return post<OkResult>(`${BASE}/tasks/${encodeURIComponent(id)}/stop`);
}

export function messageTask(id: string, text: string): Promise<OkResult> {
  return post<OkResult>(`${BASE}/tasks/${encodeURIComponent(id)}/message`, { text });
}

export function answerTask(id: string, questionId: string, text: string): Promise<OkResult> {
  return post<OkResult>(`${BASE}/tasks/${encodeURIComponent(id)}/answer`, { questionId, text });
}

export function mergeTask(id: string, squash?: boolean): Promise<OkResult> {
  return post<OkResult>(
    `${BASE}/tasks/${encodeURIComponent(id)}/merge`,
    squash === undefined ? {} : { squash },
  );
}

export function discardTask(id: string): Promise<OkResult> {
  return post<OkResult>(`${BASE}/tasks/${encodeURIComponent(id)}/discard`);
}

export function getOpusSessions(project: ProjectKey): Promise<OpusSessionInfo[]> {
  return request<OpusSessionInfo[]>(`${BASE}/opus/${encodeURIComponent(project)}/sessions`);
}

export function messageOpus(project: ProjectKey, text: string, attachments: string[] = []): Promise<OkResult> {
  return post<OkResult>(
    `${BASE}/opus/${encodeURIComponent(project)}/message`,
    attachments.length > 0 ? { text, attachments } : { text },
  );
}

export function setOpusSettings(
  project: ProjectKey,
  settings: { model?: string; effort?: OpusEffort },
): Promise<OkResult> {
  return post<OkResult>(`${BASE}/opus/${encodeURIComponent(project)}/settings`, settings);
}

// Reads the file in the browser and sends it as base64. Max 20 MB.
export async function uploadFile(project: ProjectKey, file: File): Promise<Attachment> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return post<Attachment>(`${BASE}/uploads`, {
    project,
    name: file.name || "pasted-image.png",
    type: file.type || "application/octet-stream",
    data: btoa(binary),
  });
}

export function addProject(body: AddProjectRequest): Promise<Project> {
  return post<Project>(`${BASE}/projects`, body);
}

export function forgetProject(key: ProjectKey): Promise<OkResult> {
  return request<OkResult>(`${BASE}/projects/${encodeURIComponent(key)}`, {
    method: "DELETE",
    headers: { Accept: "application/json" },
  });
}

export function newOpusSession(project: ProjectKey): Promise<OkResult> {
  return post<OkResult>(`${BASE}/opus/${encodeURIComponent(project)}/new`);
}

export function interruptOpus(project: ProjectKey): Promise<OkResult> {
  return post<OkResult>(`${BASE}/opus/${encodeURIComponent(project)}/interrupt`);
}

export function resolvePermission(
  id: string,
  allow: boolean,
  message?: string,
): Promise<OkResult> {
  return post<OkResult>(
    `${BASE}/permissions/${encodeURIComponent(id)}`,
    message === undefined ? { allow } : { allow, message },
  );
}
