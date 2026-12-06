import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS } from "@/components/settings/system/runtime-config-fields";
import runtimeConfigKeys from "../../../tests/webui/fixtures/runtime-config-keys.json";
import { TimezonePicker } from "@/components/settings/shared/TimezonePicker";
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
    "gateway.heartbeat.enabled": true,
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

describe("Runtime configuration settings", () => {
  installSettingsViewTestHooks();

  it("keeps editing a number while its last autosave is in flight", async () => {
    const payload = runtimeSettings(), path = "agents.defaults.max_tool_iterations";
    const persisted = (rounds: number) => ({ ...payload, runtime_config: { ...payload.runtime_config, [path]: rounds } });
    let acknowledge!: (snapshot: SettingsPayload) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise<SettingsPayload>((resolve) => { acknowledge = resolve; }))
      .mockResolvedValueOnce(persisted(200));
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });

    const field = screen.getByRole("spinbutton", { name: "Tool rounds" });
    const user = userEvent.setup();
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
  });

  it("covers the shared runtime wire-key catalogue without duplicate editors", () => {
    const paths = RUNTIME_CONFIG_FIELDS.map((field) => field.path);
    expect(new Set(paths).size).toBe(paths.length);
    // This key gates the CLI group rather than having a separate editor.
    const visibilityOnly = "tools.cli_apps.enable";
    expect(RUNTIME_CONFIG_GROUPS.find((group) => group.id === "cli")?.enabledBy).toBe(visibilityOnly);
    expect([...paths, visibilityOnly].sort()).toEqual([...runtimeConfigKeys].sort());
  });

  it("saves Langfuse tracing permission independently of environment credentials", async () => {
    const payload = runtimeSettings();
    payload.runtime_config["agents.defaults.langfuse_enabled"] = true;
    requestMutationMock.mockResolvedValue({ ...payload, requires_restart: true,
      runtime_config: { ...payload.runtime_config, "agents.defaults.langfuse_enabled": false } });
    renderSettingsView({ initialSection: "runtime", initialSettings: payload });

    const permission = screen.getByRole("switch", { name: "Allow Langfuse tracing" });
    expect(permission).toBeChecked(); // The fixture has no environment credentials.
    fireEvent.click(permission);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "agents.defaults.langfuse_enabled": false } }, 20_000,
    ));
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
    expect(permission).not.toBeChecked();
  });

  it("keeps chat permissions and local services available when tool families are disabled", () => {
    const payload = runtimeSettings();
    renderSettingsView({ initialSection: "advanced", initialSettings: {
      ...payload, runtime_config: {
        ...payload.runtime_config, "tools.exec.enable": false,
        "tools.web.enable": false, "tools.cli_apps.enable": false,
      },
    } });
    expect(screen.getByRole("switch", { name: "Local services" })).toBeVisible();
    expect(screen.getByText("Default access")).toBeVisible();
    expect(screen.getByRole("button", { name: "Default Permission" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Full Access" })).toBeVisible();
  });

  it("places common settings in their feature pages and reserves advanced for low-frequency controls", () => {
    const payload = runtimeSettings();
    payload.image_generation.enabled = true;
    renderSettingsView({ initialSection: "runtime", initialSettings: payload });
    expect(document.getElementById("runtime-tools.exec.enable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(document.getElementById("runtime-tools.exec.sandbox")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Image generation" })).getByRole("button", { name: "Configure" }));
    expect(document.getElementById("runtime-tools.image_generation.save_dir")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("switch", { name: "Web access" })).toBeInTheDocument();
  });

  it("offers only the memory consolidation switch and saves only dream.enabled", async () => {
    const payload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: { ...payload.runtime_config, "agents.defaults.dream.enabled": false } });
    renderSettingsView({ initialSection: "memory", initialSettings: payload });
    const memory = within(screen.getByRole("region", { name: "Memory consolidation" }));
    expect(memory.getAllByRole("switch")).toHaveLength(1);
    fireEvent.click(screen.getByRole("switch", { name: "Memory consolidation" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "agents.defaults.dream.enabled": false } }, 20_000));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Memory consolidation" })).not.toBeChecked());
  });

  it("explains unavailable memory settings instead of rendering a blank page", () => {
    renderSettingsView({ initialSection: "memory", initialSettings: settingsPayload() });
    expect(screen.getByText("Update the gateway to edit these settings.")).toBeVisible();
  });

  it.each(["bwrap", "seatbelt", ""])("saves the %s sandbox and reveals its path settings", async (backend) => {
    const payload = runtimeSettings();
    payload.runtime_config!["tools.exec.sandbox"] = backend ? "" : "seatbelt";
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: { ...payload.runtime_config, "tools.exec.sandbox": backend } });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    fireEvent.click(screen.getByRole("combobox", { name: "Command sandbox" }));
    fireEvent.click(screen.getByRole("option", { name: backend || "None" }));
    if (backend) expect(document.getElementById("runtime-tools.exec.sandbox_ro_binds")).toBeVisible();
    else expect(document.getElementById("runtime-tools.exec.sandbox_ro_binds")).not.toBeInTheDocument();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith("settings.runtime_config.update", { values: { "tools.exec.sandbox": backend } }, 20_000));
  });

  it("edits lists in a dialog, cancels drafts, and retains failed saves for retry", async () => {
    const payload = runtimeSettings();
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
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
    requestMutationMock.mockResolvedValueOnce({ ...payload, requires_restart: true,
      runtime_config: { ...payload.runtime_config, "tools.exec.allowed_env_keys": ["TERM", "COLORTERM"] } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("Changes take effect after restart")).toBeVisible();
    fireEvent.click(trigger);
    expect(within(screen.getByRole("dialog")).getByRole("textbox")).toHaveValue("TERM\nCOLORTERM");
  });

  it("saves only edited fields using the existing settings footer", async () => {
    const payload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...payload, requires_restart: true,
      runtime_config: { ...payload.runtime_config, "tools.exec.timeout": 90 } });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" }), { target: { value: "90" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 90 } }, 20_000,
    ));
    expect(await screen.findByText("Changes take effect after restart")).toBeInTheDocument();
  });

  it("keeps a loaded custom runtime editable when typing through a preset", async () => {
    const payload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: {
      ...payload.runtime_config, "tools.exec.timeout": 9000,
    } });
    const user = userEvent.setup();
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    const field = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });

    await user.clear(field);
    await user.type(field, "900");
    expect(field).toHaveFocus();
    expect(field).toHaveValue(900);
    await user.type(field, "0");
    expect(field).toHaveFocus();
    expect(field).toHaveValue(9000);

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 9000 } }, 20_000,
    ));
  });

  it("validates numbers and keeps a failed draft editable", async () => {
    requestMutationMock.mockRejectedValue(new Error("Could not save settings"));
    renderSettingsView({ initialSection: "advanced", initialSettings: runtimeSettings() });
    const field = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    fireEvent.change(field, { target: { value: "-1" } });
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "17" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save settings");
    expect(field).toHaveValue(17);
  });

  it.each([
    ["24 hours", 86400],
    ["No time limit", 0],
  ])("saves the %s command runtime preset in seconds", async (label, seconds) => {
    const payload = runtimeSettings();
    payload.runtime_config["tools.exec.timeout"] = 3600;
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: {
      ...payload.runtime_config, "tools.exec.timeout": seconds,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });

    const control = screen.getByRole("combobox", { name: "Command runtime" });
    expect(control).toHaveTextContent("1 hour");
    expect(screen.getByText("Timed runs: up to 24 hours")).toBeVisible();
    fireEvent.click(control);
    fireEvent.click(screen.getByRole("option", { name: label }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": seconds } }, 20_000,
    ));
  });

  it("rejects over-limit custom input without clamping or saving it", async () => {
    const payload = runtimeSettings();
    payload.runtime_config["tools.exec.timeout"] = 3600;
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: {
      ...payload.runtime_config, "tools.exec.timeout": 86400,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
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

  it("starts a custom duration from No time limit without saving an empty value", async () => {
    const payload = runtimeSettings();
    payload.runtime_config["tools.exec.timeout"] = 0;
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: {
      ...payload.runtime_config, "tools.exec.timeout": 120,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    fireEvent.click(screen.getByRole("combobox", { name: "Command runtime" }));
    fireEvent.click(screen.getByRole("option", { name: "Custom (seconds)" }));
    const field = screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    expect(field).toHaveValue(null);
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "120" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 120 } }, 20_000,
    ));
  });

  it("uses the gateway's configured runtime limit for presets and custom input", () => {
    const payload = runtimeSettings();
    payload.advanced.exec_max_runtime_limit = 7200;
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    expect(screen.getByText("Timed runs: up to 2 hours")).toBeVisible();
    expect(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" })).toHaveAttribute("max", "7200");
    fireEvent.click(screen.getByRole("combobox", { name: "Command runtime" }));
    expect(screen.getByRole("option", { name: "2 hours" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "24 hours" })).not.toBeInTheDocument();
  });

  it("keeps runtime editing available on a host without limit metadata", async () => {
    const payload = runtimeSettings();
    requestMutationMock.mockResolvedValue({ ...payload, runtime_config: {
      ...payload.runtime_config, "tools.exec.timeout": 90,
    } });
    renderSettingsView({ initialSection: "advanced", initialSettings: {
      ...payload, advanced: settingsPayload().advanced,
    } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Custom runtime (seconds)" }), { target: { value: "90" } });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "tools.exec.timeout": 90 } }, 20_000,
    ));
  });

  it("preserves drafts when navigating away and supports explicit clearing", async () => {
    let payload = runtimeSettings();
    requestMutationMock.mockImplementation(async (_method, update) => {
      payload = { ...payload, runtime_config: { ...payload.runtime_config, ...update.values } };
      return payload;
    });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    const proxy = screen.getByRole("textbox", { name: "Shared proxy" });
    expect(proxy).toHaveAttribute("type", "text");
    expect(proxy).toHaveValue("http://localhost:8080");
    fireEvent.change(proxy, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Shared proxy", { selector: "input" })).toHaveValue("");
    fireEvent.click(within(screen.getByRole("region", { name: "Shared proxy" })).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "network.proxy": null } }, 20_000,
    ));
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Shared proxy", { selector: "input" })).toHaveValue("");
  });

  it("saves proxy address and authentication together without exposing the password in the address", async () => {
    const payload = runtimeSettings();
    payload.runtime_config!["network.proxy"] = "http://old:p%40ss@proxy:8080";
    requestMutationMock.mockImplementation(async (_method, update) => ({
      ...payload, runtime_config: { ...payload.runtime_config, ...update.values }, requires_restart: true,
    }));
    renderSettingsView({ initialSection: "advanced", initialSettings: payload });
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

  it("keeps an existing timezone alias selectable and accepts only listed search results", async () => {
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
  });

  it("selects a manual timezone from search results and persists both fields", async () => {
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
    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "Shanghai" } });
    fireEvent.keyDown(search, { key: "Tab" });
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

  it("flushes debounced auto-save edits immediately on unmount instead of discarding them", async () => {
    const payload = runtimeSettings();
    requestMutationMock.mockResolvedValue({
      ...payload,
      runtime_config: { ...payload.runtime_config, "agents.defaults.max_tool_iterations": 150 },
    });
    vi.useFakeTimers();
    const view = renderSettingsView({ initialSection: "advanced", initialSettings: payload });
    const field = screen.getByRole("spinbutton", { name: "Tool rounds" });
    fireEvent.change(field, { target: { value: "150" } });
    expect(requestMutationMock).not.toHaveBeenCalled();
    view.unmount();
    vi.useRealTimers();
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "agents.defaults.max_tool_iterations": 150 } }, 20_000,
    ));
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
  });

  it.each(["saved", "rejected"])("waits for edits made during the exit save (%s)", async (outcome) => {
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
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenNthCalledWith(1,
      "settings.runtime_config.update", { values: { [path]: 150 } }, 20_000,
    ));
    expect(field).toBeEnabled();
    fireEvent.change(field, { target: { value: "151" } });
    acknowledge();
    await waitFor(() => expect(requestMutationMock).toHaveBeenNthCalledWith(2,
      "settings.runtime_config.update", { values: { [path]: 151 } }, 20_000,
    ));
    expect(leave).not.toHaveBeenCalled();
    acknowledge(outcome === "saved");
    if (outcome === "saved") {
      await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
    } else {
      expect(await screen.findByText("Could not save tool rounds")).toBeVisible();
      expect(leave).not.toHaveBeenCalled();
      expect(field).toHaveValue(151);
    }
    expect(requestMutationMock).toHaveBeenCalledTimes(2);
  });

  it("prompts before leaving with unsaved manual runtime config edits and supports cancel, discard, and save", async () => {
    const payload = runtimeSettings();
    payload.runtime_config!["gateway.host"] = "127.0.0.1";
    payload.runtime_config!["gateway.port"] = 18790;
    const leave = vi.fn();
    requestMutationMock.mockResolvedValue({
      ...payload,
      requires_restart: true,
      restart_required_reasons: ["gateway.port"],
      runtime_config: { ...payload.runtime_config, "gateway.port": 18791 },
    });
    renderSettingsView({ initialSection: "advanced", initialSettings: payload, onBackToChat: leave });

    const port = screen.getByRole("spinbutton", { name: "Gateway port" });
    fireEvent.change(port, { target: { value: "18791" } });
    expect(requestMutationMock).not.toHaveBeenCalled();

    // Cancel keeps editing and preserves the draft.
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    let dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    expect(leave).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(port).toHaveValue(18791);
    expect(leave).not.toHaveBeenCalled();

    // Save changes persists the manual field and completes leaving without a redundant restart modal.
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "gateway.port": 18791 } }, 20_000,
    ));
    await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("discards unsaved manual runtime config edits when the user chooses Discard changes", async () => {
    const payload = runtimeSettings();
    const leave = vi.fn();
    renderSettingsView({ initialSection: "advanced", initialSettings: payload, onBackToChat: leave });

    fireEvent.change(screen.getByRole("textbox", { name: "Shared proxy" }), { target: { value: "http://proxy:9000" } });
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));

    const dialog = screen.getByRole("dialog", { name: "Unsaved changes" });
    expect(leave).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("guards unsaved idle timeout and sandbox launcher manual drafts on exit", async () => {
    const payload = runtimeSettings();
    payload.runtime_config!["tools.exec.enable"] = true;
    payload.runtime_config!["tools.exec.sandbox"] = "bwrap";
    payload.runtime_config!["tools.exec.sandbox_launcher"] = "";
    payload.advanced.exec_sandbox_status = {
      state: "unavailable", reason: "launcher_missing", launcher: null, revision: "r1", supported_backend: "bwrap",
    };
    const leave = vi.fn();
    renderSettingsView({
      initialSection: "runtime",
      initialSettings: payload,
      webuiCapabilities: ["webui.sandbox-settings.v1"],
      onBackToChat: leave,
    });

    fireEvent.change(screen.getByRole("textbox", { name: "Idle timeout" }), { target: { value: "45" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.getByRole("dialog", { name: "Unsaved changes" })).toBeVisible();
    expect(leave).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard changes" }));
    expect(leave).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const sandbox = within(screen.getByRole("region", { name: "Command sandbox" }));
    fireEvent.click(sandbox.getByRole("button", { name: "Advanced options" }));
    fireEvent.change(sandbox.getByRole("textbox", { name: "Trusted launcher path" }), { target: { value: "/usr/bin/bwrap" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.getByRole("dialog", { name: "Unsaved changes" })).toBeVisible();
    expect(leave).toHaveBeenCalledTimes(1);
  });
});
