import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Composer } from "./Composer.tsx";

afterEach(() => {
  cleanup();
});

function box(): HTMLTextAreaElement {
  return screen.getByLabelText("Message Opus") as HTMLTextAreaElement;
}

describe("Composer", () => {
  it("sends on Enter", async () => {
    const onSend = vi.fn(async () => {});
    render(<Composer placeholder="Message Opus" onSend={onSend} />);

    fireEvent.change(box(), { target: { value: "Check tm2" } });
    fireEvent.keyDown(box(), { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledWith("Check tm2"));
  });

  it("does not send or swallow Shift+Enter", () => {
    const onSend = vi.fn(async () => {});
    render(<Composer placeholder="Message Opus" onSend={onSend} />);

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
    render(<Composer placeholder="Message Opus" onSend={onSend} />);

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
    render(<Composer placeholder="Message Opus" onSend={onSend} />);

    fireEvent.change(box(), { target: { value: "Check tm2" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Opus is not built yet"));
    expect(box().value).toBe("Check tm2");
  });
});
