import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteInstances } from "@/components/remote/RemoteInstances";
import { useRemoteConnections } from "@/components/remote/remote-context";
import { LazyRemoteConnectionsPage } from "@/components/remote/LazyRemoteConnectionsPage";
import { PairingCodePopup } from "@/components/pairing/PairingCodePopup";
import { ToastProvider } from "@/components/ui/toast";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { workspaceTopBarProps } from "@/tests/fixtures/workspace-top-bar";
import { HOST_BRIDGE } from "@/components/remote/host-bridge";
import { readSelectedRemote, readRecentRemotes, rememberSelectedRemote, validateRemoteConnection, type RemoteConnection } from "@/lib/remote-instances";
import i18n from "@/i18n";
import * as clipboard from "@/lib/clipboard";
import { clearPairReturn, initializePairReturn } from "@/lib/remote-pair-return";
import type { Window as HappyWindow } from "happy-dom";

(window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = true;

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  const discover = vi.fn();
  const onStatus = vi.fn();
  const inspect = vi.fn();
  return { read: vi.fn(), request, discover, inspect, onStatus, client: { status: "open", requestMutation: (action: string, payload: unknown, timeout: number) => {
    // Quick pairing prepares a local-only invitation when Add server opens;
    // these tests track SSH/config mutations separately from that lifecycle.
    if (action === "remote.pair_start") return Promise.resolve({ id: "pending-pair", command: "nanobot remote pair nbpr1.public", expires: Date.now() / 1000 + 600 });
    if (action === "remote.pair_cancel") return Promise.resolve({ cancelled: true });
    return action === "remote.discover" ? discover(payload) : action === "remote.inspect" ? inspect(payload) : request(action, payload, timeout);
  }, onStatus }, token: () => "local-token" };
});
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client: mocks.client, getToken: mocks.token }) }));
vi.mock("@/lib/remote-instances", async (original) => ({
  ...await original<typeof import("@/lib/remote-instances")>(), readRemoteInstances: mocks.read,
}));

const profile = { id: "3b968d52-081d-4898-9970-ff0a1fc93817", name: "Team server", host: "ubuntu@example.test", port: 22, config_path: "~/.nanobot/config.json", ssh_config: "", identity_file: "", runtime_user: "", connected: false };
const connection: RemoteConnection = { ...profile, hostname: "team-host", gateway_id: "gateway-1", url: "http://127.0.0.1:23456/#/?bootstrapSecret=private-secret" };
const noop = () => {};
const topBar = workspaceTopBarProps();
function LocalShell({ initialRemote = false }) {
  const connections = useRemoteConnections();
  const [remotePage, setRemotePage] = useState(initialRemote);
  useEffect(() => {
    const route = () => setRemotePage(window.location.hash === "#/remote");
    window.addEventListener("hashchange", route);
    return () => window.removeEventListener("hashchange", route);
  }, []);
  return <>
  <WorkspaceTopBar {...topBar} view={connections?.managing || remotePage ? "remote" : "chat"} />
  <main><div hidden={connections?.managing} aria-hidden={connections?.managing || undefined}>
    {remotePage ? <LazyRemoteConnectionsPage onBackToChat={() => setRemotePage(false)} /> : <><p>Local conversations</p><textarea aria-label="Local draft" /></>}
  </div>{connections?.managing && <LazyRemoteConnectionsPage onBackToChat={connections.closeManagement} />}</main>
  </>;
}
const view = (initialRemote = false) => render(<RemoteInstances><LocalShell initialRemote={initialRemote} /></RemoteInstances>);

async function resetScenario() {
  cleanup();
  clearPairReturn();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  document.documentElement.classList.remove("dark");
  await i18n.changeLanguage("en");
  window.sessionStorage.clear(); window.localStorage.clear();
  window.history.replaceState(null, "", "#/new");
  mocks.onStatus.mockReset().mockImplementation((handler) => { handler("open"); return () => {}; });
  mocks.read.mockReset().mockResolvedValue({ available: true, machine_name: "Xubin-Mac", profiles: [profile] });
  mocks.discover.mockReset().mockResolvedValue({ hosts: [], files: [], incomplete: false });
  mocks.inspect.mockReset().mockResolvedValue({ hostname: "team-host", candidates: [{ config_path: "~/.nanobot/config.json", runtime_user: "", service: "" }], incomplete: false });
  mocks.request.mockReset().mockImplementation(async (action: string) => {
    if (action === "remote.connect") {
      const current = await mocks.read.getMockImplementation()?.("local-token", []);
      mocks.read.mockResolvedValue({ ...current, profiles: current.profiles.map((item: typeof profile) => item.id === profile.id
        ? { ...item, connected: true, gateway_id: connection.gateway_id, health_check: 1 } : item) });
      return connection;
    }
    if (action === "remote.save") return { id: profile.id };
    if (action === "remote.disconnect") return { available: true, profiles: [profile] };
    return {};
  });
}

