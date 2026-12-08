// Formatting helpers for usage figures. Pure and shared: other panes import
// these instead of writing their own. Sizes are short on purpose (k/M), so
// every rendered number also carries its full value in a title attribute.

const DASH = "-";

function trimZeros(fixed: string): string {
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

function groupThousands(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 0 -> "0", 999 -> "999", 1000 -> "1k", 1_500_000 -> "1.5M", null -> "-". */
export function formatTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return DASH;
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs < 1_000) return `${Math.round(value)}`;
  if (abs < 999_950) return `${sign}${trimZeros((abs / 1_000).toFixed(1))}k`;
  return `${sign}${trimZeros((abs / 1_000_000).toFixed(2))}M`;
}

/** 0 -> "$0", 0.0412 -> "$0.041", 12.84 -> "$12.84", null -> "-". */
export function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return DASH;
  if (value === 0) return "$0";
  const abs = Math.abs(value);
  const decimals = abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  const [whole, fraction] = abs.toFixed(decimals).split(".");
  const grouped = groupThousands(whole ?? "0");
  const text = fraction === undefined ? grouped : `${grouped}.${fraction}`;
  return `${value < 0 ? "-" : ""}$${text}`;
}

/** Tokens per second, one decimal, no unit. null -> "-". */
export function formatRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return DASH;
  return value.toFixed(1);
}

/** 45_000 -> "45s", 120_000 -> "2m", 8_040_000 -> "2h 14m", 4 days -> "4d". */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return DASH;
  const totalSeconds = Math.max(0, Math.round(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes === 0 ? `${totalHours}h` : `${totalHours}h ${minutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

/** 0.42 -> "42%". null -> "-". */
export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return DASH;
  return `${Math.round(value * 100)}%`;
}
