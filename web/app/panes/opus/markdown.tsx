// A small GitHub-flavoured markdown renderer for Opus's replies: headings,
// bold/italic/strike, inline code, fenced code, nested ordered and unordered
// lists, tables, links, block quotes and horizontal rules.
//
// It builds React elements, never HTML, so any angle brackets in the text stay
// text; a link only becomes an <a> when its target is a safe scheme. Inline
// line breaks inside a paragraph survive through the pre-wrap style, not <br>.
import type { ReactNode } from "react";

export type InlineSpan =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; spans: InlineSpan[] }
  | { kind: "em"; spans: InlineSpan[] }
  | { kind: "strike"; spans: InlineSpan[] }
  | { kind: "link"; href: string; spans: InlineSpan[] };

export type TableAlign = "left" | "center" | "right";

/** One table cell: its inline spans. A row is a list of cells. */
export type TableCell = InlineSpan[];

export interface ListItem {
  blocks: RichBlock[];
}

export type RichBlock =
  | { kind: "paragraph"; spans: InlineSpan[] }
  | { kind: "heading"; level: number; spans: InlineSpan[] }
  | { kind: "code"; lang: string; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "table"; align: (TableAlign | null)[]; header: TableCell[]; rows: TableCell[][] }
  | { kind: "quote"; blocks: RichBlock[] }
  | { kind: "rule" };

const FENCE = /^\s*(```|~~~)\s*(\S*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const DELIMITER_CELL = /^:?-{1,}:?$/;

const PUNCTUATION = new Set("\\`*_{}[]()#+-.!|<>~".split(""));

function isSpace(value: string | undefined): boolean {
  return value === undefined || /\s/.test(value);
}

function isWord(value: string | undefined): boolean {
  return value !== undefined && /[\p{L}\p{N}_]/u.test(value);
}

function leadingSpaces(line: string): number {
  return /^\s*/.exec(line)?.[0].length ?? 0;
}

/** A link is only clickable when its target cannot run script. */
export function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.length === 0) return false;
  if (/^(https?:|mailto:)/i.test(trimmed)) return true;
  if (/^[#/.]/.test(trimmed)) return true;
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

/**
 * Split one line of inline markdown into spans. Emphasis markers must have
 * text inside, so an unclosed `*` or `` ` `` stays plain text.
 */
export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let buffer = "";
  let index = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    spans.push({ kind: "text", text: buffer });
    buffer = "";
  };

  while (index < text.length) {
    const char = text[index] ?? "";
    const next = text[index + 1];
    const previous = index > 0 ? text[index - 1] : undefined;

    if (char === "\\" && next !== undefined && PUNCTUATION.has(next)) {
      buffer += next;
      index += 2;
      continue;
    }

    if (char === "`") {
      const end = text.indexOf("`", index + 1);
      const body = end === -1 ? "" : text.slice(index + 1, end);
      if (end !== -1 && !body.includes("\n")) {
        flush();
        spans.push({ kind: "code", text: body });
        index = end + 1;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }

    const strong = char === "*" || char === "_" ? text.slice(index, index + 2) : "";
    if ((strong === "**" || strong === "__") && !isSpace(next)) {
      const end = text.indexOf(strong, index + 2);
      const body = end === -1 ? "" : text.slice(index + 2, end);
      const opensWord = strong === "__" && isWord(previous);
      if (end !== -1 && body.trim().length > 0 && !opensWord) {
        flush();
        spans.push({ kind: "strong", spans: parseInline(body) });
        index = end + 2;
        continue;
      }
    }

    if (char === "~" && next === "~") {
      const end = text.indexOf("~~", index + 2);
      const body = end === -1 ? "" : text.slice(index + 2, end);
      if (end !== -1 && body.trim().length > 0) {
        flush();
        spans.push({ kind: "strike", spans: parseInline(body) });
        index = end + 2;
        continue;
      }
    }

    if (char === "*" || char === "_") {
      const end = text.indexOf(char, index + 1);
      const body = end === -1 ? "" : text.slice(index + 1, end);
      const opensWord = char === "_" && isWord(previous);
      if (end !== -1 && body.trim().length > 0 && !opensWord && !isSpace(next)) {
        flush();
        spans.push({ kind: "em", spans: parseInline(body) });
        index = end + 1;
        continue;
      }
    }

    if (char === "[") {
      const labelEnd = text.indexOf("]", index + 1);
      const hrefEnd = labelEnd === -1 ? -1 : text.indexOf(")", labelEnd + 2);
      if (labelEnd !== -1 && text[labelEnd + 1] === "(" && hrefEnd !== -1) {
        const label = text.slice(index + 1, labelEnd);
        const target = (text.slice(labelEnd + 2, hrefEnd).trim().split(/\s+/)[0] ?? "").replace(
          /^<(.*)>$/,
          "$1",
        );
        const inner = parseInline(label);
        flush();
        if (isSafeHref(target)) spans.push({ kind: "link", href: target, spans: inner });
        else spans.push(...inner);
        index = hrefEnd + 1;
        continue;
      }
    }

    buffer += char;
    index += 1;
  }

  flush();
  return spans;
}

/** Split one table row on its pipes, honouring `\|` and dropping the edges. */
function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index] ?? "";
    if (char === "\\" && trimmed[index + 1] === "|") {
      cell += "|";
      index += 1;
      continue;
    }
    if (char === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function isDelimiterRow(line: string): boolean {
  if (!line.includes("|") && !/^\s*:?-{3,}:?\s*$/.test(line)) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => DELIMITER_CELL.test(cell));
}

