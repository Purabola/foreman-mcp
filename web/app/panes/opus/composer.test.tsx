import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Attachment } from "../../../shared/types.ts";
import { Composer } from "./Composer.tsx";

afterEach(() => {
  cleanup();
});

function box(): HTMLTextAreaElement {
  return screen.getByLabelText("Message Opus") as HTMLTextAreaElement;
}

function fileInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('input[type="file"]');
  if (input === null) throw new Error("file input missing");
  return input as HTMLInputElement;
}

function textFile(name = "notes.txt"): File {
  return new File(["hello"], name, { type: "text/plain" });
}

function attachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att-1",
    name: "notes.txt",
    type: "text/plain",
    size: 5,
    path: "/tmp/notes.txt",
    isImage: false,
    ...overrides,
  };
}

describe("Composer", () => {
  it("sends on Enter", async () => {
    const onSend = vi.fn(async () => {});
    render(<Composer placeholder="Message Opus" onUpload={vi.fn()} onSend={onSend} />);

    fireEvent.change(box(), { target: { value: "Check tm2" } });
    fireEvent.keyDown(box(), { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledWith("Check tm2", []));
  });

  it("does not send or swallow Shift+Enter", () => {
    const onSend = vi.fn(async () => {});
    render(<Composer placeholder="Message Opus" onUpload={vi.fn()} onSend={onSend} />);

    fireEvent.change(box(), { target: { value: "First line" } });
    const notPrevented = fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });

    expect(onSend).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true);
  });

  it("disables Send while sending and clears the text on success", async () => {
    let finish!: () => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(<Composer placeholder="Message Opus" onUpload={vi.fn()} onSend={onSend} />);

    fireEvent.change(box(), { target: { value: "Check tm2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);

    finish();
    await waitFor(() => expect(box().value).toBe(""));
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps the text and shows the error above the box when sending fails", async () => {
    const onSend = vi.fn(async () => {
      throw new Error("Opus is not built yet");
    });
    render(<Composer placeholder="Message Opus" onUpload={vi.fn()} onSend={onSend} />);

    fireEvent.change(box(), { target: { value: "Check tm2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Opus is not built yet"));
    expect(box().value).toBe("Check tm2");
  });

  it("uploads a picked file at once and shows it as a ready chip", async () => {
    const onUpload = vi.fn(async () => attachment());
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={vi.fn(async () => {})} />,
    );
    const file = textFile();

    fireEvent.change(fileInput(container), { target: { files: [file] } });

    await waitFor(() => expect(screen.getByText("ready")).toBeTruthy());
    expect(onUpload).toHaveBeenCalledWith(file);
    expect(screen.getByText("notes.txt")).toBeTruthy();
    expect(screen.getByText("5 B")).toBeTruthy();
  });

  it("shows the error text when an upload fails", async () => {
    const onUpload = vi.fn(async () => {
      throw new Error("disk full");
    });
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={vi.fn(async () => {})} />,
    );

    fireEvent.change(fileInput(container), { target: { files: [textFile()] } });

    await waitFor(() => expect(screen.getByText("error: disk full")).toBeTruthy());
  });

  it("removes a chip with its remove button", async () => {
    const onUpload = vi.fn(async () => attachment());
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={vi.fn(async () => {})} />,
    );

    fireEvent.change(fileInput(container), { target: { files: [textFile()] } });
    await waitFor(() => expect(screen.getByText("notes.txt")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    expect(screen.queryByText("notes.txt")).toBeNull();
  });

  it("revokes the image preview URL on remove", async () => {
    const create = vi.fn(() => "blob:preview");
    const revoke = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { value: create, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revoke, configurable: true });

    const onUpload = vi.fn(async () =>
      attachment({ name: "shot.png", type: "image/png", isImage: true }),
    );
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={vi.fn(async () => {})} />,
    );
    const image = new File(["img"], "shot.png", { type: "image/png" });

    fireEvent.change(fileInput(container), { target: { files: [image] } });
    await waitFor(() => expect(screen.getByText("shot.png")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Remove shot.png" }));
    expect(revoke).toHaveBeenCalledWith("blob:preview");
  });

  it("sends the ready attachment ids and clears the chips", async () => {
    const onUpload = vi.fn(async () => attachment());
    const onSend = vi.fn(async () => {});
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={onSend} />,
    );

    fireEvent.change(fileInput(container), { target: { files: [textFile()] } });
    await waitFor(() => expect(screen.getByText("ready")).toBeTruthy());

    fireEvent.change(box(), { target: { value: "Look at this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith("Look at this", ["att-1"]));
    expect(screen.queryByText("notes.txt")).toBeNull();
  });

  it("blocks Send while an upload is pending", async () => {
    const onUpload = vi.fn(() => new Promise<Attachment>(() => {}));
    const onSend = vi.fn(async () => {});
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={onSend} />,
    );

    fireEvent.change(fileInput(container), { target: { files: [textFile()] } });
    await waitFor(() => expect(screen.getByText("uploading")).toBeTruthy());

    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends attachments with no text using the fallback message", async () => {
    const onUpload = vi.fn(async () => attachment());
    const onSend = vi.fn(async () => {});
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={onSend} />,
    );

    fireEvent.change(fileInput(container), { target: { files: [textFile()] } });
    await waitFor(() => expect(screen.getByText("ready")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith("See the attached files.", ["att-1"]),
    );
  });

  it("rejects a file over 20 MB before uploading", async () => {
    const onUpload = vi.fn(async () => attachment());
    const { container } = render(
      <Composer placeholder="Message Opus" onUpload={onUpload} onSend={vi.fn(async () => {})} />,
    );
    const huge = textFile("huge.zip");
    Object.defineProperty(huge, "size", { value: 21 * 1024 * 1024 });

    fireEvent.change(fileInput(container), { target: { files: [huge] } });

    expect(screen.getByText("error: Larger than the 20 MB limit.")).toBeTruthy();
    expect(onUpload).not.toHaveBeenCalled();
  });
});