beforeEach(resetScenario);
afterEach(() => { cleanup(); clearPairReturn(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function readyRemote() {
  const frame = await screen.findByTitle("nanobot on Team server");
  await act(async () => { fireEvent.load(frame); });
  await waitFor(() => expect(readSelectedRemote()?.id).toBe(profile.id));
  return frame;
}
async function chooseHost(name: string) {
  fireEvent.pointerDown(await screen.findByRole("button", { name: i18n.t("remote.switchHost") }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}
async function openDirectory() {
  await chooseHost(i18n.t("remote.manageConnections"));
  await screen.findByRole("heading", { name: i18n.t("remote.title") });
}
function chooseExistingSSH() {
  fireEvent.pointerDown(screen.getByRole("button", { name: i18n.t("remote.pair.otherWays") }), { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByRole("menuitem", { name: i18n.t("remote.pair.useSSH") }));
}
async function addAndInspect() {
  view(); await openDirectory();
  fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
  chooseExistingSSH();
  fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: profile.host } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
}

const pairId = "c6f4f0b0-99d2-4b90-883e-903353a4a0dc";
const pairCode = `nbpc1.${btoa(JSON.stringify({ id: pairId, data: "encrypted" })).replace(/=+$/, "")}`;
function prepareReturn() {
  mocks.request.mockImplementation(async (action: string) => action === "remote.pair_preview" ? {
    id: pairId, hostname: "New server", host: "ubuntu@new.example", fingerprint: "SHA256:verified",
    authorized_until: Date.now() / 1000 + 86400, revoke_command: "nanobot remote revoke device",
  } : connection);
  window.history.replaceState(null, "", `http://localhost:3000/#/remote?pairing=${pairCode}`);
  initializePairReturn();
}

describe("remote instance UX", () => {
  it("offers hosted WebUIs as independent links without local SSH controls", async () => {
    mocks.read.mockResolvedValue({ available: false, profiles: [], host_links: {
      [window.location.origin]: "Build server",
      "https://review.example.test": "Review server",
    } });
    view();
    const switcher = await screen.findByRole("button", { name: i18n.t("remote.switchHost") });
    expect(switcher.querySelector("[data-sidebar-host-label]")).toHaveTextContent("Build server");
    fireEvent.pointerDown(switcher, { button: 0, ctrlKey: false });
    expect(await screen.findByRole("menuitem", { current: true })).toHaveTextContent("Build server");
    const link = await screen.findByRole("menuitem", { name: "Review server review.example.test" });
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "https://review.example.test");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expect(screen.queryByRole("menuitem", { name: i18n.t("remote.manageConnections") })).not.toBeInTheDocument();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("explains checked and unchecked compatibility states without updating either machine", async () => {
    for (const status of ["compatible", "unknown", "update_host", "update_client"] as const) {
      await resetScenario();
      mocks.read.mockResolvedValue({ available: true, client_version: "1.0.0", profiles: [{ ...profile,
        compatibility: { status, client_version: "1.0.0", host_version: "2.0.0" } }] });
      view(); await openDirectory();
      fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "Version check" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("1.0.0"), status).toBeVisible();
      expect(within(dialog).getByText("2.0.0"), status).toBeVisible();
      expect(within(dialog).getByRole("status"), status).toHaveTextContent(i18n.t(`remote.compatibility.${status}`));
      if (status === "compatible") expect(within(dialog).queryByRole("link"), status).not.toBeInTheDocument();
      else expect(within(dialog).getByRole("link", { name: "Update guide" }), status).toHaveAttribute("rel", "noopener noreferrer");
      expect(mocks.request, status).not.toHaveBeenCalled();
    }

    // Unchecked host stays distinct from an incompatible host.
    await resetScenario();
    view(); await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Version check" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Not checked yet");
    expect(within(dialog).queryByRole("link")).not.toBeInTheDocument();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("offers version guidance instead of network diagnosis or SSH configuration on incompatible restore or connect", async () => {
    for (const [code, status] of [
      ["webui_compatibility_unknown", "unknown"],
      ["host_update_required", "update_host"],
      ["client_update_required", "update_client"],
    ] as const) {
      await resetScenario();
      rememberSelectedRemote(connection);
      mocks.read.mockResolvedValue({ available: true, client_version: "1.0.0", profiles: [{ ...profile,
        compatibility: { status, client_version: "1.0.0", host_version: "2.0.0" } }] });
      mocks.request.mockRejectedValue(new Error(code));
      view();
      await screen.findByRole("region", { name: i18n.t(`remote.compatibility.${status}`) });
      expect(screen.queryByRole("region", { name: "Server connection lost" }), code).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Version check" }));
      expect(within(await screen.findByRole("dialog")).getByRole("status"), code).toHaveTextContent(i18n.t(`remote.compatibility.${status}`));
      expect(screen.queryByRole("textbox", { name: "SSH address" }), code).not.toBeInTheDocument();
      expect(readSelectedRemote()?.id, code).toBe(profile.id);
    }

    // Direct connect to an incompatible host opens version guidance without opening SSH setup.
    await resetScenario();
    mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, compatibility: {
      status: "update_client", client_version: "1.0.0", host_version: "2.0.0",
    } }] });
    mocks.request.mockRejectedValueOnce(new Error("client_update_required"));
    view(true);
    fireEvent.click(await screen.findByRole("button", { name: "Team server ubuntu@example.test" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Update this computer");
    expect(within(dialog).queryByRole("textbox", { name: "SSH address" })).not.toBeInTheDocument();
    expect(readSelectedRemote()).toBeNull();
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it("reports an attempt to open the local gateway across toast, fallback, and pairing popup surfaces", async () => {
    for (const surface of ["toast", "no provider", "pairing popup"] as const) {
      await resetScenario();
      mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, paired: true }] });
      mocks.request.mockRejectedValueOnce(new Error("same_instance"));
      const shell = <>
        <LocalShell initialRemote />
        {surface === "pairing popup" && <PairingCodePopup
          requests={[{ code: "ABCD-EFGH", channel: "telegram", sender_id: "alice" }]}
          total={1} busyCode={null} error={null} onApprove={noop} onDismiss={noop} />}
      </>;
      render(<RemoteInstances>{surface === "no provider" ? shell : <ToastProvider>{shell}</ToastProvider>}</RemoteInstances>);

      const directory = await screen.findByRole("region", { name: i18n.t("remote.title") });
      const server = await within(directory).findByRole("button", { name: "Team server ubuntu@example.test" });
      fireEvent.click(server);
      const alert = await screen.findByRole("alert");
      expect(alert, surface).toHaveTextContent(i18n.t("remote.errors.same_instance"));
      if (surface === "toast") {
        expect(alert.closest("[data-toast-tone]"), surface).toHaveAttribute("data-toast-tone", "error");
        expect(screen.queryByRole("button", { name: "Retry" }), surface).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        expect(screen.queryByRole("alert"), surface).not.toBeInTheDocument();
        expect(mocks.request, surface).toHaveBeenCalledTimes(1);
      } else expect(within(directory).getByRole("alert"), surface).toBe(alert);
      expect(server, surface).toBeEnabled();
      expect(readSelectedRemote(), surface).toBeNull();
    }
  });

  it("explains a paired route once and shows device expiry hints only when relevant", async () => {
    mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, paired: true }] });
    view(); await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: i18n.t("remote.pair.route") }));
    const dialog = await screen.findByRole("dialog", { name: i18n.t("remote.pair.route") });
    expect(within(dialog).getAllByText(i18n.t("remote.pair.routeHint").replace(/\s+/g, " ").trim())).toHaveLength(1);
    expect(dialog).toHaveAccessibleDescription(i18n.t("remote.pair.routeHint").replace(/\s+/g, " ").trim());
    expect(within(dialog).getByRole("combobox", { name: i18n.t("remote.pair.route") })).toBeEnabled();
    expect(mocks.request).not.toHaveBeenCalled();

    for (const [days, visible] of [[-1, true], [3, true], [30, false]] as const) {
      await resetScenario();
      mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, paired: true,
        authorized_until: Math.floor(Date.now() / 1000) + days * 86400 }] });
      view(true);
      await screen.findByRole("button", { name: /Team server ubuntu@example.test/ });
      expect(!!screen.queryByText(days < 0 ? /Authorization expired/ : /Authorization expires/), `days=${days}`).toBe(visible);
    }
  });

  it("renames an open server without reloading its view for SSH and paired profiles", async () => {
    for (const paired of [false, true]) {
      await resetScenario();
      let saved = { ...profile, paired, connected: true };
      let accept!: () => void;
      const saving = new Promise<void>(resolve => { accept = resolve; });
      mocks.read.mockImplementation(async () => ({ available: true, profiles: [saved] }));
      mocks.request.mockImplementation(async (action, payload) => {
        if (action === "remote.connect") return connection;
        if (action === "remote.rename") { await saving; saved = { ...saved, name: payload.name }; return { available: true, profiles: [saved] }; }
        return {};
      });
      view();
      await chooseHost("Team server ubuntu@example.test");
      const frame = await readyRemote();
      const source = { postMessage: vi.fn() };
      Object.defineProperty(frame, "contentWindow", { value: source });
      act(() => window.dispatchEvent(new MessageEvent("message", { source: source as unknown as Window,
        origin: "http://127.0.0.1:23456", data: { channel: HOST_BRIDGE, type: "hello" } })));
      await openDirectory();
      fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      const input = await screen.findByRole("textbox", { name: "Name" });
      expect(input, `paired=${paired}`).toHaveValue("Team server");
      expect(input, `paired=${paired}`).toHaveAccessibleName("Name");
      expect(within(screen.getByRole("dialog")).getByText("Name", { exact: true }), `paired=${paired}`).toBeVisible();
      expect(input, `paired=${paired}`).toHaveFocus();
      expect(input, `paired=${paired}`).toHaveAttribute("maxlength", "64");
      expect(screen.getByRole("button", { name: "Save changes" }), `paired=${paired}`).toBeEnabled();
      expect(input.closest("form"), `paired=${paired}`).toHaveAttribute("novalidate");
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      expect(screen.getByRole("alert"), `paired=${paired}`).toHaveTextContent("Enter a name.");
      expect(input, `paired=${paired}`).toHaveFocus();
      fireEvent.change(input, { target: { value: "  腾讯云 nanobot  " } });
      fireEvent.submit(input.closest("form")!);
      expect(screen.getByTitle("nanobot on 腾讯云 nanobot"), `paired=${paired}`).toBe(frame);
      expect(await screen.findByRole("button", { name: "Manage 腾讯云 nanobot" }), `paired=${paired}`).toBeVisible();
      expect(readSelectedRemote()?.name, `paired=${paired}`).toBe("Team server");
      await act(async () => accept());
      await screen.findByRole("button", { name: "Manage 腾讯云 nanobot" });
      expect(mocks.request, `paired=${paired}`).toHaveBeenCalledWith("remote.rename", { id: profile.id, name: "腾讯云 nanobot" }, 65_000);
      expect(screen.getByTitle("nanobot on 腾讯云 nanobot"), `paired=${paired}`).toBe(frame);
      expect(frame, `paired=${paired}`).toHaveAttribute("src", connection.url);
      expect(readSelectedRemote(), `paired=${paired}`).toMatchObject({ id: profile.id, name: "腾讯云 nanobot" });
      expect(document.title, `paired=${paired}`).toBe("腾讯云 nanobot");
      expect(source.postMessage, `paired=${paired}`).toHaveBeenLastCalledWith(expect.objectContaining({ type: "init", name: "腾讯云 nanobot" }), "http://127.0.0.1:23456");
      expect(mocks.request.mock.calls.map(([action]) => action), `paired=${paired}`).toEqual(["remote.connect", "remote.rename"]);
      fireEvent.click(screen.getByRole("button", { name: "腾讯云 nanobot ubuntu@example.test" }));
      expect(screen.getByTitle("nanobot on 腾讯云 nanobot"), `paired=${paired}`).toBe(frame);
      expect(mocks.request, `paired=${paired}`).toHaveBeenCalledTimes(2);
    }
  });

  it("validates blank names, recovers from rename failures on retry or cancel, and renames grouped authorizations", async () => {
    for (const action of ["retry", "cancel"] as const) {
      await resetScenario();
      view(); await openDirectory();
      fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      const input = await screen.findByRole("textbox", { name: "Name" });
      fireEvent.change(input, { target: { value: "   " } });
      expect(screen.getByRole("button", { name: "Save changes" }), action).toBeEnabled();
      fireEvent.submit(input.closest("form")!);
      expect(mocks.request, action).not.toHaveBeenCalled();
      let rejectRename!: (reason: Error) => void;
      mocks.request.mockReturnValueOnce(new Promise((_, reject) => { rejectRename = reject; }));
      const draft = "  Cloud  ";
      fireEvent.change(input, { target: { value: draft } });
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      expect(screen.queryByRole("dialog"), action).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Manage Cloud" }), action).toBeDisabled();

      await act(async () => rejectRename(new Error("local_io_error")));
      const dialog = within(screen.getByRole("dialog"));
      const restoredInput = dialog.getByRole("textbox", { name: "Name" });
      const error = i18n.t("remote.errors.local_io_error");
      expect(dialog.getByRole("alert"), action).toHaveTextContent(error);
      expect(restoredInput, action).toHaveAccessibleDescription(error);
      expect(restoredInput, action).toHaveValue(draft);
      const save = dialog.getByRole("button", { name: "Save changes" });
      expect(save, action).toBeEnabled();
      if (action === "cancel") {
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
        expect(screen.getByRole("button", { name: "Manage Team server" }), action).toBeEnabled();
        expect(mocks.request, action).toHaveBeenCalledTimes(1);
      } else {
        mocks.request.mockResolvedValueOnce({ available: true, profiles: [{ ...profile, name: "Cloud" }] });
        await act(async () => { fireEvent.click(save); });
        expect(mocks.request, action).toHaveBeenNthCalledWith(2, "remote.rename", { id: profile.id, name: "Cloud" }, 65_000);
        expect(screen.getByRole("button", { name: "Manage Cloud" }), action).toBeEnabled();
      }
    }

    // Grouped authorizations offer one instance-level rename.
    await resetScenario();
    const siblings = [{ ...profile, paired: true, instance_id: profile.id }, { ...profile, id: "other-grant", paired: true, instance_id: profile.id }];
    mocks.read.mockResolvedValue({ available: true, profiles: siblings });
    mocks.request.mockResolvedValue({ available: true, profiles: siblings.map((item) => ({ ...item, name: "Cloud" })) });
    view(); await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Name" }), { target: { value: "Cloud" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("button", { name: "Manage Cloud" });
    expect(screen.getAllByRole("button", { name: "Cloud ubuntu@example.test" })).toHaveLength(1);
  });

  it("shows copyable revocation commands and warns about live views before forgetting without acting on cancel", async () => {
    const command = "nanobot remote revoke 0dec816f-55e8-47ab-a8ad-13251e2a4f30 --ssh-user ubuntu";
    const copy = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(true);
    mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, paired: true, revoke_command: command }] });
    view(); await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove connection" }));
    const dialog = await screen.findByRole("dialog", { name: "Forget Team server?" });
    const code = within(dialog).getByText(command);
    expect(code.closest("pre")).not.toBeNull();
    expect(code.closest(".not-prose")).toHaveClass("rounded-floating", "bg-secondary/70", "[&_pre]:[overflow-wrap:anywhere]");
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy code" }));
    expect(await within(dialog).findByRole("button", { name: "Copied" })).toBeVisible();
    expect(copy).toHaveBeenCalledWith(command);
    expect(mocks.request).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(mocks.request).not.toHaveBeenCalled();

    // Connected view warns about unsaved work and open tabs before forgetting.
    await resetScenario();
    mocks.read.mockResolvedValue({ available: true, machine_name: "Xubin-Mac", profiles: [{ ...profile, connected: true }] });
    view(true);
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove connection" }));
    const warnDialog = await screen.findByRole("dialog", { name: "Forget Team server?" });
    expect(within(warnDialog).getByRole("note")).toHaveTextContent("Unsaved work may be lost");
    expect(within(warnDialog).getByRole("note")).toHaveTextContent("tabs using this connection");
    fireEvent.click(within(warnDialog).getByRole("button", { name: "Cancel" }));
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("confirms before disconnecting a cached view and closes an active view only after forgetting succeeds", async () => {
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    await readyRemote();
    await chooseHost("Local nanobot Xubin-Mac");
    await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disconnect" }));
    const disconnectDialog = await screen.findByRole("dialog", { name: "Disconnect from Team server?" });
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect")).toBe(false);
    fireEvent.click(within(disconnectDialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(screen.queryByTitle("nanobot on Team server")).not.toBeInTheDocument());
    expect(mocks.request).toHaveBeenCalledWith("remote.disconnect", { id: profile.id }, 65_000);

    // Forgetting an active view preserves it on failure and closes it only after retry succeeds.
    await resetScenario();
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    const frame = await readyRemote();
    await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove connection" }));
    const forgetDialog = await screen.findByRole("dialog", { name: "Forget Team server?" });
    mocks.request.mockImplementation(async (action: string) => {
      if (action === "remote.remove") throw new Error("local_io_error");
      return {};
    });
    fireEvent.click(within(forgetDialog).getByRole("button", { name: "Remove connection" }));
    await within(forgetDialog).findByRole("alert");
    expect(readSelectedRemote()?.id).toBe(profile.id);
    expect(frame).toBeInTheDocument();
    expect(mocks.request.mock.calls.map(([action]) => action)).toEqual(["remote.connect", "remote.remove"]);

    mocks.request.mockResolvedValue({ available: true, profiles: [] });
    mocks.read.mockRejectedValue(new Error("directory_unavailable"));
    fireEvent.click(within(forgetDialog).getByRole("button", { name: "Remove connection" }));
    await waitFor(() => expect(frame).not.toBeInTheDocument());
    expect(readSelectedRemote()).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage Team server" })).not.toBeInTheDocument();
    expect(mocks.request.mock.calls.map(([action]) => action)).toEqual(["remote.connect", "remote.remove", "remote.remove"]);
  });

  it("groups verified authorizations while keeping unverified instances separate and gating switches on disconnect", async () => {
    const second = { ...profile, id: "f1b18099-61d5-41d7-9c1d-6f647f7000e5", paired: true, instance_id: profile.id };
    mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, paired: true, instance_id: profile.id }, second] });
    view();
    await openDirectory();
    expect(screen.getAllByRole("button", { name: "Team server ubuntu@example.test" })).toHaveLength(1);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Connection details" }));
    const details = await screen.findByRole("dialog", { name: "Connection details" });
    expect(within(details).getByRole("button", { name: /^Connection 1 / })).toBeVisible();
    expect(within(details).getByRole("button", { name: /^Connection 2 / })).toBeVisible();
    fireEvent.pointerDown(within(details).getByRole("button", { name: "Manage connection 1" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Forget connection" }));
    expect(await screen.findByRole("dialog", { name: "Forget this connection?" })).toHaveTextContent(i18n.t("remote.sameInstance.forgetHint"));
    expect(screen.getByRole("button", { name: "Forget" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Forget" }).firstElementChild).not.toHaveClass("truncate");
    expect(screen.queryByRole("button", { name: "Remove connection" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.request).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
    expect(await screen.findAllByRole("menuitem", { name: "Team server ubuntu@example.test" })).toHaveLength(1);

    // Same-address unverified instances stay separate and show config paths.
    await resetScenario();
    mocks.read.mockResolvedValue({ available: true, profiles: [profile, { ...profile, id: "another", config_path: "/srv/other/config.json" }] });
    view(); await openDirectory();
    expect(screen.getAllByRole("button", { name: "Team server ubuntu@example.test" })).toHaveLength(2);
    expect(screen.getByTitle("/srv/other/config.json")).toBeVisible();
    expect(screen.getByTitle(profile.config_path)).toBeVisible();

    // Switching to another grant of an already-connected instance requires disconnecting first.
    await resetScenario();
    const connectedSecond = { ...profile, id: "second-grant", connected: true, paired: true, instance_id: profile.id };
    mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, paired: true, instance_id: profile.id }, connectedSecond] });
    view(); await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Connection details" }));
    const gatedDetails = await screen.findByRole("dialog", { name: "Connection details" });
    expect(within(gatedDetails).getByRole("button", { name: /^Connection 1 / })).toBeDisabled();
    expect(within(gatedDetails).getByRole("button", { name: /^Connection 2 / })).toBeEnabled();
    expect(within(gatedDetails).getByText(i18n.t("remote.sameInstance.switchHint"))).toBeVisible();
    expect(within(gatedDetails).getByRole("button", { name: "Manage connection 1" })).toBeEnabled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("manages connections without changing the remote host, hiding local actions, or losing drafts until explicitly returning local", async () => {
    view();
    await chooseHost("Team server ubuntu@example.test");
    const frame = await readyRemote();
    const originalTitle = document.title;
    const originalHash = window.location.hash;
    mocks.request.mockClear();
    await openDirectory();
    const panel = screen.getByRole("region", { name: "Remote connections" });
    expect(screen.getByRole("main")).toContainElement(panel);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New topic" })).not.toBeInTheDocument();
    expect(screen.getByText("Local conversations")).not.toBeVisible();
    expect(frame).not.toBeVisible();
    const current = within(panel).getByRole("button", { name: "Team server ubuntu@example.test" });
    expect(current).toHaveAttribute("aria-current", "true");
    expect(within(current).getByRole("status")).toHaveTextContent("Connected");
    expect(within(current).getByRole("status").querySelector(".bg-emerald-500")).not.toBeNull();
    expect(within(panel).getByRole("button", { name: "Local nanobot Xubin-Mac" })).not.toHaveAttribute("aria-current");
    expect(readSelectedRemote()?.id).toBe(profile.id);
    expect(window.location.hash).toBe(originalHash);
    expect(document.title).toBe(originalTitle);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(panel).not.toBeInTheDocument());
    expect(screen.getByTitle("nanobot on Team server")).toBe(frame);
    expect(frame).toBeVisible();
    expect(readSelectedRemote()?.id).toBe(profile.id);
    expect(screen.getByRole("button", { name: "Switch host" })).toHaveFocus();
    expect(mocks.request).not.toHaveBeenCalled();

    // Explicit local selection in management returns local without disconnecting.
    await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Local nanobot Xubin-Mac" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(readSelectedRemote()).toBeNull();
    expect(screen.getByText("Local conversations")).toBeVisible();
    expect(frame).toBeInTheDocument();
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect")).toBe(false);

    // Local draft and focus are retained across visiting management.
    await resetScenario();
    view();
    const draft = screen.getByRole("textbox", { name: "Local draft" });
    draft.focus();
    fireEvent.change(draft, { target: { value: "Keep this unsent draft" } });
    await openDirectory();
    expect(screen.queryByRole("textbox", { name: "Local draft" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Remote connections" })).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Local draft" })).toBe(draft);
    expect(draft).toHaveValue("Keep this unsent draft");
    expect(draft).toHaveFocus();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("preserves an in-flight host switch when management opens, stays open, or closes", async () => {
    let finish!: (value: RemoteConnection) => void;
    mocks.request.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    view();
    await chooseHost("Team server ubuntu@example.test");
    await openDirectory();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await act(async () => finish(connection));
    const frame = await readyRemote();
    expect(frame).toBeVisible();
    expect(readSelectedRemote()?.id).toBe(profile.id);

    // Management stays open if an earlier host switch finishes behind it.
    await resetScenario();
    let finishBehind!: (value: RemoteConnection) => void;
    mocks.request.mockImplementation(() => new Promise((resolve) => { finishBehind = resolve; }));
    view();
    await chooseHost("Team server ubuntu@example.test");
    await openDirectory();
    await act(async () => finishBehind(connection));
    const frameBehind = await readyRemote();
    expect(frameBehind).not.toBeVisible();
    expect(screen.getByRole("region", { name: "Remote connections" })).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(frameBehind).toBeVisible();
    expect(readSelectedRemote()?.id).toBe(profile.id);
  });

  it("shows connection health labels independently of the active view and keeps management open on a failed switch", async () => {
    for (const { label, ...health } of [
      { connected: false, connection_error: "disconnected", label: "Disconnected" },
      { connected: true, connection_error: "", label: "Connected" },
      { connected: false, connection_error: "ssh_auth_failed", label: "Connection error" },
    ]) {
      await resetScenario();
      mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, ...health }] });
      view();
      await openDirectory();
      const row = screen.getByRole("button", { name: "Team server ubuntu@example.test" });
      expect(row, label).not.toHaveAttribute("aria-current");
      expect(within(row).getByRole("status"), label).toHaveTextContent(label);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      fireEvent.pointerDown(screen.getByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
      const item = await screen.findByRole("menuitem", { name: "Team server ubuntu@example.test" });
      expect(within(item).getByRole("status"), label).toHaveTextContent(label);
      expect(item, label).toHaveAccessibleDescription(label);
    }

    // Failed switch from management keeps management open and stays on current server.
    await resetScenario();
    const other = { ...profile, id: "f1b18099-61d5-41d7-9c1d-6f647f7000e5", name: "Other server" };
    mocks.read.mockResolvedValue({ available: true, profiles: [profile, other] });
    view();
    await chooseHost("Team server ubuntu@example.test");
    await readyRemote();
    await openDirectory();
    mocks.request.mockRejectedValue(new Error("ssh_unreachable"));
    fireEvent.click(screen.getByRole("button", { name: "Other server ubuntu@example.test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("remote.errors.ssh_unreachable"));
    expect(readSelectedRemote()?.id).toBe(profile.id);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Add connection" })).getByRole("button", { name: "Cancel" }));
    expect(within(screen.getByRole("button", { name: "Other server ubuntu@example.test" })).getByRole("status")).toHaveTextContent("Connection error");
    expect(screen.getByRole("region", { name: "Remote connections" })).toBeVisible();
  });

  it("cancels pending cold connections, directory switches, dialog connects, and profile saves without late navigation", async () => {
    // Directory cold connection cancel.
    let finishCold!: (value: RemoteConnection) => void;
    mocks.request.mockImplementation(() => new Promise((resolve) => { finishCold = resolve; }));
    view(true);
    fireEvent.click(await screen.findByRole("button", { name: "Team server ubuntu@example.test" }));
    expect(await screen.findByText("Connecting to Team server")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel switch" }));
    expect(screen.getByRole("button", { name: "Connect to remote nanobot" })).toBeEnabled();
    await act(async () => finishCold(connection));
    expect(readSelectedRemote()).toBeNull();
    expect(screen.queryByTitle("nanobot on Team server")).toBeNull();

    // Leaving management via Escape cancels a pending switch.
    await resetScenario();
    let finishEscape: ((result: RemoteConnection) => void) | undefined;
    mocks.request.mockImplementation(() => new Promise<RemoteConnection>((resolve) => { finishEscape = resolve; }));
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await act(async () => { finishEscape?.(connection); });
    expect(screen.getByText("Local conversations")).toBeVisible();
    expect(screen.queryByTitle("nanobot on Team server")).not.toBeInTheDocument();
    expect(readSelectedRemote()).toBeNull();

    // Cancelling Add connection dialog during pending remote.connect avoids late jump or error.
    await resetScenario();
    let finishDialog: ((result: RemoteConnection) => void) | undefined;
    mocks.request.mockImplementation(async (action: string) => action === "remote.save" ? { id: profile.id }
      : new Promise<RemoteConnection>((resolve) => { finishDialog = resolve; }));
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: profile.host } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(finishDialog).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => { finishDialog?.(connection); });
    expect(screen.queryByRole("dialog", { name: "Add connection" })).not.toBeInTheDocument();
    expect(screen.queryByTitle("nanobot on Team server")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(readSelectedRemote()).toBeNull();

    // Leaving while a profile is saving does not start SSH.
    await resetScenario();
    let finishSave: ((result: { id: string }) => void) | undefined;
    mocks.read.mockResolvedValue({ available: true, profiles: [] });
    mocks.request.mockImplementation(() => new Promise<{ id: string }>((resolve) => { finishSave = resolve; }));
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: "ubuntu@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await act(async () => { finishSave?.({ id: profile.id }); });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Local conversations")).toBeVisible();
  });

  it("opens pairing return links locally instead of restoring or while exiting an active remote view", async () => {
    rememberSelectedRemote(connection);
    prepareReturn();
    view(true);
    expect(await screen.findByRole("heading", { name: "Open this nanobot?" })).toBeVisible();
    expect(screen.getByText("New server")).toBeVisible();
    expect(window.location.hash).toBe("#/remote");
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.connect" || action === "remote.pair_finish")).toBe(false);

    // Same-tab return link exits an active remote view without closing its tunnel.
    await resetScenario();
    view(true);
    fireEvent.click(await screen.findByRole("button", { name: "Team server ubuntu@example.test" }));
    await readyRemote();
    mocks.request.mockClear();
    await act(async () => { prepareReturn(); });
    expect(await screen.findByRole("heading", { name: "Open this nanobot?" })).toBeVisible();
    expect(readSelectedRemote()).toBeNull();
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect" || action === "remote.connect" || action === "remote.pair_finish")).toBe(false);
  });

  it("handles local file selection for SSH config and private keys including cancel and stale responses", async () => {
    mocks.request.mockResolvedValue({ path: "/local/team/ssh_config" });
    mocks.discover.mockImplementation(async ({ ssh_config }) => ({ files: [], incomplete: false,
      hosts: ssh_config ? [{ host: "cloud-team", source: ssh_config, ssh_config }] : [],
    }));
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: "ubuntu@203.0.113.1" } });
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose file: SSH config" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "SSH config" })).toHaveValue("/local/team/ssh_config"));
    expect(mocks.request).toHaveBeenCalledWith("remote.pick_file", {}, 310_000);
    expect(await screen.findByRole("button", { name: "Use cloud-team" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue("ubuntu@203.0.113.1");
    fireEvent.click(screen.getByRole("button", { name: "Use cloud-team" }));
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue("cloud-team");

    // Cancelling file selection preserves existing private key path.
    await resetScenario();
    mocks.request.mockResolvedValue({ path: null });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Private key path" }), { target: { value: "/local/ssh-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose file: Private key path" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Choose file: Private key path" })).toBeEnabled());
    expect(screen.getByRole("textbox", { name: "Private key path" })).toHaveValue("/local/ssh-key");

    // Late file choice is ignored after reopening a new editor.
    await resetScenario();
    let finish!: (value: unknown) => void;
    mocks.request.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose file: Private key path" }));
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(screen.getByText("Choose a file in the system dialog")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    await act(async () => finish({ path: "/old/choice" }));
    expect(screen.getByRole("textbox", { name: "Private key path" })).toHaveValue("");
  });

  it("requires confirmation for single or multiple discovered nanobots before saving and opening", async () => {
    mocks.inspect.mockResolvedValue({ hostname: "team-host", incomplete: false, candidates: [{
      config_path: "/var/lib/nanobot/.nanobot/config.json", runtime_user: "nanobot", service: "nanobot-team.service",
    }] });
    await addAndInspect();
    expect(await screen.findByText("SSH connected")).toBeVisible();
    expect(screen.getByRole("radio")).toBeChecked();
    expect(screen.getByText(/Runs as nanobot/)).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "SSH address" })).not.toBeInTheDocument();
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.connect")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Open nanobot" }));
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.save", { id: profile.id, profile: expect.objectContaining({
      config_path: "/var/lib/nanobot/.nanobot/config.json", runtime_user: "nanobot",
    }) }, 65_000);
    expect(mocks.inspect).toHaveBeenCalledTimes(1);

    // Multiple discovered candidates require an explicit choice.
    await resetScenario();
    mocks.inspect.mockResolvedValue({ hostname: "team-host", incomplete: false, candidates: [
      { config_path: "/srv/one/config.json", runtime_user: "", service: "" },
      { config_path: "/srv/two/config.json", runtime_user: "nanobot", service: "nanobot-two.service" },
    ] });
    await addAndInspect();
    await screen.findByText("SSH connected");
    const requests = mocks.request.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Open nanobot" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Select a nanobot location");
    expect(mocks.request).toHaveBeenCalledTimes(requests);
    fireEvent.click(screen.getByRole("radio", { name: /nanobot-two.service/ }));
    expect(screen.getByRole("button", { name: "Open nanobot" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Open nanobot" }));
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.save", { id: profile.id, profile: expect.objectContaining({ config_path: "/srv/two/config.json" }) }, 65_000);
  });

  it("falls back to manual config on empty discovery, re-discovers on server change, recovers handshake errors, and stops on cancel", async () => {
    mocks.inspect.mockResolvedValue({ hostname: "team-host", candidates: [], incomplete: true });
    await addAndInspect();
    expect(await screen.findByText("No nanobot configuration found")).toBeVisible();
    expect(screen.getByText("SSH connected")).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Config path" }), { target: { value: "/srv/bot/config.json" } });
    fireEvent.click(screen.getByRole("button", { name: "Open nanobot" }));
    await readyRemote();
    expect(mocks.inspect).toHaveBeenCalledTimes(1);

    // Changing the server preserves typed SSH settings and requires discovery again.
    await resetScenario();
    mocks.inspect.mockResolvedValue({ hostname: "team-host", candidates: [], incomplete: false });
    await addAndInspect();
    await screen.findByText("SSH connected");
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue(profile.host);
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: "ubuntu@second.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByText("SSH connected");
    expect(mocks.inspect).toHaveBeenCalledTimes(2);

    // Handshake failure recovers via SSH login settings without blaming nanobot or a missing key.
    await resetScenario();
    mocks.inspect.mockRejectedValue(new Error("ssh_connection_closed"));
    await addAndInspect();
    expect(await screen.findByRole("alert")).toHaveTextContent("does not confirm a key problem");
    expect(screen.queryByText("SSH connected")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "SSH login settings" }));
    expect(screen.getByRole("textbox", { name: "Private key path" })).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Config path" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue(profile.host);

    // Cancelling the dialog prevents resuming inspection or auto-connecting.
    await resetScenario();
    let resolve!: (value: unknown) => void;
    mocks.inspect.mockReturnValue(new Promise((done) => { resolve = done; }));
    await addAndInspect();
    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => resolve({ hostname: "server", candidates: [{ config_path: "/srv/bot/config.json", runtime_user: "", service: "" }], incomplete: false }));
    expect(screen.queryByRole("dialog", { name: "Add connection" })).not.toBeInTheDocument();
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.connect")).toBe(false);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.save")).toHaveLength(1);
  });

  it("verifies first-contact host fingerprints across discovery and direct connect while honoring Back and cancel", async () => {
    // Host-key verification during discovery resumes discovery without blind connect.
    mocks.inspect.mockRejectedValueOnce(new Error("host_key_unknown")).mockResolvedValue({
      hostname: "team-host", candidates: [], incomplete: false,
    });
    mocks.request.mockImplementation(async (action: string) => action === "remote.save" ? { id: profile.id }
      : action === "remote.fingerprint" ? { fingerprint: "SHA256:verified-test", challenge: "nonce" } : {});
    await addAndInspect();
    await screen.findByText("SHA256:verified-test");
    fireEvent.click(screen.getByRole("button", { name: "Connect to verified host" }));
    expect(await screen.findByText("No nanobot configuration found")).toBeVisible();
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.connect")).toBe(false);

    // Verification stays in one dialog and Back preserves setup without trusting.
    await resetScenario();
    mocks.request.mockImplementation(async (action: string) => {
      if (action === "remote.save") return { id: profile.id };
      if (action === "remote.connect") throw new Error("host_key_unknown");
      if (action === "remote.fingerprint") return { fingerprint: "SHA256:example", challenge: "one-use" };
      return {};
    });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: profile.host } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByText("SHA256:example");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue(profile.host);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.trust")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Cancelling a pending fingerprint read does not reopen verification.
    await resetScenario();
    let finishFingerprint: ((value: { fingerprint: string; challenge: string }) => void) | undefined;
    mocks.request.mockImplementation(async (action: string) => {
      if (action === "remote.save") return { id: profile.id };
      if (action === "remote.connect") throw new Error("host_key_unknown");
      return new Promise<{ fingerprint: string; challenge: string }>((resolve) => { finishFingerprint = resolve; });
    });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: profile.host } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(finishFingerprint).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => { finishFingerprint?.({ fingerprint: "SHA256:example", challenge: "one-use" }); });
    expect(screen.queryByRole("dialog", { name: "Add connection" })).not.toBeInTheDocument();
    expect(screen.queryByText("SHA256:example")).not.toBeInTheDocument();

    // Direct connect from directory requires explicit fingerprint confirmation.
    await resetScenario();
    mocks.request.mockImplementation(async (action: string) => {
      if (action === "remote.connect") throw new Error("host_key_unknown");
      if (action === "remote.fingerprint") return { fingerprint: "SHA256:example", challenge: "one-use" };
      return {};
    });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    await screen.findByText("SHA256:example");
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.trust")).toBe(false);
    mocks.request.mockImplementation(async (action: string) => action === "remote.connect" ? connection : {});
    fireEvent.click(screen.getByRole("button", { name: "Connect to verified host" }));
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.trust", { id: profile.id, challenge: "one-use" }, 65_000);
  });

  it("switches on verified frame readiness, handles cold load timeouts, and scopes host-bridge navigation to verified frames", async () => {
    // Switches when verified ready nonce matches, without waiting for iframe load event.
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    const readyFrame = await screen.findByTitle("nanobot on Team server");
    const readySource = { postMessage: vi.fn() };
    Object.defineProperty(readyFrame, "contentWindow", { value: readySource });
    const origin = new URL(connection.url).origin;
    await act(async () => window.dispatchEvent(new MessageEvent("message", {
      data: { channel: HOST_BRIDGE, type: "hello" }, source: readySource as unknown as Window, origin,
    })));
    const readyNonce = readySource.postMessage.mock.calls[0][0].nonce;
    await act(async () => window.dispatchEvent(new MessageEvent("message", {
      data: { channel: HOST_BRIDGE, type: "ready", nonce: "wrong" }, source: readySource as unknown as Window, origin,
    })));
    expect(readSelectedRemote()).toBeNull();
    await act(async () => window.dispatchEvent(new MessageEvent("message", {
      data: { channel: HOST_BRIDGE, type: "ready", nonce: readyNonce }, source: readySource as unknown as Window, origin,
    })));
    await waitFor(() => expect(readSelectedRemote()?.id).toBe(profile.id));

    // Cold page timeout shows load failure and remains retryable.
    await resetScenario();
    const timer = vi.spyOn(window, "setTimeout");
    await addAndInspect();
    await screen.findByTitle("nanobot on Team server");
    const deadline = timer.mock.calls.find(([, delay]) => delay === 60_000);
    expect(deadline).toBeDefined();
    await act(async () => { (deadline![0] as () => void)(); });
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("remote.errors.view_load_failed"));
    expect(screen.queryByRole("button", { name: "SSH login settings" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open nanobot" }));
    await readyRemote();

    // Moves remote picker into a verified frame and returns local through its parent-owned menu.
    await resetScenario();
    view();
    await screen.findByRole("button", { name: "Switch host" });
    await chooseHost("Team server ubuntu@example.test");
    const pickerFrame = await screen.findByTitle("nanobot on Team server");
    const pickerSource = { postMessage: vi.fn() };
    Object.defineProperty(pickerFrame, "contentWindow", { value: pickerSource });
    await act(async () => { fireEvent.load(pickerFrame); });
    await waitFor(() => expect(readSelectedRemote()?.id).toBe(profile.id));
    expect(screen.getByTestId("legacy-host-footer")).toBeVisible();
    const pickerNonce = pickerSource.postMessage.mock.calls[0][0].nonce;
    const postPicker = (data: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new MessageEvent("message", { source: pickerSource as unknown as Window,
        origin: "http://127.0.0.1:23456", data: { channel: HOST_BRIDGE, nonce: pickerNonce, ...data } }));
    });
    postPicker({ type: "ready" });
    expect(screen.queryByTestId("legacy-host-footer")).not.toBeInTheDocument();
    postPicker({ type: "open", anchor: { left: 40, top: 500, width: 150, height: 32 } });
    expect(await screen.findByRole("menu")).toHaveAttribute("data-side", "top");
    fireEvent.click(screen.getByRole("menuitem", { name: "Local nanobot Xubin-Mac" }));
    await waitFor(() => expect(screen.getByText("Local conversations")).toBeVisible());
    expect(pickerFrame).toBeInTheDocument();
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect")).toBe(false);

    // Keeps remote navigation visible and scopes management layout messages to verified frame.
    await resetScenario();
    view();
    await chooseHost("Team server ubuntu@example.test");
    const surfaceFrame = await readyRemote();
    const surfaceSource = { postMessage: vi.fn() };
    Object.defineProperty(surfaceFrame, "contentWindow", { value: surfaceSource });
    act(() => fireEvent.load(surfaceFrame));
    const surfaceNonce = surfaceSource.postMessage.mock.calls[0][0].nonce;
    const postSurface = (data: Record<string, unknown>, messageOrigin = "http://127.0.0.1:23456") => act(() => {
      window.dispatchEvent(new MessageEvent("message", { source: surfaceSource as unknown as Window,
        origin: messageOrigin, data: { channel: HOST_BRIDGE, nonce: surfaceNonce, ...data } }));
    });
    postSurface({ type: "ready" });
    document.documentElement.classList.remove("dark");
    postSurface({ type: "surface", theme: "dark", rect: { left: 272, top: 0, width: 900, height: 800 } });
    expect(document.documentElement).not.toHaveClass("dark");
    postSurface({ type: "open", anchor: { left: 40, top: 500, width: 150, height: 32 } });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
    const panel = screen.getByTestId("remote-management-surface");
    expect(panel).toHaveStyle({ left: "272px" });
    expect(document.documentElement).toHaveClass("dark");
    expect(surfaceFrame).toBeVisible();
    expect(screen.getByText("Local conversations")).not.toBeVisible();
    expect(surfaceSource.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ managing: true }), "http://127.0.0.1:23456");
    postSurface({ type: "surface", rect: { left: 500, top: 0, width: 900, height: 800 } }, "https://untrusted.example");
    postSurface({ type: "surface", nonce: "wrong", rect: { left: 500, top: 0, width: 900, height: 800 } });
    postSurface({ type: "surface", rect: { left: -20, top: 0, width: 900, height: 800 } });
    expect(panel).toHaveStyle({ left: "272px" });
    postSurface({ type: "surface", theme: "dark", rect: { left: 64, top: 0, width: 1100, height: 800 } });
    expect(panel).toHaveStyle({ left: "64px" });
    postSurface({ type: "leave-management", nonce: "wrong" });
    expect(panel).toBeInTheDocument();
    postSurface({ type: "leave-management" });
    expect(panel).not.toBeInTheDocument();
    expect(document.documentElement).not.toHaveClass("dark");
    expect(surfaceFrame).toBeVisible();
    expect(readSelectedRemote()?.id).toBe(profile.id);
    expect(mocks.request.mock.calls.map(([action]) => action)).toEqual(["remote.connect"]);
  });

  it("keeps the add dialog focused, separates login from nanobot location across locales, and handles Chinese navigation", async () => {
    mocks.read.mockResolvedValue({ available: true, profiles: [] });
    view(); await openDirectory();
    expect(mocks.discover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    const host = screen.getByRole("textbox", { name: "SSH address" });
    const dialog = screen.getByRole("dialog", { name: "Add connection" });
    expect(dialog).toContainElement(host);
    expect(host).toHaveFocus();
    expect(within(dialog).getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Connect to remote nanobot", hidden: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(host).toBeInvalid(); // Native required-field feedback precedes submit.
    expect(mocks.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add connection" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Connect to remote nanobot" })).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Remote connections" })).toBeVisible();

    // Server login stays separate from nanobot location in both locales.
    for (const language of ["en", "zh-CN"] as const) {
      await resetScenario();
      await i18n.changeLanguage(language);
      view(); await openDirectory();
      fireEvent.click(screen.getByRole("button", { name: i18n.t("remote.add") }));
      chooseExistingSSH();
      fireEvent.click(screen.getByRole("button", { name: i18n.t("remote.connectionOptions") }));
      const port = screen.getByRole("spinbutton", { name: i18n.t("remote.sshPort") });
      const key = screen.getByRole("textbox", { name: i18n.t("remote.identity_file") });
      expect(screen.queryByRole("textbox", { name: i18n.t("remote.runtime_user") }), language).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: i18n.t("remote.config_path") }), language).not.toBeInTheDocument();
      expect(port, language).toHaveClass("h-10");
      expect(key, language).toHaveClass("h-10");
    }

    // Clear Chinese navigation returns from the connection form without saving.
    await resetScenario();
    await i18n.changeLanguage("zh-CN");
    view();
    await openDirectory();
    expect(screen.getByText("本地 nanobot")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "连接远程 nanobot" }));
    chooseExistingSSH();
    expect(screen.getByRole("heading", { name: "添加连接" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "添加连接" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("heading", { name: "远程连接" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "SSH 地址" })).not.toBeInTheDocument();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("keeps editing compact, saves edits without connecting, and shows cancelable SSH progress in the action", async () => {
    view(true);
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit connection" }));
    const address = screen.getByRole("textbox", { name: "SSH address" });
    expect(address).toHaveValue(profile.host);
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(screen.queryByText("From your SSH config")).toBeNull();
    fireEvent.change(address, { target: { value: "ubuntu@other.test" } });
    await waitFor(() => expect(mocks.discover).toHaveBeenCalledOnce());
    expect(mocks.request).not.toHaveBeenCalled();

    // Editing saves changes without connecting or switching.
    await resetScenario();
    view(); await openDirectory();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Manage Team server" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit connection" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit connection" });
    expect(within(dialog).getByRole("textbox", { name: "SSH address" })).toHaveValue(profile.host);
    fireEvent.click(within(dialog).getByRole("button", { name: "Connection options" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name (optional)" }), { target: { value: "Renamed server" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit connection" })).not.toBeInTheDocument());
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request).toHaveBeenCalledWith("remote.save", {
      id: profile.id, profile: expect.objectContaining({ host: profile.host, name: "Renamed server" }),
    }, 65_000);
    expect(readSelectedRemote()).toBeNull();
    expect(screen.getByRole("heading", { name: "Remote connections" })).toBeVisible();

    // SSH inspection progress lives inside the action button while keeping the form cancelable.
    await resetScenario();
    mocks.inspect.mockImplementation(() => new Promise(() => {}));
    await addAndInspect();
    const action = await screen.findByRole("button", { name: "Signing in and looking for nanobot" });
    expect(action).toBeDisabled();
    expect(within(screen.getByRole("dialog")).getByRole("status").closest("button")).toBe(action);
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue(profile.host);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("identifies the active host in the top bar, opens saved servers without leaking secrets, and keeps SSH warm on return", async () => {
    view();
    const identity = await screen.findByRole("button", { name: "Switch host" });
    expect(screen.getByRole("banner")).toContainElement(identity);
    expect(within(identity).getByRole("status")).toHaveTextContent("Local, Xubin-Mac");
    expect(screen.queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
    expect(screen.queryByText("This machine")).not.toBeInTheDocument();
    fireEvent.pointerDown(identity, { button: 0, ctrlKey: false });
    expect(await screen.findByRole("menuitem", { name: "Local nanobot Xubin-Mac" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("menuitem", { name: "Manage connections" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Manage connections" }));
    await screen.findByRole("heading", { name: i18n.t("remote.title") });
    expect(screen.getByRole("main")).toContainElement(screen.getByText("Team server"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("banner")).toBeVisible();
    expect(window.location.hash).toBe("#/new");
    expect(screen.getByText("Local nanobot")).toBeInTheDocument();
    expect(screen.getByText("Currently using")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect to remote nanobot" })).toBeInTheDocument();

    // Opening a saved server sets sandbox/inert, hides secrets from storage, and keeps SSH warm on local return.
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    const frame = await readyRemote();
    expect(frame).toHaveAttribute("src", connection.url);
    expect(frame).toHaveAttribute("sandbox", expect.not.stringContaining("allow-top-navigation"));
    expect(document.querySelector('[data-host-view="local"]')).toHaveAttribute("inert");
    expect(within(screen.getByRole("button", { name: "Switch host" })).getByRole("status")).toHaveTextContent("Team server, team-host");
    expect(mocks.request).toHaveBeenCalledWith("remote.connect", { id: profile.id }, 65_000);
    expect(window.sessionStorage.getItem("nanobot.remote-instance")).not.toContain("secret");
    expect(readRecentRemotes()).toEqual([profile.id]);
    const storedValues = Array.from({ length: window.localStorage.length }, (_, index) =>
      window.localStorage.getItem(window.localStorage.key(index) || ""));
    expect(JSON.stringify(storedValues)).not.toContain("private-secret");
    expect(JSON.stringify(storedValues)).not.toContain(connection.url);

    await chooseHost("Local nanobot Xubin-Mac");
    expect(screen.getByText("Local conversations")).toBeVisible();
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.disconnect")).toBe(false);
    expect(readSelectedRemote()).toBeNull();
    expect(readRecentRemotes()).toEqual([profile.id]);
    expect(mocks.request.mock.calls.some(([action]) => String(action).includes("stop"))).toBe(false);
  });

  it("preserves local drafts, focus, shortcuts, and frame identity across warm round trips and closes setup on return", async () => {
    view();
    const draft = screen.getByRole("textbox", { name: "Local draft" });
    draft.focus();
    fireEvent.change(draft, { target: { value: "Unsent local draft" } });
    await screen.findByRole("button", { name: "Switch host" });
    await chooseHost("Team server ubuntu@example.test");
    const frame = await readyRemote();
    expect(draft).not.toBeVisible();
    const shortcut = vi.fn();
    window.addEventListener("keydown", shortcut);
    fireEvent.keyDown(screen.getByRole("button", { name: "Switch host" }), { key: "b", metaKey: true });
    expect(shortcut).not.toHaveBeenCalled();
    window.removeEventListener("keydown", shortcut);
    await chooseHost("Local nanobot Xubin-Mac");
    await waitFor(() => expect(draft).toHaveFocus());
    expect(screen.getByRole("textbox", { name: "Local draft" })).toBe(draft);
    expect(draft).toHaveValue("Unsent local draft");
    await chooseHost("Team server ubuntu@example.test");
    expect(screen.getByTitle("nanobot on Team server")).toBe(frame);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(1);

    // Successful Add connection setup closes its dialog and restores local view on return.
    await resetScenario();
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: profile.host } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await readyRemote();
    await chooseHost("Local nanobot Xubin-Mac");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Local conversations")).toBeVisible();
  });

  it("restores selected remotes once the socket opens and recovers cleanly from failed restores", async () => {
    // Refresh restores selected remote while keeping local shell hidden.
    rememberSelectedRemote(connection);
    view();
    expect(screen.queryByText("Local conversations")).not.toBeVisible();
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.connect", { id: profile.id }, 65_000);

    // Waits for local socket open, restores once, and unsubscribes on unmount.
    await resetScenario();
    let status: ((value: string) => void) | undefined;
    const unsubscribe = vi.fn();
    mocks.onStatus.mockImplementation((handler) => { status = handler; handler("connecting"); return unsubscribe; });
    rememberSelectedRemote(connection);
    const rendered = view();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(screen.queryByText("Local conversations")).not.toBeVisible();
    await act(async () => { status?.("open"); });
    await readyRemote();
    await act(async () => { status?.("reconnecting"); status?.("open"); });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    rendered.unmount();
    expect(unsubscribe).toHaveBeenCalled();

    // Failed restore stays remote, dismisses menu error without endless opening screen, returns local, and clears prior errors on next open.
    await resetScenario();
    rememberSelectedRemote(connection);
    mocks.request.mockRejectedValue(new Error("ssh_unreachable"));
    view();
    await screen.findByRole("region", { name: "Server connection lost" });
    expect(screen.queryByText("Local conversations")).not.toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.getByRole("region", { name: "Server connection lost" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
    expect(screen.queryByText("Opening your server…")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to local" }));
    await screen.findByText("Local conversations");
    mocks.request.mockResolvedValue(connection);
    await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    await readyRemote();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("imports pasted SSH commands on blur or submit, rejects unsupported flags, and preserves fields on auth failures", async () => {
    // Blur imports command into options and saves parsed fields.
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    const address = screen.getByRole("textbox", { name: "SSH address" });
    fireEvent.change(address, { target: { value: 'ssh -p2222 -i "~/.ssh/team key" -l ubuntu example.test' } });
    fireEvent.blur(address);
    expect(address).toHaveValue("ubuntu@example.test");
    expect(screen.getByRole("status")).toHaveTextContent(i18n.t("remote.commandImported"));
    expect(mocks.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    expect(screen.getByRole("spinbutton", { name: "SSH port" })).toHaveValue(2222);
    expect(screen.getByRole("textbox", { name: "Private key path" })).toHaveValue("~/.ssh/team key");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.save", {
      id: "", profile: expect.objectContaining({ host: "ubuntu@example.test", name: "ubuntu@example.test", port: 2222, identity_file: "~/.ssh/team key" }),
    }, 65_000);

    // Enter submission parses without blur, keeps alert outside scroller, and preserves fields after failure.
    await resetScenario();
    mocks.request.mockImplementation(async (action: string) => {
      if (action === "remote.save") return { id: profile.id };
      throw new Error("ssh_agent_refused");
    });
    view(); await openDirectory(); fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    const submitAddress = screen.getByRole("textbox", { name: "SSH address" });
    fireEvent.change(submitAddress, { target: { value: "ssh -p 2222 ubuntu@example.test" } });
    fireEvent.submit(submitAddress.closest("form")!);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("remote.errors.ssh_agent_refused"));
    // Errors stay outside the form's field scroller. The outer dialog frame
    // may itself scroll when a mobile keyboard leaves less room than the form.
    expect(submitAddress.closest("form")!.querySelector(".overflow-y-auto")).not.toContainElement(alert);
    expect(submitAddress).toHaveValue("ubuntu@example.test");
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    expect(screen.getByRole("spinbutton", { name: "SSH port" })).toHaveValue(2222);
    expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();

    // Unsupported flags are rejected without saving or executing.
    await resetScenario();
    view(); await openDirectory(); fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    const unsafeAddress = screen.getByRole("textbox", { name: "SSH address" });
    fireEvent.change(unsafeAddress, { target: { value: "ssh -o ProxyCommand=unsafe team" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("remote.errors.invalid_ssh_command"));
    expect(unsafeAddress).toHaveValue("ssh -o ProxyCommand=unsafe team");
    expect(mocks.request).not.toHaveBeenCalled();

    // SSH auth failure saves once, preserves entered fields, and reuses the saved profile id on retry.
    await resetScenario();
    mocks.inspect.mockRejectedValue(new Error("ssh_auth_failed"));
    mocks.request.mockImplementation(async (action: string) => {
      if (action === "remote.save") return { id: profile.id };
      throw new Error("ssh_auth_failed");
    });
    view(); await openDirectory(); fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: "ubuntu@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue("ubuntu@example.test");
    expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.save")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(mocks.request.mock.calls.filter(([action]) => action === "remote.save")).toHaveLength(2));
    expect(mocks.inspect).toHaveBeenCalledWith({ id: profile.id });
    expect(mocks.request.mock.calls.some(([action]) => action === "remote.connect")).toBe(false);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.save")[1][1]).toMatchObject({ id: profile.id });
  });

  it("hides remote controls when unavailable or nested, explains unavailable direct routes, and retries failed directory reads", async () => {
    // Unsupported remote gateway creates no privileged controls.
    mocks.read.mockResolvedValue({ available: false, profiles: [] });
    view(); await waitFor(() => expect(mocks.read).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();

    // Nested remote frame does not read, discover, or expose controls.
    await resetScenario();
    vi.stubGlobal("top", {});
    view(true);
    await screen.findByText(i18n.t("remote.unavailable"));
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect to remote nanobot" })).not.toBeInTheDocument();

    // Unavailable direct route explains unavailability without SSH controls.
    await resetScenario();
    mocks.read.mockResolvedValue({ available: false, profiles: [] });
    view(true);
    await screen.findByText("Open this page from a locally running nanobot to connect to servers over SSH.");
    expect(screen.queryByRole("textbox", { name: "SSH address" })).not.toBeInTheDocument();
    expect(mocks.request).not.toHaveBeenCalled();

    // Cached servers remain visible on read failure and Retry clears the alert.
    await resetScenario();
    view();
    await screen.findByRole("button", { name: "Switch host" });
    mocks.read.mockRejectedValue(new Error("directory_unavailable"));
    await openDirectory();
    await screen.findByRole("alert");
    expect(screen.getByText("Team server")).toBeVisible();
    mocks.read.mockResolvedValue({ available: true, profiles: [profile] });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("Team server")).toBeVisible();
  });

  it("discovers, keyboard-navigates, and selects default or custom SSH config hosts while tolerating invalid, stale, or failed responses", async () => {
    // Default discovery, keyboard navigation, filtering, and config inheritance.
    mocks.discover.mockResolvedValue({ hosts: [
      { host: "team-sg", source: "/home/test/.ssh/config", ssh_config: "" },
      { host: "staging", source: "/home/test/.ssh/hosts", ssh_config: "" },
    ], files: ["/home/test/.ssh/config"], incomplete: false });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    await screen.findByRole("button", { name: "Use team-sg" });
    expect(mocks.request).not.toHaveBeenCalled();
    const address = screen.getByRole("textbox", { name: "SSH address" });
    fireEvent.keyDown(address, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "Use team-sg" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "Use staging" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(address).toHaveFocus();
    fireEvent.change(screen.getByRole("textbox", { name: "SSH address" }), { target: { value: "team" } });
    expect(screen.queryByRole("button", { name: "Use staging" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use team-sg" }));
    expect(screen.getByRole("textbox", { name: "SSH address" })).toHaveValue("team-sg");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.save", expect.objectContaining({ profile: expect.objectContaining({ host: "team-sg", ssh_config: "", port: null }) }), 65_000);

    // Custom SSH config carries its path to the selected profile.
    await resetScenario();
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    mocks.discover.mockResolvedValue({ hosts: [{ host: "team", source: "/team/ssh_config", ssh_config: "/team/ssh_config" }], files: ["/team/ssh_config"], incomplete: false });
    fireEvent.change(screen.getByRole("textbox", { name: "SSH config" }), { target: { value: "/team/ssh_config" } });
    fireEvent.click(await screen.findByRole("button", { name: "Use team" }));
    expect(screen.getByRole("textbox", { name: "SSH config" })).toHaveValue("/team/ssh_config");
    expect(screen.getByRole("spinbutton", { name: "SSH port" })).toHaveValue(null);
    expect(mocks.discover).toHaveBeenCalledWith({ ssh_config: "/team/ssh_config" });
    expect(screen.queryByRole("button", { name: "Read hosts" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await readyRemote();
    expect(mocks.request).toHaveBeenCalledWith("remote.save", expect.objectContaining({ profile: expect.objectContaining({ host: "team", ssh_config: "/team/ssh_config" }) }), 65_000);

    // Invalid discovery response leaves manual entry available.
    await resetScenario();
    mocks.discover.mockResolvedValue({ hosts: [{}], files: [], incomplete: false });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "SSH address" })).toBeVisible();
    expect(mocks.request).not.toHaveBeenCalled();

    // Late suggestions from an earlier config file are ignored.
    await resetScenario();
    let finishOld: ((value: unknown) => void) | undefined;
    mocks.discover.mockImplementation(({ ssh_config }: { ssh_config: string }) => ssh_config
      ? Promise.resolve({ hosts: [{ host: "custom-team", source: ssh_config, ssh_config }], files: [ssh_config], incomplete: false })
      : new Promise((resolve) => { finishOld = resolve; }));
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    await waitFor(() => expect(finishOld).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Connection options" }));
    fireEvent.change(screen.getByRole("textbox", { name: "SSH config" }), { target: { value: "/team/config" } });
    await screen.findByRole("button", { name: "Use custom-team" });
    await act(async () => { finishOld?.({ hosts: [{ host: "stale-host", source: "/default", ssh_config: "" }], files: ["/default"], incomplete: false }); });
    expect(screen.queryByRole("button", { name: "Use stale-host" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use custom-team" })).toBeVisible();
    expect(mocks.request).not.toHaveBeenCalled();

    // Discovery refresh failure keeps manual setup and cached hosts.
    await resetScenario();
    mocks.discover.mockResolvedValue({ hosts: [{ host: "team", source: "/config", ssh_config: "/config" }], files: ["/config"], incomplete: false });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
    chooseExistingSSH();
    await screen.findByRole("button", { name: "Use team" });
    mocks.discover.mockRejectedValue(new Error("ssh_config_unreadable"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh SSH hosts" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Use team" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "SSH address" })).toBeVisible();
  });

  it("tolerates transient health failures, rechecks on wake and network recovery, and coalesces concurrent wake signals", async () => {
    // Transient health failure tolerance and cover/reconnect without reloading frame.
    let tick: (() => void) | undefined;
    const setTimeout = globalThis.setTimeout;
    vi.spyOn(window, "setTimeout").mockImplementation((callback, delay) => {
      const timer = setTimeout(callback, delay);
      if (delay === 5_000) { tick = callback; globalThis.clearTimeout(timer); }
      return timer;
    });
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    const frame = await readyRemote();
    fireEvent.load(frame);
    let check = 1;
    mocks.read.mockImplementation(async () => ({ available: true, profiles: [{ ...profile, gateway_id: connection.gateway_id, health_check: ++check }] }));
    await act(async () => { tick?.(); });
    expect(screen.queryByRole("region", { name: "Server connection lost" })).not.toBeInTheDocument();
    await act(async () => { tick?.(); });
    await screen.findByRole("region", { name: "Server connection lost" });
    expect(screen.getByTitle("nanobot on Team server")).toBeInTheDocument();
    expect(frame.parentElement).toHaveAttribute("inert");
    expect(document.querySelector('[data-host-view="local"]')).toHaveAttribute("inert");
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Server connection lost" })).not.toBeInTheDocument());
    expect(screen.queryByText("Opening your server…")).not.toBeInTheDocument();
    expect(screen.getByTitle("nanobot on Team server")).toBe(frame);
    expect(frame.parentElement).not.toHaveAttribute("inert");

    // Rechecks on wake and network recovery without reloading or switching hosts, and unsubscribes on unmount.
    await resetScenario();
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const rendered = view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    const wakeFrame = await readyRemote();
    let wakeCheck = 1;
    mocks.read.mockClear().mockImplementation(async (_token, ids: string[]) => {
      if (ids.length) wakeCheck++;
      return { available: true, profiles: [{ ...profile, gateway_id: connection.gateway_id, health_check: wakeCheck }] };
    });
    const probes = () => mocks.read.mock.calls.filter(([, ids]) => ids?.length);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(probes()).toHaveLength(1);
    act(() => { visibility = "hidden"; document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { visibility = "visible"; document.dispatchEvent(new Event("visibilitychange")); });
    expect(probes()).toHaveLength(2);
    await screen.findByRole("region", { name: "Server connection lost" });
    mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, connected: true, gateway_id: connection.gateway_id, health_check: ++wakeCheck }] });
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
    expect(probes()).toHaveLength(3);
    expect(screen.queryByRole("region", { name: "Server connection lost" })).not.toBeInTheDocument();
    expect(screen.getByTitle("nanobot on Team server")).toBe(wakeFrame);
    expect(readSelectedRemote()?.id).toBe(profile.id);
    expect(mocks.request.mock.calls.filter(([action]) => action === "remote.connect")).toHaveLength(1);
    rendered.unmount();
    mocks.read.mockClear();
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(mocks.read).not.toHaveBeenCalled();

    // Coalesces concurrent wake signals while a health check is in flight.
    await resetScenario();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    view(); await openDirectory();
    fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
    await readyRemote();
    let finishProbe: ((result: unknown) => void) | undefined;
    mocks.read.mockClear().mockImplementation(() => new Promise((resolve) => { finishProbe = resolve; }));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("pageshow"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.read).toHaveBeenCalledTimes(1);
    await act(async () => { finishProbe?.({ available: true, profiles: [{ ...profile, connected: true }] }); });
    expect(readSelectedRemote()?.id).toBe(profile.id);
  });

  it("offers connection management instead of endless reconnect for fatal connection errors", async () => {
    for (const code of ["pair_authorization_rejected", "remote_auth_failed", "host_key_changed", "incompatible_gateway"] as const) {
      await resetScenario();
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      view(); await openDirectory();
      fireEvent.click(screen.getByRole("button", { name: "Team server ubuntu@example.test" }));
      await readyRemote();
      mocks.read.mockResolvedValue({ available: true, profiles: [{ ...profile, connected: false, connection_error: code }] });
      await act(async () => { window.dispatchEvent(new Event("online")); });
      await act(async () => { window.dispatchEvent(new Event("pageshow")); });
      expect(screen.getByText(i18n.t(`remote.errors.${code}`)), code).toBeVisible();
      expect(screen.queryByRole("button", { name: "Reconnect" }), code).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Manage connections" }));
      expect(readSelectedRemote()?.id, code).toBe(profile.id);
      expect(screen.getByRole("region", { name: "Remote connections" }), code).toBeVisible();
      expect(mocks.request.mock.calls.filter(([action]) => action === "remote.disconnect"), code).toHaveLength(0);
    }
  });
});

it("rejects unsafe navigation URLs", () => {
  for (const url of ["https://evil.example/", "http://user@127.0.0.1:23456/", "javascript:alert(1)", "http://127.0.0.1:23456/wrong"]) {
    expect(() => validateRemoteConnection({ ...connection, url }), url).toThrow();
  }
});
