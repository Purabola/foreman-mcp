// Regenerates hidden/fixtures/*.jsonl. Run: node hidden/tools/gen-fixtures.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
mkdirSync(dir, { recursive: true });
const ms = (iso) => Date.parse(iso);
const iso = (base, s) => new Date(ms(base) + s * 1000).toISOString().replace('.000Z', 'Z');
const L = (t, app, watts, plugged = false) => JSON.stringify({ t, app, watts, plugged });
const write = (name, lines, eol = '\n') => writeFileSync(join(dir, name), lines.join(eol) + eol);
const grid = (app, watts, startIso, endIso, step = 10) => {
  const out = [];
  for (let t = ms(startIso); t <= ms(endIso); t += step * 1000) out.push(L(new Date(t).toISOString().replace('.000Z', 'Z'), app, watts));
  return out;
};
const B = '2026-03-10T12:00:00Z';

write('integrate-trapezoid.jsonl', [[0, 0], [4, 36], [8, 36], [12, 36]].map(([s, w]) => L(iso(B, s), 'Safari', w)));

write('integrate-multi-app.jsonl', [[0, 10, 10], [2, 20, 20], [4, 20, 20]].flatMap(([s, a, x], i) => [
  L(iso(B, s), 'Safari', a, i % 2 === 0), L(iso(B, s), 'Mail', 100, false), L(iso(B, s), 'Xcode', x, i % 2 === 1)]));

write('integrate-unsorted.jsonl', [4, 0, 8, 2, 2].map((s) => L(iso(B, s), 'Safari', 36)));

write('integrate-time-formats.jsonl', [
  L('2026-03-10T12:00:00Z', 'Safari', 36),
  L('2026-03-10T17:30:04+05:30', 'Safari', 36),
  JSON.stringify({ t: 1773144008000, app: 'Safari', watts: 36, plugged: false }),
  L('2026-03-10T07:00:12.500-05:00', 'Safari', 36),
]);

write('integrate-split.jsonl', [L('2026-03-10T11:59:54Z', 'Safari', 10), L('2026-03-10T12:00:04Z', 'Safari', 30), L('2026-03-10T12:00:14Z', 'Safari', 30)]);

write('gap-boundary.jsonl', [0, 10, 21, 23, 40, 50].map((s) => L(iso(B, s), 'Safari', 36)));

{
  const rows = [];
  for (const s of [0, 2, 22]) rows.push([s, L(iso(B, s), 'Safari', 36)]);
  for (let s = 0; s <= 20; s += 2) rows.push([s, L(iso(B, s), 'Xcode', 36)]);
  for (const s of [0, 30]) rows.push([s, L(iso(B, s), 'Ghost', 50)]);
  rows.sort((a, b) => a[0] - b[0]);
  write('gap-per-app.jsonl', rows.map((r) => r[1]));
}

{
  const plug = [true, true, false, false, true, true];
  const rows = [];
  for (let i = 0; i < 6; i++) { rows.push(L(iso(B, i * 2), 'Safari', 36, plug[i])); rows.push(L(iso(B, i * 2), 'Xcode', 18, true)); }
  write('filter-mixed.jsonl', rows);
}

write('filter-top.jsonl', [
  ['2026-03-10T12:10:00Z', 'Alpha', 72], ['2026-03-10T12:10:10Z', 'Alpha', 72],
  ['2026-03-10T12:10:00Z', 'Bravo', 72], ['2026-03-10T12:10:10Z', 'Bravo', 72],
  ['2026-03-10T12:10:00Z', 'Charlie', 180], ['2026-03-10T12:10:10Z', 'Charlie', 180],
  ['2026-03-10T12:10:00Z', 'Delta', 36], ['2026-03-10T12:10:10Z', 'Delta', 36],
  ['2026-03-10T13:10:00Z', 'Alpha', 36], ['2026-03-10T13:10:10Z', 'Alpha', 36],
  ['2026-03-10T13:10:00Z', 'Echo', 108], ['2026-03-10T13:10:10Z', 'Echo', 108],
].map(([t, a, w]) => L(t, a, w)));

write('single-sample.jsonl', [L(B, 'Safari', 36)]);
write('battery-only.jsonl', [0, 2, 4].map((s) => L(iso(B, s), 'Safari', 36, false)));

