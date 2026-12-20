import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RuntimeConfigSettings, useRuntimeConfigSettings } from "@/components/settings/system/RuntimeConfigSettings";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { SettingsPayload } from "@/lib/types";
import { installSettingsViewTestHooks, renderSettingsView, requestMutationMock, settingsPayload } from "@/tests/settings-test-utils";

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

    // 1. Launcher supports Cancel and Enter submit.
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

    // 2. Invalid Command runtime renders exactly one alert (not duplicated in sandbox status card).
    const timeoutInput = sandbox.getByRole("spinbutton", { name: "Custom runtime (seconds)" });
    fireEvent.change(timeoutInput, { target: { value: "86401" } });
    expect(sandbox.getAllByRole("alert")).toHaveLength(1);
    expect(sandbox.getByRole("alert")).toHaveTextContent("1 to 86,400");

    // 3. Path priority server error renders adjacent to field with valid aria-describedby target (no dangling ID).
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

    // 4. Disabling Shell tool disables Trusted launcher path input and Save button.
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