function alignOf(cell: string): TableAlign | null {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
  if (ITEM.test(line)) return true;
  const following = lines[index + 1];
  return line.includes("|") && following !== undefined && isDelimiterRow(following);
}

function parseTable(lines: string[], start: number): { block: RichBlock; next: number } | null {
  const headerLine = lines[start] ?? "";
  const delimiterLine = lines[start + 1] ?? "";
  if (!headerLine.includes("|") || !isDelimiterRow(delimiterLine)) return null;

  const header = splitRow(headerLine);
  const delimiter = splitRow(delimiterLine);
  if (delimiter.length !== header.length) return null;

  const rows: TableCell[][] = [];
  let index = start + 2;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "" || !line.includes("|")) break;
    if (FENCE.test(line) || HEADING.test(line) || QUOTE.test(line)) break;
    const cells = splitRow(line);
    rows.push(header.map((_, column) => parseInline(cells[column] ?? "")));
    index += 1;
  }

  return {
    block: {
      kind: "table",
      align: delimiter.map(alignOf),
      header: header.map((cell) => parseInline(cell)),
      rows,
    },
    next: index,
  };
}

function parseList(
  lines: string[],
  start: number,
  baseIndent: number,
  ordered: boolean,
): { block: RichBlock; next: number } {
  const items: ListItem[] = [];
  let index = start;
  let listStart = 1;

  while (index < lines.length) {
    const match = ITEM.exec(lines[index] ?? "");
    if (match === null) break;

    const indent = (match[1] ?? "").length;
    const marker = match[2] ?? "-";
    const isOrdered = /^\d/.test(marker);
    if (indent !== baseIndent || isOrdered !== ordered) break;
    if (items.length === 0 && isOrdered) listStart = Number.parseInt(marker, 10) || 1;

    const contentIndent = indent + marker.length + 1;
    const content: string[] = [match[3] ?? ""];
    index += 1;

    while (index < lines.length) {
      const line = lines[index] ?? "";
      const lineIndent = leadingSpaces(line);
      if (line.trim() === "") {
        const following = lines[index + 1] ?? "";
        if (following.trim() !== "" && leadingSpaces(following) > baseIndent) {
          content.push("");
          index += 1;
          continue;
        }
        break;
      }
      const nextItem = ITEM.exec(line);
      if (nextItem !== null && lineIndent <= baseIndent) break;
      if (lineIndent <= baseIndent) {
        // A plain line at the marker's indent continues the item's paragraph.
        content.push(line.trim());
        index += 1;
        continue;
      }
      content.push(line.slice(Math.min(lineIndent, contentIndent)));
      index += 1;
    }

    items.push({ blocks: parseBlocks(content) });

    // Blank lines between items belong to the list when another item follows.
    while (index < lines.length && (lines[index] ?? "").trim() === "") {
      const following = lines[index + 1] ?? "";
      if (following.trim() === "") {
        index += 1;
        continue;
      }
      const followingItem = ITEM.exec(following);
      if (followingItem !== null && leadingSpaces(following) === baseIndent) index += 1;
      break;
    }
  }

  return {
    block: { kind: "list", ordered, start: listStart, items },
    next: index,
  };
}

