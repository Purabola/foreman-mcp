import type { ReactNode } from "react";

export type TagTone = "neutral" | "accent" | "ok" | "warn" | "err" | "info";

export interface TagProps {
  tone?: TagTone;
  children: ReactNode;
}

/** Small mono caps label. Colour is backed by the word itself, never alone. */
export function Tag({ tone = "neutral", children }: TagProps) {
  return <span className={`tag tag-${tone}`}>{children}</span>;
}
