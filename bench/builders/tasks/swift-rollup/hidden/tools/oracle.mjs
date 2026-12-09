// Independent JS model of the spec (not used by hidden/run.mjs). Used to cross-check the
// hand-written expected values: `node hidden/tools/oracle-check.mjs`.
const fmtCache = new Map();
function parts(tz, tSec) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmtCache.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(tSec * 1000))) o[p.type] = p.value;
  const y = +o.year, mo = +o.month, d = +o.day, h = +o.hour, mi = +o.minute, s = +o.second;
  const offset = Date.UTC(y, mo - 1, d, h, mi, s) / 1000 - Math.floor(tSec);
  return { y, mo, d, h, mi, s, offset };
}
const p2 = (n) => String(n).padStart(2, '0');
export function offsetName(sec) { const a = Math.abs(sec); return `${sec < 0 ? '-' : '+'}${p2(Math.floor(a / 3600))}:${p2(Math.floor((a % 3600) / 60))}`; }

// boundaries sit on a 30-minute grid in every zone used here
function isBoundary(tz, t, by) {
  const q = parts(tz, t);
  return q.mi === 0 && q.s === 0 && (by === 'hour' || q.h === 0);
}
export function bucketOf(tz, by, t) {
  let a = Math.floor(t / 1800) * 1800;
  while (!isBoundary(tz, a, by)) a -= 1800;
  let b = a + 1800;
  while (!isBoundary(tz, b, by)) b += 1800;
  return { start: a, end: b };
}
function keyOf(tz, by, start) {
  const q = parts(tz, start);
  const day = `${q.y}-${p2(q.mo)}-${p2(q.d)}`;
  return by === 'day' ? day : `${day}T${p2(q.h)}:00:00${offsetName(q.offset)}`;
}
export function parseTime(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v / 1000 : null;
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, fr, z] = m;
  if (+mo < 1 || +mo > 12 || +h > 23 || +mi > 59 || +s > 59) return null;
  const dt = new Date(Date.UTC(+y, +mo - 1, +d));
  if (dt.getUTCMonth() !== +mo - 1 || dt.getUTCDate() !== +d) return null;
  let off = 0;
  if (z !== 'Z') off = (z[0] === '-' ? -1 : 1) * (+z.slice(1, 3) * 3600 + +z.slice(4, 6) * 60);
  return Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) / 1000 - off + (fr ? Number(fr) : 0);
}
const r3 = (x) => Math.round(x * 1000) / 1000;

export function rollup(text, { tz = 'UTC', by = 'day', top = null, filter = null } = {}) {
  const samples = [];
  let skipped = 0;
  const skippedLines = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    let o;
    try { o = JSON.parse(line.replace(/\bNaN\b/g, 'null')); } catch { o = undefined; }
    const bad = () => { skipped++; skippedLines.push(i + 1); };
    if (!o || typeof o !== 'object' || Array.isArray(o)) return bad();
    if (typeof o.app !== 'string' || !o.app) return bad();
    if (typeof o.watts !== 'number' || !Number.isFinite(o.watts) || o.watts < 0) return bad();
    if (typeof o.plugged !== 'boolean') return bad();
    const t = parseTime(o.t);
    if (t === null) return bad();
    samples.push({ t, app: o.app, watts: o.watts, plugged: o.plugged });
  });
  const byApp = new Map();
  for (const s of samples) { if (!byApp.has(s.app)) byApp.set(s.app, []); byApp.get(s.app).push(s); }
  const buckets = new Map();
  for (const [app, list] of byApp) {
    list.sort((a, b) => a.t - b.t); // stable
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      const dt = b.t - a.t;
      if (dt <= 0 || dt > 10) continue;
      if (filter && !(a.plugged === (filter === 'plugged') && b.plugged === (filter === 'plugged'))) continue;
      let cur = a.t;
      while (cur < b.t) {
        const iv = bucketOf(tz, by, cur);
        const end = Math.min(b.t, iv.end);
        const w0 = a.watts + (b.watts - a.watts) * (cur - a.t) / dt;
        const w1 = a.watts + (b.watts - a.watts) * (end - a.t) / dt;
        if (!buckets.has(iv.start)) buckets.set(iv.start, { key: keyOf(tz, by, iv.start), apps: new Map() });
        const bk = buckets.get(iv.start);
        bk.apps.set(app, (bk.apps.get(app) || 0) + (w0 + w1) / 2 * (end - cur) / 3600);
        cur = end;
      }
    }
  }
  const out = [...buckets.entries()].sort((x, y) => x[0] - y[0]).map(([, bk]) => {
    let apps = [...bk.apps.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    const total = apps.reduce((s, [, v]) => s + v, 0);
    if (top) apps = apps.slice(0, top);
    return { start: bk.key, total_wh: r3(total), apps: apps.map(([app, v]) => ({ app, wh: r3(v) })) };
  });
  return { json: { by, tz, samples: samples.length, skipped, buckets: out }, skippedLines };
}
