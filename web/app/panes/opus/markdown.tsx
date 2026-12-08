// A small markdown subset for Opus's replies: plain paragraphs, `inline code`
// and fenced ``` blocks. It builds React elements, never HTML, so any angle
// brackets in the text stay text. Line breaks inside a paragraph are kept by
// the pre-wrap style, not by <br> elements.
import type { ReactNode } from "react";

export type InlineSpan =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string };

export type RichBlock =
  | { kind: "paragraph"; spans: InlineSpan[] }
  | { kind: "code"; lang: string; text: string };

/** Split a line of text on single backticks; an unclosed tick stays text. */
export function parseInline(text: string): InlineSpan[] {
  const parts = text.split("`");
  const spans: InlineSpan[] = [];

  const pushText = (value: string) => {
    if (value.length === 0) return;
    const previous = spans[spans.length - 1];
    if (previous !== undefined && previous.kind === "text") {
      spans[spans.length - 1] = { kind: "text", text: previous.text + value };
      return;
    }
    spans.push({ kind: "text", text: value });
  };

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    const closed = index % 2 === 1 && index < parts.length - 1;
    if (closed) {
      if (part.length > 0) spans.push({ kind: "code", text: part });
      continue;
    }
    // An odd number of backticks leaves the tail outside a pair: keep the
    // tick itself as text.
    pushText(index % 2 === 1 ? `\`${part}` : part);
  }

  return spans;
}

/** Split a reply into blank-line paragraphs and fenced code blocks. */
export function parseRichText(text: string): RichBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: RichBlock[] = [];
  let paragraph: string[] = [];
  let code: string[] | null = null;
  let lang = "";

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push({ kind: "paragraph", spans: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };

  const flushCode = () => {
    if (code === null) return;
    blocks.push({ kind: "code", lang, text: code.join("\n") });
    code = null;
    lang = "";
  };

  for (const line of lines) {
    if (code !== null) {
      if (/^\s*```\s*$/.test(line)) {
        flushCode();
        continue;
      }
      code.push(line);
      continue;
    }

    const fence = /^\s*```(.*)$/.exec(line);
    if (fence !== null) {
      flushParagraph();
      code = [];
      lang = (fence[1] ?? "").trim();
      continue;
    }

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    paragraph.push(line);
  }

  flushParagraph();
  flushCode();
  return blocks;
}

export interface RichTextProps {
  text: string;
  /** Show the streaming caret at the end of the last block. */
  caret?: boolean;
}

/** Render the parsed blocks. The caret is inline with the last line of text. */
export function RichText({ text, caret = false }: RichTextProps): ReactNode {
  const blocks = parseRichText(text);

  if (blocks.length === 0) {
    return caret ? <span className="stream-caret" aria-hidden="true" /> : null;
  }

  return (
    <>
      {blocks.map((block, index) => {
        const last = index === blocks.length - 1;
        if (block.kind === "code") {
          return (
            <pre key={index} className="msg-code">
              <code>{block.text}</code>
              {caret && last && <span className="stream-caret" aria-hidden="true" />}
            </pre>
          );
        }
        return (
          <p key={index} className="msg-paragraph">
            {block.spans.map((span, spanIndex) =>
              span.kind === "code" ? (
                <code key={spanIndex} className="msg-inline-code">
                  {span.text}
                </code>
              ) : (
                <span key={spanIndex}>{span.text}</span>
              ),
            )}
            {caret && last && <span className="stream-caret" aria-hidden="true" />}
          </p>
        );
      })}
    </>
  );
}
