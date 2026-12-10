// The sidebar's project order. It is the user's, not the server's: clicking a
// project or new activity never moves it. Projects the order has not seen yet
// join at the end, newest activity first. Drag (or Option+arrow) changes it.
import type { Project } from "../../shared/types.ts";

export const ORDER_STORAGE_KEY = "foreman.sidebar.order";

function byActivity(a: Project, b: Project): number {
  return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
}

/**
 * The display order: saved keys that still exist, in saved order, then unseen
 * projects by activity. Use keptOrder for what to save.
 */
export function mergeOrder(saved: readonly string[], projects: readonly Project[]): string[] {
  const exists = new Set(projects.map((project) => project.key));
  return keptOrder(saved, projects).filter((key) => exists.has(key));
}

/**
 * The order to save: every saved key, unknown ones too, then unseen projects
 * by activity. A project missing from one snapshot keeps its place.
 */
export function keptOrder(saved: readonly string[], projects: readonly Project[]): string[] {
  const kept = saved.filter((key, index) => saved.indexOf(key) === index);
  const seen = new Set(kept);
  const added = projects
    .filter((project) => !seen.has(project.key))
    .sort(byActivity)
    .map((project) => project.key);
  return [...kept, ...added];
}

/** The projects in `order`, skipping keys with no project. */
export function inOrder(order: readonly string[], projects: readonly Project[]): Project[] {
  const byKey = new Map(projects.map((project) => [project.key, project]));
  return order.flatMap((key) => {
    const project = byKey.get(key);
    return project === undefined ? [] : [project];
  });
}

/** Moves `key` to just before or just after `target`. Unknown keys: no change. */
export function moveNextTo(
  order: readonly string[],
  key: string,
  target: string,
  side: "before" | "after",
): string[] {
  if (key === target || !order.includes(key) || !order.includes(target)) return order.slice();
  const without = order.filter((item) => item !== key);
  const at = without.indexOf(target) + (side === "after" ? 1 : 0);
  return [...without.slice(0, at), key, ...without.slice(at)];
}

/**
 * Moves `key` one place up or down among `peers` (the keys of one list, in
 * order), by swapping it past its neighbour in the full order.
 */
export function moveAmongPeers(
  order: readonly string[],
  peers: readonly string[],
  key: string,
  direction: -1 | 1,
): string[] {
  const index = peers.indexOf(key);
  const neighbour = peers[index + direction];
  if (index === -1 || neighbour === undefined) return order.slice();
  return moveNextTo(order, key, neighbour, direction === -1 ? "before" : "after");
}

export function loadOrder(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(ORDER_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function saveOrder(order: readonly string[]): void {
  try {
    globalThis.localStorage?.setItem(ORDER_STORAGE_KEY, JSON.stringify(order));
  } catch {
    // Storage full or blocked: the order lasts until the page reloads.
  }
}
