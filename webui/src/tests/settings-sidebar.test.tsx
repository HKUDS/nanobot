import { useState, type ComponentProps } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { SettingsSidebar } from "@/components/settings/SettingsSidebar";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ConnectionStatus } from "@/lib/types";
import {
  installSettingsViewTestHooks,
  renderSettingsView,
  requestMutationMock,
  settingsPayload,
} from "@/tests/settings-test-utils";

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

describe("Stop the current gateway from settings", () => {
  installSettingsViewTestHooks();

  it.each([false, true])("requires confirmation, then sends one request (mobile: %s)", async (mobile) => {
    if (mobile) mockMobileMedia();
    const user = userEvent.setup();
    requestMutationMock.mockResolvedValue({ status: "stopping" });
    renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload(),
      webuiCapabilities: ["webui.gateway-stop.v1"] });
    const open = async () => {
      if (mobile) await user.click(screen.getByRole("button", { name: "Settings: Appearance" }));
      await user.click(screen.getByRole(mobile ? "menuitem" : "button", { name: "Stop instance" }));
      return screen.getByRole("alertdialog", { name: "Stop this instance?" });
    };
    const dialog = await open();
    expect(dialog).toHaveAccessibleDescription(/disconnects all its clients/);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(requestMutationMock).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: mobile ? "Settings: Appearance" : "Stop instance" })).toHaveFocus());
    await user.click(within(await open()).getByRole("button", { name: "Stop instance" }));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).toHaveBeenCalledWith("gateway.stop", {}, expect.any(Number));
    expect(await screen.findByText("The instance is shutting down.")).toBeVisible();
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
    await userEvent.click(screen.getByRole("button", { name: "Stop instance" }));
    expect(screen.getByRole("alertdialog")).toBeVisible();
    changeStatus("closed");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop instance" })).not.toBeInTheDocument();
    changeStatus("open");
    expect(screen.getByRole("button", { name: "Stop instance" })).toBeEnabled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("omits the action for unsupported hosts and allows a new confirmation after rejection", async () => {
    const options = { initialSection: "appearance" as const, initialSettings: settingsPayload() };
    renderSettingsView(options);
    expect(screen.queryByRole("button", { name: "Stop instance" })).not.toBeInTheDocument();
    cleanup();
    requestMutationMock.mockRejectedValue(new Error("Unavailable"));
    renderSettingsView({ ...options, webuiCapabilities: ["webui.gateway-stop.v1"] });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Stop instance" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop instance" }));
    expect(await screen.findByText("The gateway did not confirm the stop request.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Stop instance" })).toBeEnabled();
    expect(screen.queryByText("The instance is shutting down.")).not.toBeInTheDocument();
  });
});

describe("Settings navigation on mobile", () => {
  installSettingsViewTestHooks();

  it("opens a section menu from the single-row header, tracks capability subpages, and dismisses cleanly", async () => {
    const user = userEvent.setup();

    // 1. Single-row header, section menu, selection, and Back to chat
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

    // 2. Capability subpages map to Capabilities section and omit Restart when absent
    {
      mockMobileMedia();
      render(<Sidebar activeSection="image" />);
      await user.click(screen.getByRole("button", { name: "Settings: Capabilities" }));
      expect(screen.getByRole("menuitem", { name: "Capabilities" }))
        .toHaveAttribute("aria-current", "page");
      expect(screen.queryByRole("menuitem", { name: "Restart" })).not.toBeInTheDocument();
      cleanup();
    }

    // 3. Dismisses with trigger click or Escape and restores focus without locking the page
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

    // 4. Dismisses on outside click without swallowing the back action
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
    const user = userEvent.setup();

    // 1. Keyboard section selection
    {
      mockMobileMedia();
      render(<Sidebar />);
      screen.getByRole("button", { name: "Settings: Models" }).focus();
      await user.keyboard("{ArrowDown}");
      expect(screen.getByRole("menuitem", { name: "Overview" })).toHaveFocus();
      await user.keyboard("{ArrowDown}{Enter}");
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      expect(screen.getByRole("button", { name: "Settings: Appearance" })).toHaveFocus();
      cleanup();
    }

    // 2. Touch taps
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

    // 3. Dismisses open menu when crossing to desktop and does not reopen on return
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
    const user = userEvent.setup();

    // 1. Manual restart in menu closes it on selection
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

    // 2. Pending changes inline, disabled while restarting, clears after restart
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

    // 3. Sign out beneath Restart and closes menu on selection
    {
      mockMobileMedia();
      const restart = vi.fn();
      const logout = vi.fn();
      render(<Sidebar onRestart={restart} onLogout={logout} />);
      await user.click(screen.getByRole("button", { name: "Settings: Models" }));
      const menu = screen.getByRole("menu", { name: "Settings sections" });
      const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
      expect(items.slice(-2)).toEqual(["Restart", "Sign out"]);
      await user.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
      expect(logout).toHaveBeenCalledOnce();
      expect(restart).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      cleanup();
    }

    // 4. Omits Sign out without onLogout and shows it even without onRestart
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
      expect(logout).toHaveBeenCalledOnce();
    }
  });

  it("leaves directly when only awaiting restart and guards Sign out on unsaved runtime changes", async () => {
    const user = userEvent.setup();

    // 1. Leaves directly on mobile when saved changes only await a restart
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

    // 2. Guards mobile Sign out when unsaved manual runtime changes exist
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
      const dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
      expect(logout).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "Discard changes" }));
      expect(logout).toHaveBeenCalledOnce();
    }
  });

  it("omits standalone workspace sections from both desktop sidebar and mobile menu", async () => {
    const resize = mockMobileMedia();
    const user = userEvent.setup();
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
