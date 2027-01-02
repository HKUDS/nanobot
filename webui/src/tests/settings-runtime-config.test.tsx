import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { findBroadAllowPatterns } from "@/application/settings/editors/allow-patterns";
import { RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS } from "@/components/settings/system/runtime-config-fields";
import runtimeConfigKeys from "../../../tests/webui/fixtures/runtime-config-keys.json";
import { TimezonePicker } from "@/components/settings/shared/TimezonePicker";
import { SettingsView } from "@/components/settings/SettingsView";
import { useShellSettings } from "@/components/shell/useShellSettings";
import { ClientProvider, useClient } from "@/providers/ClientProvider";
import type { SettingsPayload } from "@/lib/types";
import { installSettingsViewTestHooks, jsonResponse, renderSettingsView, requestMutationMock, settingsPayload } from "@/tests/settings-test-utils";

function runtimeSettings() {
  const payload = settingsPayload();
  const runtimeConfig: NonNullable<SettingsPayload["runtime_config"]> = {
    "agents.defaults.bot_name": "nanobot",
    "agents.defaults.bot_icon": "🐈",
    "agents.defaults.timezone_mode": "auto",
    "agents.defaults.timezone": "UTC",
    "agents.defaults.dream.enabled": true,
    "agents.defaults.session_ttl_minutes": 15,
    "tools.exec.timeout": 60,
    "tools.exec.allowed_env_keys": ["TERM"],
    "tools.exec.allow_patterns": [],
    "tools.exec.deny_patterns": [],
    "tools.exec.sandbox_ro_binds": [],
    "tools.exec.sandbox_rw_binds": [],
    "agents.defaults.max_tool_iterations": 200,
    "network.proxy": "http://localhost:8080",
    "tools.web.use_proxy": false,
  };
  return { ...payload, advanced: { ...payload.advanced, exec_max_runtime_limit: 86400 }, runtime_config: runtimeConfig };
}

