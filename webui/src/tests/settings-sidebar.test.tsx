import { useState, type ComponentProps } from "react";
import { act, cleanup, render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SettingsSidebar } from "@/components/settings/SettingsSidebar";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ConnectionStatus, SettingsPayload } from "@/lib/types";
import { installSettingsViewTestHooks, renderSettingsView, requestMutationMock, settingsPayload } from "@/tests/settings-test-utils";
import { RuntimeConfigSettings, useRuntimeConfigSettings } from "@/components/settings/system/RuntimeConfigSettings";
import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import type { SettingsExitGuard } from "@/components/settings/contracts";
import { NumberInput } from "@/components/settings/shared/SettingsControls";
import { ReasoningEffortPicker } from "@/components/settings/models/ReasoningEffortPicker";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

describe("settings-sidebar", () => {
  function mockMobileMedia() {
    const target = new EventTarget();
    const media = {
      matches: true,
      media: "(max-width: 1023px)",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    };
    vi.stubGlobal("matchMedia", vi.fn(() => media));
    return (matches: boolean) => act(() => {
      media.matches = matches;
      target.dispatchEvent(new Event("change"));
    });
  }

  function Sidebar(props: Partial<ComponentProps<typeof SettingsSidebar>>) {
    const [section, setSection] = useState(props.activeSection ?? "models");
    return <SettingsSidebar activeSection={section} onSelectSection={setSection}
      onBackToChat={() => {}} {...props} />;
  }

  describe("Devices navigation", () => {
    installSettingsViewTestHooks();

    it.each([false, true])("offers Devices only for a capable gateway (mobile: %s)", async mobile => {
      if (mobile) mockMobileMedia();
      const options = { initialSection: "runtime" as const, initialSettings: settingsPayload() };
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const open = async () => {
        if (mobile) await user.click(screen.getByRole("button", { name: "Settings: System" }));
        await screen.findByRole(mobile ? "menuitem" : "button", { name: "System" });
      };
      const entry = () => screen.queryByRole(mobile ? "menuitem" : "button", { name: "Devices" });
      renderSettingsView(options);
      await open();
      expect(entry()).toBeNull();
      cleanup();
      renderSettingsView({ ...options, webuiCapabilities: ["webui.mobile-devices.v1"] });
      await open();
      expect(entry()).toBeVisible();
    });
  });

  describe("Stop the current gateway from settings", () => {
    installSettingsViewTestHooks();

    it.each([false, true])("requires confirmation, then sends one request (mobile: %s)", async (mobile) => {
      if (mobile) mockMobileMedia();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      requestMutationMock.mockResolvedValue({ status: "stopping" });
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload(),
        webuiCapabilities: ["webui.gateway-stop.v1"] });
      const open = async () => {
        if (mobile) await user.click(screen.getByRole("button", { name: "Settings: Appearance" }));
        await user.click(screen.getByRole(mobile ? "menuitem" : "button", { name: "Shutdown" }));
        return screen.getByRole("alertdialog", { name: "Shut down nanobot?" });
      };
      const dialog = await open();
      expect(dialog).toHaveAccessibleDescription("This disconnects you and anyone else using this nanobot.");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(requestMutationMock).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByRole("button", { name: mobile ? "Settings: Appearance" : "Shutdown" })).toHaveFocus());
      await user.click(within(await open()).getByRole("button", { name: "Shutdown" }));
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      expect(requestMutationMock).toHaveBeenCalledWith("gateway.stop", {}, expect.any(Number));
      expect(await screen.findByText("Shutting down…")).toBeVisible();
    });

    it("drops an open confirmation when the connection changes", async () => {
      const handlers = new Set<(status: ConnectionStatus) => void>();
      const client = {
        status: "open" as ConnectionStatus, requestMutation: requestMutationMock,
        onStatus(handler: (status: ConnectionStatus) => void) {
          handlers.add(handler);
          handler(this.status);
          return () => handlers.delete(handler);
        },
      };
      const changeStatus = (status: ConnectionStatus) => act(() => {
        client.status = status;
        handlers.forEach(handler => handler(status));
      });
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload(),
        webuiCapabilities: ["webui.gateway-stop.v1"], client: client as unknown as NanobotClient });
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Shutdown" }));
      expect(screen.getByRole("alertdialog")).toBeVisible();
      changeStatus("closed");
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Shutdown" })).not.toBeInTheDocument();
      changeStatus("open");
      expect(screen.getByRole("button", { name: "Shutdown" })).toBeEnabled();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(requestMutationMock).not.toHaveBeenCalled();
    });

    it("omits the action for unsupported hosts and allows a new confirmation after rejection", async () => {
      const options = { initialSection: "appearance" as const, initialSettings: settingsPayload() };
      renderSettingsView(options);
      expect(screen.queryByRole("button", { name: "Shutdown" })).not.toBeInTheDocument();
      cleanup();
      requestMutationMock.mockRejectedValue(new Error("Unavailable"));
      renderSettingsView({ ...options, webuiCapabilities: ["webui.gateway-stop.v1"] });
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      await user.click(screen.getByRole("button", { name: "Shutdown" }));
      await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Shutdown" }));
      expect(await screen.findByText("Couldn’t confirm whether nanobot shut down.")).toBeVisible();
      expect(screen.getByRole("button", { name: "Shutdown" })).toBeEnabled();
      expect(screen.queryByText("Shutting down…")).not.toBeInTheDocument();
    });
  });

  describe("Settings navigation on mobile", () => {
    installSettingsViewTestHooks();

    it("opens a section menu from the single-row header, tracks capability subpages, and dismisses cleanly", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        mockMobileMedia();
        const restart = vi.fn();
        const back = vi.fn();
        render(<Sidebar onRestart={restart} onBackToChat={back} />);
        const header = screen.getByRole("complementary");
        expect(within(header).getAllByRole("button")).toHaveLength(2);
        const trigger = screen.getByRole("button", { name: "Settings: Models" });
        await user.click(trigger);
        const menu = screen.getByRole("menu", { name: "Settings sections" });
        expect(trigger).toHaveAttribute("aria-haspopup", "menu");
        expect(menu).toHaveAttribute("data-side", "bottom");
        expect(within(menu).getByRole("menuitem", { name: "Models" }))
          .toHaveAttribute("aria-current", "page");
        expect(within(menu).getByRole("menuitem", { name: "Restart" })).toBeVisible();
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
        await user.click(within(menu).getByRole("menuitem", { name: "Appearance" }));
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: "Settings: Appearance" })).toHaveFocus();
        expect(document.body.style.pointerEvents).not.toBe("none");
        expect(restart).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Back to chat" }));
        expect(back).toHaveBeenCalledOnce();
        cleanup();
      }

      {
        mockMobileMedia();
        render(<Sidebar activeSection="image" />);
        await user.click(screen.getByRole("button", { name: "Settings: Capabilities" }));
        expect(screen.getByRole("menuitem", { name: "Capabilities" }))
          .toHaveAttribute("aria-current", "page");
        expect(screen.queryByRole("menuitem", { name: "Restart" })).not.toBeInTheDocument();
        cleanup();
      }

      for (const method of ["trigger", "escape"] as const) {
        mockMobileMedia();
        render(<Sidebar />);
        const trigger = screen.getByRole("button", { name: "Settings: Models" });
        await user.click(trigger);
        expect(document.body.style.pointerEvents).not.toBe("none");
        if (method === "trigger") await user.click(trigger);
        else await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(trigger, method).toHaveFocus();
        expect(document.body.style.pointerEvents, method).not.toBe("none");
        cleanup();
      }

      {
        mockMobileMedia();
        const back = vi.fn();
        render(<Sidebar onBackToChat={back} />);
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        const backButton = screen.getByRole("button", { name: "Back to chat" });
        await user.click(backButton);
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(back).toHaveBeenCalledOnce();
        expect(backButton).toHaveFocus();
        expect(document.body.style.pointerEvents).not.toBe("none");
      }
    });

    it("supports keyboard, touch, and responsive mobile/desktop transitions", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        mockMobileMedia();
        render(<Sidebar />);
        screen.getByRole("button", { name: "Settings: Models" }).focus();
        await user.keyboard("{ArrowDown}");
        expect(screen.getByRole("menuitem", { name: "Overview" })).toHaveFocus();
        await user.keyboard("{ArrowDown}{Enter}");
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: "Settings: Usage" })).toHaveFocus();
        cleanup();
      }

      {
        mockMobileMedia();
        render(<Sidebar />);
        const tap = (target: HTMLElement) => user.pointer([
          { keys: "[TouchA>]", target }, { keys: "[/TouchA]", target },
        ]);
        await tap(screen.getByRole("button", { name: "Settings: Models" }));
        await tap(screen.getByRole("menuitem", { name: "System" }));
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: "Settings: System" })).toBeVisible();
        cleanup();
      }

      {
        const resize = mockMobileMedia();
        const restart = vi.fn();
        render(<Sidebar onRestart={restart} />);
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        resize(false);
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(document.body.style.pointerEvents).not.toBe("none");
        expect(screen.queryByRole("button", { name: "Settings: Models" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Models" })).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Restart" }));
        expect(restart).toHaveBeenCalledOnce();
        resize(true);
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Settings: Models" })).toBeVisible();
      }
    });

    it("handles restart states and Sign out actions in the mobile sidebar menu", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        mockMobileMedia();
        const restart = vi.fn();
        render(<Sidebar onRestart={restart} />);
        expect(screen.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        await user.click(screen.getByRole("menuitem", { name: "Restart" }));
        expect(restart).toHaveBeenCalledOnce();
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        expect(document.body.style.pointerEvents).not.toBe("none");
        cleanup();
      }

      {
        mockMobileMedia();
        const restart = vi.fn();
        const { rerender } = render(<Sidebar onRestart={restart} restartPending />);
        expect(screen.getByRole("status")).toHaveTextContent("Changes take effect after restart");
        await user.click(screen.getByRole("button", { name: "Restart" }));
        expect(restart).toHaveBeenCalledOnce();
        rerender(<Sidebar onRestart={restart} restartPending isRestarting />);
        const runningLabel = screen.getByRole("status").textContent!;
        expect(screen.getByRole("button", { name: runningLabel })).toBeDisabled();
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: runningLabel }))
          .toHaveAttribute("aria-disabled", "true");
        await user.keyboard("{Escape}");
        rerender(<Sidebar onRestart={restart} restartPending={false} />);
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
        cleanup();
      }

      {
        mockMobileMedia();
        const restart = vi.fn();
        const logout = vi.fn();
        render(<Sidebar onRestart={restart} onLogout={logout} />);
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        const menu = screen.getByRole("menu", { name: "Settings sections" });
        const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
        expect(items.slice(-2)).toEqual(["Restart", "Sign out"]);
        expect(within(menu).getByRole("menuitem", { name: "Sign out" }))
          .toHaveClass("text-sidebar-content", "focus:text-destructive");
        await user.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
        const logoutDialog = screen.getByRole("alertdialog", { name: "Sign out of nanobot?" });
        expect(logoutDialog).toHaveAccessibleDescription(
          "Signing out clears all local unsent drafts and closes all temporary chats in this browser.",
        );
        expect(logout).not.toHaveBeenCalled();
        await user.click(within(logoutDialog).getByRole("button", { name: "Cancel" }));
        expect(logout).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.getByRole("button", { name: "Settings: Models" })).toHaveFocus());
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        await user.click(within(screen.getByRole("menu", { name: "Settings sections" })).getByRole("menuitem", { name: "Sign out" }));
        await user.click(within(screen.getByRole("alertdialog", { name: "Sign out of nanobot?" })).getByRole("button", { name: "Sign out" }));
        expect(logout).toHaveBeenCalledOnce();
        expect(restart).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        cleanup();
      }

      {
        mockMobileMedia();
        const logout = vi.fn();
        const { rerender } = render(<Sidebar onRestart={vi.fn()} />);
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        expect(screen.queryByRole("menuitem", { name: "Sign out" })).not.toBeInTheDocument();
        await user.keyboard("{Escape}");

        rerender(<Sidebar onLogout={logout} />);
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        expect(screen.queryByRole("menuitem", { name: "Restart" })).not.toBeInTheDocument();
        await user.click(screen.getByRole("menuitem", { name: "Sign out" }));
        await user.click(within(screen.getByRole("alertdialog", { name: "Sign out of nanobot?" })).getByRole("button", { name: "Sign out" }));
        expect(logout).toHaveBeenCalledOnce();
        cleanup();
      }

      {
        const resize = mockMobileMedia();
        resize(false);
        const logout = vi.fn();
        render(<Sidebar onRestart={vi.fn()} onStopInstance={vi.fn()} onLogout={logout} />);
        const restartBtn = screen.getByRole("button", { name: "Restart" });
        const stopBtn = screen.getByRole("button", { name: "Shutdown" });
        const logoutBtn = screen.getByRole("button", { name: "Sign out" });
        for (const button of [stopBtn, logoutBtn]) {
          expect(button).toHaveClass("text-sidebar-content", "hover:text-destructive", "focus-visible:text-destructive");
        }
        expect(restartBtn.parentElement).toHaveClass("gap-2");
        expect(stopBtn.parentElement).toHaveClass("gap-2", "border-t");
        expect(stopBtn.parentElement).toBe(logoutBtn.parentElement);
        expect(stopBtn.parentElement).not.toBe(restartBtn.parentElement);
        await user.click(logoutBtn);
        const dialog = screen.getByRole("alertdialog", { name: "Sign out of nanobot?" });
        await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
        expect(logout).not.toHaveBeenCalled();
        await waitFor(() => expect(logoutBtn).toHaveFocus());
        await user.click(logoutBtn);
        await user.click(within(screen.getByRole("alertdialog", { name: "Sign out of nanobot?" })).getByRole("button", { name: "Sign out" }));
        expect(logout).toHaveBeenCalledOnce();
      }
    });

    it("leaves directly when only awaiting restart and guards Sign out on unsaved runtime changes", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      {
        mockMobileMedia();
        const back = vi.fn();
        renderSettingsView({ initialSection: "models", initialSettings: {
          ...settingsPayload(), requires_restart: true,
        }, onBackToChat: back });
        await user.click(screen.getByRole("button", { name: "Settings: Models" }));
        await user.click(screen.getByRole("menuitem", { name: "Appearance" }));
        await user.click(screen.getByRole("button", { name: "Back to chat" }));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(back).toHaveBeenCalledOnce();
        await waitFor(() => expect(document.body.style.pointerEvents).not.toBe("none"));
        cleanup();
      }

      {
        mockMobileMedia();
        const logout = vi.fn();
        renderSettingsView({
          initialSection: "advanced",
          initialSettings: {
            ...settingsPayload(),
            runtime_config: { "gateway.host": "127.0.0.1", "gateway.port": 18790 },
          },
          onLogout: logout,
        });
        const host = screen.getByRole("textbox", { name: "Gateway address" });
        await user.clear(host);
        await user.type(host, "0.0.0.0");
        await user.click(screen.getByRole("button", { name: "Settings: Advanced" }));
        await user.click(screen.getByRole("menuitem", { name: "Sign out" }));
        await user.click(within(screen.getByRole("alertdialog", { name: "Sign out of nanobot?" })).getByRole("button", { name: "Sign out" }));
        const dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
        expect(logout).not.toHaveBeenCalled();
        await user.click(within(dialog).getByRole("button", { name: "Discard changes" }));
        expect(logout).toHaveBeenCalledOnce();
      }
    });

    it("omits standalone workspace sections from both desktop sidebar and mobile menu", async () => {
      const resize = mockMobileMedia();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<Sidebar />);
      await user.click(screen.getByRole("button", { name: "Settings: Models" }));
      const menu = screen.getByRole("menu", { name: "Settings sections" });
      for (const label of ["Channels", "Apps", "Skills", "Automations"]) {
        expect(within(menu).queryByRole("menuitem", { name: label })).not.toBeInTheDocument();
      }
      resize(false);
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      for (const label of ["Channels", "Apps", "Skills", "Automations"]) {
        expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
      }
    });
  });
});

