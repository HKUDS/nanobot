import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { workspaceTopBarProps } from "@/tests/fixtures/workspace-top-bar";
import { AboutSettings } from "@/components/settings/overview/OverviewSettings";
import { ClientProvider } from "@/providers/ClientProvider";
import { useVersionCheck, VERSION_CHECK_TTL_MS } from "@/providers/VersionCheckProvider";
import { NanobotClient } from "@/lib/nanobot-client";
import { jsonResponse, settingsPayload } from "@/tests/settings-test-utils";

describe("update-notice", () => {
  function resetScenario() {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }

  afterEach(resetScenario);
  const client = new NanobotClient({ url: "ws://localhost:8765" });
  const available = (version = "0.3.6") => ({ updateAvailable: { currentVersion: "0.3.5", latestVersion: version } });

  it("labels actionable owners and keeps non-actionable or desktop app installations on About", async () => {
    for (const [method, label] of [
      ["uv", "Update via uv"], ["pipx", "Update via pipx"], ["pip", "Update via pip"],
      ["managed", "Update"], ["future-owner", "Update"],
    ] as const) {
      resetScenario();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ ...available(), installation_method: method })));
      const request = vi.fn();
      render(<ClientProvider token="test" client={client}><AboutSettings settings={settingsPayload()} onRequestUpdate={request} /></ClientProvider>);
      const entry = await screen.findByRole("button", { name: label });
      fireEvent.click(entry);
      expect(request, `owner=${method}`).toHaveBeenCalledOnce();
    }

    for (const method of ["source", "container", "system"] as const) {
      resetScenario();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ ...available(), installation_method: method })));
      const request = vi.fn();
      render(<ClientProvider token="test" client={client}><AboutSettings settings={settingsPayload()} onRequestUpdate={request} /></ClientProvider>);
      expect(await screen.findByText("v0.3.6"), `non-actionable=${method}`).toBeVisible();
      expect(screen.getByRole("button", { name: "Check again" }), `non-actionable=${method}`).toBeVisible();
      expect(screen.queryByRole("button", { name: /^Update/ }), `non-actionable=${method}`).not.toBeInTheDocument();
      expect(request, `non-actionable=${method}`).not.toHaveBeenCalled();
    }

    for (const response of [available(), { updateAvailable: null }] as const) {
      resetScenario();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ ...response, installation_method: "application" })));
      render(<ClientProvider token="desktop" client={client}><AboutSettings settings={settingsPayload()} onRequestUpdate={vi.fn()} /></ClientProvider>);
      expect(await screen.findByText(/checks the nanobot core version.*desktop app updates/i)).toBeVisible();
      expect(screen.getByText(response.updateAvailable ? "v0.3.6" : "You're up to date")).toBeVisible();
      expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
      expect(screen.queryByRole("button", { name: /^Update/ })).not.toBeInTheDocument();
    }
  });

  const topBar = workspaceTopBarProps();

  function Surface() {
    const update = useVersionCheck();
    const [about, setAbout] = useState(false);
    return <>
      <input aria-label="Draft" />
      <WorkspaceTopBar {...topBar} onOpenUpdates={() => setAbout(true)}
        availableUpdate={update.result?.type === "update" && update.dismissedVersion !== update.result.latestVersion
          ? { version: update.result.latestVersion, onDismiss: update.dismiss } : undefined} />
      <button onClick={() => void update.check()}>Refresh version</button>
      {about && <AboutSettings settings={{ ...settingsPayload(), version: { current: "0.3.5" } }} />}
    </>;
  }

  const view = (token = "host-a") => <ClientProvider client={client} token={token}><Surface /></ClientProvider>;

  describe("Workspace update entry", () => {
    it("opens in place, preserves draft, navigates via View details, and keeps About actions after dismissing", async () => {
      const fetcher = vi.fn(async () => jsonResponse(available()));
      vi.stubGlobal("fetch", fetcher);
      render(view());
      fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "Keep writing" } });
      fireEvent.click(screen.getByText("Refresh version"));
      fireEvent.click(await screen.findByRole("button", { name: "Update available v0.3.6" }));
      expect(screen.getByRole("dialog", { name: "Update available v0.3.6" })).toBeVisible();
      expect(screen.queryByRole("link", { name: "Installation guide" })).toBeNull();
      expect(screen.getByLabelText("Draft")).toHaveValue("Keep writing");
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByRole("button", { name: "Update available v0.3.6" })).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Update available v0.3.6" }));
      fireEvent.click(screen.getByRole("button", { name: "View details" }));
      expect(await screen.findByRole("link", { name: "Installation guide" })).toHaveAttribute("href", "https://github.com/HKUDS/nanobot#-install");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith("/api/settings/version-check", expect.any(Object));

      resetScenario();
      const dismissFetcher = vi.fn(async () => jsonResponse(available()));
      vi.stubGlobal("fetch", dismissFetcher);
      const { rerender } = render(view("dismiss-workspace"));
      fireEvent.click(screen.getByText("Refresh version"));
      fireEvent.click(await screen.findByRole("button", { name: "Update available v0.3.6" }));
      fireEvent.click(screen.getByRole("button", { name: "Dismiss update notice" }));
      rerender(<ClientProvider client={client} token="dismiss-workspace">
        <Surface />
        <AboutSettings settings={settingsPayload()} onRequestUpdate={vi.fn()} />
      </ClientProvider>);
      expect(await screen.findByRole("button", { name: /^Update$/ })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Update available v0.3.6" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Dismiss update notice" })).toBeNull();
      expect(dismissFetcher).toHaveBeenCalledTimes(1);
    });

    it("reuses fresh About check without flashing Checking, revalidates quietly after TTL, and forces explicit retries", async () => {
      let resolve!: (response: Response) => void;
      const fetcher = vi.fn().mockImplementation(() => new Promise<Response>(done => { resolve = done; }));
      vi.stubGlobal("fetch", fetcher);
      const surface = (about: boolean) => <ClientProvider client={client} token="about-entry">
        {about && <AboutSettings settings={settingsPayload()} />}
      </ClientProvider>;
      const mounted = render(surface(false));
      expect(fetcher).not.toHaveBeenCalled();
      mounted.rerender(surface(true));
      expect(screen.getByRole("status")).toHaveTextContent("Checking");
      expect(fetcher).toHaveBeenCalledOnce();
      mounted.rerender(surface(false));
      mounted.rerender(surface(true));
      expect(fetcher).toHaveBeenCalledOnce();
      await act(async () => resolve(jsonResponse({ updateAvailable: null })));
      expect(screen.getByText("You're up to date")).toBeVisible();

      mounted.rerender(surface(false));
      mounted.rerender(surface(true));
      expect(fetcher).toHaveBeenCalledOnce();
      expect(screen.getByText("You're up to date")).toBeVisible();
      expect(screen.queryByText("Checking")).toBeNull();

      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + VERSION_CHECK_TTL_MS + 1);
      try {
        mounted.rerender(surface(false));
        mounted.rerender(surface(true));
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(screen.getByText("You're up to date")).toBeVisible();
        expect(screen.queryByText("Checking")).toBeNull();
        await act(async () => resolve(jsonResponse({ updateAvailable: null })));
      } finally {
        nowSpy.mockRestore();
      }

      fetcher.mockRejectedValueOnce(new Error("Connection unavailable"));
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(await screen.findByText("Connection unavailable")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(screen.getByRole("status")).toHaveTextContent("Checking");
      expect(fetcher).toHaveBeenCalledTimes(4);
      await act(async () => resolve(jsonResponse(available())));
      expect(screen.getByRole("link", { name: "Installation guide" })).toBeVisible();
    });

    it("opens direct update confirmation from WorkspaceTopBar and AboutSettings", async () => {
      const openDetails = vi.fn();
      const requestTopBarUpdate = vi.fn();
      render(<ClientProvider client={client} token="test">
        <WorkspaceTopBar {...topBar} onOpenUpdates={openDetails}
          availableUpdate={{ version: "0.3.6", installationMethod: "uv", onDismiss: vi.fn(), onRequestUpdate: requestTopBarUpdate }} />
      </ClientProvider>);
      expect(requestTopBarUpdate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Update available v0.3.6, Update via uv" }));
      expect(requestTopBarUpdate).toHaveBeenCalledOnce();
      expect(openDetails).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "View details" })).toBeNull();

      resetScenario();
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(available())));
      const requestAboutUpdate = vi.fn();
      render(<ClientProvider client={client} token="about-update">
        <AboutSettings settings={{ ...settingsPayload(), version: { current: "0.3.5" } }} onRequestUpdate={requestAboutUpdate} />
      </ClientProvider>);
      const button = await screen.findByRole("button", { name: /^Update$/ });
      expect(screen.queryByRole("link", { name: "Installation guide" })).toBeNull();
      expect(requestAboutUpdate).not.toHaveBeenCalled();
      fireEvent.click(button);
      expect(requestAboutUpdate).toHaveBeenCalledOnce();
    });

    it("deduplicates checks, dismisses one version, shows a later version, and keeps unavailable checks quiet", async () => {
      let resolve!: (response: Response) => void;
      const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done; }))
        .mockResolvedValueOnce(jsonResponse(available())).mockResolvedValueOnce(jsonResponse(available("0.3.7")));
      vi.stubGlobal("fetch", fetcher);
      render(view());
      fireEvent.click(screen.getByText("Refresh version"));
      fireEvent.click(screen.getByText("Refresh version"));
      expect(fetcher).toHaveBeenCalledTimes(1);
      await act(async () => resolve(jsonResponse(available())));
      fireEvent.click(screen.getByRole("button", { name: "Update available v0.3.6" }));
      fireEvent.click(screen.getByRole("button", { name: "Dismiss update notice" }));
      expect(screen.queryByRole("button", { name: "Update available v0.3.6" })).toBeNull();
      fireEvent.click(screen.getByText("Refresh version"));
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("button", { name: "Update available v0.3.6" })).toBeNull();
      fireEvent.click(screen.getByText("Refresh version"));
      expect(await screen.findByRole("button", { name: "Update available v0.3.7" })).toBeVisible();

      for (const failure of [null, new Error("offline")]) {
        resetScenario();
        const quietFetcher = vi.fn().mockImplementation(() => failure ? Promise.reject(failure) : Promise.resolve(jsonResponse({ updateAvailable: null })));
        vi.stubGlobal("fetch", quietFetcher);
        render(view());
        fireEvent.click(screen.getByText("Refresh version"));
        await waitFor(() => expect(quietFetcher).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole("button", { name: /Update available/ }), `failure=${String(failure)}`).toBeNull();
        expect(screen.queryByRole("alert"), `failure=${String(failure)}`).toBeNull();
      }
    });

    it("ignores late host results without remounting the client or losing its draft", async () => {
      let resolveOld!: (response: Response) => void;
      const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>((done) => { resolveOld = done; }))
        .mockResolvedValueOnce(jsonResponse({ updateAvailable: null }));
      vi.stubGlobal("fetch", fetcher);
      const { rerender } = render(view());
      fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "Keep this draft" } });
      fireEvent.click(screen.getByText("Refresh version"));
      rerender(view("host-b"));
      expect(fetcher).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByText("Refresh version"));
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await act(async () => resolveOld(jsonResponse(available())));
      expect(screen.queryByRole("button", { name: /Update available/ })).toBeNull();
      expect(screen.getByLabelText("Draft")).toHaveValue("Keep this draft");
    });
  });
});

