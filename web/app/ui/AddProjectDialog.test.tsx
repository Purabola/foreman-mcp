import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Project } from "../../shared/types.ts";
import { sampleSnapshot } from "../dev/sample.ts";
import { dispatch, getState } from "../store.ts";
import { AddProjectDialog, DEFAULT_PARENT } from "./AddProjectDialog.tsx";

const originalHash = window.location.hash;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = originalHash;
});

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CREATED: Project = {
  key: "a1b2c3d4e5f6",
  root: "/tmp/my-app",
  name: "my-app",
  branch: "main",
  lastActivityAt: null,
  registered: true,
  active: false,
};

function renderOpen(onClose = () => {}): void {
  const view = render(<AddProjectDialog open={false} onClose={onClose} />);
  view.rerender(<AddProjectDialog open onClose={onClose} />);
}

describe("AddProjectDialog", () => {
  it("offers Initialize on a 409 and resends with init: true", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: "That folder is not a git repository." }, 409),
      )
      .mockResolvedValueOnce(jsonResponse(CREATED, 200));
    vi.stubGlobal("fetch", fetchMock);
    const onClose = vi.fn();
    renderOpen(onClose);

    fireEvent.change(screen.getByLabelText("Folder path"), {
      target: { value: "~/code/my-app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));

    const message = await screen.findByText("That folder is not a git repository.");
    expect(message).toBeTruthy();

    const firstBody = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(firstBody).toEqual({ mode: "existing", path: "~/code/my-app" });

    fireEvent.click(screen.getByRole("button", { name: "Initialize git and make a first commit" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(secondBody).toEqual({ mode: "existing", path: "~/code/my-app", init: true });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(window.location.hash).toBe(`#/p/${CREATED.key}/dashboard`);
  });

  it("shows other errors inline without the Initialize button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "Permission denied" }, 500)),
    );
    renderOpen();

    fireEvent.change(screen.getByLabelText("Folder path"), {
      target: { value: "/root/secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));

    expect(await screen.findByText("Permission denied")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Initialize git and make a first commit" }),
    ).toBeNull();
  });

  it("switches to New project and shows the full path it will create", () => {
    renderOpen();

    fireEvent.click(screen.getByRole("button", { name: "New project" }));

    const parent = screen.getByLabelText("Parent folder") as HTMLInputElement;
    expect(parent.value).toBe(DEFAULT_PARENT);
    fireEvent.change(screen.getByLabelText("Project name"), {
      target: { value: "my-app" },
    });
    expect(screen.getByText(`${DEFAULT_PARENT}/my-app`)).toBeTruthy();

    const submit = screen.getByRole("button", { name: "Add project" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
  });

  it("puts the project in the store before the route names it, and clears the fields", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(CREATED, 200)));
    dispatch({ type: "snapshot", data: { ...sampleSnapshot, projects: [] } });
    let knownAtRoute: boolean | null = null;
    const onHash = () => {
      knownAtRoute = getState().snapshot?.projects.some((project) => project.key === CREATED.key) ?? false;
    };
    window.addEventListener("hashchange", onHash);
    const onClose = vi.fn();
    const view = render(<AddProjectDialog open={false} onClose={onClose} />);
    view.rerender(<AddProjectDialog open onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Folder path"), { target: { value: "~/code/my-app" } });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${CREATED.key}/dashboard`));
    await waitFor(() => expect(knownAtRoute).toBe(true));
    window.removeEventListener("hashchange", onHash);

    // Opened again, the dialog starts empty in both modes.
    view.rerender(<AddProjectDialog open={false} onClose={onClose} />);
    view.rerender(<AddProjectDialog open onClose={onClose} />);
    expect((screen.getByLabelText("Folder path") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect((screen.getByLabelText("Project name") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Parent folder") as HTMLInputElement).value).toBe(DEFAULT_PARENT);
  });

  it("disables submit while the path is empty", () => {
    renderOpen();
    const submit = screen.getByRole("button", { name: "Add project" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });
});
