import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Action, Builder, PermissionRequest, Plan, Question } from "../../shared/types.ts";
import { PlanBar } from "./PlanBar.tsx";
import { BuilderCard } from "./BuilderCard.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { PermissionCard } from "./PermissionCard.tsx";

afterEach(() => {
  cleanup();
});

const PROJECT = "a1b2c3d4e5f6";
const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

function makeAction(id: string, title: string): Action {
  return {
    id,
    at: AT,
    project: PROJECT,
    actor: "builder:tm2",
    task: "tm2",
    kind: "command",
    title,
    status: "ok",
  };
}

function makeQuestion(overrides: Partial<Question> = {}): Question {
  return {
    id: "q-1",
    task: "tm2",
    project: PROJECT,
    text: "Keep non-ASCII characters in slugs, or strip them?",
    options: ["Keep them (UTF-8 slugs)", "Strip to ASCII"],
    builderDefault: "Keep them (UTF-8 slugs)",
    askedAt: AT,
    ...overrides,
  };
}

function makeBuilder(overrides: Partial<Builder> = {}): Builder {
  return {
    id: "tm2",
    project: PROJECT,
    title: "Dashboard pane: plan bar and builders grid",
    mode: "build",
    state: "running",
    stalled: false,
    dependsOn: [],
    files: ["web/app/panes/dashboard/"],
    createdAt: AT - 60_000,
    startedAt: AT - 30_000,
    tokens: { input: 96_800, output: 12_600, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0.0187,
    speed: { avgTokPerSec: 48.1, recentTokPerSec: 54.3 },
    recent: [makeAction("a-1", "npm test"), makeAction("a-2", "npx vitest run")],
    live: null,
    artifacts: [],
    ...overrides,
  };
}

const PLAN: Plan = {
  project: PROJECT,
  goal: "Ship the foreman web dashboard",
  steps: [
    { id: "s1", title: "Types", status: "done" },
    { id: "s2", title: "Server", status: "done" },
    { id: "s3", title: "Dashboard pane", status: "doing", note: "tm2 running" },
    { id: "s4", title: "Talk pane", status: "todo" },
    { id: "s5", title: "PWA", status: "dropped" },
  ],
  updatedAt: AT,
};

describe("PlanBar", () => {
  it("counts done steps and leaves dropped steps out of the total", () => {
    render(<PlanBar plan={PLAN} />);

    expect(screen.getByText("2/4")).toBeTruthy();
    expect(screen.getByText("50%")).toBeTruthy();
    const meter = screen.getByRole("progressbar");
    expect(meter.getAttribute("aria-valuenow")).toBe("50");
    expect(meter.getAttribute("aria-label")).toContain("2 of 4");
  });

  it("shows a step's note when its chip is clicked", () => {
    render(<PlanBar plan={PLAN} />);

    expect(screen.queryByText("tm2 running")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dashboard pane: doing" }));
    expect(screen.getByText("tm2 running")).toBeTruthy();
  });
});

describe("BuilderCard", () => {
  it("shows the question line instead of actions while asking", () => {
    const builder = makeBuilder({ openQuestion: makeQuestion() });
    render(<BuilderCard builder={builder} onOpen={() => {}} />);

    expect(screen.getByText(/Asking: Keep non-ASCII/)).toBeTruthy();
    expect(screen.queryByText("npm test")).toBeNull();
    expect(screen.queryByText("npx vitest run")).toBeNull();
  });

  it("adds the one-line live status while the builder works", () => {
    const live = { phase: "tool" as const, tool: "shell", title: "npm test", since: Date.now() - 12_000 };
    const { unmount } = render(
      <BuilderCard builder={makeBuilder({ live })} onOpen={() => {}} />,
    );
    expect(screen.getByText(/Waiting for output · shell npm test · \d+s/)).toBeTruthy();
    unmount();

    render(
      <BuilderCard
        builder={makeBuilder({ live: { phase: "thinking", since: Date.now() - 4000 } })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText(/Thinking · \d+s/)).toBeTruthy();
  });

  it("links the title to the builder detail route", () => {
    render(<BuilderCard builder={makeBuilder()} onOpen={() => {}} />);

    const link = screen.getByRole("link", {
      name: "Dashboard pane: plan bar and builders grid",
    });
    expect(link.getAttribute("href")).toBe(`#/p/${PROJECT}/builders/tm2`);
  });

  it("adds the context percent to the footer, in the warn tone near the limit", () => {
    const builder = makeBuilder({
      context: {
        used: 870_000,
        limit: 1_000_000,
        compactAt: 900_000,
        compactions: 0,
        system: [],
        toolsTokens: 0,
        model: "anthropic/claude-sonnet-4-5",
        measuredAt: AT,
      },
    });
    render(<BuilderCard builder={builder} onOpen={() => {}} />);

    const ctx = screen.getByText("ctx 87%");
    expect(ctx.className).toContain("is-warn");
  });

  it("leaves the footer without a context figure when nothing is measured", () => {
    render(<BuilderCard builder={makeBuilder()} onOpen={() => {}} />);
    expect(screen.queryByText(/^ctx /)).toBeNull();
  });
});

describe("QuestionCard", () => {
  it("fills the answer box from an option and sends it", async () => {
    const onAnswer = vi.fn(async () => {});
    render(
      <QuestionCard question={makeQuestion()} builderTitle="Dashboard pane" onAnswer={onAnswer} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Strip to ASCII" }));
    const input = screen.getByLabelText("Your answer") as HTMLInputElement;
    expect(input.value).toBe("Strip to ASCII");

    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith("Strip to ASCII"));
  });
});

describe("PermissionCard", () => {
  it("shows the command for Bash and denies through onResolve", async () => {
    const onResolve = vi.fn(async () => {});
    const request: PermissionRequest = {
      id: "perm-1",
      project: PROJECT,
      tool: "Bash",
      input: { command: "npm run build", description: "Build the web app" },
      description: "Run npm run build in web/",
      askedAt: AT,
    };
    render(<PermissionCard request={request} onResolve={onResolve} />);

    expect(screen.getByText("npm run build")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith(false));
  });
});
