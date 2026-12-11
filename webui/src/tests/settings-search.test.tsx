import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { loadAllLocaleResources, setAppLanguage } from "@/i18n";
import {
  installSettingsViewTestHooks,
  renderSettingsView,
  settingsPayload,
} from "@/tests/settings-test-utils";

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
      "network.proxy": "http://alice:super-secret@127.0.0.1:7890",
      "gateway.host": "127.0.0.1",
      "gateway.port": 18790,
    },
  };
}

describe("Settings search", () => {
  installSettingsViewTestHooks();

  it("opens via sidebar button or keyboard shortcuts, ignores / inside inputs, and restores focus on Escape", async () => {
    await setAppLanguage("en");
    const user = userEvent.setup();
    renderSettingsView({
      initialSection: "advanced",
      showSidebar: true,
      initialSettings: payloadWithRuntimeConfig(),
    });

    const trigger = screen.getByRole("button", { name: "Search settings" });
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Search settings" });
    expect(within(dialog).getByRole("textbox", { name: "Search settings" })).toHaveFocus();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search settings" })).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();

    // Typing "/" inside a form input must edit the field instead of hijacking input.
    const hostInput = screen.getByRole("textbox", { name: "Gateway address" });
    await user.click(hostInput);
    await user.keyboard("/");
    expect(screen.queryByRole("dialog", { name: "Search settings" })).not.toBeInTheDocument();

    // Pressing "/" outside inputs opens search; Ctrl+F also opens search.
    hostInput.blur();
    await user.keyboard("/");
    expect(await screen.findByRole("dialog", { name: "Search settings" })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search settings" })).not.toBeInTheDocument());

    await user.keyboard("{Control>}f{/Control}");
    expect(await screen.findByRole("dialog", { name: "Search settings" })).toBeVisible();
  });

  it("switches sections, focuses the target control, highlights the row, and redacts proxy credentials", async () => {
    await setAppLanguage("en");
    const user = userEvent.setup();
    renderSettingsView({
      initialSection: "overview",
      showSidebar: true,
      initialSettings: payloadWithRuntimeConfig(),
    });

    await user.click(screen.getByRole("button", { name: "Search settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Search settings" });
    const searchInput = within(dialog).getByRole("textbox", { name: "Search settings" });

    await user.type(searchInput, "network.proxy");
    await waitFor(() => {
      expect(within(dialog).getByText("http://127.0.0.1:7890")).toBeVisible();
    });
    expect(dialog.textContent).not.toContain("super-secret");

    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search settings" })).not.toBeInTheDocument());

    const proxyInput = await screen.findByRole("textbox", { name: /proxy/i });
    await waitFor(() => expect(proxyInput).toHaveFocus());
    expect(proxyInput.closest("[data-settings-search-highlight='true']")).not.toBeNull();
  });

  it("opens nested capability dialogs and advanced options even when the capability is currently off", async () => {
    await setAppLanguage("en");
    const user = userEvent.setup();
    renderSettingsView({
      initialSection: "overview",
      showSidebar: true,
      initialSettings: payloadWithRuntimeConfig(),
    });

    await user.click(screen.getByRole("button", { name: "Search settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Search settings" });
    const searchInput = within(dialog).getByRole("textbox", { name: "Search settings" });

    await user.type(searchInput, "Jina reader");
    const jinaOption = await within(dialog).findByRole("button", { name: /Jina reader/i });
    await user.click(jinaOption);

    const jinaSwitch = await screen.findByRole("switch", { name: "Jina reader" });
    await waitFor(() => expect(jinaSwitch).toHaveFocus());
    expect(jinaSwitch.closest("[data-settings-search-highlight='true']")).not.toBeNull();
  });

  it("matches Chinese aliases, English technical terms, and config keys in zh-CN and works on mobile header", async () => {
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
      const user = userEvent.setup();
      renderSettingsView({
        initialSection: "overview",
        showSidebar: true,
        initialSettings: payloadWithRuntimeConfig(),
      });

      const mobileTrigger = screen.getByRole("button", { name: "搜索设置" });
      await user.click(mobileTrigger);
      const dialog = await screen.findByRole("dialog", { name: "搜索设置" });
      const searchInput = within(dialog).getByRole("textbox", { name: "搜索设置" });

      // Search with Chinese synonym "沙盒" (UI label uses "命令沙箱")
      await user.type(searchInput, "沙盒");
      expect(await within(dialog).findByRole("button", { name: /命令沙箱/ })).toBeVisible();

      // Search with English term "code wrap" while UI is in zh-CN
      await user.clear(searchInput);
      await user.type(searchInput, "code wrap");
      const wrapItem = await within(dialog).findByRole("button", { name: /代码换行/ });
      await user.click(wrapItem);

      const wrapSwitch = await screen.findByRole("switch", { name: "代码换行" });
      await waitFor(() => expect(wrapSwitch).toHaveFocus());
    } finally {
      cleanup();
      await act(async () => {
        await setAppLanguage("en");
      });
    }
  });
});
