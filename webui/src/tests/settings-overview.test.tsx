import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach, describe } from "vitest";
import { HostNavigationContext } from "@/components/remote/HostSwitcher";
import { AboutSettings } from "@/components/settings/overview/OverviewSettings";
import { VersionCheckRowView } from "@/components/settings/overview/VersionCheckRowView";
import { NanobotClient } from "@/lib/nanobot-client";
import { ClientProvider } from "@/providers/ClientProvider";
import type { SettingsPayload, McpPresetInfo } from "@/lib/types";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";
import { jsonResponse, settingsPayload, renderSettingsView, installSettingsViewTestHooks, selectToolType, requestMutationMock } from "@/tests/settings-test-utils";
import { useState } from "react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { SettingsFeature } from "@/components/settings/shared/SettingsFeature";
import { SettingsTextEditor } from "@/components/settings/shared/SettingsTextEditor";
import i18n, { loadAllLocaleResources, setAppLanguage } from "@/i18n";
import { SharedProxyEditor } from "@/components/settings/shared/SharedProxyEditor";
import { clearSettingsSearchHighlight, revealSettingsSearchTarget } from "@/components/settings/settings-search-reveal";
import { readingSizeToRem, useReadingTypography } from "@/hooks/useReadingTypography";

describe("settings-overview", () => {
  function resetOverviewView() {
    cleanup();
    localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  }

  describe("Settings overview and appearance", () => {
    installSettingsViewTestHooks();

    it("checks versions on About entry and delegates VersionCheckRowView update and preview actions", async () => {
      for (const capabilities of [[], ["webui.core.v1"]]) {
        resetOverviewView();
        const fetcher = vi.fn(async () => jsonResponse({
          updateAvailable: { currentVersion: "0.2.2", latestVersion: "0.3.6" },
        }));
        vi.stubGlobal("fetch", fetcher);
        render(
          <ClientProvider client={new NanobotClient({ url: "ws://localhost:8765" })} token="tok"
            webuiCapabilities={capabilities}>
            <AboutSettings settings={settingsPayload()} />
          </ClientProvider>,
        );
        expect(await screen.findByRole("link", { name: "Installation guide" })).toBeVisible();
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher).toHaveBeenCalledWith("/api/settings/version-check", expect.any(Object));
        expect(screen.queryByRole("button", { name: /^Update$/ })).not.toBeInTheDocument();
      }

      resetOverviewView();
      const check = vi.fn();
      const first = render(<VersionCheckRowView currentVersion="0.3.5" checking={false}
        result={{ type: "update", latestVersion: "0.3.6", pypiUrl: "https://pypi.org/project/nanobot-ai/" }} onCheck={check} />);
      expect(screen.getByText("v0.3.6")).toBeVisible();
      expect(screen.getByRole("link", { name: "PyPI" })).toHaveAttribute("href", "https://pypi.org/project/nanobot-ai/");
      first.rerender(<VersionCheckRowView currentVersion="0.3.5" checking={false} result={{ type: "up-to-date" }} onCheck={check} />);
      expect(screen.getByText("You're up to date")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(check).toHaveBeenCalledTimes(1);

      resetOverviewView();
      const requestUpdate = vi.fn();
      const props = { currentVersion: "0.3.5", checking: false, onCheck: vi.fn(), onRequestUpdate: requestUpdate };
      const second = render(<VersionCheckRowView {...props}
        result={{ type: "update", latestVersion: "0.3.7.dev2026101501",
          releaseUrl: "https://github.com/HKUDS/nanobot/releases/tag/v0.3.7.dev2026101501" }} />);
      expect(screen.getByText("v0.3.7.dev2026101501")).toBeVisible();
      expect(screen.getByRole("link", { name: "Release notes" })).toHaveAttribute("href",
        "https://github.com/HKUDS/nanobot/releases/tag/v0.3.7.dev2026101501");
      expect(requestUpdate).not.toHaveBeenCalled();
      expect(screen.queryByRole("link", { name: "Installation guide" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Update$/ }));
      expect(requestUpdate).toHaveBeenCalledTimes(1);
      second.rerender(<VersionCheckRowView {...props} currentVersion="0.3.6" result={{ type: "up-to-date" }} hasPendingUpdate />);
      expect(screen.queryByRole("button", { name: /^Update$/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "View details" }));
      expect(requestUpdate).toHaveBeenCalledTimes(2);

      resetOverviewView();
      const changeChannel = vi.fn().mockResolvedValue(undefined);
      const previewUpdate = vi.fn();
      render(<VersionCheckRowView currentVersion="0.3.6" checking={false} result={null} onCheck={vi.fn()}
        releaseStatus={{ channel: "stable", revision: 1, currentVersion: "0.3.6", state: "current" }}
        canChangeChannel onChangeChannel={changeChannel} onRequestUpdate={previewUpdate} />);
      const toggle = screen.getByRole("switch", { name: "Receive preview updates" });
      expect(toggle).toHaveAccessibleDescription("Try new features early.");
      fireEvent.click(document.querySelector(`label[for="${toggle.id}"]`)!);
      expect(changeChannel).toHaveBeenCalledTimes(1);
      expect(changeChannel).toHaveBeenCalledWith("preview");
      expect(previewUpdate).not.toHaveBeenCalled();
    });

    it("formats About commit links, missing-commit fallbacks, and remote gateway bug reports", () => {
      const commit = "abcdef12".repeat(5);
      renderSettingsView({
        initialSection: "about",
        initialSettings: { ...settingsPayload(), version: { current: "0.3.5", commit } },
      });
      expect(screen.getByText("v0.3.5")).toBeInTheDocument();
      const link = screen.getByRole("link", { name: "abcdef1" });
      expect(link).toHaveAttribute("href", `https://github.com/HKUDS/nanobot/commit/${commit}`);
      expect(link).toHaveAttribute("title", commit);
      const reportUrl = new URL(screen.getByRole("link", { name: "Report an issue" }).getAttribute("href")!);
      expect(reportUrl.origin + reportUrl.pathname).toBe("https://github.com/HKUDS/nanobot/issues/new");
      expect(reportUrl.searchParams.get("template")).toBe("bug_report.yml");
      expect(reportUrl.searchParams.get("version")).toBe(`0.3.5 (commit ${commit})`);

      for (const missingCommit of [undefined, null]) {
        resetOverviewView();
        renderSettingsView({
          initialSection: "about",
          initialSettings: { ...settingsPayload(), version: { current: "0.3.5", commit: missingCommit } },
        });
        expect(screen.getByText("v0.3.5")).toBeInTheDocument();
        expect(screen.getByText("Checking")).toBeVisible();
        expect(document.querySelector('a[href*="/commit/"]')).toBeNull();
        const missingUrl = new URL(screen.getByRole("link", { name: "Report an issue" }).getAttribute("href")!);
        expect(missingUrl.searchParams.get("version")).toBe("0.3.5");
        expect(missingUrl.searchParams.get("python_version")).toBeNull();
        expect(missingUrl.searchParams.get("os")).toBeNull();
        expect(missingUrl.searchParams.get("channel")).toBe("WebSocket");
        expect(missingUrl.searchParams.get("llm_provider")).toBe("openai");
        expect(missingUrl.searchParams.get("model")).toBe("openai/gpt-4o");
        expect(missingUrl.searchParams.get("additional")).toBeNull();
      }

      resetOverviewView();
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Browser on Windows");
      const payload: SettingsPayload = {
        ...settingsPayload(),
        environment: { python_version: "3.14.2", os: "Darwin", os_version: "24.4.0", architecture: "arm64" },
      };
      render(
        <ClientProvider client={new NanobotClient({ url: "ws://localhost:8765" })} token="tok">
          <HostNavigationContext.Provider value={{ kind: "embedded", name: "Remote", hostname: "private-host", open: vi.fn(), manage: vi.fn() }}>
            <AboutSettings settings={payload} />
          </HostNavigationContext.Provider>
        </ClientProvider>,
      );
      const remoteUrl = new URL(screen.getByRole("link", { name: "Report an issue" }).getAttribute("href")!);
      expect(remoteUrl.searchParams.get("python_version")).toBe("3.14.2");
      expect(remoteUrl.searchParams.get("os")).toBe("macOS 24.4.0 (arm64)");
      expect(remoteUrl.searchParams.get("channel")).toBe("WebSocket");
      expect(remoteUrl.searchParams.get("browser")).toBe("Browser on Windows");
      expect(remoteUrl.searchParams.get("connection")).toBe("Remote host");
      expect(remoteUrl.searchParams.get("model")).toBe("openai/gpt-4o");
      expect(remoteUrl.searchParams.get("llm_provider")).toBe("openai");
      expect(remoteUrl.searchParams.get("additional")).toBeNull();
      expect(remoteUrl.href).not.toContain(encodeURIComponent(payload.runtime.config_path));
      expect(remoteUrl.href).not.toContain("private-host");
    });

    it("preserves independent notification preferences and local or cross-tab opt-outs", () => {
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, notificationSound: true });
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload(), showSidebar: true });
      fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
      expect(screen.getByRole("switch", { name: "Browser notifications" })).toHaveAttribute("aria-checked", "false");
      const sound = screen.getByRole("switch", { name: "Completion sound" });
      expect(sound).toHaveAttribute("aria-checked", "true");
      fireEvent.click(sound);
      expect(readLocalPreferences()).toMatchObject({ browserNotifications: false, notificationSound: false });

      for (const source of ["local", "other tab"] as const) {
        resetOverviewView();
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true, notificationSound: true });
        renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload(), showSidebar: true });
        act(() => {
          const next = { ...readLocalPreferences(), browserNotifications: false };
          if (source === "local") writeLocalPreferences(next);
          else {
            localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify(next));
            window.dispatchEvent(new StorageEvent("storage", { key: LOCAL_PREFS_STORAGE_KEY }));
          }
        });
        fireEvent.click(screen.getByRole("switch", { name: "Code wrapping" }));
        expect(readLocalPreferences(), source).toMatchObject({ browserNotifications: false, notificationSound: true, codeWrap: false });
      }
    });

    it("keeps Appearance editable while gateway settings fail and surfaces explicit native restart errors", async () => {
      let rejectSettings!: (reason: Error) => void;
      const pendingSettings = new Promise<Response>((_, reject) => { rejectSettings = reject; });
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input) === "/api/settings"
        ? pendingSettings : new Promise<Response>(() => {})));
      renderSettingsView({ initialSection: "appearance", initialSettings: null, showSidebar: true });
      const input = screen.getByRole("spinbutton", { name: "Custom text size" });
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "22" } });
      await waitFor(() => expect(readLocalPreferences().customReadingTextSize).toBe(22));
      await act(async () => { rejectSettings(new Error("Gateway unavailable")); });
      expect(screen.getByRole("spinbutton", { name: "Custom text size" })).toBe(input);
      fireEvent.change(input, { target: { value: "24" } });
      await waitFor(() => expect(readLocalPreferences().customReadingTextSize).toBe(24));
      expect(screen.queryByText("Gateway unavailable")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Models" }));
      expect(await screen.findByText("Gateway unavailable")).toBeVisible();

      resetOverviewView();
      const restart = vi.fn().mockRejectedValue(new Error("Engine restart failed"));
      renderSettingsView({ initialSection: "appearance", showSidebar: true,
        initialSettings: { ...settingsPayload(), surface: "native", runtime_capabilities: { can_restart_engine: true, can_open_logs: false, can_export_diagnostics: false } },
        onNativeEngineRestart: restart });
      fireEvent.click(screen.getByRole("button", { name: "Restart" }));
      expect(await screen.findByText("Engine restart failed")).toBeVisible();
      expect(restart).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("spinbutton", { name: "Custom text size" })).toBeEnabled();
    });

    it("persists reading size presets, custom size validation, keyboard editing, and cross-tab draft recovery", async () => {
      const previous = { ...DEFAULT_LOCAL_PREFS, codeWrap: false, notificationSound: true };
      writeLocalPreferences(previous);
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload() });
      expect(screen.getByRole("radio", { name: "Standard reading text" })).toBeChecked();
      fireEvent.click(screen.getByRole("radio", { name: "Large reading text" }));
      await waitFor(() => expect(readLocalPreferences()).toEqual({ ...previous, readingTextSize: "large" }));
      expect(screen.getByRole("radio", { name: "Large reading text" })).toBeChecked();

      resetOverviewView();
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, notificationSound: true, codeWrap: false });
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload() });
      fireEvent.focus(screen.getByRole("spinbutton", { name: "Custom text size" }));
      const input = screen.getByRole("spinbutton", { name: "Custom text size" });
      fireEvent.change(input, { target: { value: "" } });
      expect(readLocalPreferences().customReadingTextSize).toBe(18);
      fireEvent.change(input, { target: { value: "24" } });
      await waitFor(() => expect(readLocalPreferences()).toMatchObject({
        readingTextSize: "custom", customReadingTextSize: 24, notificationSound: true, codeWrap: false,
      }));
      expect(document.querySelector<HTMLElement>(".appearance-reading-preview")?.style.getPropertyValue("--custom-reading-size")).toBe("1.5rem");
      fireEvent.click(screen.getByRole("radio", { name: "Standard reading text" }));
      fireEvent.focus(screen.getByRole("spinbutton", { name: "Custom text size" }));
      expect(screen.getByRole("spinbutton", { name: "Custom text size" })).toHaveValue(24);
      const currentInput = screen.getByRole("spinbutton", { name: "Custom text size" });
      fireEvent.change(currentInput, { target: { value: "21" } });
      expect(readLocalPreferences().customReadingTextSize).toBe(21);
      fireEvent.change(currentInput, { target: { value: "40" } });
      fireEvent.blur(currentInput);
      expect(currentInput).toHaveValue(40);
      expect(currentInput).toHaveAttribute("aria-invalid", "true");
      expect(readLocalPreferences().customReadingTextSize).toBe(21);
      const invalidAlert = await screen.findByRole("alert");
      expect(invalidAlert).toHaveTextContent("Your text remains at 21 px.");
      expect(currentInput.getAttribute("aria-describedby")).toContain(invalidAlert.id);
      fireEvent.change(currentInput, { target: { value: "22" } });
      expect(currentInput).not.toHaveAttribute("aria-invalid", "true");
      expect(readLocalPreferences().customReadingTextSize).toBe(22);

      resetOverviewView();
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, readingTextSize: "custom" });
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload() });
      const kbInput = screen.getByRole("spinbutton", { name: "Custom text size" });
      act(() => kbInput.focus());
      fireEvent.change(kbInput, { target: { value: "40" } });
      fireEvent.keyDown(kbInput, { key: "Enter" });
      expect(kbInput).toHaveFocus();
      expect(kbInput).toHaveAttribute("aria-invalid", "true");
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Your text remains at 18 px.");
      expect(readLocalPreferences().customReadingTextSize).toBe(18);
      fireEvent.keyDown(kbInput, { key: "Escape" });
      expect(kbInput).toHaveValue(18);
      expect(kbInput).not.toHaveAttribute("aria-invalid", "true");
      fireEvent.change(kbInput, { target: { value: "22" } });
      fireEvent.keyDown(kbInput, { key: "Enter" });
      expect(kbInput).not.toHaveFocus();
      expect(readLocalPreferences().customReadingTextSize).toBe(22);

      for (const draft of ["", "40"]) {
        resetOverviewView();
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, readingTextSize: "custom", customReadingTextSize: 24 });
        renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload() });
        fireEvent.change(screen.getByRole("spinbutton", { name: "Custom text size" }), { target: { value: draft } });
        act(() => {
          localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ ...readLocalPreferences(), schemaVersion: 1, readingTextSize: "small" }));
          window.dispatchEvent(new StorageEvent("storage", { key: LOCAL_PREFS_STORAGE_KEY }));
        });
        await waitFor(() => expect(screen.getByRole("radio", { name: "Small reading text" })).toBeChecked());
        fireEvent.focus(screen.getByRole("spinbutton", { name: "Custom text size" }));
        expect(screen.getByRole("spinbutton", { name: "Custom text size" }), JSON.stringify(draft)).toHaveValue(24);
      }

      const root = document.documentElement;
      const prevAttr = root.dataset.readingTextSize;
      const prevCustom = root.style.getPropertyValue("--custom-reading-size");
      try {
        expect(readingSizeToRem(14)).toBe("0.875rem");
        expect(readingSizeToRem(16)).toBe("1rem");
        expect(readingSizeToRem(18)).toBe("1.125rem");
        expect(readingSizeToRem(24)).toBe("1.5rem");
        expect(readingSizeToRem(28)).toBe("1.75rem");
        writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, readingTextSize: "custom", customReadingTextSize: 24 });
        const typographyHook = renderHook(() => useReadingTypography());
        expect(root.dataset.readingTextSize).toBe("custom");
        expect(root.style.getPropertyValue("--custom-reading-size")).toBe("1.5rem");
        act(() => writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, readingTextSize: "custom", customReadingTextSize: 14 }));
        expect(root.style.getPropertyValue("--custom-reading-size")).toBe("0.875rem");
        typographyHook.unmount();
      } finally {
        if (prevAttr === undefined) delete root.dataset.readingTextSize;
        else root.dataset.readingTextSize = prevAttr;
        if (prevCustom) root.style.setProperty("--custom-reading-size", prevCustom);
        else root.style.removeProperty("--custom-reading-size");
      }
    });

    it("persists edit preview mode, ignores legacy logo opt-outs, publishes settings, and handles pending empty Apps catalog", async () => {
      localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 1, brandLogos: false }));
      renderSettingsView({ initialSection: "overview", initialSettings: settingsPayload(), showSidebar: true });
      expect(screen.getByTestId("overview-logo-openai").querySelector("img")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
      expect(screen.queryByRole("switch", { name: "Brand logos" })).not.toBeInTheDocument();
      expect(screen.getByText("Edit preview")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Diff" }));
      await waitFor(() => {
        const saved = JSON.parse(localStorage.getItem("nanobot-webui.settings-preferences") || "{}");
        expect(saved.fileEditDisplayMode).toBe("diff");
        expect(saved).not.toHaveProperty("brandLogos");
      });

      resetOverviewView();
      const payload = settingsPayload();
      const onSettingsChange = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/settings") return jsonResponse(payload);
          if (url === "/api/settings/cli-apps") {
            return jsonResponse({ apps: [], installed_count: 0, catalog_updated_at: null, catalog_refresh_pending: true });
          }
          if (url === "/api/settings/mcp-presets") {
            return jsonResponse({ presets: [], installed_count: 0 });
          }
          return { ok: false, status: 404, json: async () => ({}) } as Response;
        }),
      );

      renderSettingsView({ onSettingsChange });
      await waitFor(() => expect(onSettingsChange).toHaveBeenCalledWith(payload));
      expect(await screen.findByText("No tools available")).toBeInTheDocument();
      await selectToolType("MCP");
      expect(await screen.findByText("Add MCP")).toBeInTheDocument();
    });

    it("displays token activity, coalesces focus refreshes, and aligns activity days with configured timezone", async () => {
      const usagePayload: SettingsPayload = {
        ...settingsPayload(),
        usage: {
          days: [{
            date: new Date().toISOString().slice(0, 10),
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_tokens: 500,
            cache_write_tokens: 0,
            cache_read_observed_input_tokens: 1200,
            cache_write_observed_input_tokens: 1200,
            total_tokens: 1500,
            requests: 2,
          }],
          total_tokens: 1500,
          total_tokens_30d: 1500,
          total_tokens_365d: 1500,
          peak_day_tokens: 1500,
          current_streak_days: 1,
          longest_streak_days: 1,
          active_days_30d: 1,
          requests_30d: 2,
          updated_at: "2026-06-03T00:00:00Z",
        },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/settings") return jsonResponse(usagePayload);
          if (url === "/api/settings/usage") return jsonResponse(usagePayload.usage);
          if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
          if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
          return { ok: false, status: 404, json: async () => ({}) } as Response;
        }),
      );
      renderSettingsView({ initialSection: "overview" });
      expect(await screen.findByLabelText("1,500 tokens in the last 30 days")).toBeInTheDocument();
      expect(screen.getByText("Token usage")).toBeInTheDocument();

      resetOverviewView();
      const emptyUsagePayload: SettingsPayload = {
        ...settingsPayload(),
        usage: {
          days: [],
          total_tokens: 0,
          total_tokens_30d: 0,
          total_tokens_365d: 0,
          peak_day_tokens: 0,
          current_streak_days: 0,
          longest_streak_days: 0,
          active_days_30d: 0,
          requests_30d: 0,
          updated_at: null,
        },
      };
      let resolveUsage!: (response: Response) => void;
      const pendingUsage = new Promise<Response>((resolve) => { resolveUsage = resolve; });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(emptyUsagePayload);
        if (url === "/api/settings/usage") return pendingUsage;
        return jsonResponse({});
      });
      vi.stubGlobal("fetch", fetchMock);
      renderSettingsView({ initialSection: "overview", initialSettings: emptyUsagePayload });
      await waitFor(() => {
        expect(fetchMock.mock.calls.filter(([input]) => String(input) === "/api/settings/usage")).toHaveLength(1);
      });
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      expect(fetchMock.mock.calls.filter(([input]) => String(input) === "/api/settings/usage")).toHaveLength(1);
      await act(async () => {
        resolveUsage(jsonResponse(emptyUsagePayload.usage));
        await pendingUsage;
      });

      resetOverviewView();
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-02T18:00:00Z"));
      const basePayload = settingsPayload();
      const tzPayload: SettingsPayload = {
        ...basePayload,
        agent: { ...basePayload.agent, timezone: "Asia/Shanghai" },
        usage: {
          days: [{
            date: "2026-06-03",
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_tokens: 500,
            cache_write_tokens: 0,
            cache_read_observed_input_tokens: 1200,
            cache_write_observed_input_tokens: 1200,
            total_tokens: 1500,
            requests: 2,
          }],
          total_tokens: 1500,
          total_tokens_30d: 1500,
          total_tokens_365d: 1500,
          peak_day_tokens: 1500,
          current_streak_days: 1,
          longest_streak_days: 1,
          active_days_30d: 1,
          requests_30d: 2,
          updated_at: "2026-06-03T00:00:00Z",
        },
      };
      renderSettingsView({ initialSection: "overview", initialSettings: tzPayload });
      expect(screen.getByLabelText(/2026-06-03: 1,500 tokens, 2 requests/)).toBeInTheDocument();

      resetOverviewView();
      const studioMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(usagePayload);
        if (url.startsWith("/api/settings/usage")) return jsonResponse(usagePayload.usage);
        return jsonResponse({});
      });
      vi.stubGlobal("fetch", studioMock);
      renderSettingsView({ initialSection: "overview", initialSettings: usagePayload, showSidebar: true });
      fireEvent.click(screen.getByRole("button", { name: "View details" }));
      expect(await screen.findByTestId("token-usage-page")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Usage" })).toHaveAttribute("aria-current", "page");
      await waitFor(() => {
        expect(studioMock.mock.calls.some(([input]) => String(input) === "/api/settings/usage?details=true")).toBe(true);
      });
    });

    it("keeps Notifications editable on gateway load failure, supports Retry recovery, keeps inset focus rings, and renders inline reading size alerts", async () => {
      let attempts = 0;
      const loadedPayload = settingsPayload();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") {
          attempts += 1;
          if (attempts === 1) throw new Error("Gateway unavailable");
          return jsonResponse(loadedPayload);
        }
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "notifications", initialSettings: null, showSidebar: true });
      const sound = screen.getByRole("switch", { name: "Completion sound" });
      expect(sound).toBeEnabled();
      fireEvent.click(sound);
      expect(readLocalPreferences().notificationSound).toBe(true);
      expect(screen.queryByText("Gateway unavailable")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Models" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Gateway unavailable");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(attempts).toBe(2));
      await waitFor(() => expect(screen.queryByText("Gateway unavailable")).not.toBeInTheDocument());

      resetOverviewView();
      renderSettingsView({ initialSection: "overview", initialSettings: settingsPayload(), showSidebar: true });
      const overviewRow = screen.getByRole("button", { name: /Web search/i });
      expect(overviewRow.className).toContain("focus-visible:ring-inset");
      fireEvent.click(screen.getByRole("button", { name: "About" }));
      const aboutLink = screen.getByRole("link", { name: "Report an issue" });
      expect(aboutLink.className).toContain("focus-visible:ring-inset");

      resetOverviewView();
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, readingTextSize: "custom", customReadingTextSize: 21 });
      renderSettingsView({ initialSection: "appearance", initialSettings: settingsPayload() });
      const sizeInput = screen.getByRole("spinbutton", { name: "Custom text size" });
      fireEvent.focus(sizeInput);
      fireEvent.change(sizeInput, { target: { value: "40" } });
      fireEvent.blur(sizeInput);
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("Your text remains at 21 px.");
      expect(sizeInput.getAttribute("aria-describedby")).toContain(alert.id);
    });
  });
});

