// Tiny SVG string builders. No chart library, no external fonts.

import { FONT_STACK, INK } from "./theme.mjs";

export function esc(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const r = (n) => Math.round(n * 100) / 100;

export function svg(width, height, body, { title = "" } = {}) {
  const label = title ? ` aria-label="${esc(title)}"` : "";
  return (
    `<svg width="${r(width)}" height="${r(height)}" viewBox="0 0 ${r(width)} ${r(height)}" ` +
    `xmlns="http://www.w3.org/2000/svg" role="img"${label}>${body}</svg>`
  );
}

export function text(x, y, value, opts = {}) {
  const {
    size = 12,
    fill = INK,
    anchor = "start",
    weight = 400,
    opacity = 1,
    letterSpacing = null,
    tabular = true,
  } = opts;
  const style = tabular ? ' style="font-variant-numeric:tabular-nums"' : "";
  const spacing = letterSpacing === null ? "" : ` letter-spacing="${letterSpacing}"`;
  const alpha = opacity === 1 ? "" : ` opacity="${opacity}"`;
  return (
    `<text x="${r(x)}" y="${r(y)}" font-family="${FONT_STACK}" font-size="${size}" ` +
    `fill="${fill}" text-anchor="${anchor}" font-weight="${weight}"${spacing}${alpha}${style}>` +
    `${esc(value)}</text>`
  );
}

export function line(x1, y1, x2, y2, opts = {}) {
  const { stroke = INK, width = 1, opacity = 1, dash = null } = opts;
  const d = dash ? ` stroke-dasharray="${dash}"` : "";
  const alpha = opacity === 1 ? "" : ` opacity="${opacity}"`;
  return (
    `<line x1="${r(x1)}" y1="${r(y1)}" x2="${r(x2)}" y2="${r(y2)}" ` +
    `stroke="${stroke}" stroke-width="${r(width)}"${d}${alpha}/>`
  );
}

export function rect(x, y, width, height, opts = {}) {
  const { fill = INK, opacity = 1, stroke = null, strokeWidth = 1 } = opts;
  const s = stroke ? ` stroke="${stroke}" stroke-width="${r(strokeWidth)}"` : "";
  const alpha = opacity === 1 ? "" : ` opacity="${opacity}"`;
  return (
    `<rect x="${r(x)}" y="${r(y)}" width="${r(Math.max(0, width))}" height="${r(Math.max(0, height))}" ` +
    `fill="${fill}"${s}${alpha}/>`
  );
}

export function circle(cx, cy, radius, opts = {}) {
  const { fill = INK, stroke = null, strokeWidth = 1.5, opacity = 1 } = opts;
  const s = stroke ? ` stroke="${stroke}" stroke-width="${r(strokeWidth)}"` : "";
  const alpha = opacity === 1 ? "" : ` opacity="${opacity}"`;
  return `<circle cx="${r(cx)}" cy="${r(cy)}" r="${r(radius)}" fill="${fill}"${s}${alpha}/>`;
}

/** Map a value from a domain onto a pixel range. */
export function scale(domainMin, domainMax, rangeMin, rangeMax) {
  const span = domainMax - domainMin || 1;
  return (value) => rangeMin + ((value - domainMin) / span) * (rangeMax - rangeMin);
}