describe("update-channels", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const state = (channel = "stable", revision = 0, status = "current") => ({
    updateAvailable: null, can_change_channel: true,
    releaseStatus: { channel, revision, currentVersion: "0.3.7.dev42", state: status },
  });

  function Controls() {
    const channel = useVersionCheck();
    return <>
      <button onClick={() => void channel.changeChannel("preview")}>Subscribe preview</button>
      <button onClick={() => void channel.changeChannel("stable")}>Subscribe stable</button>
      <input aria-label="Draft" />
    </>;
  }
  function view(client: NanobotClient, token = "channel-a", native = false) {
    return <ClientProvider client={client} token={token} allowUpdateFlow={!native}
      webuiCapabilities={["webui.update-channels.v1"]}>
      <AboutSettings settings={settingsPayload()} /><Controls />
    </ClientProvider>;
  }

  describe("Installation-owned release channels", () => {
    it("shows saving progress, then quietly selects a channel without installation or restart consent", async () => {
      const client = new NanobotClient({ url: "ws://localhost:8765" });
      let resolve!: (value: unknown) => void;
      const mutation = vi.spyOn(client, "requestMutation").mockImplementation(() => new Promise(done => { resolve = done; }));
      const fetcher = vi.fn().mockResolvedValueOnce(jsonResponse(state()))
        .mockResolvedValueOnce(jsonResponse(state("preview", 1, "unavailable")));
      vi.stubGlobal("fetch", fetcher);
      render(view(client));
      const selector = await screen.findByRole("switch", { name: "Receive preview updates" });
      expect(selector).toBeVisible();
      expect(selector).toHaveAccessibleDescription("Try new features early.");
      expect(selector).toHaveAttribute("aria-checked", "false");
      fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "Keep writing" } });
      fireEvent.click(selector);
      expect(selector).toBeDisabled();
      expect(selector).toBeChecked();
      expect(screen.getByText("Saving")).toBeVisible();
      fireEvent.click(screen.getByText("Subscribe stable"));
      expect(mutation).toHaveBeenCalledOnce();
      expect(mutation).toHaveBeenCalledWith("settings.nanobot.update.channel", { channel: "preview", revision: 0 }, expect.any(Number));
      await act(async () => resolve({ channel: "preview", revision: 1 }));
      await waitFor(() => expect(selector).toBeEnabled());
      expect(selector).toHaveAttribute("aria-checked", "true");
      expect(selector).toBeVisible();
      expect(screen.queryByText("Saving")).toBeNull();
      expect(screen.queryByText("Update preference saved")).toBeNull();
      expect(screen.getByText("Could not check this update channel.")).toBeVisible();
      expect(screen.queryByText("You're up to date")).toBeNull();
      expect(screen.getByLabelText("Draft")).toHaveValue("Keep writing");
      expect(fetcher).toHaveBeenCalledWith("/api/settings/version-check?channel_status=1", expect.any(Object));
      expect(mutation).toHaveBeenCalledOnce();
    });

    it("reloads a quietly saved channel and uses its latest revision for the next save", async () => {
      const client = new NanobotClient({ url: "ws://localhost:8765" });
      let selection = { channel: "stable", revision: 0 };
      const mutation = vi.spyOn(client, "requestMutation").mockImplementation(async (_action, payload) => {
        selection = { channel: String(payload?.channel), revision: selection.revision + 1 };
        return selection;
      });
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(state(selection.channel, selection.revision))));
      const first = render(view(client));
      fireEvent.click(await screen.findByRole("switch", { name: "Receive preview updates" }));
      await waitFor(() => expect(screen.getByRole("switch")).toBeEnabled());
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
      first.unmount();

      render(view(client));
      const selector = await screen.findByRole("switch", { name: "Receive preview updates" });
      expect(selector).toHaveAttribute("aria-checked", "true");
      fireEvent.click(selector);
      await waitFor(() => expect(selector).toBeEnabled());
      expect(selector).toHaveAttribute("aria-checked", "false");
      expect(mutation).toHaveBeenNthCalledWith(1, "settings.nanobot.update.channel", { channel: "preview", revision: 0 }, expect.any(Number));
      expect(mutation).toHaveBeenNthCalledWith(2, "settings.nanobot.update.channel", { channel: "stable", revision: 1 }, expect.any(Number));
      expect(screen.queryByText("Update preference saved")).toBeNull();
    });

    it("shares the post-save check when About is reentered during a channel mutation and retries its failure", async () => {
      const client = new NanobotClient({ url: "ws://localhost:8765" });
      let resolveSave!: (value: unknown) => void;
      const mutation = vi.spyOn(client, "requestMutation").mockImplementation(() => new Promise(done => { resolveSave = done; }));
      const fetcher = vi.fn().mockResolvedValueOnce(jsonResponse(state()))
        .mockRejectedValueOnce(new Error("Channel check unavailable"))
        .mockResolvedValueOnce(jsonResponse(state("preview", 1)));
      vi.stubGlobal("fetch", fetcher);
      const surface = (about: boolean) => <ClientProvider client={client} token="save-reentry"
        webuiCapabilities={["webui.update-channels.v1"]}>
        {about && <AboutSettings settings={settingsPayload()} />}
      </ClientProvider>;
      const mounted = render(surface(true));
      fireEvent.click(await screen.findByRole("switch", { name: "Receive preview updates" }));
      mounted.rerender(surface(false));
      mounted.rerender(surface(true));
      expect(screen.getByText("Saving")).toBeVisible();
      expect(fetcher).toHaveBeenCalledOnce();
      await act(async () => resolveSave({ channel: "preview", revision: 1 }));
      expect(await screen.findByText("Channel check unavailable")).toBeVisible();
      expect(fetcher).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.getByRole("switch")).toBeEnabled());
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
      expect(screen.getByText("You're up to date")).toBeVisible();
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(mutation).toHaveBeenCalledOnce();
      expect(mutation).toHaveBeenCalledWith("settings.nanobot.update.channel", { channel: "preview", revision: 0 }, expect.any(Number));
    });

    it("resynchronizes a stale tab or lost response and waits for stable without downgrading", async () => {
      const client = new NanobotClient({ url: "ws://localhost:8765" });
      const mutation = vi.spyOn(client, "requestMutation").mockRejectedValue(new Error("Channel changed elsewhere; check again"));
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(state("preview", 1)))
        .mockResolvedValueOnce(jsonResponse(state("stable", 2, "waiting_stable"))));
      render(view(client));
      fireEvent.click(await screen.findByRole("switch", { name: "Receive preview updates" }));
      await waitFor(() => expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false"));
      expect(await screen.findByText(/Channel changed elsewhere/)).toBeVisible();
      expect(screen.getByText(/newer stable release/)).toBeVisible();
      expect(screen.queryByText("You're up to date")).toBeNull();
      expect(mutation).toHaveBeenCalledOnce();
    });

    it("does not let a late old-host mutation change the new host or discard its draft", async () => {
      const client = new NanobotClient({ url: "ws://localhost:8765" });
      let resolve!: (value: unknown) => void;
      vi.spyOn(client, "requestMutation").mockImplementation(() => new Promise(done => { resolve = done; }));
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse(state()))
        .mockResolvedValueOnce(jsonResponse(state("stable", 4)))
        .mockResolvedValueOnce(jsonResponse(state("preview", 1))));
      const { rerender } = render(view(client));
      fireEvent.click(await screen.findByRole("switch", { name: "Receive preview updates" }));
      fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "Survives" } });
      rerender(view(client, "channel-b"));
      await screen.findByRole("switch", { name: "Receive preview updates" });
      await waitFor(() => expect(screen.getByRole("switch")).toBeEnabled());
      await act(async () => resolve({ channel: "preview", revision: 1 }));
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      expect(screen.getByLabelText("Draft")).toHaveValue("Survives");
    });

    it("does not turn a missing channel result into a green success", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ updateAvailable: null })));
      render(view(new NanobotClient({ url: "ws://localhost:8765" })));
      expect(await screen.findByText(/did not return its update channel/)).toBeVisible();
      expect(screen.queryByText("You're up to date")).toBeNull();
    });

    it("shows a read-only channel for remote callers and leaves native updates to the distributor", async () => {
      const client = new NanobotClient({ url: "ws://localhost:8765" });
      const mutation = vi.spyOn(client, "requestMutation");
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ...state(), can_change_channel: false })));
      const { rerender } = render(view(client));
      const selector = await screen.findByRole("switch", { name: "Receive preview updates" });
      expect(selector).toBeDisabled();
      expect(selector).toHaveAccessibleDescription(/Open this gateway on localhost or allow remote package installation/);
      fireEvent.click(screen.getByText("Subscribe preview"));
      expect(mutation).not.toHaveBeenCalled();
      rerender(view(client, "native", true));
      await waitFor(() => expect(screen.queryByRole("switch")).toBeNull());
      expect(mutation).not.toHaveBeenCalled();
    });
  });
});