describe("settings-feature-focus", () => {
  function FeatureFixture({ saveOnClose = false }: { saveOnClose?: boolean }) {
    const [enabled, setEnabled] = useState(false);
    const [saving, setSaving] = useState(false);
    return <SettingsFeature title="Example feature" enabled={enabled} disabled={saving}
      onChange={setEnabled} onClose={() => { if (saveOnClose) setSaving(true); }}>
      <p>Configuration</p>
    </SettingsFeature>;
  }

  it.each(["title", "configure", "toggle"] as const)("returns Escape to the actual %s opener", async (opener) => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<FeatureFixture />);
    const trigger = opener === "toggle" ? screen.getByRole("switch", { name: "Example feature" })
      : screen.getByRole("button", { name: opener === "title" ? "Example feature" : "Configure" });
    await user.click(trigger);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("returns Escape to Configure when saving disables the opening switch", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<FeatureFixture saveOnClose />);
    const toggle = screen.getByRole("switch", { name: "Example feature" });
    toggle.focus();
    await user.keyboard(" ");
    await screen.findByRole("dialog");
    expect(toggle).toBeChecked();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toggle).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Configure" })).toHaveFocus());
  });
});

describe("settings-text-editor", () => {
  beforeEach(async () => { await i18n.changeLanguage("en"); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  describe("settings text editor copy", () => {
    it.each([undefined, "", "  ", "Headers", " Headers "])(
      "does not repeat its title as a description (%s)", async (description) => {
        const warning = vi.spyOn(console, "warn");
        render(<SettingsTextEditor title="Headers" description={description} value="{}" onSave={vi.fn()} />);
        fireEvent.click(screen.getByRole("button", { name: "Headers" }));
        const dialog = await screen.findByRole("dialog", { name: "Headers" });
        expect(within(dialog).getAllByText("Headers")).toHaveLength(1);
        expect(dialog).not.toHaveAttribute("aria-describedby");
        expect(dialog).toHaveAccessibleDescription("");
        expect(within(dialog).getByRole("textbox", { name: "Headers" })).toHaveValue("{}");
        expect(within(dialog).getByRole("textbox", { name: "Headers" })).toHaveFocus();
        expect(warning).not.toHaveBeenCalled();
      },
    );

    it("keeps meaningful help associated with the dialog and saves edited values", async () => {
      const warning = vi.spyOn(console, "warn");
      const save = vi.fn();
      const help = "Use a JSON object for additional request headers.";
      render(<SettingsTextEditor title="Headers" description={help} value="{}" onSave={save} />);
      fireEvent.click(screen.getByRole("button", { name: "Headers" }));
      const dialog = await screen.findByRole("dialog", { name: "Headers" });
      expect(dialog).toHaveAccessibleDescription(help);
      expect(within(dialog).getAllByText(help)).toHaveLength(1);
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Headers" }), { target: { value: '{"Accept":"application/json"}' } });
      fireEvent.click(within(dialog).getByRole("button", { name: i18n.t("settings.actions.save") }));
      expect(save).toHaveBeenCalledWith('{"Accept":"application/json"}');
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(warning).not.toHaveBeenCalled();
    });
  });
});

describe("settings-search", () => {
  function payloadWithRuntimeConfig() {
    return {
      ...settingsPayload(),
      runtime_config: {
        "agents.defaults.timezone_mode": "auto",
        "agents.defaults.timezone": "UTC",
        "agents.defaults.dream.enabled": false,
        "agents.defaults.session_ttl_minutes": 15,
        "tools.exec.enable": true,
        "tools.exec.timeout": 120,
        "tools.exec.sandbox": "",
        "tools.web.enable": false,
        "tools.web.use_proxy": false,
        "network.proxy": "http://127.0.0.1:7890",
        "gateway.host": "127.0.0.1",
        "gateway.port": 18790,
      },
    };
  }

  describe("Settings sidebar search", () => {
    installSettingsViewTestHooks();

    it("expands from the magnifying glass, shows a no-matches empty state for 0-match queries, and collapses on Escape or outside click", async () => {
      await setAppLanguage("en");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      renderSettingsView({
        initialSection: "overview",
        showSidebar: true,
        initialSettings: payloadWithRuntimeConfig(),
      });

      const trigger = screen.getByRole("button", { name: "Search settings" });
      expect(screen.queryByRole("combobox", { name: "Search settings" })).not.toBeInTheDocument();
      expect(screen.queryByRole("listbox", { name: "Search settings" })).not.toBeInTheDocument();

      await user.click(trigger);
      const input = screen.getByRole("combobox", { name: "Search settings" });
      expect(input).toHaveFocus();
      expect(input).toHaveAttribute("aria-autocomplete", "list");
      expect(input).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("listbox", { name: "Search settings" })).not.toBeInTheDocument();
      expect(screen.queryByText("No matches")).not.toBeInTheDocument();

      await user.type(input, "zzzz-no-such-setting");
      const empty = await screen.findByText("No matches");
      expect(empty).toBeVisible();
      expect(empty).toHaveAttribute("role", "status");
      expect(screen.queryByRole("listbox", { name: "Search settings" })).not.toBeInTheDocument();
      expect(input).toHaveAttribute("aria-expanded", "false");

      await user.click(screen.getByRole("button", { name: "Clear search" }));
      expect(screen.queryByText("No matches")).not.toBeInTheDocument();
      expect(input).toHaveFocus();

      await user.keyboard("{Escape}");
      expect(screen.queryByRole("combobox", { name: "Search settings" })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", { name: "Search settings" })).toHaveFocus());
    });

    it("jumps to the clicked setting across sections, highlights the target row, and collapses back to the icon", async () => {
      await setAppLanguage("en");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      renderSettingsView({
        initialSection: "overview",
        showSidebar: true,
        initialSettings: payloadWithRuntimeConfig(),
      });

      await user.click(screen.getByRole("button", { name: "Search settings" }));
      const input = screen.getByRole("combobox", { name: "Search settings" });
      await user.type(input, "network.proxy");

      const list = await screen.findByRole("listbox", { name: "Search settings" });
      await user.click(within(list).getByRole("option", { name: /proxy/i }));

      expect(screen.queryByRole("combobox", { name: "Search settings" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Search settings" })).toBeVisible();

      const proxyInput = await screen.findByRole("textbox", { name: /proxy/i });
      await waitFor(() => expect(proxyInput).toHaveFocus());
      const highlightHost = proxyInput.closest<HTMLElement>(".settings-row, [data-settings-highlight-host]");
      expect(highlightHost).toHaveAttribute("data-settings-search-highlight", "true");
    });

    it("indexes Channels, Apps, MCP, Skills, Automations, user model presets, voice:model, and ProfileImport", async () => {
      await setAppLanguage("en");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const base = payloadWithRuntimeConfig();
      const richSettings: SettingsPayload = {
        ...base,
        providers: [
          { name: "openai", label: "OpenAI", configured: true },
          { name: "anthropic", label: "Anthropic", configured: true },
        ],
        model_presets: [
          ...base.model_presets,
          {
            name: "Fast Writer",
            active: false,
            is_default: false,
            model: "anthropic/claude-sonnet-4-5",
            provider: "anthropic",
            resolved_provider: "anthropic",
            max_tokens: 4096,
            context_window_tokens: 200000,
            temperature: 0.3,
            reasoning_effort: null,
          },
        ],
        model_call_order: ["primary", "Fast Writer"],
        transcription: {
          enabled: true,
          provider: "openai",
          provider_configured: true,
          model: "whisper-1",
          language: "",
          max_duration_sec: 120,
          max_upload_mb: 25,
          providers: [{ name: "openai", label: "OpenAI", configured: true }],
        },
      };

      window.nanobotHost = {};
      try {
        renderSettingsView({
          initialSection: "overview",
          showSidebar: true,
          initialSettings: richSettings,
          webuiCapabilities: ["webui.profile-import.v1"],
        });

        const searchFor = async (query: string) => {
          await user.click(screen.getByRole("button", { name: "Search settings" }));
          const input = screen.getByRole("combobox", { name: "Search settings" });
          await user.type(input, query);
          return screen.findByRole("listbox", { name: "Search settings" });
        };

        for (const [query, label] of [
          ["Channels", /^Channels/],
          ["Apps", /^Apps/],
          ["Skills", /^Skills/],
          ["Automations", /^Automations/],
        ] as const) {
          const list = await searchFor(query);
          expect(within(list).getByRole("option", { name: label })).toBeVisible();
          await user.keyboard("{Escape}");
        }

        // User model preset by model id & name
        const presetList = await searchFor("claude-sonnet");
        await user.click(within(presetList).getByRole("option", { name: /Fast Writer/ }));
        const presetRow = await screen.findByTestId("model-call-order-row-Fast Writer");
        await waitFor(() => expect(presetRow).toHaveAttribute("data-settings-search-highlight", "true"));

        // voice:model inside Transcription dialog
        const voiceList = await searchFor("Transcription Model");
        await user.click(within(voiceList).getByRole("option", { name: /Model.*Transcription/i }));
        const voiceModelRow = await waitFor(() => {
          const node = document.querySelector<HTMLElement>('[data-settings-target="voice:model"]');
          expect(node).not.toBeNull();
          return node!;
        });
        await waitFor(() => expect(voiceModelRow).toHaveAttribute("data-settings-search-highlight", "true"));
        await user.keyboard("{Escape}");

        // ProfileImport on managed desktop hosts
        const importList = await searchFor("Import nanobot data");
        await user.click(within(importList).getByRole("option", { name: /Import nanobot data/i }));
        const chooseSource = await screen.findByRole("button", { name: "Choose source" });
        await waitFor(() => expect(chooseSource).toHaveFocus());
        expect(chooseSource.closest('[data-settings-target="runtime:profile-import"]'))
          .toHaveAttribute("data-settings-search-highlight", "true");

        // MCP navigates to Apps and activates + highlights the MCP filter
        const mcpList = await searchFor("MCP");
        await user.click(within(mcpList).getByRole("option", { name: /^MCP/ }));
        const mcpTarget = await waitFor(() => {
          const node = document.querySelector<HTMLElement>('[data-settings-target="apps:mcp"]');
          expect(node).not.toBeNull();
          return node!;
        });
        await waitFor(() => expect(mcpTarget).toHaveAttribute("data-settings-search-highlight", "true"));
        expect(within(mcpTarget).getByRole("radio")).toBeChecked();
      } finally {
        delete window.nanobotHost;
      }

      // ProfileImport is omitted when host lacks managed desktop capability
      cleanup();
      renderSettingsView({
        initialSection: "overview",
        showSidebar: true,
        initialSettings: richSettings,
        webuiCapabilities: [],
      });
      await user.click(screen.getByRole("button", { name: "Search settings" }));
      await user.type(screen.getByRole("combobox", { name: "Search settings" }), "Import nanobot data");
      const empty = await screen.findByText("No matches");
      expect(empty).toBeVisible();
      expect(empty).toHaveAttribute("role", "status");
    });

    it("transfers and expires the visible highlight when revealing search targets", () => {
      vi.useFakeTimers();
      try {
        render(
          <div>
            <div className="settings-row" data-settings-target="alpha"><button type="button">Alpha</button></div>
            <div className="settings-row" data-settings-target="beta"><button type="button">Beta</button></div>
          </div>,
        );
        const alpha = revealSettingsSearchTarget("alpha");
        expect(alpha).toHaveAttribute("data-settings-search-highlight", "true");

        const beta = revealSettingsSearchTarget("beta");
        expect(alpha).not.toHaveAttribute("data-settings-search-highlight");
        expect(beta).toHaveAttribute("data-settings-search-highlight", "true");

        act(() => { vi.advanceTimersByTime(2000); });
        expect(beta).not.toHaveAttribute("data-settings-search-highlight");
      } finally {
        clearSettingsSearchHighlight();
        vi.useRealTimers();
      }
    });

    it("opens nested capability dialogs when jumping to a deep setting", async () => {
      await setAppLanguage("en");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      renderSettingsView({
        initialSection: "overview",
        showSidebar: true,
        initialSettings: payloadWithRuntimeConfig(),
      });

      await user.click(screen.getByRole("button", { name: "Search settings" }));
      const input = screen.getByRole("combobox", { name: "Search settings" });
      await user.type(input, "Jina reader");

      const list = await screen.findByRole("listbox", { name: "Search settings" });
      await user.click(within(list).getByRole("option", { name: /Jina reader/i }));

      const jinaSwitch = await screen.findByRole("switch", { name: "Jina reader" });
      await waitFor(() => expect(jinaSwitch).toHaveFocus());
    });

    it("prevents desktop popover mouseDown on listbox padding or scrollbar from blurring the input", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      renderSettingsView({
        initialSection: "overview",
        showSidebar: true,
        initialSettings: payloadWithRuntimeConfig(),
      });

      await user.click(screen.getByRole("button", { name: "Search settings" }));
      const input = await screen.findByRole("combobox", { name: "Search settings" });
      await user.type(input, "a");

      const listbox = await screen.findByRole("listbox", { name: "Search settings" });
      const downEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      listbox.dispatchEvent(downEvent);
      expect(downEvent.defaultPrevented).toBe(true);
      expect(input).toHaveFocus();
      expect(listbox).toBeVisible();
    });

    it("supports Chinese aliases and English terms in zh-CN and works on mobile header", async () => {
      await loadAllLocaleResources();
      await setAppLanguage("zh-CN");
      try {
        vi.stubGlobal(
          "matchMedia",
          vi.fn((query: string) => ({
            matches: query === "(max-width: 1023px)",
            media: query,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            dispatchEvent: vi.fn(),
          })),
        );
        const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
        renderSettingsView({
          initialSection: "overview",
          showSidebar: true,
          initialSettings: payloadWithRuntimeConfig(),
        });

        await user.click(screen.getByRole("button", { name: "搜索设置" }));
        const input = await screen.findByRole("combobox", { name: "搜索设置" });

        await user.type(input, "隔离命令");
        const list = await screen.findByRole("listbox", { name: "搜索设置" });
        expect(within(list).getByRole("option", { name: /命令沙箱/ })).toBeVisible();

        await user.clear(input);
        await user.type(input, "code wrap");
        const wrapOption = await within(await screen.findByRole("listbox", { name: "搜索设置" })).findByRole("option", {
          name: /代码换行/,
        });
        await user.click(wrapOption);

        const wrapSwitch = await screen.findByRole("switch", { name: "代码换行" });
        await waitFor(() => expect(wrapSwitch).toHaveFocus());
      } finally {
        cleanup();
        await act(async () => {
          await setAppLanguage("en");
        });
      }
    });

    it("wires combobox ARIA active descendant and scrolls active results on ArrowDown and ArrowUp", async () => {
      await setAppLanguage("en");
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const scrollIntoView = vi.fn();
      const originalScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrollIntoView;
      try {
        renderSettingsView({
          initialSection: "overview",
          showSidebar: true,
          initialSettings: payloadWithRuntimeConfig(),
        });

        await user.click(screen.getByRole("button", { name: "Search settings" }));
        const input = screen.getByRole("combobox", { name: "Search settings" });
        await user.type(input, "a");

        const list = await screen.findByRole("listbox", { name: "Search settings" });
        const options = within(list).getAllByRole("option");
        expect(options.length).toBeGreaterThan(1);
        expect(input).toHaveAttribute("aria-expanded", "true");
        expect(input).toHaveAttribute("aria-controls", list.id);
        expect(input).toHaveAttribute("aria-activedescendant", options[0].id);
        expect(options[0].parentElement).toHaveAttribute("role", "none");

        scrollIntoView.mockClear();
        await user.keyboard("{ArrowDown}");
        expect(input).toHaveAttribute("aria-activedescendant", options[1].id);
        expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

        scrollIntoView.mockClear();
        await user.keyboard("{ArrowUp}");
        expect(input).toHaveAttribute("aria-activedescendant", options[0].id);
        expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      } finally {
        Element.prototype.scrollIntoView = originalScrollIntoView;
      }
    });
  });
});

describe("shared-proxy-editor", () => {
  function editor(initial: string) {
    let current = initial;
    function Harness() {
      const [value, setValue] = useState(initial);
      return <SharedProxyEditor value={value} onChange={(next) => { current = next; setValue(next); }} />;
    }
    render(<Harness />);
    return () => current;
  }

  describe("Shared proxy editor", () => {
    beforeEach(async () => { await i18n.changeLanguage("en"); });

    it("shows an existing URL password only in a masked password field", () => {
      const value = editor("http://user:p%40ss@proxy:8080");
      expect(screen.getByRole("textbox", { name: "Shared proxy" })).toHaveValue("http://proxy:8080");
      expect(screen.getByRole("textbox", { name: "Username" })).toHaveValue("user");
      expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
      expect(screen.getByLabelText("Password")).toHaveValue("p@ss");
      fireEvent.change(screen.getByRole("textbox", { name: "Shared proxy" }), { target: { value: "http://new:8080" } });
      expect(value()).toBe("http://user:p%40ss@new:8080");
      fireEvent.click(screen.getByRole("button", { name: "Authentication (optional)" }));
      expect(value()).toBe("http://user:p%40ss@new:8080");
      expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    });

    it("keeps pasted authentication out of the plain address and encodes credential edits", () => {
      const value = editor("");
      const address = screen.getByRole("textbox", { name: "Shared proxy" });
      fireEvent.change(address, { target: { value: "http://user:secret@proxy:8080" } });
      expect(address).toHaveValue("http://proxy:8080");
      expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
      fireEvent.change(screen.getByLabelText("Username"), { target: { value: "new@user" } });
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "p:@ %密" } });
      expect(value()).toBe("http://new%40user:p%3A%40%20%25%E5%AF%86@proxy:8080");
      expect(address).toHaveValue("http://proxy:8080");
    });

    it("preserves whole-URL environment references and explains where authentication is set", () => {
      const value = editor("${FULL_PROXY}");
      fireEvent.click(screen.getByRole("button", { name: "Authentication (optional)" }));
      expect(screen.getByText("Set authentication in the referenced proxy URL.")).toBeVisible();
      expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
      expect(value()).toBe("${FULL_PROXY}");
    });
  });
});

describe("shared-proxy-setup", () => {
  const preset: McpPresetInfo = {
    name: "docs", display_name: "Docs MCP", category: "productivity", description: "Docs",
    docs_url: "https://example.com", transport: "streamableHttp", auth: null, requires: "", note: "",
    install_supported: true, installed: true, configured: true, available: true, status: "configured",
    runtime_status: "connected", required_fields: [], connection_summary: "https://example.com/mcp",
    tool_count: 2, tool_names: ["search_docs", "write_note"], enabled_tools: ["*"], source: "custom",
  };

  function installProxySettings() {
    const settings = { ...settingsPayload(), runtime_config: { "network.proxy": null } };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settings);
      if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
      if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [preset], installed_count: 1 });
      return jsonResponse({});
    }));
    return { settings, saved: { ...settings, runtime_config: { "network.proxy": "http://127.0.0.1:7890" }, requires_restart: true } };
  }

  async function openMcpSetup() {
    await selectToolType("MCP");
    fireEvent.click(await screen.findByRole("button", { name: "Manage Docs MCP" }));
    const parent = await screen.findByRole("dialog", { name: "Docs MCP" });
    fireEvent.click(within(parent).getByRole("tab", { name: "Connection" }));
    fireEvent.click(within(parent).getByRole("button", { name: "Configure proxy" }));
    return { parent, setup: await screen.findByRole("dialog", { name: "Shared proxy" }) };
  }

  describe("Inline shared proxy setup", () => {
    installSettingsViewTestHooks();

    it("keeps custom Provider fields across cancel and successful setup without enabling proxy", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const { settings, saved } = installProxySettings();
      renderSettingsView({ initialSection: "models", initialSettings: settings });
      await user.click(await screen.findByRole("button", { name: "Manage providers" }));
      await user.click(screen.getByRole("button", { name: "Add provider" }));
      await user.click(await screen.findByRole("button", { name: "Custom" }));
      const parent = screen.getByRole("dialog", { name: "Custom" });
      const name = within(parent).getByPlaceholderText("My model provider");
      const url = within(parent).getByPlaceholderText("https://api.example.com/v1");
      const key = within(parent).getByPlaceholderText("Enter API key");
      await user.type(name, "Keep this draft");
      await user.click(url);
      await user.paste("https://gateway.example/v1");
      await user.click(key);
      await user.paste("draft-key");
      await user.click(within(parent).getByRole("button", { name: "Advanced options" }));
      await user.click(within(parent).getByRole("button", { name: "Configure proxy" }));
      let setup = await screen.findByRole("dialog", { name: "Shared proxy" });
      let proxy = within(setup).getByRole("textbox");
      await user.click(proxy);
      await user.paste("http://127.0.0.1:7890");
      expect(proxy).toHaveValue("http://127.0.0.1:7890");
      await user.click(within(setup).getByRole("button", { name: "Cancel" }));
      expect(name).toHaveValue("Keep this draft");
      expect(url).toHaveValue("https://gateway.example/v1");
      expect(key).toHaveValue("draft-key");
      expect(requestMutationMock).not.toHaveBeenCalled();
      await user.click(within(parent).getByRole("button", { name: "Configure proxy" }));
      setup = await screen.findByRole("dialog", { name: "Shared proxy" });
      proxy = within(setup).getByRole("textbox");
      expect(proxy).toHaveValue("");
      await user.click(proxy);
      await user.paste("http://127.0.0.1:7890");
      requestMutationMock.mockResolvedValueOnce(saved);
      await user.click(within(setup).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Shared proxy" })).not.toBeInTheDocument());
      expect(await screen.findByRole("dialog", { name: "Custom" })).toBe(parent);
      expect(name).toHaveValue("Keep this draft");
      expect(url).toHaveValue("https://gateway.example/v1");
      expect(key).toHaveValue("draft-key");
      expect(within(parent).getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "network.proxy": "http://127.0.0.1:7890" } }, 20_000);
    });

    it("saves optional credentials from inline setup without enabling the consumer", async () => {
      const { settings, saved } = installProxySettings();
      renderSettingsView({ initialSection: "apps", initialSettings: settings });
      const { parent, setup } = await openMcpSetup();
      fireEvent.change(within(setup).getByRole("textbox", { name: "Shared proxy" }), { target: { value: "socks5://proxy:1080" } });
      fireEvent.click(within(setup).getByRole("button", { name: "Authentication (optional)" }));
      fireEvent.change(within(setup).getByLabelText("Username"), { target: { value: "user@org" } });
      fireEvent.change(within(setup).getByLabelText("Password"), { target: { value: "p:a@ss" } });
      expect(within(setup).getByLabelText("Password")).toHaveAttribute("type", "password");
      const encoded = "socks5://user%40org:p%3Aa%40ss@proxy:1080";
      requestMutationMock.mockResolvedValueOnce({ ...saved, runtime_config: { "network.proxy": encoded } });
      fireEvent.click(within(setup).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Shared proxy" })).not.toBeInTheDocument());
      expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "network.proxy": encoded } }, 20_000);
      expect(within(parent).getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
    });

    it("retains MCP tool selections when setup is cancelled", async () => {
      const { settings } = installProxySettings();
      renderSettingsView({ initialSection: "apps", initialSettings: settings });
      await selectToolType("MCP");
      fireEvent.click(await screen.findByRole("button", { name: "Manage Docs MCP" }));
      const parent = await screen.findByRole("dialog", { name: "Docs MCP" });
      fireEvent.click(within(parent).getByRole("tab", { name: "Tools" }));
      fireEvent.click(within(parent).getByRole("switch", { name: "write_note" }));
      expect(within(parent).getByRole("switch", { name: "write_note" })).not.toBeChecked();
      fireEvent.click(within(parent).getByRole("tab", { name: "Connection" }));
      fireEvent.click(within(parent).getByRole("button", { name: "Configure proxy" }));
      const setup = await screen.findByRole("dialog", { name: "Shared proxy" });
      fireEvent.click(within(setup).getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(parent).getByRole("tab", { name: "Tools" }));
      expect(within(parent).getByRole("switch", { name: "write_note" })).not.toBeChecked();
      expect(within(parent).getByRole("button", { name: "Save changes" })).toBeEnabled();
      expect(requestMutationMock).not.toHaveBeenCalled();
    });

    it("keeps failed input and inline errors, blocks dismissal while saving and retries", async () => {
      const { settings, saved } = installProxySettings();
      renderSettingsView({ initialSection: "apps", initialSettings: settings });
      const { parent, setup } = await openMcpSetup();
      const input = within(setup).getByRole("textbox");
      const save = within(setup).getByRole("button", { name: "Save" });
      fireEvent.click(save);
      expect(input).toHaveAccessibleDescription("Enter a proxy address.");
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "bad-address" } });
      requestMutationMock.mockRejectedValueOnce(new Error("Unsupported proxy scheme"));
      fireEvent.click(save);
      expect(await within(setup).findByRole("alert")).toHaveTextContent("Unsupported proxy scheme");
      expect(input).toHaveValue("bad-address");
      await waitFor(() => expect(input).toHaveFocus());
      fireEvent.change(input, { target: { value: "http://127.0.0.1:7890" } });
      let resolveSave!: (value: typeof saved) => void;
      requestMutationMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
      fireEvent.click(save);
      expect(within(setup).getByRole("button", { name: "Cancel" })).toBeDisabled();
      expect(input).toBeDisabled();
      fireEvent.keyDown(setup, { key: "Escape" });
      expect(setup).toBeInTheDocument();
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
      await act(async () => { resolveSave(saved); });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Shared proxy" })).not.toBeInTheDocument());
      expect(screen.getByRole("dialog", { name: "Docs MCP" })).toBe(parent);
      expect(within(parent).getByRole("switch", { name: "Use proxy" })).not.toBeChecked();
      expect(requestMutationMock).toHaveBeenLastCalledWith("settings.runtime_config.update", { values: { "network.proxy": "http://127.0.0.1:7890" } }, 20_000);
    });
  });
});
