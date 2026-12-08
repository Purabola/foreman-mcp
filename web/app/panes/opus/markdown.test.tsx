import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { parseInline, parseRichText, RichText } from "./markdown.tsx";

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
});

describe("RichText", () => {
  it("renders inline code and fenced blocks as elements", () => {
    const { container } = render(<RichText text={"Try `tsc` first:\n```\nnpm test\n```"} />);
    expect(container.querySelectorAll("code")).toHaveLength(2);
    expect(container.querySelector(".msg-code")?.textContent).toBe("npm test");
  });

  it("renders HTML-looking text as text, never as markup", () => {
    const { container } = render(<RichText text={'<script>alert("x")</script>\nstill text'} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain('<script>alert("x")</script>');
  });
});
