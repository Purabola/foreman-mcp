// Small statistics helpers for the bench report. Pure functions, no I/O.

/** Keep only finite numbers; null, undefined, NaN and non-numbers fall away. */
export function numeric(values) {
  return values.filter((v) => typeof v === "number" && Number.isFinite(v));
}

export function median(values) {
  const v = numeric(values).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 === 1 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** Median, min and max of the usable values. All null when there are none. */
export function spread(values) {
  const v = numeric(values).sort((a, b) => a - b);
  if (v.length === 0) return { median: null, min: null, max: null };
  return { median: median(v), min: v[0], max: v[v.length - 1] };
}

/** Linear-interpolated quantile of an already sorted array. */
export function quantileSorted(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (pos - low);
}

/** Small, fast seeded PRNG so a bootstrap run is reproducible byte for byte. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resample(values, rand) {
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    out[i] = values[Math.floor(rand() * values.length)];
  }
  return out;
}

/**
 * Ratio of medians (a over b) with a bootstrap 95% interval.
 * Fewer than 2 usable values in either arm: lo = hi = value.
 */
export function ratioOfMedians(aValues, bValues, { resamples = 2000, seed = 0x5eed1e5 } = {}) {
  const a = numeric(aValues);
  const b = numeric(bValues);
  const aMedian = median(a);
  const bMedian = median(b);
  const value = aMedian === null || bMedian === null || bMedian === 0 ? null : aMedian / bMedian;
  if (value === null) return { value: null, lo: null, hi: null };
  if (a.length < 2 || b.length < 2) return { value, lo: value, hi: value };

  const rand = mulberry32(seed);
  const ratios = [];
  for (let i = 0; i < resamples; i += 1) {
    const den = median(resample(b, rand));
    const num = median(resample(a, rand));
    if (den !== 0) ratios.push(num / den);
  }
  if (ratios.length === 0) return { value, lo: value, hi: value };
  ratios.sort((x, y) => x - y);
  return {
    value,
    lo: quantileSorted(ratios, 0.025),
    hi: quantileSorted(ratios, 0.975),
  };
}

/**
 * grade.json / hidden.json report passRate = passed / (total - skipped), so a
 * fraction. Older or hand-written files may already be whole percents; accept
 * both and normalise to 0-100.
 */
export function normalizePassRate(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const pct = value <= 1 ? value * 100 : value;
  if (pct < 0 || pct > 100) return null;
  return pct;
}
