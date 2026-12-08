import { useState } from "react";
import type { Project } from "../../../shared/types.ts";
import { buildHash, useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { BuilderCard } from "../../ui/BuilderCard.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { IconSearch } from "../../ui/icons.tsx";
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
    <Panel title="Builders" count={visible.length}>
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
        <div className="builders-grid">
          {visible.map((builder) => (
            <BuilderCard
              key={builder.id}
              builder={builder}
              onOpen={() => {
                window.location.hash = buildHash({
                  kind: "builder",
                  project: key,
                  taskId: builder.id,
                });
              }}
            />
          ))}
        </div>
      )}
    </Panel>
  );
}
