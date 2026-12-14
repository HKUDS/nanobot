import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";

import {
  installSettingsViewTestHooks, renderSettingsView, requestMutationMock, settingsPayload,
} from "@/tests/settings-test-utils";

const path = "agents.defaults.session_ttl_minutes";

function setup(minutes = 720) {
  let persisted = {
    ...settingsPayload(),
    runtime_config: { [path]: minutes },
  };
  requestMutationMock.mockReset().mockImplementation(async (_action, { values }) => {
    persisted = { ...persisted, requires_restart: true,
      runtime_config: { ...persisted.runtime_config, ...values } };
    return persisted;
  });
  renderSettingsView({ initialSection: "runtime", initialSettings: persisted, onRestart: vi.fn() });
  return () => persisted;
}

function resetSubtest() {
  cleanup();
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.useRealTimers();
  requestMutationMock.mockReset();
}

const input = () => screen.getByRole("textbox", { name: "Idle timeout" });
const toggle = () => screen.getByRole("switch", { name: "Auto-compact idle sessions" });

function edit(next: string) {
  fireEvent.focus(input());
  fireEvent.change(input(), { target: { value: next } });
}

function expectSaved(minutes: number) {
  expect(requestMutationMock).toHaveBeenLastCalledWith(
    "settings.runtime_config.update", { values: { [path]: minutes } }, 20_000,
  );
}

describe("Idle compaction settings", () => {
  installSettingsViewTestHooks();

  it("reads saved durations, commits minutes on blur with precision, and saves when focus leaves Cancel", async () => {
    for (const minutes of [15, 720, 0]) {
      setup(minutes);
      const sessions = within(screen.getByRole("region", { name: "Sessions" }));
      expect(sessions.getByRole("switch", { name: "Auto-compact idle sessions" }), String(minutes)).toHaveAttribute(
        "aria-checked", String(minutes > 0),
      );
      if (minutes) expect(input(), String(minutes)).toHaveValue(String(minutes));
      else expect(screen.queryByRole("textbox", { name: "Idle timeout" }), String(minutes)).not.toBeInTheDocument();
      resetSubtest();
    }

    const persisted = setup(15);
    vi.useFakeTimers();
    edit("721");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(requestMutationMock).not.toHaveBeenCalled();
    vi.useRealTimers();
    fireEvent.blur(input());
    await waitFor(() => expectSaved(721));
    await waitFor(() => expect(input()).toBeEnabled());
    expect(screen.getAllByText("Changes take effect after restart").length).toBeGreaterThan(0);
    cleanup();
    renderSettingsView({ initialSection: "runtime", initialSettings: persisted() });
    expect(input()).toHaveValue("721");
    resetSubtest();

    setup();
    const user = userEvent.setup();
    await user.click(input());
    await user.clear(input());
    await user.type(input(), "37");
    await user.tab();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(requestMutationMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("heading", { name: "Sessions" }));
    await waitFor(() => expectSaved(37));
  });

  it("toggles idle compaction off and on, enables disabled defaults, and accepts zero on Enter", async () => {
    setup();
    fireEvent.click(toggle());
    await waitFor(() => expectSaved(0));
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Idle timeout" })).not.toBeInTheDocument();
    fireEvent.click(toggle());
    await waitFor(() => expectSaved(720));
    expect(input()).toHaveValue("720");
    resetSubtest();

    setup(0);
    fireEvent.click(toggle());
    await waitFor(() => expectSaved(15));
    expect(input()).toHaveValue("15");
    resetSubtest();

    setup();
    edit("0");
    expect(input()).toHaveValue("0");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expectSaved(0));
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Idle timeout" })).not.toBeInTheDocument();
  });

  it("retains invalid duration inputs without saving", async () => {
    for (const next of ["", "-1", "1.5", "1e3", "9007199254740992"]) {
      setup();
      edit(next);
      fireEvent.blur(input());
      expect(await screen.findByText("Enter a non-negative whole number of minutes."), next).toBeVisible();
      expect(input(), next).toHaveValue(next);
      expect(input(), next).toHaveAttribute("aria-invalid", "true");
      expect(requestMutationMock, next).not.toHaveBeenCalled();
      resetSubtest();
    }
  });

  it("preserves drafts on failed saves for retry and cancels focused drafts or failed toggles", async () => {
    setup();
    requestMutationMock.mockRejectedValueOnce(new Error("Could not save settings"));
    edit("37");
    fireEvent.blur(input());
    expect(await screen.findByText("Could not save settings")).toBeVisible();
    expect(input()).toHaveValue("37");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
    expectSaved(37);
    await waitFor(() => expect(screen.queryByText("Could not save settings")).not.toBeInTheDocument());
    resetSubtest();

    for (const next of ["37", "0"]) {
      setup();
      const user = userEvent.setup();
      await user.click(input());
      await user.clear(input());
      await user.type(input(), next);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(input(), next).toHaveValue("720");
      expect(requestMutationMock, next).not.toHaveBeenCalled();
      resetSubtest();
    }

    setup();
    requestMutationMock.mockRejectedValueOnce(new Error("Could not save settings"));
    fireEvent.click(toggle());
    expect(await screen.findByText("Could not save settings")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(toggle()).toBeChecked();
    expect(input()).toHaveValue("720");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
  });
});
