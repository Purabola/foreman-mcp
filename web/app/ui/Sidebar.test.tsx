import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Project } from "../../shared/types.ts";
import type { Route } from "../router.ts";
import { Sidebar } from "./Sidebar.tsx";
import { ORDER_STORAGE_KEY } from "./sidebarOrder.ts";

// Node's own localStorage global (undefined without --localstorage-file)
// hides jsdom's, so the sidebar's saved order gets a plain in-memory store.
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

function makeProject(key: string, name: string, overrides: Partial<Project> = {}): Project {
  return {
    key,
    root: `/Users/purabola/code/${name}`,
    name,
    branch: "main",
    lastActivityAt: AT,
    registered: false,
    active: false,
    ...overrides,
  };
}

function renderSidebar(projects: Project[], route: Route) {
  return render(
    <Sidebar projects={projects} builders={[]} questions={[]} permissions={[]} route={route} />,
  );
}

describe("Sidebar", () => {
  it("shows a full section with six links for each of two active projects", () => {
    const p1 = makeProject("a1b2c3d4e5f6", "foreman-mcp", { active: true, lastActivityAt: AT });
    const p2 = makeProject("0f9e8d7c6b5a", "blog-engine", {
      active: true,
      lastActivityAt: AT - 60_000,
      branch: "feat/rss-feed",
    });
    renderSidebar([p2, p1], { kind: "pane", project: p1.key, pane: "dashboard" });

    const navs = screen.getAllByRole("navigation");
    expect(navs).toHaveLength(2);
    for (const nav of navs) {
      expect(within(nav).getAllByRole("link")).toHaveLength(6);
    }
    expect(screen.queryByText("Other projects")).toBeNull();

    // The current route's project comes first.
    expect(screen.getAllByRole("navigation")[0].getAttribute("aria-label")).toBe(
      "foreman-mcp panes",
    );
    expect(screen.getByText("feat/rss-feed")).toBeTruthy();
  });

  it("collapses projects that are not active into Other projects", () => {
    const active = makeProject("a1b2c3d4e5f6", "foreman-mcp", { active: true });
    const idle = makeProject("0f9e8d7c6b5a", "blog-engine", {
      registered: true,
      branch: "feat/rss-feed",
    });
    renderSidebar([active, idle], { kind: "pane", project: active.key, pane: "dashboard" });

    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    const heading = screen.getByRole("heading", { name: "Other projects" });
    const otherSection = heading.closest("section");
    expect(otherSection).not.toBeNull();

    const otherLink = within(otherSection as HTMLElement).getByRole("link", {
      name: /blog-engine/,
    });
    expect(otherLink.getAttribute("href")).toBe(`#/p/${idle.key}/dashboard`);
    expect(within(otherSection as HTMLElement).getByText("feat/rss-feed")).toBeTruthy();

    // Registered with no builders: offer Forget.
    expect(
      screen.getByRole("button", { name: "Forget blog-engine" }),
    ).toBeTruthy();
  });

  it("gives the current route's project a full section in its own place, not at the top", () => {
    const busy = makeProject("a1b2c3d4e5f6", "foreman-mcp", { active: true, lastActivityAt: AT + 1 });
    const idle = makeProject("0f9e8d7c6b5a", "blog-engine", { active: false });
    renderSidebar([busy, idle], { kind: "pane", project: idle.key, pane: "opus" });

    const navs = screen.getAllByRole("navigation");
    expect(navs).toHaveLength(2);
    expect(navs.map((nav) => nav.getAttribute("aria-label"))).toEqual([
      "foreman-mcp panes",
      "blog-engine panes",
    ]);
    expect(screen.queryByText("Other projects")).toBeNull();

    const current = within(navs[1]).getByRole("link", { name: "Opus" });
    expect(current.getAttribute("aria-current")).toBe("page");
    const other = within(navs[0]).getByRole("link", { name: "Opus" });
    expect(other.getAttribute("aria-current")).toBeNull();
  });

  it("keeps the order and the section of a project you leave when you switch", () => {
    const a = makeProject("aaaaaaaaaaaa", "alpha", { lastActivityAt: AT + 2 });
    const b = makeProject("bbbbbbbbbbbb", "bravo", { lastActivityAt: AT + 1 });
    const c = makeProject("cccccccccccc", "charlie", { lastActivityAt: AT });
    const projects = [a, b, c];
    const view = renderSidebar(projects, { kind: "pane", project: c.key, pane: "dashboard" });
    view.rerender(
      <Sidebar
        projects={projects}
        builders={[]}
        questions={[]}
        permissions={[]}
        route={{ kind: "pane", project: a.key, pane: "dashboard" }}
      />,
    );

    // charlie was opened first and stays a section below alpha; bravo was
    // never opened and sits in Other projects.
    const navs = screen.getAllByRole("navigation");
    expect(navs.map((nav) => nav.getAttribute("aria-label"))).toEqual(["alpha panes", "charlie panes"]);
    expect(screen.getByRole("link", { name: /bravo/ })).toBeTruthy();
  });

  it("follows the saved order, with unseen projects at the end", () => {
    const a = makeProject("aaaaaaaaaaaa", "alpha", { active: true, lastActivityAt: AT + 2 });
    const b = makeProject("bbbbbbbbbbbb", "bravo", { active: true, lastActivityAt: AT + 1 });
    const c = makeProject("cccccccccccc", "charlie", { active: true, lastActivityAt: AT + 3 });
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify([b.key, a.key]));
    renderSidebar([a, b, c], { kind: "pane", project: a.key, pane: "dashboard" });

    const navs = screen.getAllByRole("navigation");
    expect(navs.map((nav) => nav.getAttribute("aria-label"))).toEqual([
      "bravo panes",
      "alpha panes",
      "charlie panes",
    ]);
  });

  it("moves a project with Option+Up and saves the order", () => {
    const a = makeProject("aaaaaaaaaaaa", "alpha", { active: true, lastActivityAt: AT + 2 });
    const b = makeProject("bbbbbbbbbbbb", "bravo", { active: true, lastActivityAt: AT + 1 });
    renderSidebar([a, b], { kind: "pane", project: a.key, pane: "dashboard" });

    fireEvent.keyDown(screen.getByRole("link", { name: "bravo" }), { key: "ArrowUp", altKey: true });

    const navs = screen.getAllByRole("navigation");
    expect(navs.map((nav) => nav.getAttribute("aria-label"))).toEqual(["bravo panes", "alpha panes"]);
    expect(JSON.parse(localStorage.getItem(ORDER_STORAGE_KEY) ?? "[]")).toEqual([b.key, a.key]);
    expect(document.activeElement?.textContent).toBe("bravo");
  });

  it("counts open questions and permissions in the section badge", () => {
    const project = makeProject("a1b2c3d4e5f6", "foreman-mcp", { active: true });
    render(
      <Sidebar
        projects={[project]}
        builders={[]}
        questions={[
          {
            id: "q1",
            task: "tm1",
            project: project.key,
            text: "Keep UTF-8 slugs?",
            options: [],
            askedAt: AT,
          },
        ]}
        permissions={[
          {
            id: "perm1",
            project: project.key,
            tool: "Bash",
            input: { command: "npm test" },
            askedAt: AT,
          },
        ]}
        route={{ kind: "pane", project: project.key, pane: "dashboard" }}
      />,
    );

    expect(screen.getByLabelText("2 need you").textContent).toBe("2");
  });
});
