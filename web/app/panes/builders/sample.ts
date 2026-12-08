// ?sample mode only. The real spec lives in ~/.foreman/tasks/<id>/spec.md and
// is fetched from the server; the sample snapshot has no files behind it, so
// these short, clearly sample-only specs give the detail page real text.
// They are keyed by the sample builder ids in web/app/dev/sample.ts.
export function sampleSpecFor(taskId: string): string {
  switch (taskId) {
    case "tm1":
      return [
        "You are building the app foundation for the foreman dashboard.",
        "",
        "## This task",
        "Vite + React 19 + TypeScript app shell.",
        "Tokens in web/app/tokens.css: every colour, radius, font and size.",
        "Primitives in web/app/ui: Panel, Tag, Meter, Stat, ActionRow, Button,",
        "EmptyState and the icon set.",
        "The client store in web/app/store.ts: applyEvent for every ServerEvent,",
        "useStore on useSyncExternalStore, SSE connect with backoff.",
        "",
        "## Tests",
        "cd web && npx tsc --noEmit && npx vitest run",
        "",
        "## Notes",
        "No state library. No innerHTML. Colours only from tokens.css.",
        "Dark only. Respect prefers-reduced-motion.",
      ].join("\n");
    case "tm2":
      return [
        "You are building part of the foreman web dashboard (React app in web/app).",
        "Before writing code read docs/web-conventions.md, web/shared/types.ts,",
        "and look at what exists: web/app/ui/* primitives, web/app/store.ts,",
        "web/app/api.ts, web/app/router.ts and the #/gallery route.",
        "",
        "--- THIS TASK ---",
        "Dashboard pane, one scroll column:",
        "1. Opus strip: phase, activity, tokens, speed, message link.",
        "2. Needs you: open questions and permission requests as cards.",
        "3. Plan bar: segmented progress from plan.steps, step chips with notes.",
        "4. Builders: grid of BuilderCard, asking and running first, then a link",
        "   to the full builders pane with merged and discarded counts.",
        "",
        "Panes must work in sample mode (?sample) and with the live server.",
        "Before calling done: run tsc + vitest, take screenshots at 1440x900 and",
        "1024x768, look at them yourself, and list the paths in artifacts.",
        "",
        "Tests: PlanBar counts done steps and leaves dropped steps out;",
        "BuilderCard shows the question line instead of actions while asking.",
      ].join("\n");
    case "tm4":
      return [
        "You are building the foreman web server skeleton.",
        "",
        "## This task",
        "Node 26 HTTP server, TypeScript run directly. No framework, no Express.",
        "REST for snapshot, actions and task controls; one SSE stream of typed",
        "events; the built app from web/dist. Bound to 127.0.0.1 only, with Host,",
        "Origin and Content-Type checks on every request.",
        "The store reads ~/.foreman through src/core.js and never copies its",
        "logic. Parses are cached by size and mtime; only changed state is sent.",
        "",
        "## Tests",
        "node --test web/server",
      ].join("\n");
    case "tm5":
      return [
        "Fix the RSS feed parser so a malformed feed cannot crash the blog.",
        "",
        "## This task",
        "An empty <item> throws when items[0] is read before the length check.",
        "Return an empty list for a feed with zero entries, and log a warning.",
        "Keep the existing element and attribute handling.",
        "",
        "## Acceptance",
        "npm test passes, including the new empty-feed case.",
      ].join("\n");
    default:
      return "";
  }
}
