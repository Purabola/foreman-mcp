// Hash routes. Two shapes plus a dev gallery:
//   #/p/<projectKey>/<pane>            pane: dashboard|opus|builders|talk|diffs|usage
//   #/p/<projectKey>/builders/<taskId> builder detail
//   #/gallery                          every primitive with sample props (dev only)
import { useEffect, useState } from "react";

export const PANES = ["dashboard", "opus", "builders", "talk", "diffs", "usage"] as const;
export type Pane = (typeof PANES)[number];

export type Route =
  | { kind: "pane"; project: string | null; pane: Pane }
  | { kind: "builder"; project: string; taskId: string }
  | { kind: "gallery" };

export const DEFAULT_ROUTE: Route = { kind: "pane", project: null, pane: "dashboard" };

export function isPane(value: string): value is Pane {
  return (PANES as readonly string[]).includes(value);
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parse a location.hash (with or without the leading #). Never throws. */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  // A pane link can carry a query in the hash, e.g.
  // #/p/<key>/diffs?task=<id>. The whole fragment is the hash, so drop any
  // query before splitting. A pane reads the query from window.location.hash.
  const parts = raw
    .split("/")
    .map((part) => part.split("?")[0])
    .filter((part) => part.length > 0);

  if (parts.length === 1 && parts[0] === "gallery") return { kind: "gallery" };

  if (parts.length >= 3 && parts[0] === "p") {
    const project = decode(parts[1]);
    const panePart = decode(parts[2]);
    if (project.length === 0) return DEFAULT_ROUTE;
    if (panePart === "builders" && parts.length >= 4 && parts[3].length > 0) {
      return { kind: "builder", project, taskId: decode(parts[3]) };
    }
    if (isPane(panePart)) return { kind: "pane", project, pane: panePart };
  }

  return DEFAULT_ROUTE;
}

export function buildHash(route: Route): string {
  switch (route.kind) {
    case "gallery":
      return "#/gallery";
    case "builder":
      return `#/p/${encodeURIComponent(route.project)}/builders/${encodeURIComponent(route.taskId)}`;
    case "pane":
      if (route.project === null) return "#/";
      return `#/p/${encodeURIComponent(route.project)}/${route.pane}`;
  }
}

/** The current route, re-read on hashchange. */
export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onHashChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  return route;
}
