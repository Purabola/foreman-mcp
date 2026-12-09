import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { isSafeHref, parseInline, parseRichText, RichText } from "./markdown.tsx";

afterEach(() => {
  cleanup();
});

describe("parseInline", () => {
  it("turns single-backtick runs into code spans", () => {
    expect(parseInline("Run `npm test` again")).toEqual([
      { kind: "text", text: "Run " },
      { kind: "code", text: "npm test" },
      { kind: "text", text: " again" },
    ]);
  });

  it("keeps an unclosed backtick as text", () => {
    expect(parseInline("a `b")).toEqual([{ kind: "text", text: "a `b" }]);
  });

  it("reads bold, italic and struck text", () => {
    expect(parseInline("**bold** and *soft* and ~~gone~~")).toEqual([
      { kind: "strong", spans: [{ kind: "text", text: "bold" }] },
      { kind: "text", text: " and " },
      { kind: "em", spans: [{ kind: "text", text: "soft" }] },
      { kind: "text", text: " and " },
      { kind: "strike", spans: [{ kind: "text", text: "gone" }] },
    ]);
  });

  it("leaves snake_case and a lone star alone", () => {
    expect(parseInline("task_id and 2 * 3")).toEqual([
      { kind: "text", text: "task_id and 2 * 3" },
    ]);
  });

  it("reads a link and refuses a script target", () => {
    expect(parseInline("see [the docs](https://example.com/x)")).toEqual([
      { kind: "text", text: "see " },
      {
        kind: "link",
        href: "https://example.com/x",
        spans: [{ kind: "text", text: "the docs" }],
      },
    ]);
    expect(parseInline("[x](javascript:alert)")).toEqual([{ kind: "text", text: "x" }]);
    expect(isSafeHref("https://example.com")).toBe(true);
    expect(isSafeHref("javascript:alert(1)")).toBe(false);
  });
});

describe("parseRichText", () => {
  it("keeps plain text and its line breaks in one paragraph", () => {
    expect(parseRichText("first line\nsecond line")).toEqual([
      {
        kind: "paragraph",
        spans: [{ kind: "text", text: "first line\nsecond line" }],
      },
    ]);
  });

  it("splits paragraphs on blank lines", () => {
    const blocks = parseRichText("one\n\ntwo");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      kind: "paragraph",
      spans: [{ kind: "text", text: "one" }],
    });
    expect(blocks[1]).toEqual({
      kind: "paragraph",
      spans: [{ kind: "text", text: "two" }],
    });
  });

  it("reads ATX headings by level instead of printing the hashes", () => {
    expect(parseRichText("## What is on the branch\n\ntext")).toEqual([
      { kind: "heading", level: 2, spans: [{ kind: "text", text: "What is on the branch" }] },
      { kind: "paragraph", spans: [{ kind: "text", text: "text" }] },
    ]);
  });

  it("takes a fenced block with its language", () => {
    expect(parseRichText("Run this:\n```sh\nnpm test\n```\nThen check.")).toEqual([
      { kind: "paragraph", spans: [{ kind: "text", text: "Run this:" }] },
      { kind: "code", lang: "sh", text: "npm test" },
      { kind: "paragraph", spans: [{ kind: "text", text: "Then check." }] },
    ]);
  });

  it("closes an unclosed fence at the end of the text", () => {
    expect(parseRichText("```\nstill code")).toEqual([
      { kind: "code", lang: "", text: "still code" },
    ]);
  });

  it("reads unordered and ordered lists, with nesting", () => {
    const blocks = parseRichText("- one\n- two\n  - nested\n\n1. first\n2. second");
    expect(blocks).toHaveLength(2);

    const unordered = blocks[0];
    expect(unordered?.kind).toBe("list");
    if (unordered?.kind !== "list") return;
    expect(unordered.ordered).toBe(false);
    expect(unordered.items).toHaveLength(2);
    expect(unordered.items[0]?.blocks).toEqual([
      { kind: "paragraph", spans: [{ kind: "text", text: "one" }] },
    ]);
    const nested = unordered.items[1]?.blocks[1];
    expect(nested?.kind).toBe("list");

    const ordered = blocks[1];
    expect(ordered?.kind === "list" ? ordered.start : 0).toBe(1);
    expect(ordered?.kind === "list" ? ordered.ordered : false).toBe(true);
  });

  it("reads a table with its header and alignment row", () => {
    const blocks = parseRichText(
      "| task | state |\n| --- | ---: |\n| tm1 | done |\n| tm2 | running |",
    );
    expect(blocks).toHaveLength(1);
    const table = blocks[0];
    expect(table?.kind).toBe("table");
    if (table?.kind !== "table") return;
    expect(table.header.flat().map((span) => (span.kind === "text" ? span.text : ""))).toEqual([
      "task",
      "state",
    ]);
    expect(table.align).toEqual([null, "right"]);
    expect(table.rows).toHaveLength(2);
  });

  it("reads block quotes and horizontal rules", () => {
    const blocks = parseRichText("> quoted line\n> second\n\n---\n\nafter");
    expect(blocks.map((block) => block.kind)).toEqual(["quote", "rule", "paragraph"]);
    const quote = blocks[0];
    expect(quote?.kind === "quote" ? quote.blocks[0]?.kind : "").toBe("paragraph");
  });
});

describe("RichText", () => {
  it("renders inline code and fenced blocks as elements", () => {
    const { container } = render(<RichText text={"Try `tsc` first:\n```\nnpm test\n```"} />);
    expect(container.querySelectorAll("code")).toHaveLength(2);
    expect(container.querySelector(".msg-code")?.textContent).toBe("npm test");
  });

  it("renders headings, lists and tables as elements, not raw markdown", () => {
    const text = [
      "## What is on the branch",
      "",
      "- **task/**: the specs",
      "- the code",
      "",
      "| file | lines |",
      "| --- | --- |",
      "| markdown.tsx | 340 |",
    ].join("\n");
    const { container } = render(<RichText text={text} />);

    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("What is on the branch");
    expect(container.querySelectorAll("ul.msg-list > li")).toHaveLength(2);
    expect(container.querySelector("li strong")?.textContent).toBe("task/");
    expect(container.querySelector("table.msg-table")).toBeTruthy();
    expect(container.querySelectorAll("th")).toHaveLength(2);
    expect(container.querySelectorAll("tbody td")).toHaveLength(2);
    expect(container.querySelector(".msg-table-wrap")).toBeTruthy();
    expect(container.textContent).not.toContain("##");
    expect(container.textContent).not.toContain("**");
    expect(container.textContent).not.toContain("| ---");
  });

  it("opens links in a new tab with rel=noopener", () => {
    const { container } = render(<RichText text={"see [docs](https://example.com/a)"} />);
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/a");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("renders a block quote and a rule", () => {
    const { container } = render(<RichText text={"> a note\n\n---"} />);
    expect(container.querySelector("blockquote.msg-quote")?.textContent).toContain("a note");
    expect(container.querySelector("hr.msg-rule")).toBeTruthy();
  });

  it("keeps the caret inline with the last line while streaming", () => {
    const { container } = render(<RichText text={"half a sen"} caret />);
    const paragraph = container.querySelector("p.msg-paragraph");
    expect(paragraph?.querySelector(".stream-caret")).toBeTruthy();
  });

  it("renders HTML-looking text as text, never as markup", () => {
    const { container } = render(
      <RichText text={'<script>alert("x")</script>\n\n### <b>bold</b>'} />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain('<script>alert("x")</script>');
    expect(container.textContent).toContain("<b>bold</b>");
  });
});
