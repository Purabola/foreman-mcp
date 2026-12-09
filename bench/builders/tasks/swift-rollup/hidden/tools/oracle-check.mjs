// Cross-checks every expected JSON in hidden/run.mjs against the independent oracle.
//   node hidden/tools/oracle-check.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKS } from '../run.mjs';
import { rollup } from './oracle.mjs';

const fx = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
let n = 0, bad = 0;
const near = (a, b) => JSON.stringify(a, (k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v)) === JSON.stringify(b, (k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));
for (const c of CHECKS) for (const s of c.steps) {
  const f = s.file ?? s.stdinFile;
  if (!f || (s.code !== 0 && s.code !== 3)) continue;
  const opts = {};
  s.flags.forEach((fl, i) => {
    if (fl === '--tz') opts.tz = s.flags[i + 1];
    if (fl === '--by') opts.by = s.flags[i + 1];
    if (fl === '--top') opts.top = Number(s.flags[i + 1]);
    if (fl === '--plugged') opts.filter = 'plugged';
    if (fl === '--battery') opts.filter = 'battery';
  });
  let o;
  try { o = rollup(readFileSync(join(fx, f), 'utf8'), opts); } catch { continue; }
  if (s.json) {
    n++;
    if (!near(o.json, s.json)) { bad++; console.log('MISMATCH', c.id, '\n oracle:', JSON.stringify(o.json), '\n hidden:', JSON.stringify(s.json)); }
  }
  if (s.skipLines) {
    n++;
    if (o.skippedLines.join() !== s.skipLines.join()) { bad++; console.log('SKIPLINES MISMATCH', c.id, o.skippedLines, s.skipLines); }
  }
}
console.log(`${n} comparisons, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