// DST and zone fixtures: constant watts, 10 s grid offset by 4 s so pairs straddle every boundary
write('dst-spring-hour.jsonl', [
  ...grid('Safari', 36, '2026-03-08T05:30:04Z', '2026-03-08T08:30:04Z'),
  ...grid('Xcode', 18, '2026-03-08T05:30:04Z', '2026-03-08T08:30:04Z'),
]);
write('dst-fall-hour.jsonl', grid('Safari', 36, '2026-11-01T04:30:04Z', '2026-11-01T07:30:04Z'));
write('dst-spring-day.jsonl', [
  ...grid('Safari', 36, '2026-03-08T04:58:57Z', '2026-03-08T05:01:07Z'),
  ...grid('Safari', 36, '2026-03-09T03:58:57Z', '2026-03-09T04:01:07Z'),
]);
write('dst-fall-day.jsonl', [
  ...grid('Safari', 36, '2026-11-01T03:58:57Z', '2026-11-01T04:01:07Z'),
  ...grid('Safari', 36, '2026-11-02T04:58:57Z', '2026-11-02T05:01:07Z'),
]);
write('dst-berlin-hour.jsonl', grid('Safari', 36, '2026-03-29T00:30:04Z', '2026-03-29T02:30:04Z'));
write('zone-kolkata-hour.jsonl', grid('Safari', 36, '2026-01-15T10:00:04Z', '2026-01-15T11:20:04Z'));

write('utc-midnight.jsonl', [L('2026-03-10T23:59:56Z', 'Safari', 36), L('2026-03-11T00:00:04Z', 'Safari', 36)]);

// error fixtures: line numbers matter
const ok = (s, w = 36, extra = {}) => JSON.stringify({ t: iso(B, s), app: 'Safari', watts: w, plugged: false, ...extra });
write('err-bad-lines.jsonl', [
  ok(0),                                                                              // 1 valid
  'not json at all',                                                                  // 2
  ok(2),                                                                              // 3 valid
  '{"t":"2026-03-10T12:00:04Z","app":"Safari","plugged":false}',                      // 4 missing watts
  '{"t":"2026-03-10T12:00:04Z","app":"Safari","watts":"36","plugged":false}',          // 5 watts is a string
  '{"t":"2026-03-10T12:00:04Z","app":"Safari","watts":-1,"plugged":false}',            // 6 negative
  '{"t":"yesterday","app":"Safari","watts":36,"plugged":false}',                       // 7 unknown time
  '{"t":"2026-03-10T12:00:04","app":"Safari","watts":36,"plugged":false}',             // 8 no offset
  '',                                                                                 // 9 blank: ignored
  '[1,2,3]',                                                                          // 10 not an object
  '{"t":"2026-03-10T12:00:04Z","app":"","watts":36,"plugged":false}',                  // 11 empty app
  '{"t":true,"app":"Safari","watts":36,"plugged":false}',                              // 12 t has a wrong type
  ok(4),                                                                              // 13 valid
  '{"t":"2026-13-01T00:00:00Z","app":"Safari","watts":36,"plugged":false}',            // 14 month 13
  '{"t":"2026-03-10T12:00:04Z","app":"Safari","watts":36,"plugged":"false"}',          // 15 plugged is a string
  ok(6, 36, { extra: 1 }),                                                            // 16 valid, extra field
]);

write('err-edge-lines.jsonl', [
  ok(0),                                                                              // 1 valid
  '{"t":"2026-03-10T12:00:01Z","app":"Safari","watts":1e999,"plugged":false}',         // 2 not finite
  '{"t":"2026-03-10T12:00:01Z","app":"Safari","watts":36,"plugged":1}',                // 3 plugged is a number
  '{"t":"2026-03-10T12:00:01Z","app":"Safari","watts":36,"plugged":0}',                // 4 plugged is a number
  '{"t":"2026-03-10T12:00:01Z","app":"Safari","watts":null,"plugged":false}',          // 5 watts null
  JSON.stringify({ t: ms(iso(B, 2)), app: 'Safari', watts: 36, plugged: false }),      // 6 valid, epoch ms
  '{"t":"2026-03-10T12:00:03Z","app":"Safari","watts":NaN,"plugged":false}',           // 7 NaN
  ok(4),                                                                              // 8 valid
  ok(6, 0),                                                                           // 9 valid, 0 W
  '   ',                                                                              // 10 blank
  L(B, 'Café ☕', 50),                                                                  // 11 valid
  L(iso(B, 2), 'Café ☕', 50),                                                          // 12 valid
], '\r\n');

write('err-no-valid.jsonl', ['garbage', '{"t":1}', '', '{}']);
writeFileSync(join(dir, 'empty.jsonl'), '');
console.log('fixtures written to', dir);
