// The Dashboard's Talk snapshot: the newest few conversation entries of the
// project, newest first, read-only. Same data as the Talk pane (a fetched page
// of actions plus the live store actions, conversation kinds only) and the
// same message rendering, in its compact form. The header opens the Talk pane.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Action, ProjectKey } from "../../../shared/types.ts";
import { getActions } from "../../api.ts";
import { buildHash } from "../../router.ts";
import { useStore } from "../../store.ts";
import { Panel } from "../../ui/Panel.tsx";
import { TalkMessage } from "../talk/index.tsx";
import { DEFAULT_GROUPS, filterActions, mergeActions } from "../talk/talk-data.ts";

/** How many entries the snapshot shows. */
export const TALK_SNAPSHOT_SIZE = 8;
/** One page of actions: enough to find the newest conversation entries among tool rows. */
const FETCH_LIMIT = 200;

/** The newest `size` entries of the Talk pane's default view, newest first. */
export function latestTalk(actions: readonly Action[], size: number = TALK_SNAPSHOT_SIZE): Action[] {
  return filterActions(actions, { actor: null, groups: [...DEFAULT_GROUPS] })
    .slice(-size)
    .reverse();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TalkSnapshotProps {
  project: ProjectKey;
}

export function TalkSnapshot({ project }: TalkSnapshotProps) {
  const live = useStore((state) => state.actions[project]);
  const reconnects = useStore((state) => state.reconnects);
  const sample = useMemo(() => new URLSearchParams(window.location.search).has("sample"), []);

  const [history, setHistory] = useState<Action[]>([]);
  const [loading, setLoading] = useState(!sample);
  const [error, setError] = useState<string | null>(null);

  // The newest page, on mount and again after the event stream reopens.
  const firstLoad = useRef(true);
  useEffect(() => {
    if (sample) return;
    let cancelled = false;
    if (firstLoad.current) setLoading(true);
    getActions({ project, limit: FETCH_LIMIT })
      .then((page) => {
        if (cancelled) return;
        setHistory((previous) => mergeActions(previous, page));
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (cancelled) return;
        firstLoad.current = false;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project, reconnects, sample]);

  const entries = useMemo(
    () =>
      latestTalk(
        mergeActions(
          history.filter((item) => item.project === project),
          live ?? [],
        ),
      ),
    [history, live, project],
  );

  let body;
  if (entries.length > 0) {
    body = entries.map((action) => <TalkMessage key={action.id} action={action} compact />);
  } else if (error !== null) {
    body = <p className="dash-snap-error">{`Could not load talk: ${error}`}</p>;
  } else if (loading) {
    body = <p className="dash-snap-empty">Loading…</p>;
  } else {
    body = <p className="dash-snap-empty">No talk yet.</p>;
  }

  return (
    <Panel
      title="Talk"
      className="dash-snap dash-talk"
      region
      titleHref={buildHash({ kind: "pane", project, pane: "talk" })}
      titleLinkHint="Open the Talk pane"
      right={entries.length > 0 ? <span className="dash-snap-meta">latest {entries.length}</span> : undefined}
    >
      {/* Focusable so the keyboard can scroll it: the entries hold no controls. */}
      <div className="dash-snap-scroll" tabIndex={0} role="group" aria-label="Latest talk entries">
        {body}
      </div>
    </Panel>
  );
}
