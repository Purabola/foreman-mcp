import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Action, ActionKind, ActionStatus } from "../../shared/types.ts";
import { ACTION_TAGS, ActionRow, LiveStatusLine, liveStatusText } from "./ActionRow.tsx";

afterEach(() => {
  cleanup();
});

function makeAction(
  kind: ActionKind,
  status: ActionStatus = "ok",
  output?: string,
): Action {
  return {
    id: `test-${kind}`,
    at: Date.UTC(2026, 11, 8, 17, 20, 31),
    project: "a1b2c3d4e5f6",
    actor: "builder:tm1",
    task: "tm1",
    kind,
    title: "npm test",
    ...(output === undefined ? {} : { output }),
    status,
  };
}

describe("ActionRow", () => {
  it("shows the right mono tag for every kind", () => {
    const kinds = Object.keys(ACTION_TAGS) as ActionKind[];
    for (const kind of kinds) {
      const { getByText, unmount } = render(<ActionRow action={makeAction(kind)} />);
      expect(getByText(ACTION_TAGS[kind])).toBeTruthy();
      unmount();
    }
  });

  it("maps known kinds to their CLI tags", () => {
    expect(ACTION_TAGS.command).toBe("CMD");
    expect(ACTION_TAGS.search).toBe("FIND");
    expect(ACTION_TAGS.progress).toBe("PROG");
    expect(ACTION_TAGS.permission).toBe("PERM");
    expect(ACTION_TAGS.error).toBe("ERR");
    expect(ACTION_TAGS.message).toBe("MSG");
  });

  it("labels the status dot for screen readers", () => {
    render(<ActionRow action={makeAction("command", "running")} />);
    const running = screen.getByRole("img", { name: "running" });
    expect(running).toBeTruthy();
    expect(running.className).toContain("status-running");
    cleanup();

    render(<ActionRow action={makeAction("command", "error")} />);
    expect(screen.getByRole("img", { name: "error" })).toBeTruthy();
  });

  it("clips output to maxLines and expands with the show-more button", () => {
    render(
      <ActionRow
        action={makeAction("command", "ok", "line 1\nline 2\nline 3\nline 4")}
        maxLines={2}
      />,
    );

    expect(screen.queryByText(/line 3/)).toBeNull();
    const showMore = screen.getByRole("button", { name: "show more" });
    expect(showMore.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(showMore);
    expect(screen.getByText(/line 3/)).toBeTruthy();
    const showLess = screen.getByRole("button", { name: "show less" });
    expect(showLess.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(showLess);
    expect(screen.queryByText(/line 3/)).toBeNull();
  });

  it("does not show a show-more button when the output fits", () => {
    render(<ActionRow action={makeAction("read", "ok", "file.ts")} maxLines={2} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("collapses a finished thought and expands it from the row button", () => {
    const thought = makeAction("thinking");
    render(
      <ActionRow
        action={{
          ...thought,
          title: "First line",
          output: "First line\nsecond line",
          durationMs: 7000,
        }}
      />,
    );

    expect(screen.getByText("Thought for 7s")).toBeTruthy();
    expect(screen.queryByText(/second line/)).toBeNull();

    const row = screen.getByRole("button", { name: /Thought for 7s/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row);
    expect(screen.getByText(/second line/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Thought for 7s/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  it("shows a thought with no text and no expander", () => {
    const thought = makeAction("thinking");
    render(<ActionRow action={{ ...thought, title: "Thought", durationMs: 7000 }} />);

    expect(screen.getByText("Thought for 7s")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("writes the live line for thinking and for a running tool", () => {
    const since = Date.UTC(2026, 11, 8, 17, 20, 0);
    expect(liveStatusText({ phase: "thinking", since }, since + 4000)).toBe("Thinking · 4s");
    expect(
      liveStatusText(
        { phase: "tool", tool: "shell", title: "npm test", since },
        since + 12_000,
      ),
    ).toBe("Waiting for output · shell npm test · 12s");
  });

  it("writes the live line for a streamed tool call, with its bytes and time", () => {
    const since = Date.UTC(2026, 11, 8, 17, 20, 0);
    expect(
      liveStatusText(
        { phase: "writing", tool: "foreman.delegate_batch", bytes: 41 * 1024, since },
        since + 130_000,
      ),
    ).toBe("Writing foreman.delegate_batch · 41 KB · 2m 10s");
    expect(
      liveStatusText(
        { phase: "writing", tool: "foreman.delegate", bytes: 512, since },
        since + 3000,
      ),
    ).toBe("Writing foreman.delegate · 512 B · 3s");
    expect(liveStatusText({ phase: "writing", tool: "write", since }, since + 5000)).toBe(
      "Writing write · 5s",
    );
  });

  it("shows the writing line through LiveStatusLine with the pulsing live dot", () => {
    const since = Date.UTC(2026, 11, 8, 17, 20, 0);
    const { container } = render(
      <LiveStatusLine
        live={{ phase: "writing", tool: "foreman.delegate_batch", bytes: 41 * 1024, since }}
        now={since + 130_000}
      />,
    );

    expect(screen.getByText("Writing foreman.delegate_batch · 41 KB · 2m 10s")).toBeTruthy();
    expect(container.querySelector(".status-running")).toBeTruthy();
  });

  it("shows the actor label only when asked, and reads builder ids", () => {
    const { unmount } = render(<ActionRow action={makeAction("spec")} showActor />);
    expect(screen.getByText("builder tm1")).toBeTruthy();
    unmount();

    render(<ActionRow action={makeAction("spec")} />);
    expect(screen.queryByText("builder tm1")).toBeNull();
  });
});