function resetSubtest() {
  cleanup();
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.useRealTimers();
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

describe("Runtime configuration settings", () => {
  installSettingsViewTestHooks();

  it("covers the wire-key catalog, places controls on feature pages, keeps permissions when tools are disabled, and saves Langfuse independently", async () => {
    const paths = RUNTIME_CONFIG_FIELDS.map((field) => field.path);
    expect(new Set(paths).size).toBe(paths.length);
    const visibilityOnly = "tools.cli_apps.enable";
    expect(RUNTIME_CONFIG_GROUPS.find((group) => group.id === "cli")?.enabledBy).toBe(visibilityOnly);
    expect([...paths, visibilityOnly].sort()).toEqual([...runtimeConfigKeys].sort());

    const langfusePayload = runtimeSettings();
    langfusePayload.runtime_config["agents.defaults.langfuse_enabled"] = true;
    requestMutationMock.mockResolvedValue({ ...langfusePayload, requires_restart: true,
      runtime_config: { ...langfusePayload.runtime_config, "agents.defaults.langfuse_enabled": false } });
    renderSettingsView({ initialSection: "runtime", initialSettings: langfusePayload });
    const permission = screen.getByRole("switch", { name: "Allow Langfuse tracing" });
    expect(permission).toBeChecked();
    fireEvent.click(permission);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "agents.defaults.langfuse_enabled": false } }, 20_000,
    ));
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
    expect(permission).not.toBeChecked();
    resetSubtest();

    const disabledPayload = runtimeSettings();
    renderSettingsView({ initialSection: "advanced", initialSettings: {
      ...disabledPayload, runtime_config: {
        ...disabledPayload.runtime_config, "tools.exec.enable": false,
        "tools.web.enable": false, "tools.cli_apps.enable": false,
      },
    } });
    expect(screen.getByRole("switch", { name: "Local services" })).toBeVisible();
    expect(screen.getByText("Default access")).toBeVisible();
    expect(screen.getByRole("button", { name: "Default Permission" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Full Access" })).toBeVisible();
    resetSubtest();

    const placementPayload = runtimeSettings();
    placementPayload.image_generation.enabled = true;
    renderSettingsView({ initialSection: "runtime", initialSettings: placementPayload });
    expect(document.getElementById("runtime-tools.exec.enable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(document.getElementById("runtime-tools.exec.sandbox")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Image generation" })).getByRole("button", { name: "Configure" }));
    expect(document.getElementById("runtime-tools.image_generation.save_dir")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("switch", { name: "Web access" })).toBeInTheDocument();
  });

  it("manages memory consolidation switch and unavailable fallback, and saves sandbox backends with path visibility", async () => {
    const payload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: { ...payload.runtime_config, "agents.defaults.dream.enabled": false } });
    renderSettingsView({ initialSection: "memory", initialSettings: payload });
    const memory = within(screen.getByRole("region", { name: "Memory consolidation" }));
    expect(memory.getAllByRole("switch")).toHaveLength(1);
    fireEvent.click(screen.getByRole("switch", { name: "Memory consolidation" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "agents.defaults.dream.enabled": false } }, 20_000));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Memory consolidation" })).not.toBeChecked());
    resetSubtest();

    renderSettingsView({ initialSection: "memory", initialSettings: settingsPayload() });
    expect(screen.getByText("Update the gateway to edit these settings.")).toBeVisible();
    resetSubtest();

    for (const backend of ["bwrap", "seatbelt", ""]) {
      const sandboxPayload = runtimeSettings();
      sandboxPayload.runtime_config!["tools.exec.sandbox"] = backend ? "" : "seatbelt";
      requestMutationMock.mockResolvedValue({ ...sandboxPayload, runtime_config: { ...sandboxPayload.runtime_config, "tools.exec.sandbox": backend } });
      renderSettingsView({ initialSection: "advanced", initialSettings: sandboxPayload });
      fireEvent.click(screen.getByRole("combobox", { name: "Command sandbox" }));
      fireEvent.click(screen.getByRole("option", { name: backend || "None" }));
      if (backend) expect(document.getElementById("runtime-tools.exec.sandbox_ro_binds"), backend).toBeVisible();
      else expect(document.getElementById("runtime-tools.exec.sandbox_ro_binds"), "empty").not.toBeInTheDocument();
      await waitFor(() => expect(requestMutationMock, backend).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "tools.exec.sandbox": backend } }, 20_000));
      resetSubtest();
    }
  });

  it("keeps editing a number during in-flight autosave and edits list dialogs with cancel and failed-save retry", async () => {
    const payload = runtimeSettings(), path = "agents.defaults.max_tool_iterations";
    const persisted = (rounds: number) => ({ ...payload, runtime_config: { ...payload.runtime_config, [path]: rounds } });
    let acknowledge!: (snapshot: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { acknowledge = resolve; }))
      .mockResolvedValueOnce(persisted(200));
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });

    const field = screen.getByRole("spinbutton", { name: "Tool rounds" });
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    await user.click(field);
    await user.keyboard("{Control>}a{/Control}201");
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { [path]: 201 } }, 20_000,
    ));
    expect(field).toHaveFocus();
    expect(field).toBeEnabled();
    await user.keyboard("{Control>}a{/Control}200");
    acknowledge(persisted(201));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { [path]: 200 } }, 20_000,
    ));
    expect(field).toHaveValue(200);
    expect(field).toHaveFocus();
    expect(requestMutationMock).toHaveBeenCalledTimes(2);
    resetSubtest();

    const listPayload = runtimeSettings();
    renderSettingsView({ initialSection: "advanced", initialSettings: listPayload });
    const trigger = screen.getByRole("button", { name: "Environment variables", expanded: false });
    expect(screen.queryByRole("textbox", { name: "Environment variables" })).not.toBeInTheDocument();
    fireEvent.click(trigger);
    let dialog = screen.getByRole("dialog", { name: "Environment variables" });
    let editor = within(dialog).getByRole("textbox");
    expect(editor).toHaveValue("TERM");
    await waitFor(() => expect(editor).toHaveFocus());
    fireEvent.change(editor, { target: { value: "discarded" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    dialog = screen.getByRole("dialog", { name: "Environment variables" });
    editor = within(dialog).getByRole("textbox");
    expect(editor).toHaveValue("TERM");
    fireEvent.change(editor, { target: { value: " TERM \n\n COLORTERM " } });
    requestMutationMock.mockRejectedValueOnce(new Error("Could not save list"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Could not save list");
    expect(editor).toHaveValue(" TERM \n\n COLORTERM ");
    expect(requestMutationMock).toHaveBeenLastCalledWith("settings.runtime_config.update", {
      values: { "tools.exec.allowed_env_keys": ["TERM", "COLORTERM"] },
    }, 20_000);
    requestMutationMock.mockResolvedValueOnce({ ...listPayload, requires_restart: true,
      runtime_config: { ...listPayload.runtime_config, "tools.exec.allowed_env_keys": ["TERM", "COLORTERM"] } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
    fireEvent.click(trigger);
    expect(within(screen.getByRole("dialog")).getByRole("textbox")).toHaveValue("TERM\nCOLORTERM");
  });

  it("saves custom exec runtimes, keeps typing editable through presets, and validates invalid numbers", async () => {
    const savePayload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...savePayload, requires_restart: true,
      runtime_config: { ...savePayload.runtime_config, "tools.exec.timeout": 90 } });
    renderSettingsView({ initialSection: "advanced", initialSettings: savePayload });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" }), { target: { value: "90" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 90 } }, 20_000,
    ));
    expect(await screen.findByText("Changes take effect after restart")).toBeInTheDocument();
    resetSubtest();

    const typingPayload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...typingPayload, runtime_config: {
      ...typingPayload.runtime_config, "tools.exec.timeout": 9000,
    } });
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    renderSettingsView({ initialSection: "advanced", initialSettings: typingPayload });
    const typingField = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    await user.clear(typingField);
    await user.type(typingField, "900");
    expect(typingField).toHaveFocus();
    expect(typingField).toHaveValue(900);
    await user.type(typingField, "0");
    expect(typingField).toHaveFocus();
    expect(typingField).toHaveValue(9000);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 9000 } }, 20_000,
    ));
    resetSubtest();

    requestMutationMock.mockRejectedValue(new Error("Could not save settings"));
    renderSettingsView({ initialSection: "advanced", initialSettings: runtimeSettings() });
    const invalidField = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    fireEvent.change(invalidField, { target: { value: "-1" } });
    await waitFor(() => expect(invalidField).toHaveAttribute("aria-invalid", "true"));
    expect(screen.getByRole("alert")).toHaveTextContent("1 to 86,400");
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.change(invalidField, { target: { value: "17" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save settings");
    expect(invalidField).toHaveValue(17);
  });

  it("applies runtime presets and rejects over-limit custom input without clamping", async () => {
    for (const [label, seconds] of [
      ["24 hours", 86400],
      ["No time limit", 0],
    ] as const) {
      const payload = runtimeSettings();
      payload.runtime_config["tools.exec.timeout"] = 3600;
      requestMutationMock.mockResolvedValue({ ...payload, runtime_config: {
        ...payload.runtime_config, "tools.exec.timeout": seconds,
      } });
      renderSettingsView({ initialSection: "advanced", initialSettings: payload });
      const control = screen.getByRole("combobox", { name: "Command runtime" });
      expect(control, label).toHaveTextContent("1 hour");
      expect(screen.getByText("Timed runs: up to 24 hours"), label).toBeVisible();
      fireEvent.click(control);
      fireEvent.click(screen.getByRole("option", { name: label }));
      await waitFor(() => expect(requestMutationMock, label).toHaveBeenCalledWith(
        "settings.runtime_config.update", { values: { "tools.exec.timeout": seconds } }, 20_000,
      ));
      resetSubtest();
    }

    const overLimitPayload = runtimeSettings();
    overLimitPayload.runtime_config["tools.exec.timeout"] = 3600;
    requestMutationMock.mockResolvedValue({ ...overLimitPayload, runtime_config: {
      ...overLimitPayload.runtime_config, "tools.exec.timeout": 86400,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: overLimitPayload });
    fireEvent.click(screen.getByRole("combobox", { name: "Command runtime" }));
    fireEvent.click(screen.getByRole("option", { name: "Custom (seconds)" }));
    const field = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    expect(field).toHaveAttribute("max", "86400");
    fireEvent.change(field, { target: { value: "86401" } });
    expect(field).toHaveValue(3600);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("1 to 86,400");
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "86400" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 86400 } }, 20_000,
    ));
    await screen.findByText("Saved.", { exact: true });
    fireEvent.change(field, { target: { value: "86401" } });
    expect(field).toHaveValue(86400);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText("Saved.", { exact: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" })).toHaveValue(86400);
    expect(screen.getByRole("alert")).toHaveTextContent("1 to 86,400");
  });

  it("supports custom duration from unlimited and respects configured or absent runtime limit metadata", async () => {
    const unlimitedPayload = runtimeSettings();
    unlimitedPayload.runtime_config["tools.exec.timeout"] = 0;
    requestMutationMock.mockResolvedValue({ ...unlimitedPayload, runtime_config: {
      ...unlimitedPayload.runtime_config, "tools.exec.timeout": 120,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: unlimitedPayload });
    fireEvent.click(screen.getByRole("combobox", { name: "Command runtime" }));
    fireEvent.click(screen.getByRole("option", { name: "Custom (seconds)" }));
    const emptyField = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    expect(emptyField).toHaveValue(null);
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.change(emptyField, { target: { value: "120" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 120 } }, 20_000,
    ));
    resetSubtest();

    const cappedPayload = runtimeSettings();
    cappedPayload.advanced.exec_max_runtime_limit = 7200;
    renderSettingsView({ initialSection: "advanced", initialSettings: cappedPayload });
    expect(screen.getByText("Timed runs: up to 2 hours")).toBeVisible();
    expect(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" })).toHaveAttribute("max", "7200");
    fireEvent.click(screen.getByRole("combobox", { name: "Command runtime" }));
    expect(screen.getByRole("option", { name: "2 hours" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "24 hours" })).not.toBeInTheDocument();
    resetSubtest();

    const noMetaPayload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...noMetaPayload, runtime_config: {
      ...noMetaPayload.runtime_config, "tools.exec.timeout": 90,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: {
      ...noMetaPayload, advanced: settingsPayload().advanced,
    } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" }), { target: { value: "90" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 90 } }, 20_000,
    ));
  });

  it("preserves shared proxy drafts, supports explicit clearing, and encodes proxy credentials separately", async () => {
    let clearPayload = runtimeSettings();
    requestMutationMock.mockImplementation(async (_method, update) => {
      clearPayload = { ...clearPayload, runtime_config: { ...clearPayload.runtime_config, ...update.values } };
      return clearPayload;
    });
    renderSettingsView({ initialSection: "advanced", initialSettings: clearPayload });
    const proxy = screen.getByRole("textbox", { name: "Shared proxy" });
    expect(proxy).toHaveAttribute("type", "text");
    expect(proxy).toHaveValue("http://localhost:8080");
    fireEvent.change(proxy, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    const unsavedTabDialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(unsavedTabDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
    expect(screen.getByLabelText("Shared proxy", { selector: "input" })).toHaveValue("");
    fireEvent.click(within(screen.getByRole("region", { name: "Shared proxy" })).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "network.proxy": null } }, 20_000,
    ));
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Shared proxy", { selector: "input" })).toHaveValue("");
    resetSubtest();

    const authPayload = runtimeSettings();
    authPayload.runtime_config!["network.proxy"] = "http://old:p%40ss@proxy:8080";
    requestMutationMock.mockImplementation(async (_method, update) => ({
      ...authPayload, runtime_config: { ...authPayload.runtime_config, ...update.values }, requires_restart: true,
    }));
    renderSettingsView({ initialSection: "advanced", initialSettings: authPayload });
    const group = within(screen.getByRole("region", { name: "Shared proxy" }));
    expect(group.getByRole("textbox", { name: "Shared proxy" })).toHaveValue("http://proxy:8080");
    expect(group.getByLabelText("Password")).toHaveAttribute("type", "password");
    expect(group.getByLabelText("Password")).toHaveValue("p@ss");
    fireEvent.change(group.getByLabelText("Username"), { target: { value: "new@user" } });
    fireEvent.change(group.getByLabelText("Password"), { target: { value: "p:@ %密" } });
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(group.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "network.proxy": "http://new%40user:p%3A%40%20%25%E5%AF%86@proxy:8080" } }, 20_000,
    ));
    expect(group.getByRole("textbox", { name: "Shared proxy" })).toHaveValue("http://proxy:8080");
  });

  it("supports timezone alias search and manual timezone persistence", async () => {
    const onChange = vi.fn();
    render(<TimezonePicker value="Asia/Calcutta" aria-label="Timezone" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Timezone" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "invalid timezone" } });
    const empty = await screen.findByText("No matching timezones");
    expect(empty).toBeVisible();
    expect(empty).toHaveClass("text-center");
    expect(screen.getByRole("status")).toHaveTextContent("Results: 0");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    const clearButtons = screen.getAllByRole("button", { name: "Clear search" });
    expect(clearButtons).toHaveLength(1);
    fireEvent.click(clearButtons[0]);
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "Asia/Calcutta" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("Asia/Calcutta");
    resetSubtest();

    const payload = runtimeSettings();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      jsonResponse(String(input) === "/api/settings" ? payload : {})));
    let acknowledge!: (snapshot: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { acknowledge = resolve; }));
    renderSettingsView({ initialSection: "runtime", initialSettings: payload });
    fireEvent.click(screen.getByRole("switch", { name: "System timezone" }));
    const field = screen.getByRole("button", { name: "Timezone", expanded: false });
    expect(field).toBeEnabled();
    fireEvent.click(field);
    const tzSearch = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(tzSearch, { target: { value: "Shanghai" } });
    fireEvent.keyDown(tzSearch, { key: "Tab" });
    expect(screen.getByText("Results: 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /Asia\/Shanghai/ }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: {
        "agents.defaults.timezone_mode": "manual", "agents.defaults.timezone": "Asia/Shanghai",
      } }, 20_000,
    ));
    expect(field).toBeDisabled();
    acknowledge({ ...payload, runtime_config: { ...payload.runtime_config,
      "agents.defaults.timezone_mode": "manual", "agents.defaults.timezone": "Asia/Shanghai" } });
    await waitFor(() => expect(field).toBeEnabled());
    expect(field).toHaveTextContent("Asia/Shanghai");
  });

  it("flushes debounced auto-save edits on unmount and waits for edits made during exit save", async () => {
    const unmountPayload = runtimeSettings();
    requestMutationMock.mockResolvedValue({
      ...unmountPayload,
      runtime_config: { ...unmountPayload.runtime_config, "agents.defaults.max_tool_iterations": 150 },
    });
    vi.useFakeTimers();
    const view = renderSettingsView({ initialSection: "advanced", initialSettings: unmountPayload });
    const unmountField = screen.getByRole("spinbutton", { name: "Tool rounds" });
    fireEvent.change(unmountField, { target: { value: "150" } });
    expect(requestMutationMock).not.toHaveBeenCalled();
    view.unmount();
    vi.useRealTimers();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "agents.defaults.max_tool_iterations": 150 } }, 20_000,
    ));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    resetSubtest();

    for (const outcome of ["saved", "rejected"] as const) {
      const payload = runtimeSettings();
      const leave = vi.fn();
      const path = "agents.defaults.max_tool_iterations";
      let acknowledge!: (ok?: boolean) => void;
      requestMutationMock.mockImplementation((_method, { values }) => new Promise<SettingsPayload>((resolve, reject) => {
        acknowledge = (ok = true) => ok
          ? resolve({ ...payload, runtime_config: { ...payload.runtime_config, ...values } })
          : reject(new Error("Could not save tool rounds"));
      }));
      renderSettingsView({ initialSection: "advanced", initialSettings: payload, onBackToChat: leave });
      const field = screen.getByRole("spinbutton", { name: "Tool rounds" });
      fireEvent.change(field, { target: { value: "150" } });
      expect(requestMutationMock, outcome).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
      await waitFor(() => expect(requestMutationMock, outcome).toHaveBeenNthCalledWith(1,
        "settings.runtime_config.update", { values: { [path]: 150 } }, 20_000,
      ));
      expect(field, outcome).toBeEnabled();
      fireEvent.change(field, { target: { value: "151" } });
      acknowledge();
      await waitFor(() => expect(requestMutationMock, outcome).toHaveBeenNthCalledWith(2,
        "settings.runtime_config.update", { values: { [path]: 151 } }, 20_000,
      ));
      expect(leave, outcome).not.toHaveBeenCalled();
      acknowledge(outcome === "saved");
      if (outcome === "saved") {
        await waitFor(() => expect(leave, outcome).toHaveBeenCalledTimes(1));
      } else {
        expect(await screen.findByText("Could not save tool rounds"), outcome).toBeVisible();
        expect(leave, outcome).not.toHaveBeenCalled();
        expect(field, outcome).toHaveValue(151);
      }
      expect(requestMutationMock, outcome).toHaveBeenCalledTimes(2);
      resetSubtest();
    }
  });

  it("guards unsaved manual drafts on exit with cancel, save, discard, idle timeout, and sandbox launcher checks", async () => {
    const portPayload = runtimeSettings();
    portPayload.runtime_config!["gateway.host"] = "127.0.0.1";
    portPayload.runtime_config!["gateway.port"] = 18790;
    const leaveSave = vi.fn();
    requestMutationMock.mockResolvedValue({
      ...portPayload,
      requires_restart: true,
      restart_required_reasons: ["gateway.port"],
      runtime_config: { ...portPayload.runtime_config, "gateway.port": 18791 },
    });
    const client = { requestMutation: requestMutationMock, status: "open", onStatus: () => () => {} } as never;
    function Shell() {
      const { client, getToken } = useClient();
      const { settingsSnapshot, setSettingsSnapshot } = useShellSettings({ client, getToken, view: "settings" });
      return <SettingsView initialSection="advanced" initialSettings={settingsSnapshot ?? portPayload}
        onSettingsChange={setSettingsSnapshot} onBackToChat={leaveSave} themePreference="light"
        onChangeTheme={() => {}} onModelNameChange={() => {}} />;
    }
    render(<ClientProvider client={client} token="tok"><Shell /></ClientProvider>);
    const port = screen.getByRole("spinbutton", { name: "Gateway port" });
    fireEvent.change(port, { target: { value: "18791" } });
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    let dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    expect(leaveSave).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(port).toHaveValue(18791);
    expect(leaveSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "gateway.port": 18791 } }, 20_000,
    ));
    await waitFor(() => expect(leaveSave).toHaveBeenCalledTimes(1));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    resetSubtest();

    const discardPayload = runtimeSettings();
    const leaveDiscard = vi.fn();
    renderSettingsView({ initialSection: "advanced", initialSettings: discardPayload, onBackToChat: leaveDiscard });
    fireEvent.change(screen.getByRole("textbox", { name: "Shared proxy" }), { target: { value: "http://proxy:9000" } });
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    const tabDiscardDialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(tabDiscardDialog).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
    expect(document.getElementById("runtime-tools.exec.enable")).toBeInTheDocument();
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("textbox", { name: "Shared proxy" })).toHaveValue("http://localhost:8080");
    fireEvent.change(screen.getByRole("textbox", { name: "Shared proxy" }), { target: { value: "http://proxy:9001" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    const discardDialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    expect(leaveDiscard).not.toHaveBeenCalled();
    fireEvent.click(within(discardDialog).getByRole("button", { name: "Discard changes" }));
    expect(leaveDiscard).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).not.toHaveBeenCalled();
    resetSubtest();

    const draftPayload = runtimeSettings();
    draftPayload.runtime_config!["tools.exec.enable"] = true;
    draftPayload.runtime_config!["tools.exec.sandbox"] = "bwrap";
    draftPayload.runtime_config!["tools.exec.sandbox_launcher"] = "";
    draftPayload.advanced.exec_sandbox_status = {
      state: "unavailable", reason: "launcher_missing", launcher: null, revision: "r1", supported_backend: "bwrap",
    };
    const leaveDrafts = vi.fn();
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: draftPayload,
      webuiCapabilities: ["webui.sandbox-settings.v1"],
      onBackToChat: leaveDrafts,
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Idle timeout" }), { target: { value: "45" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.getByRole("dialog", { name: "Unsaved changes" })).toBeVisible();
    expect(leaveDrafts).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard changes" }));
    expect(leaveDrafts).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const sandbox = within(screen.getByRole("region", { name: "Command sandbox" }));
    fireEvent.click(sandbox.getByRole("button", { name: "Advanced options" }));
    fireEvent.change(sandbox.getByRole("textbox", { name: "Trusted launcher path" }), { target: { value: "/usr/bin/bwrap" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.getByRole("dialog", { name: "Unsaved changes" })).toBeVisible();
    expect(leaveDrafts).toHaveBeenCalledTimes(1);
  });

  it("auto-saves shell edits alongside dirty launcher drafts, interpolates numeric ranges, and avoids mid-typing focus steals", async () => {
    const payload = runtimeSettings();
    payload.runtime_config!["tools.exec.enable"] = true;
    payload.runtime_config!["tools.exec.sandbox"] = "bwrap";
    payload.runtime_config!["tools.exec.sandbox_launcher"] = "";
    payload.runtime_config!["tools.exec.path_prepend"] = "";
    payload.runtime_config!["agents.defaults.tool_hint_max_length"] = 80;
    payload.advanced.exec_sandbox_status = {
      state: "unavailable", reason: "launcher_missing", launcher: null, revision: "r1", supported_backend: "bwrap",
    };
    requestMutationMock.mockImplementation(async (_method, { values }) => ({
      ...payload,
      runtime_config: { ...payload.runtime_config, ...values },
    }));
    renderSettingsView({
      initialSection: "advanced",
      initialSettings: payload,
      webuiCapabilities: ["webui.sandbox-settings.v1"],
    });

    const sandbox = within(screen.getByRole("region", { name: "Command sandbox" }));
    fireEvent.click(sandbox.getByRole("button", { name: "Advanced options" }));
    fireEvent.change(sandbox.getByRole("textbox", { name: "Trusted launcher path" }), { target: { value: "/usr/bin/bwrap" } });
    fireEvent.change(sandbox.getByRole("textbox", { name: "PATH priority" }), { target: { value: "/opt/bin" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.path_prepend": "/opt/bin" } }, 20_000,
    ), { timeout: 2000 });
    expect(await sandbox.findByText("Saved.")).toBeVisible();

    const summaryLen = screen.getByRole("spinbutton", { name: "Summary length" });
    const toolRounds = screen.getByRole("spinbutton", { name: "Tool rounds" });
    fireEvent.change(summaryLen, { target: { value: "5" } });
    toolRounds.focus();
    expect(toolRounds).toHaveFocus();
    expect(await screen.findByRole("alert", {}, { timeout: 2000 })).toHaveTextContent("Enter a whole number from 20 to 500.");
    expect(summaryLen).toHaveAttribute("aria-invalid", "true");
    expect(toolRounds).toHaveFocus();
  });

  it("auto-saves sibling controls in a manual group, guards beforeunload, and protects dirty SettingsTextEditor dialogs", async () => {
    const payload = runtimeSettings();
    payload.runtime_config!["gateway.host"] = "127.0.0.1";
    payload.runtime_config!["gateway.port"] = 18790;
    payload.runtime_config!["gateway.restart_mode"] = "auto";
    requestMutationMock.mockImplementation(async (_method, { values }) => ({
      ...payload,
      runtime_config: { ...payload.runtime_config, ...values },
    }));
    const view = renderSettingsView({ initialSection: "advanced", initialSettings: payload });

    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);

    const port = screen.getByRole("spinbutton", { name: "Gateway port" });
    fireEvent.change(port, { target: { value: "18799" } });
    expect(requestMutationMock).not.toHaveBeenCalled();

    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole("combobox", { name: "Restart mode" }));
    fireEvent.click(screen.getByRole("option", { name: "exec" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "gateway.restart_mode": "exec" } }, 20_000,
    ));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(port).toHaveValue(18799);

    fireEvent.click(screen.getByRole("button", { name: "System" }));
    const tabDialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(tabDialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "gateway.port": 18799 } }, 20_000,
    ));
    await waitFor(() => expect(document.getElementById("runtime-tools.exec.enable")).toBeInTheDocument());

    const savedUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(savedUnload);
    expect(savedUnload.defaultPrevented).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Gateway port" }), { target: { value: "18800" } });
    const unmountCheck = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unmountCheck);
    expect(unmountCheck.defaultPrevented).toBe(true);
    view.unmount();
    const afterUnmount = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterUnmount);
    expect(afterUnmount.defaultPrevented).toBe(false);
    resetSubtest();

    renderSettingsView({ initialSection: "advanced", initialSettings: runtimeSettings() });
    const trigger = screen.getByRole("button", { name: "Environment variables", expanded: false });
    fireEvent.click(trigger);
    let dialog = screen.getByRole("dialog", { name: "Environment variables" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Environment variables" })).not.toBeInTheDocument());

    fireEvent.click(trigger);
    dialog = screen.getByRole("dialog", { name: "Environment variables" });
    const editor = within(dialog).getByRole("textbox");
    fireEvent.change(editor, { target: { value: "TERM\nCUSTOM_VAR" } });
    fireEvent.keyDown(dialog, { key: "Escape" });
    let confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Environment variables" })).toBeVisible();
    expect(editor).toHaveValue("TERM\nCUSTOM_VAR");

    fireEvent.pointerDown(dialog.closest("[data-dialog-backdrop]")!);
    confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Environment variables" })).not.toBeInTheDocument());
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("confirms security-lowering runtime toggles while keeping re-tightening toggles instant", async () => {
    let safetyPayload = runtimeSettings();
    safetyPayload.runtime_config!["tools.restrict_to_workspace"] = true;
    safetyPayload.runtime_config!["tools.webui_allow_remote_package_install"] = false;
    requestMutationMock.mockImplementation(async (_method, { values }) => {
      safetyPayload = { ...safetyPayload, runtime_config: { ...safetyPayload.runtime_config, ...values } };
      return safetyPayload;
    });
    renderSettingsView({ initialSection: "advanced", initialSettings: safetyPayload });

    const restrictToggle = screen.getByRole("switch", { name: "Workspace restriction" });
    expect(restrictToggle).toBeChecked();
    fireEvent.click(restrictToggle);
    let dialog = await screen.findByRole("alertdialog", { name: "Disable workspace restriction?" });
    expect(dialog).toHaveTextContent(/anywhere on your machine outside the workspace/i);
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep restriction" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(restrictToggle).toBeChecked();
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(restrictToggle);
    dialog = await screen.findByRole("alertdialog", { name: "Disable workspace restriction?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable restriction" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.restrict_to_workspace": false } }, 20_000,
    ));
    await waitFor(() => {
      expect(restrictToggle).not.toBeChecked();
      expect(restrictToggle).toBeEnabled();
    });

    fireEvent.click(restrictToggle);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.restrict_to_workspace": true } }, 20_000,
    ));
    await waitFor(() => {
      expect(restrictToggle).toBeChecked();
      expect(restrictToggle).toBeEnabled();
    });

    const remoteToggle = screen.getByRole("switch", { name: "Remote installs" });
    expect(remoteToggle).not.toBeChecked();
    expect(remoteToggle).toBeEnabled();
    fireEvent.click(remoteToggle);
    dialog = await screen.findByRole("alertdialog", { name: "Allow remote installs?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep disabled" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(remoteToggle).not.toBeChecked();

    fireEvent.click(remoteToggle);
    dialog = await screen.findByRole("alertdialog", { name: "Allow remote installs?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow remote installs" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.webui_allow_remote_package_install": true } }, 20_000,
    ));
    await waitFor(() => {
      expect(remoteToggle).toBeChecked();
      expect(remoteToggle).toBeEnabled();
    });

    fireEvent.click(remoteToggle);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.webui_allow_remote_package_install": false } }, 20_000,
    ));
    resetSubtest();

    let unsandboxedShell = runtimeSettings();
    unsandboxedShell.runtime_config!["tools.exec.enable"] = false;
    unsandboxedShell.runtime_config!["tools.exec.sandbox"] = "";
    requestMutationMock.mockImplementation(async (_method, { values }) => {
      unsandboxedShell = { ...unsandboxedShell, runtime_config: { ...unsandboxedShell.runtime_config, ...values } };
      return unsandboxedShell;
    });
    renderSettingsView({ initialSection: "runtime", initialSettings: unsandboxedShell });

    const shellToggle = screen.getByRole("switch", { name: "Shell tool" });
    expect(shellToggle).not.toBeChecked();
    fireEvent.click(shellToggle);
    dialog = await screen.findByRole("alertdialog", { name: "Enable Shell tool without a sandbox?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep disabled" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(shellToggle);
    dialog = await screen.findByRole("alertdialog", { name: "Enable Shell tool without a sandbox?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable Shell tool" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.enable": true } }, 20_000,
    ));
    await waitFor(() => {
      expect(shellToggle).toBeChecked();
      expect(shellToggle).toBeEnabled();
    });

    fireEvent.click(shellToggle);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.enable": false } }, 20_000,
    ));
    resetSubtest();

    const sandboxedShell = runtimeSettings();
    sandboxedShell.runtime_config!["tools.exec.enable"] = false;
    sandboxedShell.runtime_config!["tools.exec.sandbox"] = "bwrap";
    requestMutationMock.mockResolvedValueOnce({
      ...sandboxedShell,
      runtime_config: { ...sandboxedShell.runtime_config, "tools.exec.enable": true },
    });
    renderSettingsView({ initialSection: "runtime", initialSettings: sandboxedShell });
    fireEvent.click(screen.getByRole("switch", { name: "Shell tool" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.enable": true } }, 20_000,
    ));
  });

  it("shows permanent allowlist override warning, blocks invalid regex, and confirms overly broad allow patterns", async () => {
    const broad = [
      ".*", ".+", "^.*$", "^.*", ".*$", "[\\s\\S]*", "^[\\s\\S]*$",
      ".*?", ".+?", "^(?:[\\W\\w]+)$", "[\\d\\D]*", "[\\D\\d]+", ".{0,}", "^(.{1,})$",
      "(?s:.*)", "(?P<cmd>.+)", "\\A.*\\Z", "(?ai)^.*$", "^git status$|.*", "^(?:git status|.*)$",
    ];
    expect(findBroadAllowPatterns([...broad, "^git status$"].join("\n"))).toEqual(broad);
    expect(findBroadAllowPatterns("^git\\s+status$\n^pytest\\b.*$\n^git (?:status|.*|diff)$")).toEqual([]);
    expect(findBroadAllowPatterns("(?s).*\n^\\S+.*$\n (?s).* ")).toEqual(["(?s).*", "^\\S+.*$"]);

    let payload = runtimeSettings();
    requestMutationMock.mockImplementation(async (_method, { values }) => {
      payload = { ...payload, runtime_config: { ...payload.runtime_config, ...values } };
      return payload;
    });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });

    expect(screen.getByText("Allowlist patterns override all built-in and custom blocked-command rules.")).toBeVisible();

    const trigger = screen.getByRole("button", { name: "Allowed commands", expanded: false });
    fireEvent.click(trigger);
    let dialog = screen.getByRole("dialog", { name: "Allowed commands" });
    expect(within(dialog).getByText("Allowlist patterns override all built-in and custom blocked-command rules.")).toBeVisible();

    let editor = within(dialog).getByRole("textbox");
    const invalid = "  ^git status$\n \n  [unclosed\n";
    fireEvent.change(editor, { target: { value: invalid } });
    expect(requestMutationMock).not.toHaveBeenCalled();
    requestMutationMock.mockRejectedValueOnce(new Error("tools.exec.allow_patterns: invalid regular expression at line 2"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Line 3 is not a valid regular expression: [unclosed");
    expect(editor).toHaveAttribute("aria-invalid", "true");
    expect(editor).toHaveValue(invalid);
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.allow_patterns": ["^git status$", "[unclosed"] } }, 20_000,
    );
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    requestMutationMock.mockClear();

    fireEvent.change(editor, { target: { value: "^git status$\n.*" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    let broadDialog = await screen.findByRole("alertdialog", { name: "Save overly broad allow rule?" });
    expect(broadDialog).toHaveTextContent(".*");
    fireEvent.click(within(broadDialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Allowed commands" })).toBeVisible();
    expect(editor).toHaveValue("^git status$\n.*");
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    broadDialog = await screen.findByRole("alertdialog", { name: "Save overly broad allow rule?" });
    fireEvent.click(within(broadDialog).getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.allow_patterns": ["^git status$", ".*"] } }, 20_000,
    ));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Allowed commands" })).not.toBeInTheDocument());

    fireEvent.click(trigger);
    dialog = screen.getByRole("dialog", { name: "Allowed commands" });
    editor = within(dialog).getByRole("textbox");
    const scoped = ["^git\\s+status$", "^ls(\\s+.*)?$", "(?i)^git status$", "^git (?P<action>status|diff)$"];
    fireEvent.change(editor, { target: { value: scoped.join("\n") } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.allow_patterns": scoped } }, 20_000,
    ));
  });
});