describe("settings-idle-compaction", () => {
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
        const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
});

describe("settings-sandbox", () => {
  function payload(): SettingsPayload {
    const base = settingsPayload();
    return { ...base, runtime_config: {
      "tools.exec.enable": true, "tools.exec.sandbox": "bwrap", "tools.exec.sandbox_launcher": "",
      "tools.exec.sandbox_ro_binds": [], "tools.exec.sandbox_rw_binds": [],
    }, advanced: { ...base.advanced, exec_sandbox_status: {
      state: "unavailable", reason: "launcher_missing", launcher: null, revision: "saved-one", supported_backend: "bwrap",
    } } };
  }

  const capability = ["webui.sandbox-settings.v1"];
  function open() {
    renderSettingsView({ initialSection: "advanced", initialSettings: payload(), webuiCapabilities: capability });
    return within(screen.getByRole("region", { name: "Command sandbox" }));
  }

  function resetSubtest() {
    cleanup();
    localStorage.removeItem("nanobot-webui.settings-preferences");
    requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  }

  describe("Saved sandbox settings", () => {
    installSettingsViewTestHooks();

    it("checks saved configuration explicitly and opens backend path editors without automatic mutations", async () => {
      const sandbox = open();
      expect(sandbox.getByText(/Bubblewrap \(bwrap\) was not found on the gateway/)).toBeVisible();
      expect(requestMutationMock).not.toHaveBeenCalled();
      requestMutationMock.mockResolvedValue({ sandbox: {
        ...payload().advanced.exec_sandbox_status, state: "passed", reason: "", launcher: "/usr/bin/bwrap",
      } });
      fireEvent.click(sandbox.getByRole("button", { name: "Check sandbox" }));
      expect(await sandbox.findByText("Basic check passed")).toBeVisible();
      expect(requestMutationMock).toHaveBeenCalledWith("settings.sandbox.check", {}, 20_000);
      expect(sandbox.getByText(/Restart the gateway/)).toBeVisible();
      resetSubtest();

      for (const [backend, launcher] of [
        ["bwrap", "Bubblewrap (bwrap)"],
        ["seatbelt", "macOS Seatbelt (sandbox-exec)"],
      ] as const) {
        const settings = payload();
        settings.runtime_config!["tools.exec.sandbox"] = backend;
        settings.advanced.exec_sandbox_status!.supported_backend = backend;
        renderSettingsView({ initialSection: "advanced", initialSettings: settings, webuiCapabilities: capability,
          focusTarget: "sandbox-launcher" });
        const region = within(screen.getByRole("region", { name: "Command sandbox" }));
        expect(region.getByRole("button", { name: "Advanced options" }), backend).toHaveAttribute("aria-expanded", "true");
        expect(region.getByRole("textbox", { name: "Trusted launcher path" }), backend).toHaveFocus();
        expect(region.getByRole("textbox", { name: "Trusted launcher path" }), backend).toHaveValue("");
        expect(region.getByText(/Usually leave this blank for system lookup of/), backend).toHaveTextContent(launcher);
        expect(requestMutationMock, backend).not.toHaveBeenCalled();
        resetSubtest();
      }
    });

    it("retains rejected launcher drafts with localized errors and clears saved overrides explicitly", async () => {
      const sandbox = open();
      fireEvent.click(sandbox.getByRole("button", { name: "Advanced options" }));
      const input = sandbox.getByRole("textbox", { name: "Trusted launcher path" });
      fireEvent.change(input, { target: { value: "/vol1/@apphome/nanobot/bin/bwrap" } });
      expect(sandbox.getByRole("button", { name: "Check sandbox" })).toBeDisabled();
      requestMutationMock.mockRejectedValueOnce(new Error("sandbox_launcher_unprotected_installation"));
      fireEvent.click(sandbox.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(sandbox.getAllByRole("alert")[0]).toHaveTextContent(/protected installation/));
      expect(input).toHaveValue("/vol1/@apphome/nanobot/bin/bwrap");
      expect(sandbox.queryByText("sandbox_launcher_unprotected_installation")).not.toBeInTheDocument();
      resetSubtest();

      const settings = payload();
      settings.runtime_config!["tools.exec.sandbox_launcher"] = "/opt/protected/bwrap";
      renderSettingsView({ initialSection: "advanced", initialSettings: settings, webuiCapabilities: capability });
      const region = within(screen.getByRole("region", { name: "Command sandbox" }));
      fireEvent.click(region.getByRole("button", { name: "Advanced options" }));
      fireEvent.change(region.getByRole("textbox", { name: "Trusted launcher path" }), { target: { value: "" } });
      requestMutationMock.mockResolvedValue(payload());
      fireEvent.click(region.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "tools.exec.sandbox_launcher": "" } }, 20_000));
    });

    it("requires confirmation before disabling and hides probe/launcher controls when unsupported or unadvertised", async () => {
      const sandbox = open();
      fireEvent.click(sandbox.getByRole("combobox", { name: "Command sandbox" }));
      fireEvent.click(screen.getByRole("option", { name: "No isolation" }));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep isolation" }));
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(sandbox.getByRole("combobox", { name: "Command sandbox" }));
      fireEvent.click(screen.getByRole("option", { name: "No isolation" }));
      const saved = payload();
      saved.runtime_config!["tools.exec.sandbox"] = "";
      saved.advanced.exec_sandbox_status = { ...saved.advanced.exec_sandbox_status!, state: "off", reason: "", revision: "saved-off" };
      requestMutationMock.mockResolvedValue(saved);
      fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Turn off isolation" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "tools.exec.sandbox": "" } }, 20_000));
      resetSubtest();

      renderSettingsView({ initialSection: "advanced", initialSettings: payload() });
      expect(screen.queryByRole("button", { name: "Check sandbox" })).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: "Trusted launcher path" })).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: "Command sandbox" })).toBeVisible();
      resetSubtest();

      const unsupported = payload();
      unsupported.advanced.exec_sandbox_status = { ...unsupported.advanced.exec_sandbox_status!, state: "unsupported", reason: "platform_unsupported", supported_backend: null };
      renderSettingsView({ initialSection: "advanced", initialSettings: unsupported, webuiCapabilities: capability });
      expect(screen.getByText("Not supported")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Check sandbox" })).not.toBeInTheDocument();
      resetSubtest();

      const unsupportedOff = payload();
      unsupportedOff.runtime_config!["tools.exec.sandbox"] = "";
      unsupportedOff.advanced.exec_sandbox_status = { ...unsupportedOff.advanced.exec_sandbox_status!, state: "off", reason: "", supported_backend: null };
      renderSettingsView({ initialSection: "advanced", initialSettings: unsupportedOff, webuiCapabilities: capability });
      expect(screen.getByText("This isolation method is not supported on the gateway’s operating system.")).toBeVisible();
      expect(screen.queryByText(/Choose an isolation method/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Check sandbox" })).not.toBeInTheDocument();
    });

    it("ignores a completed probe from a previous host and does not refocus the launcher on restart changes", async () => {
      let finish!: (response: unknown) => void;
      const first = { requestMutation: vi.fn(() => new Promise((resolve) => { finish = resolve; })) } as unknown as NanobotClient;
      const next = { requestMutation: vi.fn() } as unknown as NanobotClient;
      const settings = payload();
      function HostHarness({ client }: { client: NanobotClient }) {
        const state = useRuntimeConfigSettings(settings, client, () => {});
        return <RuntimeConfigSettings page="advanced" settings={settings} state={state} client={client} sandboxSupported isRestarting={false} remoteBrowserAccess={false} />;
      }
      const { rerender } = render(<HostHarness client={first} />);
      fireEvent.click(screen.getByRole("button", { name: "Check sandbox" }));
      rerender(<HostHarness client={next} />);
      finish({ sandbox: { ...settings.advanced.exec_sandbox_status, state: "passed", reason: "" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Check sandbox" })).not.toBeDisabled());
      expect(screen.queryByText("Basic check passed")).not.toBeInTheDocument();
      resetSubtest();

      const restartSettings = payload();
      const client = { requestMutation: vi.fn() } as unknown as NanobotClient;
      function RestartHarness({ restarting }: { restarting: boolean }) {
        const state = useRuntimeConfigSettings(restartSettings, client, () => {});
        return <><button>Keep focus here</button><RuntimeConfigSettings page="advanced" settings={restartSettings} state={state}
          client={client} sandboxSupported isRestarting={restarting} remoteBrowserAccess={false} focusTarget="sandbox-launcher" /></>;
      }
      const view = render(<RestartHarness restarting={false} />);
      expect(screen.getByRole("textbox", { name: "Trusted launcher path" })).toHaveFocus();
      const other = screen.getByRole("button", { name: "Keep focus here" });
      other.focus();
      view.rerender(<RestartHarness restarting />);
      expect(other).toHaveFocus();
      view.rerender(<RestartHarness restarting={false} />);
      expect(other).toHaveFocus();
    });

    it("submits launcher on Enter, supports Cancel, disables when shell is off, and renders single non-duplicated field-adjacent shell errors", async () => {
      const settings = payload();
      settings.runtime_config!["tools.exec.timeout"] = 60;
      settings.runtime_config!["tools.exec.path_prepend"] = "";
      settings.advanced.exec_max_runtime_limit = 86400;
      renderSettingsView({ initialSection: "advanced", initialSettings: settings, webuiCapabilities: capability });
      const sandbox = within(screen.getByRole("region", { name: "Command sandbox" }));
      fireEvent.click(sandbox.getByRole("button", { name: "Advanced options" }));

      const launcher = sandbox.getByRole("textbox", { name: "Trusted launcher path" });
      fireEvent.change(launcher, { target: { value: "/opt/custom/bwrap" } });
      fireEvent.click(sandbox.getByRole("button", { name: "Cancel" }));
      expect(launcher).toHaveValue("");
      expect(requestMutationMock).not.toHaveBeenCalled();

      fireEvent.change(launcher, { target: { value: "/opt/custom/bwrap" } });
      requestMutationMock.mockResolvedValueOnce({
        ...settings,
        runtime_config: { ...settings.runtime_config, "tools.exec.sandbox_launcher": "/opt/custom/bwrap" },
      });
      fireEvent.submit(launcher.closest("form")!);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.runtime_config.update", { values: { "tools.exec.sandbox_launcher": "/opt/custom/bwrap" } }, 20_000,
      ));

      const timeoutInput = sandbox.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
      fireEvent.change(timeoutInput, { target: { value: "86401" } });
      expect(sandbox.getAllByRole("alert")).toHaveLength(1);
      expect(sandbox.getByRole("alert")).toHaveTextContent("1 to 86,400");

      requestMutationMock.mockRejectedValueOnce(new Error("tools.exec.path_prepend: Invalid path"));
      const pathPrepend = sandbox.getByRole("textbox", { name: "PATH priority" });
      fireEvent.change(pathPrepend, { target: { value: "/bad/path" } });
      expect(await sandbox.findByText(/Invalid path/, {}, { timeout: 2000 })).toBeVisible();
      expect(sandbox.getAllByRole("alert")).toHaveLength(1);
      expect(sandbox.getByRole("alert")).toHaveTextContent("Invalid path");
      const describedIds = (pathPrepend.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
      expect(describedIds.length).toBeGreaterThanOrEqual(2);
      for (const id of describedIds) {
        expect(document.getElementById(id), `missing aria-describedby target #${id}`).not.toBeNull();
      }

      resetSubtest();
      const disabledShell = payload();
      disabledShell.runtime_config!["tools.exec.enable"] = false;
      renderSettingsView({ initialSection: "advanced", initialSettings: disabledShell, webuiCapabilities: capability });
      const disabledRegion = within(screen.getByRole("region", { name: "Command sandbox" }));
      fireEvent.click(disabledRegion.getByRole("button", { name: "Advanced options" }));
      expect(disabledRegion.getByRole("textbox", { name: "Trusted launcher path" })).toBeDisabled();
      expect(disabledRegion.getByRole("button", { name: "Save" })).toBeDisabled();
    });
  });
});

