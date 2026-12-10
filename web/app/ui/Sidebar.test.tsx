import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Builder, Project } from "../../shared/types.ts";
import type { Route } from "../router.ts";
import { sampleBuilders } from "../dev/sample.ts";
import { Sidebar } from "./Sidebar.tsx";
import type { SidebarProps } from "./Sidebar.tsx";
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

function makeBuilder(id: string, project: string, overrides: Partial<Builder> = {}): Builder {
  const base = sampleBuilders[0];
  return {
    ...base,
    id,
    project,
    title: `Task ${id}`,
    state: "running",
    stalled: false,
    costUsd: 0,
    openQuestion: undefined,
    ...overrides,
  };
}

const BATTERY = makeProject("aaaaaaaaaaaa", "Battery Monitor", { lastActivityAt: AT + 4 });
const SAIL = makeProject("bbbbbbbbbbbb", "Sail", { lastActivityAt: AT + 3 });
const FOREMAN = makeProject("cccccccccccc", "foreman-mcp", { lastActivityAt: AT + 2, branch: "feat/bench-ballast" });
const SAMPLE = makeProject("dddddddddddd", "foreman-sample", { lastActivityAt: AT + 1 });
const BLOG = makeProject("eeeeeeeeeeee", "blog-engine", { lastActivityAt: AT });
const ALL = [BATTERY, SAIL, FOREMAN, SAMPLE, BLOG];

const BUILDERS: Builder[] = [
  makeBuilder("t1", BATTERY.key, { costUsd: 0.2 }),
  makeBuilder("t2", BATTERY.key, { costUsd: 0.06 }),
  makeBuilder("t3", BATTERY.key, { state: "done", costUsd: 0.05 }),
  makeBuilder("t4", FOREMAN.key),
];

function route(project: string, pane: "dashboard" | "builders" = "dashboard"): Route {
  return { kind: "pane", project, pane };
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  const props: SidebarProps = {
    projects: ALL,
    builders: BUILDERS,
    questions: [],
    permissions: [],
    route: route(BATTERY.key),
    onScreen: [BATTERY.key],
    onSwitch: vi.fn(),
    onToggle: vi.fn(),
    onRemove: vi.fn(),
    ...overrides,
  };
  render(<Sidebar {...props} />);
  return props;
}

function pickerButton(): HTMLElement {
  return screen.getByRole("button", { name: /^Project:/ });
}

function openPicker(): HTMLElement {
  fireEvent.click(pickerButton());
  return screen.getByRole("listbox", { name: "Projects" });
}

function optionNames(listbox: HTMLElement): string[] {
  return within(listbox)
    .getAllByRole("option")
    .map((option) => option.querySelector(".picker-item-name")?.textContent ?? "");
}

function option(listbox: HTMLElement, name: string): HTMLElement {
  const found = within(listbox)
    .getAllByRole("option")
    .find((item) => item.querySelector(".picker-item-name")?.textContent === name);
  if (found === undefined) throw new Error(`no option ${name}`);
  return found;
}

describe("Sidebar panes", () => {
  it("shows one set of five pane links for the focused project, with no Opus link", () => {
    renderSidebar({ route: route(BATTERY.key, "builders") });

    const nav = screen.getByRole("navigation", { name: "Panes" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.querySelector(".nav-label")?.textContent)).toEqual([
      "Dashboard",
      "Builders",
      "Talk",
      "Diffs",
      "Usage",
    ]);
    expect(within(nav).queryByRole("link", { name: /Opus/ })).toBeNull();
    expect(links[1].getAttribute("href")).toBe(`#/p/${BATTERY.key}/builders`);
    expect(links[1].getAttribute("aria-current")).toBe("page");
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    expect(screen.queryByText("Other projects")).toBeNull();
  });

  it("points the pane links at the focused project when the focus moves", () => {
    const view = render(
      <Sidebar projects={ALL} builders={BUILDERS} questions={[]} permissions={[]} route={route(BATTERY.key)} />,
    );
    view.rerender(
      <Sidebar projects={ALL} builders={BUILDERS} questions={[]} permissions={[]} route={route(SAIL.key)} />,
    );
    const nav = screen.getByRole("navigation", { name: "Panes" });
    expect(within(nav).getByRole("link", { name: "Diffs" }).getAttribute("href")).toBe(`#/p/${SAIL.key}/diffs`);
    expect(pickerButton().textContent).toContain("Sail");
  });

  it("counts open questions and permissions in the Dashboard badge", () => {
    renderSidebar({
      questions: [
        { id: "q1", task: "t1", project: BATTERY.key, text: "Keep UTF-8 slugs?", options: [], askedAt: AT },
      ],
      permissions: [{ id: "perm1", project: BATTERY.key, tool: "Bash", input: { command: "npm test" }, askedAt: AT }],
    });
    expect(screen.getByLabelText("2 need you").textContent).toBe("2");
  });

  it("shows an asking builder on the Builders link in words", () => {
    renderSidebar({
      route: route(FOREMAN.key),
      onScreen: [FOREMAN.key],
      builders: [
        makeBuilder("t4", FOREMAN.key),
        makeBuilder("t5", FOREMAN.key, {
          openQuestion: { id: "q", task: "t5", project: FOREMAN.key, text: "Fold bench runs?", options: [], askedAt: AT },
        }),
      ],
    });
    const builders = screen.getByRole("link", { name: /Builders/ });
    expect(builders.textContent).toContain("1 asking");
  });
});

