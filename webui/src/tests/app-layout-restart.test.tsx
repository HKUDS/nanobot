import {
  scenario, connectSpy, createChatSpy, sendSystemCommandSpy, statusHandlers, getTopBar,
  mockFetchRoutes, baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import App from "@/App";

describe("App layout", () => {
  it("recovers restart routes, cross-tab restart markers, and post-restart settings refresh", async () => {
    {
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now()));
      localStorage.setItem("nanobot-webui.restartRoute", "#/settings?section=channels");
      window.history.replaceState(null, "", "/#/new");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/nanobot-features": {
          features: [{
            name: "websocket",
            display_name: "Websocket",
            type: "channel",
            enabled: true,
            installed: true,
            ready: true,
            status: "enabled",
            install_supported: true,
            requires_restart: true,
          }],
          enabled_count: 1,
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      expect(
        await screen.findByRole("heading", { name: "Apps" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Channels" })).toHaveAttribute("aria-pressed", "true");
      expect(within(getTopBar()).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Channels");
      expect(window.location.hash).toBe("#/settings?section=channels");
    }

    for (const clearWhen of ["before disconnect", "after disconnect"]) {
      await resetAppScenario();
      scenario.mockDefaultChatId = "restart-fixture";
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
      expect(sendSystemCommandSpy).toHaveBeenCalledWith("restart-fixture", "/restart");
      expect(screen.getByRole("button", { name: "Restarting" })).toBeDisabled();
      act(() => {
        if (clearWhen === "before disconnect") localStorage.removeItem("nanobot-webui.restartStartedAt");
        for (const handler of statusHandlers) handler("reconnecting");
        localStorage.removeItem("nanobot-webui.restartStartedAt");
        for (const handler of statusHandlers) handler("open");
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
      expect(createChatSpy).not.toHaveBeenCalled();
    }

    // Rejected /restart resets isRestarting, clears restart storage keys, and toasts with Retry.
    await resetAppScenario();
    {
      scenario.mockDefaultChatId = "restart-fixture";
      sendSystemCommandSpy
        .mockRejectedValueOnce(new Error("Restart rejected"))
        .mockResolvedValueOnce(undefined);
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not restart nanobot.");
      expect(alert).toHaveTextContent("Restart rejected");
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
      expect(localStorage.getItem("nanobot-webui.restartStartedAt")).toBeNull();
      expect(localStorage.getItem("nanobot-webui.restartRoute")).toBeNull();

      fireEvent.click(within(alert.closest("[data-toast-tone]") as HTMLElement).getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(sendSystemCommandSpy).toHaveBeenCalledTimes(2));
    }

    // Missing chatId or disconnected socket fails fast without spinning forever.
    await resetAppScenario();
    {
      scenario.mockDefaultChatId = null;
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Restart" }));

      expect(sendSystemCommandSpy).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not restart nanobot.");
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    }

    await resetAppScenario();
    {
      let restartCompleted = false;
      let refreshedSettingsRequests = 0;
      let releaseRefreshedSettings!: () => void;
      const refreshedSettingsReady = new Promise<void>((resolve) => {
        releaseRefreshedSettings = resolve;
      });
      const pendingSettings = {
        ...baseSettingsPayload(),
        requires_restart: true,
        restart_required_sections: ["runtime"],
      };
      const refreshedSettings = {
        ...baseSettingsPayload(),
        requires_restart: false,
        restart_required_sections: [],
      };
      localStorage.setItem("nanobot-webui.restartStartedAt", String(Date.now() - 2_000));
      window.history.replaceState(null, "", "/#/settings?section=runtime");
      mockFetchRoutes({
        "/api/settings": () => {
          if (!restartCompleted) return pendingSettings;
          refreshedSettingsRequests += 1;
          if (refreshedSettingsRequests === 1) throw new Error("gateway is still starting");
          return refreshedSettingsReady.then(() => refreshedSettings);
        },
      });

      render(<App />);

      await waitFor(() => {
        expect(screen.getAllByText("Changes take effect after restart").length).toBeGreaterThan(0);
      }, { timeout: 10_000 });

      restartCompleted = true;
      act(() => {
        for (const handler of statusHandlers) handler("reconnecting");
        for (const handler of statusHandlers) handler("open");
      });

      await waitFor(() => expect(refreshedSettingsRequests).toBeGreaterThan(1));
      await act(async () => {
        releaseRefreshedSettings();
        await refreshedSettingsReady;
      });
      fireEvent.click(within(getTopBar()).getByTestId("topbar-back-to-chat"));
      await waitFor(() => expect(window.location.hash).toBe("#/new"));
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" }, { timeout: 10_000 })).toBeInTheDocument();
    }
  }, 30_000);
});
