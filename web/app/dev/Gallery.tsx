// Dev-only primitive gallery, reachable at #/gallery under `vite dev`.
// Every primitive gets sample props; ActionRow is shown for every ActionKind
// in every ActionStatus so the tag tones and status dots can be checked by eye.
import type { ComponentType } from "react";
import type { Action, ActionKind, ActionStatus } from "../../shared/types.ts";
import { Panel } from "../ui/Panel.tsx";
import { Tag } from "../ui/Tag.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { Meter } from "../ui/Meter.tsx";
import { Stat } from "../ui/Stat.tsx";
import { Button } from "../ui/Button.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ActionRow } from "../ui/ActionRow.tsx";
import type { IconProps } from "../ui/icons.tsx";
import {
  IconAlert,
  IconBuilders,
  IconCheck,
  IconChevron,
  IconDashboard,
  IconDiff,
  IconFile,
  IconGlobe,
  IconMerge,
  IconOpus,
  IconQuestion,
  IconSearch,
  IconSend,
  IconStop,
  IconTalk,
  IconTerminal,
  IconUsage,
  IconX,
} from "../ui/icons.tsx";

const PROJECT = "a1b2c3d4e5f6";
const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

const KINDS: ActionKind[] = [
  "command",
  "read",
  "edit",
  "write",
  "search",
  "web",
  "tool",
  "spec",
  "question",
  "answer",
  "reply",
  "note",
  "progress",
  "done",
  "review",
  "merge",
  "discard",
  "stop",
  "message",
  "text",
  "thinking",
  "permission",
  "error",
];

const STATUSES: ActionStatus[] = ["running", "ok", "error", "waiting"];

const TITLES: Record<ActionKind, string> = {
  command: "npm test -- --coverage",
  read: "web/app/store.ts",
  edit: "web/app/ui/ActionRow.tsx",
  write: "web/app/tokens.css",
  search: "applyEvent",
  web: "https://vite.dev/config/",
  tool: "foreman_report_progress",
  spec: "Build the dashboard pane",
  question: "Keep non-ASCII characters in slugs?",
  answer: "Strip to ASCII; normalise server-side",
  reply: "Rerun the parser tests",
  note: "Keep the plan bar segmented",
  progress: "Primitives done, tests next",
  done: "App foundation merged",
  review: "tm2 diff: dashboard pane",
  merge: "Merge tm2 into main",
  discard: "Discard tm5",
  stop: "Stop tm5",
  message: "Why is the stream reconnecting?",
  text: "Snapshot includes plans and builders.",
  thinking: "The plan bar needs seven segments.",
  permission: "Bash: npm run build",
  error: "npm test failed",
};

const ACTORS: Action["actor"][] = ["you", "opus", "builder:tm1", "foreman"];

function sampleRow(kind: ActionKind, status: ActionStatus, index: number): Action {
  return {
    id: `gallery-${kind}-${status}`,
    at: AT + index * 1000,
    project: PROJECT,
    actor: ACTORS[index % ACTORS.length],
    task: "tm1",
    kind,
    title: TITLES[kind],
    ...(index % 3 === 0
      ? {}
      : { output: "14 passed\n1 failed: parser handles empty file\nDuration 2.31s" }),
    status,
    ...(status === "running" ? {} : { durationMs: 2100 }),
  };
}

const ICONS: Array<{ name: string; Icon: ComponentType<IconProps> }> = [
  { name: "dashboard", Icon: IconDashboard },
  { name: "opus", Icon: IconOpus },
  { name: "builders", Icon: IconBuilders },
  { name: "talk", Icon: IconTalk },
  { name: "diff", Icon: IconDiff },
  { name: "usage", Icon: IconUsage },
  { name: "stop", Icon: IconStop },
  { name: "send", Icon: IconSend },
  { name: "check", Icon: IconCheck },
  { name: "x", Icon: IconX },
  { name: "chevron", Icon: IconChevron },
  { name: "alert", Icon: IconAlert },
  { name: "question", Icon: IconQuestion },
  { name: "terminal", Icon: IconTerminal },
  { name: "file", Icon: IconFile },
  { name: "search", Icon: IconSearch },
  { name: "globe", Icon: IconGlobe },
  { name: "merge", Icon: IconMerge },
];

export function Gallery() {
  let rowIndex = 0;

  return (
    <div className="gallery">
      <Panel
        title="Gallery"
        count={KINDS.length}
        right={<Tag tone="accent">dev only</Tag>}
        className="gallery-panel"
      >
        <p className="gallery-note">
          Every primitive with sample props, not real foreman data. ActionRow runs every
          ActionKind through every ActionStatus.
        </p>
        <div className="gallery-row">
          <Tag tone="neutral">neutral</Tag>
          <Tag tone="accent">accent</Tag>
          <Tag tone="ok">ok</Tag>
          <Tag tone="warn">warn</Tag>
          <Tag tone="err">err</Tag>
          <Tag tone="info">info</Tag>
        </div>
        <div className="gallery-row">
          <StatusDot status="running" />
          <span className="gallery-label">running (pulses)</span>
          <StatusDot status="ok" />
          <span className="gallery-label">ok</span>
          <StatusDot status="error" />
          <span className="gallery-label">error</span>
          <StatusDot status="waiting" />
          <span className="gallery-label">waiting</span>
        </div>
      </Panel>

      <Panel title="Stats, meters, buttons" className="gallery-panel">
        <div className="gallery-stats">
          <Stat label="output tokens" value="268.4k" sub="today" />
          <Stat label="cost" value="$12.84" sub="builders today" />
          <Stat label="speed" value="46.2" unit="tok/s" sub="avg today" />
          <Stat label="context" value="96.4k" sub="last model call" />
        </div>
        <div className="gallery-meters">
          <Meter value={0.42} label="accent" />
          <Meter value={0.73} tone="ok" label="ok" />
          <Meter value={0.18} tone="warn" label="warn" />
          <Meter value={0.05} tone="err" label="err" />
          <Meter value={3 / 7} segments={7} label="plan 3 of 7" />
        </div>
        <div className="gallery-row">
          <Button variant="primary">Message Opus</Button>
          <Button variant="ghost">Show more</Button>
          <Button variant="danger">Stop</Button>
          <Button variant="primary" size="sm">
            sm primary
          </Button>
          <Button variant="ghost" size="sm">
            sm ghost
          </Button>
          <Button variant="ghost" disabled>
            disabled
          </Button>
        </div>
      </Panel>

      <Panel title="Icons" count={ICONS.length} className="gallery-panel">
        <div className="gallery-icons">
          {ICONS.map(({ name, Icon }) => (
            <span key={name} className="gallery-icon">
              <Icon size={16} />
              <span className="gallery-label">{name}</span>
            </span>
          ))}
        </div>
      </Panel>

      <Panel title="EmptyState" className="gallery-panel">
        <EmptyState title="Built in a later phase" body="This pane arrives in the next phase." />
      </Panel>

      <Panel title="ActionRow: every kind, every status" count={KINDS.length * STATUSES.length} className="gallery-panel">
        <div className="gallery-actions">
          {KINDS.map((kind) => (
            <div key={kind} className="gallery-kind">
              <div className="gallery-kind-head">
                <Tag tone="neutral">{kind}</Tag>
              </div>
              {STATUSES.map((status) => (
                <ActionRow
                  key={status}
                  action={sampleRow(kind, status, rowIndex++)}
                  maxLines={2}
                  showActor
                />
              ))}
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
