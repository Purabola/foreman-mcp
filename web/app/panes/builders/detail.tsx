import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  Action,
  Builder,
  BuilderLive,
  Question,
  TaskDetail,
  TaskState,
} from "../../../shared/types.ts";
import {
  answerTask,
  discardTask,
  getTask,
  mergeTask,
  messageTask,
  stopTask,
} from "../../api.ts";
import { buildHash, useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { ActionRow, LiveStatusLine } from "../../ui/ActionRow.tsx";
import { Button } from "../../ui/Button.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { QuestionCard } from "../../ui/QuestionCard.tsx";
import { StatusDot } from "../../ui/StatusDot.tsx";
import { Tag } from "../../ui/Tag.tsx";
import type { TagTone } from "../../ui/Tag.tsx";
import { IconMerge, IconStop } from "../../ui/icons.tsx";
import { mergeActions, mergeQuestions, openQuestionKey } from "./lib.ts";
import { ContextPanel } from "./ContextPanel.tsx";
import { sampleSpecFor } from "./sample.ts";

const EMPTY_ACTIONS: Action[] = [];
const EMPTY_QUESTIONS: Question[] = [];

const STATE_TONE: Record<TaskState, TagTone> = {
  queued: "neutral",
  starting: "info",
  running: "accent",
  reviewing: "info",
  done: "ok",
  merged: "ok",
  discarded: "neutral",
  stopped: "warn",
  failed: "err",
};

function isSampleMode(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("sample");
}

function dotStatus(builder: Builder): "running" | "ok" | "error" | "waiting" {
  if (builder.stalled) return "error";
  switch (builder.state) {
    case "running":
    case "starting":
    case "reviewing":
      return "running";
    case "queued":
    case "stopped":
      return "waiting";
    case "done":
    case "merged":
    case "discarded":
      return "ok";
    case "failed":
      return "error";
  }
}

function formatCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

function formatCost(usd: number): string {
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`;
}

function formatRate(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)} tok/s`;
}

function formatSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function elapsedLabel(builder: Builder, now: number): string {
  if (builder.startedAt === undefined) {
    return builder.state === "queued" ? "queued" : "not started";
  }
  return formatSpan((builder.endedAt ?? now) - builder.startedAt);
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function formatWhen(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(
    date.getHours(),
  )}:${two(date.getMinutes())}`;
}

interface ActionResult {
  tone: "ok" | "error";
  text: string;
}

export interface BuilderDetailProps {
  taskId: string;
}

/**
 * #/p/<key>/builders/<taskId>: the full record of one builder. The TaskDetail
 * fetch gives the history and the spec; live builder/action events from the
 * store are merged on top so the page moves without a refresh.
 */
export function BuilderDetail({ taskId }: BuilderDetailProps) {
  const sample = isSampleMode();
  const route = useRoute();
  const snapshot = useStore((state) => state.snapshot);
  const actionsByProject = useStore((state) => state.actions);
  // Bumped when the event stream reopens after a drop: fetch the detail again
  // (what happened meanwhile) without a remount, so typed text and scroll stay.
  const reconnects = useStore((state) => state.reconnects);

  const [loaded, setLoaded] = useState<TaskDetail | null>(null);
  const [loading, setLoading] = useState(!sample);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const [confirming, setConfirming] = useState<"stop" | "merge" | "discard" | null>(null);
  const [squash, setSquash] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (sample) {
      setLoaded(null);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    getTask(taskId)
      .then((detail) => {
        if (cancelled) return;
        setLoaded(detail);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, sample, reloadToken, reconnects]);

  const storeBuilder = snapshot?.builders.find((builder) => builder.id === taskId);
  const baseBuilder = sample ? storeBuilder : loaded?.builder;
  const builder = storeBuilder ?? baseBuilder;

  const projectKey = builder?.project ?? (route.kind === "builder" ? route.project : "");
  const storeActions = projectKey ? actionsByProject[projectKey] ?? EMPTY_ACTIONS : EMPTY_ACTIONS;
  const liveActions = useMemo(
    () => storeActions.filter((action) => action.task === taskId),
    [storeActions, taskId],
  );
  const baseActions = loaded?.actions ?? EMPTY_ACTIONS;
  const actions = useMemo(
    () => mergeActions(baseActions, liveActions),
    [baseActions, liveActions],
  );

  const openQuestions = useMemo(
    () => (snapshot?.questions ?? EMPTY_QUESTIONS).filter((question) => question.task === taskId),
    [snapshot, taskId],
  );
  const questions = mergeQuestions(loaded?.questions ?? EMPTY_QUESTIONS, openQuestions);
  const spec = sample ? sampleSpecFor(taskId) : loaded?.spec ?? "";

  const ticking = builder?.state === "running" || builder?.state === "starting";
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  const reload = () => setReloadToken((value) => value + 1);

  // A question answered elsewhere (by Opus) leaves the open set through the
  // store. Refetch the detail when that happens, so the Questions list shows
  // the answer instead of a stale card.
  const questionsRef = useRef<string | null>(null);
  useEffect(() => {
    if (sample) return;
    const signature = openQuestionKey(openQuestions);
    const previous = questionsRef.current;
    questionsRef.current = signature;
    if (previous !== null && previous !== signature) reload();
    // reload only bumps a token; it is stable enough for this effect.
  }, [openQuestions, sample]);

  const run = async (label: string, action: () => Promise<{ message: string }>): Promise<void> => {
    setBusy(label);
    setResult(null);
    try {
      const ok = await action();
      setResult({ tone: "ok", text: ok.message });
    } catch (error) {
      setResult({
        tone: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
    }
  };

  if (!sample && loaded === null) {
    if (loadError !== null) {
      return (
        <Panel title="Builder">
          <EmptyState title="Could not load builder" body={loadError}>
            <Button onClick={reload}>Try again</Button>
          </EmptyState>
        </Panel>
      );
    }
    return (
      <Panel title="Builder">
        <EmptyState title="Loading builder" body={`Fetching ${taskId} from the server.`} />
      </Panel>
    );
  }

  if (builder === undefined) {
    return (
      <Panel title="Builder">
        <EmptyState
          title="Builder not found"
          body={`No task with id ${taskId} in this project.`}
        />
      </Panel>
    );
  }

  const listHref = buildHash({ kind: "pane", project: builder.project, pane: "builders" });
  const diffHref = `${buildHash({
    kind: "pane",
    project: builder.project,
    pane: "diffs",
  })}?task=${encodeURIComponent(builder.id)}`;

  const tokenCount = builder.tokens.input + builder.tokens.output;
  const isRunning = builder.state === "running";
  const messageLabel = isRunning ? "Note while running" : "Reply";
  const messageId = `${builder.id}-message`;
  const hasResult =
    builder.summary !== undefined ||
    builder.risks !== undefined ||
    builder.artifacts.length > 0;
  const showResult = builder.state === "done" || hasResult;

  const onAnswerQuestion = async (questionId: string, text: string): Promise<void> => {
    await answerTask(builder.id, questionId, text);
    reload();
  };

  const submitMessage = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const text = message.trim();
    if (text.length === 0 || busy !== null) return;
    void run("message", async () => {
      const ok = await messageTask(builder.id, text);
      setMessage("");
      return ok;
    });
  };

  return (
    <div className="builder-detail">
      <header className="bd-head">
        <a className="bd-back" href={listHref}>
          <span aria-hidden="true">←</span> All builders
        </a>
        <div className="bd-title-row">
          <StatusDot status={dotStatus(builder)} label={builder.state} />
          <span className="bd-id">{builder.id}</span>
          <h2 className="bd-title" title={builder.title}>
            {builder.title}
          </h2>
          <Tag tone={STATE_TONE[builder.state]}>{builder.state}</Tag>
        </div>
        <dl className="bd-facts">
          <div className="bd-fact">
            <dt>branch</dt>
            <dd>{builder.branch ?? "—"}</dd>
          </div>
          <div className="bd-fact">
            <dt>worktree</dt>
            <dd>{builder.worktree ?? "—"}</dd>
          </div>
          <div className="bd-fact">
            <dt>elapsed</dt>
            <dd>{elapsedLabel(builder, now)}</dd>
          </div>
          <div className="bd-fact">
            <dt>tokens</dt>
            <dd>{formatCount(tokenCount)} tok</dd>
          </div>
          <div className="bd-fact">
            <dt>cost</dt>
            <dd>{formatCost(builder.costUsd)}</dd>
          </div>
          <div className="bd-fact">
            <dt>avg speed</dt>
            <dd title="generation speed (excludes prompt reading, tool time and waits)">
              {formatRate(builder.speed.avgTokPerSec)}
            </dd>
          </div>
          <div className="bd-fact">
            <dt>recent speed</dt>
            <dd title="generation speed of the calls finished in the last minute (excludes prompt reading, tool time and waits)">
              {formatRate(builder.speed.recentTokPerSec)}
            </dd>
          </div>
          <div className="bd-fact">
            <dt>plan step</dt>
            <dd>{builder.planStep ?? "—"}</dd>
          </div>
        </dl>
      </header>

      <section className="bd-actionbar" aria-label="Builder actions">
        <div className="bd-buttons">
          {builder.state === "running" && (
            <Button
              size="sm"
              disabled={busy !== null}
              onClick={() => {
                setConfirming("stop");
                setResult(null);
              }}
            >
              <IconStop size={14} />
              Stop
            </Button>
          )}
          {builder.state === "done" && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null}
              onClick={() => {
                setConfirming("merge");
                setResult(null);
              }}
            >
              <IconMerge size={14} />
              Merge
            </Button>
          )}
          {builder.state !== "merged" && builder.state !== "discarded" && (
            <Button
              size="sm"
              variant="danger"
              disabled={busy !== null}
              onClick={() => {
                setConfirming("discard");
                setResult(null);
              }}
            >
              Discard
            </Button>
          )}
          <a className="btn btn-ghost btn-sm" href={diffHref}>
            View diff
          </a>
        </div>

        {confirming === "stop" && (
          <div className="bd-confirm" role="group" aria-label="Confirm stop">
            <span>Stop {builder.id}? Unfinished work stays in the worktree.</span>
            <Button
              variant="danger"
              size="sm"
              disabled={busy !== null}
              onClick={() => {
                setConfirming(null);
                void run("stop", () => stopTask(builder.id));
              }}
            >
              Stop builder
            </Button>
            <Button size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        )}

        {confirming === "merge" && (
          <div className="bd-confirm" role="group" aria-label="Confirm merge">
            <span>Merge {builder.id} into the main checkout?</span>
            <label className="bd-check">
              <input
                type="checkbox"
                checked={squash}
                onChange={(event) => setSquash(event.target.checked)}
              />
              Squash to one commit
            </label>
            <Button
              variant="primary"
              size="sm"
              disabled={busy !== null}
              onClick={() => {
                setConfirming(null);
                void run("merge", () => mergeTask(builder.id, squash));
              }}
            >
              Merge
            </Button>
            <Button size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        )}

        {confirming === "discard" && (
          <div className="bd-confirm" role="group" aria-label="Confirm discard">
            <span>Discard {builder.id} and remove its worktree? This cannot be undone.</span>
            <Button
              variant="danger"
              size="sm"
              disabled={busy !== null}
              onClick={() => {
                setConfirming(null);
                void run("discard", () => discardTask(builder.id));
              }}
            >
              Discard builder
            </Button>
            <Button size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        )}

        <div className="bd-message">
          <span className="bd-block-label">Message builder</span>
          <form className="bd-message-form" onSubmit={submitMessage}>
            <label className="field-label" htmlFor={messageId}>
              {messageLabel}
            </label>
            <div className="bd-message-row">
              <textarea
                id={messageId}
                className="field-input bd-message-input"
                value={message}
                rows={2}
                placeholder={
                  isRunning
                    ? "Send a note to the running builder"
                    : "Send a follow-up instruction to the builder"
                }
                onChange={(event) => setMessage(event.target.value)}
                disabled={busy !== null}
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={message.trim().length === 0 || busy !== null}
              >
                Send
              </Button>
            </div>
          </form>
        </div>

        {result !== null && (
          <p
            className={result.tone === "error" ? "bd-result is-error" : "bd-result is-ok"}
            role={result.tone === "error" ? "alert" : "status"}
          >
            {result.text}
          </p>
        )}
      </section>

      <div className="bd-columns">
        <Panel title="Timeline" count={actions.length} className="bd-timeline-panel">
          <Timeline actions={actions} live={builder.live} now={now} />
        </Panel>

        <div className="bd-side">
          <ContextPanel context={builder.context} now={now} />

          <Panel title="Spec">
            <SpecBlock spec={spec} />
          </Panel>

          <Panel title="Questions" count={questions.length}>
            <QuestionsBlock
              questions={questions}
              builderTitle={builder.title}
              onAnswer={(questionId, text) => onAnswerQuestion(questionId, text)}
            />
          </Panel>

          <Panel title="Files" count={builder.files.length}>
            <FilesBlock files={builder.files} />
          </Panel>

          {showResult && (
            <Panel title="Result">
              <ResultBlock builder={builder} />
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}

function Timeline({
  actions,
  live,
  now,
}: {
  actions: Action[];
  live: BuilderLive | null;
  now: number;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [stuck, setStuck] = useState(true);

  // Follow the newest row only while the reader is already at the bottom.
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null || !stuck) return;
    element.scrollTop = element.scrollHeight;
  }, [actions, live, stuck]);

  const onScroll = (): void => {
    const element = scrollRef.current;
    if (element === null) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    setStuck(distance <= 32);
  };

  const jump = (): void => {
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
    setStuck(true);
  };

  if (actions.length === 0) {
    return (
      <div className="bd-timeline">
        <EmptyState title="No actions yet" body="Tool calls and messages appear here as they happen." />
        {live !== null && <LiveStatusLine live={live} now={now} className="bd-live" />}
      </div>
    );
  }

  return (
    <div className="bd-timeline">
      <div className="bd-timeline-scroll" ref={scrollRef} onScroll={onScroll}>
        {actions.map((action) => (
          <ActionRow
            key={action.id}
            action={action}
            maxLines={action.kind === "text" || action.kind === "thinking" ? 1 : 8}
            showActor
          />
        ))}
        {live !== null && <LiveStatusLine live={live} now={now} className="bd-live" />}
      </div>
      {!stuck && (
        <Button size="sm" className="bd-jump" onClick={jump}>
          Jump to latest
        </Button>
      )}
    </div>
  );
}

function SpecBlock({ spec }: { spec: string }) {
  const [open, setOpen] = useState(false);
  const lines = useMemo(() => spec.split(/\r?\n/), [spec]);

  if (spec.trim().length === 0) {
    return <EmptyState title="No spec file" body="The task has no spec.md, or it is empty." />;
  }

  const collapsible = lines.length > 12;
  const visible = open || !collapsible ? spec : lines.slice(0, 12).join("\n");

  return (
    <div className="bd-spec">
      <pre className="bd-spec-pre">{visible}</pre>
      {collapsible && (
        <button
          type="button"
          className="action-more bd-spec-more"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Show less" : `Show full spec (${lines.length} lines)`}
        </button>
      )}
    </div>
  );
}

function QuestionsBlock({
  questions,
  builderTitle,
  onAnswer,
}: {
  questions: Question[];
  builderTitle: string;
  onAnswer(questionId: string, text: string): Promise<void>;
}) {
  if (questions.length === 0) {
    return (
      <EmptyState title="No questions" body="The builder has not needed a decision." />
    );
  }

  return (
    <div className="bd-questions">
      {questions.map((question) =>
        question.answer === undefined ? (
          <QuestionCard
            key={question.id}
            question={question}
            builderTitle={builderTitle}
            onAnswer={(text) => onAnswer(question.id, text)}
          />
        ) : (
          <AnsweredQuestion key={question.id} question={question} />
        ),
      )}
    </div>
  );
}

function AnsweredQuestion({ question }: { question: Question }) {
  const answer = question.answer;
  if (answer === undefined) return null;

  return (
    <article className="bd-answered">
      <header className="bd-answered-head">
        <Tag tone="neutral">asked</Tag>
        <span className="bd-answered-time">{formatWhen(question.askedAt)}</span>
      </header>
      <p className="bd-q-text">{question.text}</p>
      <p className="bd-a-text">
        <span className="bd-a-by">Answered by {answer.by === "you" ? "you" : "Opus"}</span>{" "}
        {answer.text}
      </p>
    </article>
  );
}

function FilesBlock({ files }: { files: string[] }) {
  if (files.length === 0) {
    return <EmptyState title="No files listed" body="This builder did not claim any files." />;
  }
  return (
    <ul className="bd-files">
      {files.map((file) => (
        <li key={file} className="bd-file">
          {file}
        </li>
      ))}
    </ul>
  );
}

/** Extensions the server can serve as an image through GET /api/artifact. */
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp"] as const;

export function isImageArtifact(path: string): boolean {
  const lower = path.toLowerCase();
  return IMAGE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** The server's artifact route: it returns the image, or 404. */
export function artifactUrl(path: string): string {
  return `/api/artifact?path=${encodeURIComponent(path)}`;
}

export function ArtifactItem({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);

  if (!isImageArtifact(path)) {
    return <li className="bd-artifact">{path}</li>;
  }

  if (failed) {
    return (
      <li className="bd-artifact bd-artifact-missing">
        <span className="bd-artifact-path">{path}</span>
        <span className="bd-artifact-note">not available</span>
      </li>
    );
  }

  return (
    <li className="bd-artifact">
      <a
        className="bd-artifact-link"
        href={artifactUrl(path)}
        target="_blank"
        rel="noreferrer"
        title={`Open ${path} in a new tab`}
      >
        <img
          className="bd-artifact-thumb"
          src={artifactUrl(path)}
          alt={path}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      </a>
      <span className="bd-artifact-path">{path}</span>
    </li>
  );
}

function ResultBlock({ builder }: { builder: Builder }) {
  return (
    <div className="bd-result-block">
      <div className="bd-block">
        <span className="bd-block-label">Summary</span>
        {builder.summary !== undefined && builder.summary.length > 0 ? (
          <p className="bd-block-text">{builder.summary}</p>
        ) : (
          <p className="bd-block-text is-muted">No summary given.</p>
        )}
      </div>

      <div className="bd-block">
        <span className="bd-block-label">Risks</span>
        {builder.risks !== undefined && builder.risks.length > 0 ? (
          <p className="bd-block-text">{builder.risks}</p>
        ) : (
          <p className="bd-block-text is-muted">None recorded.</p>
        )}
      </div>

      <div className="bd-block">
        <span className="bd-block-label">Artifacts</span>
        {builder.artifacts.length === 0 ? (
          <p className="bd-block-text is-muted">None recorded.</p>
        ) : (
          <ul className="bd-artifacts">
            {/* Images render as thumbnails from GET /api/artifact, which
                returns the file or 404; every other path stays plain text. */}
            {builder.artifacts.map((artifact) => (
              <ArtifactItem key={artifact} path={artifact} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
