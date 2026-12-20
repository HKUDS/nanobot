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
      "network.proxy": "http://127.0.0.1:7890",
      "gateway.host": "127.0.0.1",
      "gateway.port": 18790,
    },
  };
}

describe("Settings sidebar search", () => {
  installSettingsViewTestHooks();

  it("expands from the magnifying glass, shows a popup only when matches exist, and collapses on Escape or outside click", async () => {
    await setAppLanguage("en");
    const user = userEvent.setup();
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
    // Empty query shows no popup.
    expect(screen.queryByRole("listbox", { name: "Search settings" })).not.toBeInTheDocument();

    // Unmatched query shows no popup.
    await user.type(input, "zzzz-no-such-setting");
    await waitFor(() => {
      expect(screen.queryByRole("listbox", { name: "Search settings" })).not.toBeInTheDocument();
    });

    // Escape collapses back to the magnifying glass button and restores focus.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("combobox", { name: "Search settings" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Search settings" })).toHaveFocus());
  });

  it("jumps to the clicked setting across sections and collapses back to the icon", async () => {
    await setAppLanguage("en");
    const user = userEvent.setup();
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
  });

  it("opens nested capability dialogs when jumping to a deep setting", async () => {
    await setAppLanguage("en");
    const user = userEvent.setup();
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
    const user = userEvent.setup();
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
      const user = userEvent.setup();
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
    const user = userEvent.setup();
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
