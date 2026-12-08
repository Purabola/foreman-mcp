import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setOpusSettings } from "../../api.ts";
import { SettingsPickers } from "./SettingsPickers.tsx";

vi.mock("../../api.ts", () => ({
  setOpusSettings: vi.fn(),
}));

const settings = vi.mocked(setOpusSettings);

beforeEach(() => {
  settings.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("SettingsPickers", () => {
  it("shows the model and effort from the state", () => {
    render(<SettingsPickers project="p1" model={null} effort="high" permissionMode="auto" />);

    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("claude-opus-5-5");
    expect((screen.getByLabelText("Effort") as HTMLSelectElement).value).toBe("high");
  });

  it("saves a model change with only the model in the body and shows the message", async () => {
    settings.mockResolvedValue({ ok: true, message: "Restarted after the turn" });
    render(<SettingsPickers project="p1" model="claude-opus-5-5" effort="high" permissionMode="auto" />);

    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "claude-fable-5-2" } });

    await waitFor(() =>
      expect(settings).toHaveBeenCalledWith("p1", { model: "claude-fable-5-2" }),
    );
    expect(await screen.findByText("Restarted after the turn")).toBeTruthy();
  });

  it("saves an effort change with only the effort in the body", async () => {
    settings.mockResolvedValue({ ok: true, message: "Restarted now" });
    render(<SettingsPickers project="p1" model="claude-opus-5-5" effort="high" permissionMode="auto" />);

    fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "max" } });

    await waitFor(() => expect(settings).toHaveBeenCalledWith("p1", { effort: "max" }));
    expect(await screen.findByText("Restarted now")).toBeTruthy();
  });

  it("shows Auto/Ask and saves a permission change on its own", async () => {
    settings.mockResolvedValue({ ok: true, message: "Saved" });
    render(<SettingsPickers project="p1" model="claude-opus-5-5" effort="high" permissionMode="auto" />);

    const select = screen.getByLabelText("Permissions") as HTMLSelectElement;
    expect(select.value).toBe("auto");
    expect(select.title).toMatch(/^Auto: Claude Code's auto mode runs safe actions/);
    expect(screen.getByRole("option", { name: "Auto" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Ask" })).toBeTruthy();

    fireEvent.change(select, { target: { value: "manual" } });

    await waitFor(() =>
      expect(settings).toHaveBeenCalledWith("p1", { permissionMode: "manual" }),
    );
  });

  it("disables both pickers while saving", async () => {
    let finish!: (value: { ok: true; message: string }) => void;
    settings.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<SettingsPickers project="p1" model="claude-opus-5-5" effort="high" permissionMode="auto" />);

    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "claude-sonnet-5-5" } });

    await waitFor(() =>
      expect((screen.getByLabelText("Model") as HTMLSelectElement).disabled).toBe(true),
    );
    expect((screen.getByLabelText("Effort") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText("Permissions") as HTMLSelectElement).disabled).toBe(true);

    finish({ ok: true, message: "Saved" });
    await waitFor(() =>
      expect((screen.getByLabelText("Model") as HTMLSelectElement).disabled).toBe(false),
    );
  });

  it("shows the server error under the pickers", async () => {
    settings.mockRejectedValue(new Error("Opus process refused the model"));
    render(<SettingsPickers project="p1" model="claude-opus-5-5" effort="high" permissionMode="auto" />);

    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "claude-sonnet-5-5" } });

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Opus process refused the model"),
    );
  });
});
