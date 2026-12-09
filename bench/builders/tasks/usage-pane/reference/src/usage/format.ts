/** Minutes with 1 decimal place: 7.82 -> "7.8". */
export const fmtMinutes = (n: number): string => n.toFixed(1);

/** Whole tokens with comma thousands separators: 1234567 -> "1,234,567". */
export const fmtTokens = (n: number): string => Math.round(n).toLocaleString("en-US");

/** Cost in dollars with 3 decimal places: 0.0625 -> "$0.063". */
export const fmtCost = (n: number): string => `$${n.toFixed(3)}`;

/** "2026-12-08T20:06:12Z" -> "2026-12-08 20:06 UTC". */
export const fmtStarted = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-08" -> "Dec 8". */
export const fmtDay = (day: string): string => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;
