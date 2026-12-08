// Number formatting for the report. Everything is plain ASCII except the
// multiplication sign and the en dash used in ranges.

const NA = "n/a";

export function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

export function fmtInt(n) {
  if (!isNum(n)) return NA;
  const sign = n < 0 ? "-" : "";
  const digits = String(Math.round(Math.abs(n)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Token counts, compact: 842.1M, 12.4k, 903. */
export function fmtTokens(n) {
  if (!isNum(n)) return NA;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

export function fmtMoney(n, digits = 2) {
  if (!isNum(n)) return NA;
  return `$${n.toFixed(digits)}`;
}

export function fmtMinutes(ms) {
  if (!isNum(ms)) return NA;
  return (ms / 60000).toFixed(1);
}

export function fmtPoints(n) {
  if (!isNum(n)) return NA;
  return Math.abs(n) >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10);
}

export function fmtPercent(n, digits = 0) {
  if (!isNum(n)) return NA;
  return `${n.toFixed(digits)}%`;
}

export function fmtRatio(v) {
  if (!isNum(v)) return NA;
  return `${v.toFixed(2)}\u00d7`;
}

export function fmtRatioRange(lo, hi) {
  if (!isNum(lo) || !isNum(hi)) return "(no range)";
  if (lo === hi) return `(${lo.toFixed(2)})`;
  return `(${lo.toFixed(2)}\u2013${hi.toFixed(2)})`;
}
