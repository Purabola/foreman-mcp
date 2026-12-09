import { useLayoutEffect, useRef, useState } from "react";
import type { Builder, Project } from "../../../shared/types.ts";
import { buildHash, useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { BuilderCard } from "../../ui/BuilderCard.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { IconSearch } from "../../ui/icons.tsx";
import { GRID_GAP, MIN_GRID_PX, cellHeight, gridShape } from "./grid.ts";
import { FILTERS, countFilter, filterBuilders, sortBuilders } from "./lib.ts";
import type { BuilderFilter } from "./lib.ts";

/** The project with the most recent activity, for when the URL names none. */
function newestProject(projects: Project[]): Project | undefined {
  let newest: Project | undefined;
  for (const project of projects) {
    if (
      newest === undefined ||
      (project.lastActivityAt ?? 0) > (newest.lastActivityAt ?? 0)
    ) {
      newest = project;
    }
  }
  return newest;
}

function openBuilder(project: Project["key"], taskId: string): void {
  window.location.hash = buildHash({ kind: "builder", project, taskId });
}

export interface BuildersGridProps {
  builders: Builder[];
  onOpen(builder: Builder): void;
}

/**
 * The builder cards in a grid sized by their count. The card height is the
 * cell height for every card, so no card can grow with its content: the
 * activity list scrolls inside the card. Past 8 builders the cells keep the
 * 8-cell size and this box scrolls vertically.
 */
export function BuildersGrid({ builders, onOpen }: BuildersGridProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node === null) return;
    const measure = () => {
      setBox({ width: node.clientWidth, height: node.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [builders.length]);

  const shape = gridShape(builders.length, box?.width ?? 0);
  const measured = box !== null && box.height >= MIN_GRID_PX;
  const cell = measured ? Math.round(cellHeight(box.height, shape, GRID_GAP)) : null;

  return (
    <div className="builders-scroll" ref={scrollRef}>
      <div
        className={cell === null ? "builders-grid" : "builders-grid is-fixed"}
        style={{
          gridTemplateColumns: `repeat(${shape.columns}, minmax(0, 1fr))`,
          gridAutoRows: cell === null ? undefined : `${cell}px`,
        }}
        data-columns={shape.columns}
        data-rows={shape.rows}
      >
        {builders.map((builder) => (
          <BuilderCard
            key={builder.id}
            builder={builder}
            height={cell ?? undefined}
            onOpen={() => onOpen(builder)}
          />
        ))}
      </div>
    </div>
  );
}

/** #/p/<key>/builders: filter chips, a search box and the builder grid. */
export function BuildersList() {
  const snapshot = useStore((state) => state.snapshot);
  const route = useRoute();
  const [filter, setFilter] = useState<BuilderFilter>("all");
  const [query, setQuery] = useState("");

  if (snapshot === null) {
    return (
      <Panel title="Builders">
        <EmptyState
          title="Connecting"
          body="Waiting for the first snapshot from the foreman server."
        />
      </Panel>
    );
  }

  const routedKey = route.kind === "pane" || route.kind === "builder" ? route.project : null;
  const activeProject =
    (routedKey === null
      ? undefined
      : snapshot.projects.find((project) => project.key === routedKey)) ??
    newestProject(snapshot.projects);

  if (activeProject === undefined) {
    return (
      <Panel title="Builders">
        <EmptyState
          title="No projects yet"
          body="Start the foreman server and open a project to see its builders here."
        />
      </Panel>
    );
  }

  const key = activeProject.key;
  const builders = snapshot.builders.filter((builder) => builder.project === key);
  const visible = sortBuilders(filterBuilders(builders, filter, query));

  return (
    <Panel className="builders-panel" title="Builders" count={visible.length}>
      <div className="builders-toolbar">
        <div className="builders-chips" role="group" aria-label="Filter builders">
          {FILTERS.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className="filter-chip"
              aria-pressed={filter === chip.key}
              onClick={() => setFilter(chip.key)}
            >
              {chip.label}
              <span className="filter-chip-count">{countFilter(builders, chip.key)}</span>
            </button>
          ))}
        </div>

        <div className="builders-search">
          <IconSearch size={14} className="builders-search-icon" />
          <input
            className="field-input builders-search-input"
            type="search"
            value={query}
            aria-label="Search builders"
            placeholder="Search title or id"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {visible.length === 0 ? (
        builders.length === 0 ? (
          <EmptyState title="No builders yet" body="Opus starts one when it takes on a task." />
        ) : (
          <EmptyState
            title="No builders match"
            body="Clear the search or choose another filter."
          />
        )
      ) : (
        <BuildersGrid
          builders={visible}
          onOpen={(builder) => openBuilder(key, builder.id)}
        />
      )}
    </Panel>
  );
}
