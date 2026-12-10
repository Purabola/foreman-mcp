// Builder billing: who pays for the DeepSeek builders. Auto bills the user's
// DeepSeek API key off-peak (half price there) and the OpenCode Go plan in
// DeepSeek's peak hours; the other two modes pin one provider. The state comes
// from GET /api/router, not the snapshot: its next-switch time moves with the
// clock, so it is fetched on mount, once a minute and right after a switch.
import { useEffect, useId, useState } from "react";
import type { BuilderRoute, RouterMode, RouterState } from "../../../shared/types.ts";
import { ROUTER_MODES } from "../../../shared/types.ts";
import { getRouter, setRouterMode } from "../../api.ts";
import { Panel } from "../../ui/Panel.tsx";

const REFRESH_MS = 60_000;

export const MODE_LABELS: Record<RouterMode, string> = {
  auto: "Auto",
  go: "OpenCode Go",
  deepseek: "DeepSeek API",
  ember: "Muse Ember",
};

export const ROUTE_LABELS: Record<BuilderRoute, string> = {
  go: "OpenCode Go",
  deepseek: "DeepSeek API",
  ember: "Muse Ember (Meta API)",
};

const MODE_HINTS: Record<RouterMode, string> = {
  auto: "DeepSeek API off-peak, OpenCode Go in DeepSeek's peak hours",
  go: "always the OpenCode Go subscription",
  deepseek: "always your DeepSeek API key (peak hours cost twice the off-peak price)",
  ember: "always Muse Ember 1.1 on your Meta API key (no peak hours)",
};

// DeepSeek's peak hours in UTC (api-docs.deepseek.com/quick_start/pricing),
// shown in the viewer's own clock.
const PEAK_UTC: Array<[number, number]> = [
  [1, 4],
  [6, 10],
];

function localHour(utcHour: number): string {
  const at = new Date(Date.UTC(2026, 0, 5, utcHour, 0));
  return at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// "Sun to Thu, 5:00 PM–8:00 PM and 10:00 PM–2:00 AM" in a Pacific clock.
// 2026-01-05 is a Monday, so its first window starts on the local day of
// "Monday's peak" and 2026-01-09 is Friday's.
export function peakHoursLocal(): string {
  const day = (date: number) =>
    new Date(Date.UTC(2026, 0, date, PEAK_UTC[0][0], 0)).toLocaleDateString([], { weekday: "short" });
  const hours = PEAK_UTC.map(([a, b]) => `${localHour(a)}–${localHour(b)}`).join(" and ");
  return `${day(5)} to ${day(9)}, ${hours}`;
}

export function switchLabel(at: number, now: number): string {
  const when = new Date(at);
  const sameDay = new Date(now).toDateString() === when.toDateString();
  const time = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? time : `${when.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

export function statusLine(state: RouterState, now: number): string {
  if (state.pinnedByEnv) return `FOREMAN_MODEL pins builders to ${state.model}. The switch has no effect.`;
  const route = state.route ? ROUTE_LABELS[state.route] : state.model;
  if (state.mode !== "auto") return `New builder runs bill ${route}.`;
  const why = state.peakNow ? "DeepSeek peak hours" : "DeepSeek off-peak";
  const next = state.route === "go" ? ROUTE_LABELS.deepseek : ROUTE_LABELS.go;
  const at = state.nextSwitchAt !== null ? ` Switches to ${next} at ${switchLabel(state.nextSwitchAt, now)}.` : "";
  return `Now: ${route} (${why}).${at}`;
}

export function BuilderRouter() {
  const [state, setState] = useState<RouterState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const name = useId();

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const next = await getRouter();
        if (!alive) return;
        setState(next);
        setError(null);
        setNow(Date.now());
        // Wake at the next switch (plus a second) or in a minute, whichever is first.
        const untilSwitch = next.nextSwitchAt !== null ? next.nextSwitchAt - Date.now() + 1000 : REFRESH_MS;
        timer = setTimeout(load, Math.max(1000, Math.min(REFRESH_MS, untilSwitch)));
      } catch (failure) {
        if (!alive) return;
        setError(failure instanceof Error ? failure.message : String(failure));
        timer = setTimeout(load, REFRESH_MS);
      }
    };
    void load();
    return () => {
      alive = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  const choose = async (mode: RouterMode) => {
    if (saving || state?.mode === mode) return;
    setSaving(true);
    try {
      setState(await setRouterMode(mode));
      setError(null);
      setNow(Date.now());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Panel title="Builder billing">
      <div className="router">
        <fieldset className="router-modes" disabled={saving || state === null || state.pinnedByEnv}>
          <legend className="router-legend">Who pays for builder runs</legend>
          {ROUTER_MODES.map((mode) => (
            <label key={mode} className="router-mode" title={MODE_HINTS[mode]}>
              <input
                type="radio"
                name={name}
                value={mode}
                checked={state?.mode === mode}
                onChange={() => void choose(mode)}
              />
              <span>{MODE_LABELS[mode]}</span>
            </label>
          ))}
        </fieldset>
        <p className="router-status" role="status">
          {state === null ? (error ? "" : "Loading…") : statusLine(state, now)}
        </p>
        {error !== null && <p className="router-error">{error}</p>}
        <p className="usage-muted">
          {state !== null && `${MODE_HINTS[state.mode].replace(/^./, (c) => c.toUpperCase())}. `}DeepSeek peak, your
          time: {peakHoursLocal()}. A builder run keeps the route it started on.
        </p>
      </div>
    </Panel>
  );
}
