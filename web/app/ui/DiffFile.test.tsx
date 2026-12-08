import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { FileDiff } from "../../shared/types.ts";
import { LARGE_DIFF_LINES, DiffFile } from "./DiffFile.tsx";

afterEach(() => {
  cleanup();
});

function smallFile(): FileDiff {
  return {
    path: "web/app/store.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    binary: false,
    hunks: [
      {
        header: "@@ -10,3 +10,3 @@",
        lines: [
          { kind: "ctx", text: "const a = 1;", oldNo: 10, newNo: 10 },
          { kind: "del", text: "const b = 2;", oldNo: 11 },
          { kind: "add", text: "const b = 3;", newNo: 11 },
          { kind: "ctx", text: "export { a, b };", oldNo: 12, newNo: 12 },
        ],
      },
    ],
  };
}

function largeFile(): FileDiff {
  const lines = Array.from({ length: LARGE_DIFF_LINES + 1 }, (_unused, index) => ({
    kind: "add" as const,
    text: `added line ${index}`,
    newNo: index + 1,
  }));
  return {
    path: "web/app/app.css",
    status: "modified",
    additions: lines.length,
    deletions: 0,
    binary: false,
    hunks: [{ header: "@@ -0,0 +1,401 @@", lines }],
  };
}

describe("DiffFile", () => {
  it("renders line numbers and +/-, marks for a small hunk", () => {
    const { container } = render(<DiffFile file={smallFile()} />);

    expect(screen.getByText("@@ -10,3 +10,3 @@")).toBeTruthy();
    expect(screen.getByText("const b = 2;")).toBeTruthy();
    expect(screen.getByText("const b = 3;")).toBeTruthy();

    // Old and new numbers, each in its own column.
    const line = container.querySelector(".diff-line-del");
    expect(line?.querySelector(".diff-line-old")?.textContent).toBe("11");
    expect(line?.querySelector(".diff-line-new")?.textContent).toBe("");

    const added = container.querySelector(".diff-line-add");
    expect(added?.querySelector(".diff-line-old")?.textContent).toBe("");
    expect(added?.querySelector(".diff-line-new")?.textContent).toBe("11");

    expect(container.querySelector(".diff-line-del .diff-mark")?.textContent).toBe("-");
    expect(container.querySelector(".diff-line-add .diff-mark")?.textContent).toBe("+");
    expect(container.querySelector(".diff-line-ctx .diff-mark")?.textContent).toBe(" ");

    // Context lines carry both numbers.
    const context = container.querySelectorAll(".diff-line-ctx");
    expect(context[0].querySelector(".diff-line-old")?.textContent).toBe("10");
    expect(context[0].querySelector(".diff-line-new")?.textContent).toBe("10");
  });

  it("starts a large file collapsed and expands on demand", () => {
    render(<DiffFile file={largeFile()} />);

    expect(screen.getByText(`Large diff, ${LARGE_DIFF_LINES + 1} lines`)).toBeTruthy();
    expect(screen.queryByText("added line 0")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand" }));

    expect(screen.getByText("added line 0")).toBeTruthy();
    expect(screen.queryByText(`Large diff, ${LARGE_DIFF_LINES + 1} lines`)).toBeNull();
  });

  it("says a binary file is not shown", () => {
    const file: FileDiff = {
      path: "web/public/logo.png",
      status: "added",
      additions: 0,
      deletions: 0,
      binary: true,
      hunks: [],
    };
    render(<DiffFile file={file} />);

    expect(screen.getByText("Binary file, not shown")).toBeTruthy();
    expect(screen.getByText("ADDED")).toBeTruthy();
  });
});