describe("settings-edit-completion", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  function Editor({ save, identity = "a", expose }: {
    save: (identity: string, value: string) => Promise<boolean>;
    identity?: string;
    expose?: (edits: EditCompletion) => void;
  }) {
    const [value, setValue] = useState("");
    const edits = useEditCompletion(value, value !== "", () => save(identity, value), value !== "invalid", identity);
    expose?.(edits);
    return <div onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
      <input aria-label="Draft" value={value} onChange={(event) => setValue(event.target.value)} />
      <button onClick={() => setValue("selected")}>Select</button>
      <button onClick={() => void edits.commit()}>Close</button>
    </div>;
  }

  async function resetSettingsSubtest() {
    cleanup();
    await act(async () => {});
    localStorage.removeItem("nanobot-webui.settings-preferences");
    vi.useRealTimers();
    requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  }

  describe("settings edit completion", () => {
    it("protects newer focus on picker close, holds drafts through pauses, deduplicates blur/close, and serializes discrete edits", async () => {
      vi.useFakeTimers();
      try {
        render(<Dialog open><DialogContent aria-describedby={undefined}><DialogTitle>Model</DialogTitle>
          <ReasoningEffortPicker token="test" provider={undefined} model="test" value="" onChange={() => {}} />
          <input aria-label="Next field" />
        </DialogContent></Dialog>);
        const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
        effort.focus();
        fireEvent.click(effort);
        const option = screen.getByRole("option", { name: "Default" });
        option.focus();
        fireEvent.click(option);
        screen.getByRole("dialog").focus();
        await act(async () => { vi.runOnlyPendingTimers(); });
        expect(effort).toHaveFocus();
        fireEvent.click(effort);
        const selected = screen.getByRole("option", { name: "Default" });
        selected.focus();
        fireEvent.click(selected);
        const next = screen.getByRole("textbox", { name: "Next field" });
        next.focus();
        await act(async () => { vi.runOnlyPendingTimers(); });
        expect(next).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
      cleanup();

      const pending = deferred<boolean>();
      const dedupSave = vi.fn(() => pending.promise);
      render(<Editor save={dedupSave} />);
      const dedupInput = screen.getByRole("textbox");
      fireEvent.focus(dedupInput);
      fireEvent.change(dedupInput, { target: { value: "first" } });
      await act(async () => { await new Promise((done) => setTimeout(done, 700)); });
      expect(dedupSave).not.toHaveBeenCalled();
      fireEvent.change(dedupInput, { target: { value: "latest" } });
      fireEvent.blur(dedupInput);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(dedupSave).toHaveBeenCalledWith("a", "latest"));
      expect(dedupSave).toHaveBeenCalledTimes(1);
      await act(async () => pending.resolve(true));
      cleanup();

      const first = deferred<boolean>();
      const serialSave = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(true);
      render(<Editor save={serialSave} />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      await waitFor(() => expect(serialSave).toHaveBeenCalledWith("a", "selected"));
      expect(serialSave).toHaveBeenCalledTimes(1);
      const serialInput = screen.getByRole("textbox");
      fireEvent.focus(serialInput);
      fireEvent.change(serialInput, { target: { value: "second" } });
      fireEvent.blur(serialInput);
      await act(async () => {});
      expect(serialSave).toHaveBeenCalledTimes(1);
      await act(async () => first.resolve(true));
      await waitFor(() => expect(serialSave).toHaveBeenLastCalledWith("a", "second"));
    });

    it("handles repeated-text edits, unmount flush, pending reverts, focused drafts after discrete saves, and object switches", async () => {
      const sameTextPending = deferred<boolean>();
      const sameTextSave = vi.fn().mockResolvedValueOnce(true).mockReturnValueOnce(sameTextPending.promise).mockResolvedValue(true);
      render(<Editor save={sameTextSave} />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      await waitFor(() => expect(sameTextSave).toHaveBeenCalledTimes(1));
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "different" } });
      fireEvent.blur(input);
      await waitFor(() => expect(sameTextSave).toHaveBeenCalledTimes(2));
      fireEvent.change(input, { target: { value: "selected" } });
      fireEvent.blur(input);
      await act(async () => sameTextPending.resolve(true));
      await waitFor(() => expect(sameTextSave).toHaveBeenCalledTimes(3));
      expect(sameTextSave).toHaveBeenLastCalledWith("a", "selected");
      cleanup();

      const unmountFirst = deferred<boolean>();
      const unmountSave = vi.fn().mockReturnValueOnce(unmountFirst.promise).mockResolvedValue(true);
      const unmountView = render(<Editor save={unmountSave} />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      await waitFor(() => expect(unmountSave).toHaveBeenCalledTimes(1));
      fireEvent.focus(screen.getByRole("textbox"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "unmounted" } });
      unmountView.unmount();
      await act(async () => unmountFirst.resolve(true));
      await waitFor(() => expect(unmountSave).toHaveBeenLastCalledWith("a", "unmounted"));
      cleanup();

      const revertFirst = deferred<boolean>();
      const revertSave = vi.fn().mockReturnValueOnce(revertFirst.promise).mockResolvedValue(true);
      render(<Editor save={revertSave} />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      await waitFor(() => expect(revertSave).toHaveBeenCalledTimes(1));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await act(async () => revertFirst.resolve(true));
      await waitFor(() => expect(revertSave).toHaveBeenLastCalledWith("a", ""));
      cleanup();

      const focusedFirst = deferred<boolean>();
      const focusedSave = vi.fn().mockReturnValueOnce(focusedFirst.promise).mockResolvedValue(true);
      render(<Editor save={focusedSave} />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      await waitFor(() => expect(focusedSave).toHaveBeenCalledWith("a", "selected"));
      fireEvent.focus(screen.getByRole("textbox"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "still typing" } });
      await act(async () => focusedFirst.resolve(true));
      expect(focusedSave).toHaveBeenCalledTimes(1);
      fireEvent.blur(screen.getByRole("textbox"));
      await waitFor(() => expect(focusedSave).toHaveBeenLastCalledWith("a", "still typing"));
      cleanup();

      const switchFirst = deferred<boolean>();
      const switchSave = vi.fn().mockReturnValueOnce(switchFirst.promise).mockResolvedValue(true);
      let edits!: EditCompletion;
      const switchView = render(<Editor save={switchSave} expose={(current) => { edits = current; }} />);
      fireEvent.focus(screen.getByRole("textbox"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "object-a" } });
      fireEvent.blur(screen.getByRole("textbox"));
      switchView.rerender(<Editor save={switchSave} identity="b" expose={(current) => { edits = current; }} />);
      fireEvent.focus(screen.getByRole("textbox"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "object-b" } });
      const completion = edits.commit();
      await waitFor(() => expect(switchSave).toHaveBeenCalledWith("a", "object-a"));
      await act(async () => switchFirst.resolve(true));
      expect(await completion).toBe(true);
      expect(switchSave).toHaveBeenLastCalledWith("b", "object-b");
    });

    it("retains empty numeric drafts and blocks completion for invalid or rejected drafts until retry", async () => {
      const numSave = vi.fn().mockResolvedValue(true);
      function NumericEditor() {
        const [value, setValue] = useState(1);
        const edits = useEditCompletion(value, value !== 1, () => numSave(value), Number.isFinite(value));
        return <div onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
          <NumberInput value={value} min={0} max={2} onChange={setValue} />
        </div>;
      }
      render(<NumericEditor />);
      const input = screen.getByRole("spinbutton");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.blur(input);
      await act(async () => {});
      expect(input).toHaveValue(null);
      expect(numSave).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "0" } });
      fireEvent.blur(input);
      await waitFor(() => expect(numSave).toHaveBeenCalledWith(0));
      cleanup();

      const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      let edits!: EditCompletion;
      render(<Editor save={save} expose={(current) => { edits = current; }} />);
      fireEvent.focus(screen.getByRole("textbox"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "invalid" } });
      expect(await edits.commit()).toBe(false);
      expect(save).not.toHaveBeenCalled();
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "valid" } });
      expect(await edits.commit()).toBe(false);
      expect(screen.getByRole("textbox")).toHaveValue("valid");
      expect(await edits.commit()).toBe(true);
      expect(save).toHaveBeenCalledTimes(2);
    });
  });

  describe("model editor completion boundaries", () => {
    installSettingsViewTestHooks();

    it("retains drafts across pauses/failed closes, failed advanced saves, and unchanged reasoning selections", async () => {
      const payload = settingsPayload();
      const saved = {
        ...payload,
        model_presets: payload.model_presets.map((preset) => ({ ...preset, name: "Renamed" })),
        model_call_order: ["Renamed"],
      };
      requestMutationMock.mockRejectedValueOnce(new Error("Save failed")).mockResolvedValueOnce(saved);
      renderSettingsView({ initialSection: "models", initialSettings: payload });
      fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
      const name = screen.getByRole("textbox", { name: "Preset name" });
      fireEvent.focus(name);
      fireEvent.change(name, { target: { value: "Renamed" } });
      await act(async () => { await new Promise((done) => setTimeout(done, 700)); });
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.blur(name);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("Renamed");
      expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent("Save failed");
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(requestMutationMock).toHaveBeenCalledTimes(2);
      await resetSettingsSubtest();

      requestMutationMock.mockRejectedValueOnce(new Error("Save failed"));
      renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
      fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
      fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
      const context = screen.getByRole("textbox", { name: "Context window" });
      fireEvent.focus(context);
      fireEvent.change(context, { target: { value: "500k" } });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
      expect(within(screen.getByRole("dialog", { name: "Advanced options" })).getByRole("alert")).toHaveTextContent("Save failed");
      expect(context).toHaveValue("500k");
      await resetSettingsSubtest();

      renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
      fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
      const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
      fireEvent.click(effort);
      fireEvent.click(await screen.findByRole("option", { name: "Default" }));
      fireEvent.focus(effort);
      fireEvent.change(effort, { target: { value: "m" } });
      await act(async () => {});
      expect(effort).toHaveValue("m");
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.blur(effort);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.model_configuration.update", { include_usage: false, name: "primary", reasoning_effort: "m" }, 20_000,
      ));
    });

    it("queues overlapping model renames and flushes/guards runtime config edits on exit", async () => {
      const revertPayload = settingsPayload();
      const revertFirst = deferred<ReturnType<typeof settingsPayload>>();
      requestMutationMock.mockReturnValueOnce(revertFirst.promise).mockResolvedValueOnce(revertPayload);
      renderSettingsView({ initialSection: "models", initialSettings: revertPayload });
      fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
      const revertName = screen.getByRole("textbox", { name: "Preset name" });
      fireEvent.focus(revertName);
      fireEvent.change(revertName, { target: { value: "First" } });
      fireEvent.blur(revertName);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
      fireEvent.focus(revertName);
      fireEvent.change(revertName, { target: { value: "primary" } });
      fireEvent.blur(revertName);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await act(async () => revertFirst.resolve({
        ...revertPayload, model_presets: revertPayload.model_presets.map((preset) => ({ ...preset, name: "First" })),
        model_call_order: ["First"],
      }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_configuration.update", { include_usage: false, name: "First", new_name: "primary" }, 20_000,
      ));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(screen.getByTestId("model-call-order-row-primary")).toBeInTheDocument();
      expect(requestMutationMock).toHaveBeenCalledTimes(2);
      await resetSettingsSubtest();

      const nextPayload = settingsPayload();
      const nextFirst = deferred<ReturnType<typeof settingsPayload>>();
      requestMutationMock.mockReturnValueOnce(nextFirst.promise).mockImplementationOnce(async (_action, args) => ({
        ...nextPayload,
        model_presets: nextPayload.model_presets.map((preset) => ({ ...preset, name: args.new_name })),
        model_call_order: [args.new_name],
      }));
      renderSettingsView({ initialSection: "models", initialSettings: nextPayload });
      fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
      const nextName = screen.getByRole("textbox", { name: "Preset name" });
      fireEvent.focus(nextName);
      fireEvent.change(nextName, { target: { value: "First" } });
      fireEvent.blur(nextName);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.focus(nextName);
      fireEvent.change(nextName, { target: { value: "Latest" } });
      await act(async () => nextFirst.resolve({
        ...nextPayload,
        model_presets: nextPayload.model_presets.map((preset) => ({ ...preset, name: "First" })),
        model_call_order: ["First"],
      }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.model_configuration.update", { include_usage: false, name: "First", new_name: "Latest" }, 20_000,
      ));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(screen.getByTestId("model-call-order-row-Latest")).toBeInTheDocument();
      await resetSettingsSubtest();

      const base = settingsPayload();
      const runtimePayload = {
        ...base,
        runtime_config: {
          "agents.defaults.max_tool_iterations": 200,
          "gateway.host": "127.0.0.1",
          "gateway.port": 18790,
        },
      };
      requestMutationMock.mockImplementation(async (_action, update) => ({
        ...runtimePayload,
        runtime_config: { ...runtimePayload.runtime_config, ...update.values },
      }));
      let exitGuard: SettingsExitGuard | null = null;
      renderSettingsView({
        initialSection: "advanced",
        initialSettings: runtimePayload,
        registerExitGuard: (guard) => { exitGuard = guard; },
      });

      fireEvent.change(screen.getByRole("spinbutton", { name: "Tool rounds" }), { target: { value: "120" } });
      fireEvent.change(screen.getByRole("spinbutton", { name: "Gateway port" }), { target: { value: "18799" } });
      const leave = vi.fn();
      act(() => { exitGuard?.(leave); });

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.runtime_config.update", { values: { "agents.defaults.max_tool_iterations": 120 } }, 20_000,
      ));
      const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
      expect(leave).not.toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.runtime_config.update", { values: { "gateway.port": 18799 } }, 20_000,
      ));
      await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
    });

    it("closes ReasoningEffortPicker on Tab out and labels its listbox", () => {
      render(<Dialog open><DialogContent aria-describedby={undefined}><DialogTitle>Model</DialogTitle>
        <ReasoningEffortPicker token="test" provider={undefined} model="test" value="" onChange={() => {}} />
        <input aria-label="Next field" />
      </DialogContent></Dialog>);
      const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
      effort.focus();
      fireEvent.click(effort);
      expect(screen.getByRole("listbox", { name: "Reasoning effort" })).toBeVisible();
      fireEvent.keyDown(effort, { key: "Tab" });
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });
  });
});