function parseBlocks(lines: string[]): RichBlock[] {
  const blocks: RichBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const closing = fence[1] === "~~~" ? /^\s*~~~+\s*$/ : /^\s*```+\s*$/;
      const code: string[] = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        index += 1;
        if (closing.test(current)) break;
        code.push(current);
      }
      blocks.push({ kind: "code", lang: (fence[2] ?? "").trim(), text: code.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({
        kind: "heading",
        level: (heading[1] ?? "#").length,
        spans: parseInline(heading[2] ?? ""),
      });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    const quote = QUOTE.exec(line);
    if (quote !== null) {
      const quoted: string[] = [];
      while (index < lines.length) {
        const current = QUOTE.exec(lines[index] ?? "");
        if (current === null) break;
        quoted.push(current[1] ?? "");
        index += 1;
      }
      blocks.push({ kind: "quote", blocks: parseBlocks(quoted) });
      continue;
    }

    const table = parseTable(lines, index);
    if (table !== null) {
      blocks.push(table.block);
      index = table.next;
      continue;
    }

    const item = ITEM.exec(line);
    if (item !== null) {
      const parsed = parseList(lines, index, (item[1] ?? "").length, /^\d/.test(item[2] ?? "-"));
      blocks.push(parsed.block);
      index = parsed.next;
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (current.trim() === "") break;
      if (paragraph.length > 0 && startsBlock(lines, index)) break;
      paragraph.push(current.trimEnd());
      index += 1;
    }
    blocks.push({ kind: "paragraph", spans: parseInline(paragraph.join("\n")) });
  }

  return blocks;
}

/** Split a reply into headings, lists, tables, quotes, code and paragraphs. */
export function parseRichText(text: string): RichBlock[] {
  return parseBlocks(text.split(/\r?\n/));
}

function renderSpans(spans: InlineSpan[], keyPrefix: string): ReactNode[] {
  return spans.map((span, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (span.kind) {
      case "text":
        return span.text;
      case "code":
        return (
          <code key={key} className="msg-inline-code">
            {span.text}
          </code>
        );
      case "strong":
        return <strong key={key}>{renderSpans(span.spans, key)}</strong>;
      case "em":
        return <em key={key}>{renderSpans(span.spans, key)}</em>;
      case "strike":
        return <del key={key}>{renderSpans(span.spans, key)}</del>;
      case "link":
        return (
          <a
            key={key}
            className="msg-link"
            href={span.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderSpans(span.spans, key)}
          </a>
        );
    }
  });
}

/** Whether the streaming caret can sit inside this block's own text. */
function takesCaret(block: RichBlock | undefined): boolean {
  if (block === undefined) return false;
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return true;
    case "list": {
      const lastItem = block.items[block.items.length - 1];
      return takesCaret(lastItem?.blocks[lastItem.blocks.length - 1]);
    }
    case "quote":
      return takesCaret(block.blocks[block.blocks.length - 1]);
    default:
      return false;
  }
}

function caretNode(key: string): ReactNode {
  return <span key={key} className="stream-caret" aria-hidden="true" />;
}

function renderBlock(block: RichBlock, key: string, caret: boolean): ReactNode {
  switch (block.kind) {
    case "paragraph":
      return (
        <p key={key} className="msg-paragraph">
          {renderSpans(block.spans, key)}
          {caret && caretNode(`${key}-caret`)}
        </p>
      );
    case "heading":
      return (
        <div
          key={key}
          className="msg-heading"
          role="heading"
          aria-level={block.level}
          data-level={block.level}
        >
          {renderSpans(block.spans, key)}
          {caret && caretNode(`${key}-caret`)}
        </div>
      );
    case "code":
      return (
        <pre key={key} className="msg-code">
          <code>{block.text}</code>
        </pre>
      );
    case "rule":
      return <hr key={key} className="msg-rule" />;
    case "table":
      return (
        <div key={key} className="msg-table-wrap">
          <table className="msg-table">
            <thead>
              <tr>
                {block.header.map((cell, column) => {
                  const align = block.align[column] ?? null;
                  return (
                    <th key={column} className={align === null ? undefined : `is-${align}`}>
                      {renderSpans(cell, `${key}-h${column}`)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, column) => {
                    const align = block.align[column] ?? null;
                    return (
                      <td key={column} className={align === null ? undefined : `is-${align}`}>
                        {renderSpans(cell, `${key}-r${rowIndex}c${column}`)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "list": {
      const items = block.items.map((item, itemIndex) => (
        <li key={itemIndex}>
          {renderBlocks(item.blocks, caret && itemIndex === block.items.length - 1)}
        </li>
      ));
      return block.ordered ? (
        <ol key={key} className="msg-list" start={block.start}>
          {items}
        </ol>
      ) : (
        <ul key={key} className="msg-list">
          {items}
        </ul>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="msg-quote">
          {renderBlocks(block.blocks, caret)}
        </blockquote>
      );
  }
}

function renderBlocks(blocks: RichBlock[], caret: boolean): ReactNode[] {
  const nodes = blocks.map((block, index) =>
    renderBlock(block, `b${index}`, caret && index === blocks.length - 1),
  );
  if (caret && !takesCaret(blocks[blocks.length - 1])) nodes.push(caretNode("caret"));
  return nodes;
}

export interface RichTextProps {
  text: string;
  /** Show the streaming caret at the end of the last block. */
  caret?: boolean;
}

/** Render a markdown reply. The caret is inline with the last line of text. */
export function RichText({ text, caret = false }: RichTextProps): ReactNode {
  const blocks = parseRichText(text);
  if (blocks.length === 0) return caret ? caretNode("caret") : null;
  return <>{renderBlocks(blocks, caret)}</>;
}
