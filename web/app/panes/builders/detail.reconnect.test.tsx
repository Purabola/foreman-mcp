// A short drop of the event stream fetches the builder detail again without
// remounting it: text typed into the message box survives the reconnect.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Builder, TaskDetail } from "../../../shared/types.ts";

const zeroTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
const builder: Builder = {
  id: "tm1",
  project: "a1b2c3d4e5f6",
  title: "App foundation",
  mode: "build",
  state: "running",
  stalled: false,
  dependsOn: [],
  files: [],
  createdAt: 900,
  tokens: zeroTokens,
  costUsd: 0,
  speed: { avgTokPerSec: null, recentTokPerSec: null },
  recent: [],
  live: null,
  artifacts: [],
};
const detail: TaskDetail = { builder, spec: "Build the app foundation.", questions: [], actions: [] };

const getTask = vi.fn(async (_id: string): Promise<TaskDetail> => detail);
vi.mock("../../api.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../api.ts")>();
  return { ...real, getTask: (id: string) => getTask(id) };
});

const { BuildersPane } = await import("./index.tsx");
const { connect } = await import("../../store.ts");

class FakeSource {
  static all: FakeSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((message: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSource.all.push(this);
  }
  close(): void {}
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("builder detail across a reconnect", () => {
  it("fetches again and keeps the typed message", async () => {
    vi.stubGlobal("EventSource", FakeSource);
    render(<BuildersPane taskId="tm1" />);
    const box = (await screen.findByPlaceholderText("Send a note to the running builder")) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "half-typed note" } });
    expect(getTask).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    connect();
    act(() => FakeSource.all.at(-1)?.onopen?.());
    act(() => FakeSource.all.at(-1)?.onerror?.());
    act(() => { vi.advanceTimersByTime(1000); });
    act(() => FakeSource.all.at(-1)?.onopen?.());
    vi.useRealTimers();

    await vi.waitFor(() => expect(getTask).toHaveBeenCalledTimes(2));
    const after = screen.getByPlaceholderText("Send a note to the running builder") as HTMLTextAreaElement;
    expect(after).toBe(box);
    expect(after.value).toBe("half-typed note");
  });
});
