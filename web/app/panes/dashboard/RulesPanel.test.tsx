import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RulesState } from "../../../shared/types.ts";
import { RulesPanel } from "./RulesPanel.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const KEY = "a1b2c3d4e5f6";
const EMPTY: RulesState = { text: "", path: "/tmp/app/.foreman/rules.md", updatedAt: null };

describe("RulesPanel", () => {
  it("explains the empty state", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(EMPTY));
    vi.stubGlobal("fetch", fetchMock);
    render(<RulesPanel project={KEY} />);

    expect(await screen.findByText(/No project rules yet/)).toBeTruthy();
    expect(screen.getByText("rules")).toBeTruthy();
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/projects/${KEY}/rules`);
    expect(screen.getByRole("button", { name: "Add rules" })).toBeTruthy();
  });

  it("edits and saves through the API", async () => {
    const saved: RulesState = { text: "- Use pnpm.", path: EMPTY.path, updatedAt: Date.now() };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(EMPTY))
      .mockResolvedValueOnce(jsonResponse(saved));
    vi.stubGlobal("fetch", fetchMock);
    render(<RulesPanel project={KEY} />);

    fireEvent.click(await screen.findByRole("button", { name: "Add rules" }));
    const input = screen.getByLabelText("Rules every builder in this project follows");
    fireEvent.change(input, { target: { value: "- Use pnpm." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.getByText("Use pnpm.")).toBeTruthy();
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe(`/api/projects/${KEY}/rules`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ text: "- Use pnpm." });
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
  });

  it("shows the server error and keeps the draft", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(EMPTY))
      .mockResolvedValueOnce(jsonResponse({ error: "project rules are too long" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    render(<RulesPanel project={KEY} />);

    fireEvent.click(await screen.findByRole("button", { name: "Add rules" }));
    const input = screen.getByLabelText("Rules every builder in this project follows") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe("project rules are too long");
    expect(input.value).toBe("draft");
  });

  it("Esc cancels the edit without saving", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ text: "keep", path: EMPTY.path, updatedAt: 1 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<RulesPanel project={KEY} />);

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("Rules every builder in this project follows");
    fireEvent.change(input, { target: { value: "changed" } });
    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => expect(screen.queryByLabelText("Rules every builder in this project follows")).toBeNull());
    expect(screen.getByText("keep")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