describe("Project picker", () => {
  it("shows the picked project with its branch and a live line", () => {
    renderSidebar();
    const button = pickerButton();
    expect(button.getAttribute("aria-haspopup")).toBe("listbox");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.querySelector(".picker-name")?.textContent).toBe("Battery Monitor");
    expect(button.querySelector(".picker-branch")?.textContent).toBe("main");
    expect(button.querySelector(".picker-live")?.textContent).toBe("2 building · 1 to review · $0.31");
  });

  it("says idle when nothing runs", () => {
    renderSidebar({ route: route(SAIL.key), onScreen: [SAIL.key] });
    expect(pickerButton().querySelector(".picker-live")?.textContent).toBe("idle");
  });

  it("opens a listbox with every project, the current one selected, and focus in the search", () => {
    renderSidebar({ onScreen: [BATTERY.key, SAIL.key] });
    const listbox = openPicker();

    expect(pickerButton().getAttribute("aria-expanded")).toBe("true");
    expect(pickerButton().getAttribute("aria-controls")).toBe(listbox.id);
    expect(optionNames(listbox)).toEqual(["Battery Monitor", "Sail", "foreman-mcp", "foreman-sample", "blog-engine"]);

    const search = screen.getByRole("combobox", { name: "Find a project" });
    expect(document.activeElement).toBe(search);
    expect(search.getAttribute("aria-activedescendant")).toBe(option(listbox, "Battery Monitor").id);

    expect(option(listbox, "Battery Monitor").getAttribute("aria-selected")).toBe("true");
    expect(option(listbox, "Sail").getAttribute("aria-selected")).toBe("false");
    expect(option(listbox, "Battery Monitor").getAttribute("aria-checked")).toBe("true");
    expect(option(listbox, "Sail").getAttribute("aria-checked")).toBe("true");
    expect(option(listbox, "foreman-mcp").getAttribute("aria-checked")).toBe("false");

    expect(option(listbox, "Battery Monitor").textContent).toContain("2 building");
    expect(option(listbox, "foreman-mcp").textContent).toContain("1 building");
    expect(option(listbox, "Sail").textContent).toContain("idle");
  });

  it("closes on Escape and gives focus back to the button", () => {
    renderSidebar();
    openPicker();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(pickerButton().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(pickerButton());
  });

  it("closes on a second click and on a click outside", () => {
    renderSidebar();
    openPicker();
    fireEvent.click(pickerButton());
    expect(screen.queryByRole("listbox")).toBeNull();

    openPicker();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("filters the list as you type", () => {
    renderSidebar();
    const listbox = openPicker();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "FOREMAN" } });
    expect(optionNames(listbox)).toEqual(["foreman-mcp", "foreman-sample"]);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "zzz" } });
    expect(within(listbox).queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText(/No project matches/)).toBeTruthy();
  });

  it("moves with the arrow keys and switches with Enter", () => {
    const props = renderSidebar();
    const listbox = openPicker();
    const search = screen.getByRole("combobox");

    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(option(listbox, "foreman-mcp").id);
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(search.getAttribute("aria-activedescendant")).toBe(option(listbox, "Sail").id);

    fireEvent.keyDown(search, { key: "Enter" });
    expect(props.onSwitch).toHaveBeenCalledWith(SAIL.key);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("switches to the first match after a search", () => {
    const props = renderSidebar();
    openPicker();
    const search = screen.getByRole("combobox");
    fireEvent.change(search, { target: { value: "blog" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(props.onSwitch).toHaveBeenCalledWith(BLOG.key);
  });

  it("switches when a name is clicked", () => {
    const props = renderSidebar();
    const listbox = openPicker();
    fireEvent.click(within(option(listbox, "foreman-sample")).getByText("foreman-sample"));
    expect(props.onSwitch).toHaveBeenCalledWith(SAMPLE.key);
    expect(props.onToggle).not.toHaveBeenCalled();
  });

  it("types to search from the list and uses Space to tick, Home and End to move", () => {
    const props = renderSidebar();
    const listbox = openPicker();

    fireEvent.keyDown(listbox, { key: "End" });
    expect(listbox.getAttribute("aria-activedescendant")).toBe(option(listbox, "blog-engine").id);
    fireEvent.keyDown(listbox, { key: " " });
    expect(props.onToggle).toHaveBeenCalledWith(BLOG.key);
    fireEvent.keyDown(listbox, { key: "Home" });
    expect(listbox.getAttribute("aria-activedescendant")).toBe(option(listbox, "Battery Monitor").id);

    fireEvent.keyDown(listbox, { key: "s" });
    const search = screen.getByRole("combobox") as HTMLInputElement;
    expect(search.value).toBe("s");
    expect(document.activeElement).toBe(search);
  });

  it("ticks a project when its box is clicked, without switching", () => {
    const props = renderSidebar();
    const listbox = openPicker();
    const box = option(listbox, "Sail").querySelector("[data-box]") as HTMLElement;
    fireEvent.click(box);
    expect(props.onToggle).toHaveBeenCalledWith(SAIL.key);
    expect(props.onSwitch).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("will not untick the only project on screen", () => {
    const props = renderSidebar();
    const listbox = openPicker();
    fireEvent.click(option(listbox, "Battery Monitor").querySelector("[data-box]") as HTMLElement);
    expect(props.onToggle).not.toHaveBeenCalled();
  });

  it("stops at four on screen and says why", () => {
    const props = renderSidebar({ onScreen: [BATTERY.key, SAIL.key, FOREMAN.key, SAMPLE.key] });
    const listbox = openPicker();
    const fifth = option(listbox, "blog-engine");

    fireEvent.click(fifth.querySelector("[data-box]") as HTMLElement);
    expect(props.onToggle).not.toHaveBeenCalled();
    const hint = screen.getByText(/4 on screen/);
    expect(fifth.getAttribute("aria-describedby")).toBe(hint.id);

    // Unticking one of the four still works.
    fireEvent.click(option(listbox, "Sail").querySelector("[data-box]") as HTMLElement);
    expect(props.onToggle).toHaveBeenCalledWith(SAIL.key);
  });

  it("follows the saved sidebar order", () => {
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify([BLOG.key, SAIL.key]));
    renderSidebar();
    const listbox = openPicker();
    expect(optionNames(listbox)).toEqual(["blog-engine", "Sail", "Battery Monitor", "foreman-mcp", "foreman-sample"]);
  });
});

describe("On screen list", () => {
  it("is hidden with one project on screen", () => {
    renderSidebar();
    expect(screen.queryByRole("heading", { name: "On screen" })).toBeNull();
  });

  it("lists the projects on screen, marks the focused one, and removes or focuses on click", () => {
    const props = renderSidebar({ route: route(FOREMAN.key), onScreen: [BATTERY.key, FOREMAN.key, SAIL.key] });
    const section = screen.getByRole("heading", { name: "On screen" }).closest("section") as HTMLElement;

    const names = within(section)
      .getAllByRole("button")
      .filter((button) => button.classList.contains("onscreen-name"));
    expect(names.map((button) => button.textContent)).toEqual(["Battery Monitor", "foreman-mcp", "Sail"]);
    expect(names[1].getAttribute("aria-current")).toBe("true");
    expect(names[0].getAttribute("aria-current")).toBeNull();

    fireEvent.click(names[2]);
    expect(props.onSwitch).toHaveBeenCalledWith(SAIL.key);

    fireEvent.click(within(section).getByRole("button", { name: "Remove Battery Monitor from the screen" }));
    expect(props.onRemove).toHaveBeenCalledWith(BATTERY.key);
  });
});

describe("Saved sidebar order", () => {
  it("is not written before the first snapshot", () => {
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify([BLOG.key, SAIL.key]));
    renderSidebar({ projects: [], loaded: false, route: { kind: "pane", project: null, pane: "dashboard" } });
    expect(JSON.parse(localStorage.getItem(ORDER_STORAGE_KEY) ?? "null")).toEqual([BLOG.key, SAIL.key]);
  });

  it("keeps keys of projects it does not know, and shows only known ones", () => {
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(["gone00000000", SAIL.key]));
    renderSidebar({ projects: [BATTERY, SAIL], loaded: true });
    expect(JSON.parse(localStorage.getItem(ORDER_STORAGE_KEY) ?? "null")).toEqual([
      "gone00000000",
      SAIL.key,
      BATTERY.key,
    ]);
    expect(optionNames(openPicker())).toEqual(["Sail", "Battery Monitor"]);
  });
});

describe("Projects with one name", () => {
  const WORK = makeProject("ffffffffffff", "app", { root: "/Users/purabola/work/app", lastActivityAt: AT + 10 });
  const HOME = makeProject("gggggggggggg", "app", { root: "/Users/purabola/home/app", lastActivityAt: AT + 9 });

  it("show the parent folder as text, and search matches it", () => {
    renderSidebar({ projects: [WORK, HOME, SAIL], route: route(WORK.key), onScreen: [WORK.key] });
    expect(pickerButton().textContent).toContain("in work");
    const listbox = openPicker();
    expect(optionNames(listbox)).toEqual(["app in work", "app in home", "Sail"]);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "home" } });
    expect(optionNames(listbox)).toEqual(["app in home"]);
  });

  it("leave a unique name alone", () => {
    renderSidebar({ projects: [WORK, SAIL], route: route(WORK.key), onScreen: [WORK.key] });
    expect(optionNames(openPicker())).toEqual(["app", "Sail"]);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "work" } });
    expect(screen.getByText(/No project matches/)).toBeTruthy();
  });
});
