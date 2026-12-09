// The matrix scheduler: every task x model x rep, interleaved, at most
// `parallel` at once, resuming past finished runs, and holding DeepSeek runs
// back during DeepSeek's peak hours.
import { comboKey } from "./common.mjs";

// The run order: reps outermost (so every task gets its first rep before any
// task gets its second), then tasks, then models rotated by task index + rep,
// so which model goes first alternates per task and per rep.
export function buildPlan({ tasks, models, reps }) {
  const jobs = [];
  for (let rep = 1; rep <= reps; rep += 1) {
    tasks.forEach((task, ti) => {
      const shift = (ti + rep - 1) % models.length;
      for (const model of [...models.slice(shift), ...models.slice(0, shift)]) jobs.push({ task, model, rep, key: comboKey(task, model, rep) });
    });
  }
  return jobs;
}

// Peak policy: during DeepSeek peak hours (unless allowPeak) deepseek jobs
// wait; other models' jobs keep going. When only deepseek jobs are left the
// scheduler sleeps and checks again every `pollMs`.
//
// `spawnJob(job)` runs one job and resolves { code }. `isDone(job)` says a
// job already has a result (checked at plan time and again right before a
// job starts, so two matrix processes do not run the same combination).
export async function runMatrix({
  jobs, parallel = 4, allowPeak = false, isPeak = () => false, peakEndsAt = () => null,
  isDone = () => false, spawnJob, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollMs = 60_000, log = () => {}, onUpdate = () => {},
}) {
  for (const job of jobs) job.status = isDone(job) ? "skipped" : "queued";
  const pending = jobs.filter((j) => j.status === "queued");
  const running = new Set();
  let peakNoticeFor = null;
  const peakNow = () => !allowPeak && isPeak();

  while (pending.length || running.size) {
    while (running.size < Math.max(1, parallel)) {
      const peak = peakNow();
      const idx = pending.findIndex((j) => !(peak && j.model === "deepseek"));
      if (idx < 0) break;
      const job = pending.splice(idx, 1)[0];
      if (isDone(job)) { job.status = "skipped"; continue; }
      job.status = "running";
      job.startedAt = new Date().toISOString();
      log(`start ${job.key}`);
      const p = Promise.resolve()
        .then(() => spawnJob(job))
        .then((res) => { job.exitCode = res?.code ?? null; job.status = res?.code === 0 ? "done" : "failed"; },
          (e) => { job.exitCode = null; job.status = "failed"; job.error = String(e?.message || e); })
        .finally(() => { job.endedAt = new Date().toISOString(); running.delete(p); log(`${job.status} ${job.key}${job.exitCode != null ? ` (exit ${job.exitCode})` : ""}`); onUpdate(); });
      running.add(p);
    }
    const peak = peakNow();
    for (const j of pending) j.status = peak && j.model === "deepseek" ? "waiting-peak" : "queued";
    const waiting = pending.filter((j) => j.status === "waiting-peak").length;
    if (waiting) {
      const until = peakEndsAt();
      const label = until ? new Date(until).toISOString() : "unknown";
      if (peakNoticeFor !== label) {
        log(`DeepSeek peak hours now (until ${label}): ${waiting} deepseek run(s) wait; other models go on. Pass --allow-peak to run them anyway.`);
        peakNoticeFor = label;
      }
    } else peakNoticeFor = null;
    onUpdate();
    if (!running.size && !pending.length) break;
    if (running.size) await Promise.race([...running, sleep(pollMs)]);
    else await sleep(pollMs);
  }
  onUpdate();
  return jobs;
}
