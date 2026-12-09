// Motion for the sidebar lists, so a project never jumps from one place to
// another between two frames.
//
// useGlide: after each render, every element marked data-glide="<key>" that
// moved slides from its old place to its new one (transform only), and a new
// one fades in. useLeaving: a key that leaves a list stays rendered, marked as
// leaving, for LEAVE_MS so it can fade out before the rest closes up.
//
// Both do nothing when the user asks for reduced motion.
import { useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

export const GLIDE_MS = 220;
export const LEAVE_MS = 180;
const EASE = "cubic-bezier(0.2, 0, 0, 1)";

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Layout position, ignoring transforms: offsetTop is not moved by a running
// glide, so a render in the middle of one does not read as another move.
function layoutTop(element: HTMLElement): number {
  let top = 0;
  for (let node: HTMLElement | null = element; node !== null; node = node.offsetParent as HTMLElement | null) {
    top += node.offsetTop;
  }
  return top;
}

function currentShift(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none" || typeof DOMMatrixReadOnly !== "function") return 0;
  return new DOMMatrixReadOnly(transform).m42;
}

export function useGlide(container: RefObject<HTMLElement | null>): void {
  const last = useRef(new Map<string, number>());
  const running = useRef(new WeakMap<HTMLElement, Animation>());

  useLayoutEffect(() => {
    const root = container.current;
    if (root === null) return;
    const rootTop = layoutTop(root);
    const next = new Map<string, number>();
    const animate = !prefersReducedMotion() && last.current.size > 0;
    for (const element of root.querySelectorAll<HTMLElement>("[data-glide]")) {
      const key = element.dataset.glide ?? "";
      const top = layoutTop(element) - rootTop;
      next.set(key, top);
      if (!animate || typeof element.animate !== "function") continue;
      const before = last.current.get(key);
      if (before === undefined) {
        element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: GLIDE_MS, easing: EASE });
      } else if (Math.abs(before - top) > 1) {
        // Start from where it is on screen now, even mid-glide.
        const from = before - top + currentShift(element);
        running.current.get(element)?.cancel();
        running.current.set(
          element,
          element.animate([{ transform: `translateY(${from}px)` }, { transform: "translateY(0)" }], {
            duration: GLIDE_MS,
            easing: EASE,
          }),
        );
      }
    }
    last.current = next;
  });
}

/** The keys to render: the current ones in order, plus ones still fading out. */
export function useLeaving(keys: readonly string[]): { rendered: string[]; leaving: ReadonlySet<string> } {
  // key -> its index in the list it left, so it fades out where it was.
  const [leaving, setLeaving] = useState<ReadonlyMap<string, number>>(new Map());
  const previous = useRef<readonly string[]>(keys);
  const timers = useRef(new Set<number>());
  const joined = keys.join("\u0000");

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = keys;
    const now = new Set(keys);
    const gone = before.flatMap((key, index) => (now.has(key) ? [] : [[key, index] as const]));
    if (gone.length === 0 || prefersReducedMotion()) return;
    setLeaving((current) => new Map([...current, ...gone]));
    const timer = window.setTimeout(() => {
      timers.current.delete(timer);
      setLeaving((current) => {
        const updated = new Map(current);
        for (const [key] of gone) updated.delete(key);
        return updated;
      });
    }, LEAVE_MS);
    timers.current.add(timer);
    // Compared by content: a new array holding the same keys is no change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joined]);

  // Timers end with the component, not with the next change of keys, or a
  // second change inside LEAVE_MS would leave a key fading forever.
  useLayoutEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) window.clearTimeout(timer);
    };
  }, []);

  const current = new Set(keys);
  const rendered = keys.slice();
  const fading = [...leaving.entries()].filter(([key]) => !current.has(key)).sort((a, b) => a[1] - b[1]);
  for (const [key, index] of fading) rendered.splice(Math.min(index, rendered.length), 0, key);
  return { rendered, leaving: new Set(fading.map(([key]) => key)) };
}
