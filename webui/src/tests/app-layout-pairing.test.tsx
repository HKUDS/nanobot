import { requestMutationSpy, pairingChangeHandlers, readyHandlers, jsonResponse, mockFetchRoutes, baseSettingsPayload, resetAppScenario, connectSpy, getTopBar, clickTopBarMenuItem, scenario, sidebarStateUpdateHandlers, findDrawerButton, currentMonthTimestamp } from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { PairingCodePopup } from "@/components/pairing/PairingCodePopup";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { fetchBootstrap } from "@/lib/bootstrap";
import i18n from "@/i18n";
import type { SidebarStatePayload } from "@/lib/types";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("handles pairing notices, visibility gating, cross-process polling, and coalescing", async () => {
    {
      vi.useFakeTimers();
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      try {
        let requests: Record<string, unknown>[] = [];
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
        const { unmount } = render(<App />);
        await act(async () => {});
        const pairingReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/settings/pairing").length;
        expect(pairingReads()).toBe(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent" }];
        await act(async () => { for (const handler of pairingChangeHandlers) handler(); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(pairingReads()).toBe(2);
        requests = [];
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(pairingReads()).toBe(3);
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        act(() => setVisibility("hidden"));
        requests = [];
        await act(async () => {
          for (const handler of pairingChangeHandlers) handler();
          for (const handler of readyHandlers) handler();
          await vi.advanceTimersByTimeAsync(15_000);
        });
        expect(pairingReads()).toBe(3);
        await act(async () => setVisibility("visible"));
        expect(pairingReads()).toBe(4);
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        requests = [{ code: "IJKL-MNOP", channel: "feishu", sender_id: "bob", delivery_status: "sent" }];
        await act(async () => { for (const handler of readyHandlers) handler(); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(pairingReads()).toBe(5);
        unmount();
        await act(async () => {
          for (const handler of pairingChangeHandlers) handler();
          for (const handler of readyHandlers) handler();
          await vi.advanceTimersByTimeAsync(15_000);
        });
        expect(pairingReads()).toBe(5);
      } finally {
        vi.useRealTimers();
        if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        else Reflect.deleteProperty(document, "visibilityState");
      }
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        let requests: Record<string, unknown>[] = [];
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
        render(<App />);
        await act(async () => {});
        requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", expires_in_seconds: 5 }];
        await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toHaveTextContent("Code expires 5s.");
        requests = [];
        await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }

    for (const hide of [false, true]) {
      await resetAppScenario();
      let finishOldRead!: (value: unknown) => void;
      const oldSnapshot = new Promise((resolve) => { finishOldRead = resolve; });
      let reads = 0;
      mockFetchRoutes({ "/api/settings/pairing": () => ++reads === 1 ? oldSnapshot : { requests: [{
        code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent",
      }] } });
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      const { unmount } = render(<App />);
      try {
        await waitFor(() => expect(reads).toBe(1));
        act(() => {
          for (let notice = 0; notice < 3; notice += 1) {
            for (const handler of pairingChangeHandlers) handler();
          }
          if (hide) setVisibility("hidden");
        });
        expect(reads).toBe(1);
        await act(async () => { finishOldRead({ requests: [] }); });
        if (hide) {
          expect(reads).toBe(1);
          await act(async () => setVisibility("visible"));
        }
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(reads).toBe(2);
      } finally {
        unmount();
        if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        else Reflect.deleteProperty(document, "visibilityState");
      }
    }
  }, 20_000);

  it("handles pairing delivery states, snooze expiry, deny flow, late mutation, and recovery", async () => {
    for (const outcome of ["success", "failure"] as const) {
      await resetAppScenario();
      let requests = [{
        code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", expires_in_seconds: 120,
      }];
      mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
      let reply!: (payload: unknown) => void;
      let fail!: (error: Error) => void;
      requestMutationSpy.mockImplementationOnce(() => new Promise((resolve, reject) => { reply = resolve; fail = reject; }));
      render(<App />);
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      fireEvent.change(within(popup).getByRole("textbox", { name: "Pairing code" }), {
        target: { value: "ABCD-EFGH" },
      });
      expect(requestMutationSpy).toHaveBeenCalledWith("settings.pairing.approve", { code: "ABCD-EFGH" }, expect.any(Number));
      requests = [{
        code: "IJKL-MNOP", channel: "feishu.second", sender_id: "bob", expires_in_seconds: 240,
      }];
      await act(async () => { for (const handler of pairingChangeHandlers) handler(); });
      expect(popup).toHaveTextContent("Code expires 4 min.");
      await act(async () => {
        if (outcome === "success") reply({ requests: [] });
        else fail(new Error("Approval unavailable"));
      });
      expect(screen.getByRole("dialog", { name: "Pair account" })).toHaveTextContent("Code expires 4 min.");
      expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/settings/pairing")).toHaveLength(3);
      expect(requestMutationSpy).toHaveBeenCalledTimes(1);
    }

    for (const delivery_status of ["sending", "failed"] as const) {
      await resetAppScenario();
      mockFetchRoutes({ "/api/settings/pairing": { requests: [{
        code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status,
      }] } });
      render(<App />);
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(popup).getByText("Already received a code?").closest("details")).not.toHaveAttribute("open");
      expect(within(popup).getByText(/another private message to retry/)).toBeVisible();
      if (delivery_status === "failed") expect(within(popup).getByRole("alert")).toBeVisible();
      fireEvent.click(within(popup).getByText("Already received a code?"));
      expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
      expect(requestMutationSpy).not.toHaveBeenCalledWith("settings.pairing.approve", expect.anything(), expect.anything());
    }

    for (const delivery_status of [undefined, "sent"] as const) {
      await resetAppScenario();
      mockFetchRoutes({ "/api/settings/pairing": { requests: [
        { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "failed" },
        { code: "IJKL-MNOP", channel: "feishu.second", sender_id: "bob", delivery_status },
      ] } });
      render(<App />);
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
      expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
      expect(within(popup).getByText("2 pending")).toBeVisible();
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        mockFetchRoutes({ "/api/settings/pairing": { requests: [{
          code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent",
        }] } });
        render(<App />);
        await act(async () => {});
        fireEvent.click(within(screen.getByRole("dialog", { name: "Pair account" }))
          .getByRole("button", { name: "Handle later" }));
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        const popup = screen.getByRole("dialog", { name: "Pair account" });
        expect(popup).toBeVisible();
        expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      let requests = [
        { code: "ABCD-EFGH", channel: "feishu", sender_id: "alice-42", delivery_status: "sent" },
      ];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/pairing": () => ({ requests }),
        "/api/settings/nanobot-features": { features: [], enabled_count: 0 },
      });
      requestMutationSpy.mockImplementation(async (action: string, params: Record<string, unknown>) => {
        if (action === "settings.pairing.deny" && params.code === "ABCD-EFGH") {
          requests = [];
          return { requests };
        }
        return {};
      });

      window.history.replaceState(null, "", "/#/channels");
      render(<App />);
      await act(async () => {
        await import("@/components/settings/SettingsView");
      });
      const popup = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(popup).getByText("Feishu: alice-42")).toBeVisible();

      fireEvent.click(within(popup).getByRole("button", { name: "Handle later" }));
      expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

      const pendingBadge = await screen.findByRole("button", { name: "Pending pairing (1)" });
      expect(pendingBadge).toBeVisible();
      fireEvent.click(pendingBadge);

      const reopened = await screen.findByRole("dialog", { name: "Pair account" });
      expect(within(reopened).getByText("Feishu: alice-42")).toBeVisible();
      fireEvent.click(within(reopened).getByRole("button", { name: "Deny" }));
      expect(requestMutationSpy).not.toHaveBeenCalled();
      fireEvent.click(within(reopened).getByRole("button", { name: "Confirm deny" }));

      await waitFor(() => expect(requestMutationSpy).toHaveBeenCalledWith(
        "settings.pairing.deny",
        { code: "ABCD-EFGH" },
        expect.any(Number),
      ));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument());
      expect(screen.queryByRole("button", { name: /Pending pairing/ })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        let delivery_status = "failed";
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests: [{
          code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status,
        }] }) });
        render(<App />);
        await act(async () => {});
        fireEvent.click(within(screen.getByRole("dialog", { name: "Pair account" }))
          .getByRole("button", { name: "Handle later" }));
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();

        delivery_status = "sent";
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        const popup = screen.getByRole("dialog", { name: "Pair account" });
        expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();
        expect(within(popup).queryByRole("alert")).not.toBeInTheDocument();
        expect(requestMutationSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        let requests = [{ code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent" }];
        mockFetchRoutes({ "/api/settings/pairing": () => ({ requests }) });
        requestMutationSpy
          .mockRejectedValueOnce(new Error("Approval unavailable"))
          .mockImplementation(() => new Promise(() => {}));
        render(<App />);
        await act(async () => {});
        const popup = screen.getByRole("dialog", { name: "Pair account" });
        fireEvent.change(within(popup).getByRole("textbox", { name: "Pairing code" }), {
          target: { value: "ABCD-EFGH" },
        });
        await act(async () => {});
        await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
        expect(requestMutationSpy).toHaveBeenCalledTimes(1);
        expect(within(popup).getByText("Approval unavailable")).toBeVisible();
        expect(within(popup).getByRole("textbox", { name: "Pairing code" })).toBeEnabled();

        requests = [];
        requestMutationSpy.mockResolvedValueOnce({ requests });
        fireEvent.click(within(popup).getByRole("button", { name: "Retry" }));
        await act(async () => {});
        expect(requestMutationSpy).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("dialog", { name: "Pair account" })).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      let resolvePairing!: (response: Response) => void;
      const pendingPairing = new Promise<Response>((resolve) => {
        resolvePairing = resolve;
      });
      let reads = 0;
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        if (String(input) !== "/api/settings/pairing") return Promise.resolve({ ok: false, status: 404 } as Response);
        return ++reads === 1 ? pendingPairing : Promise.resolve(jsonResponse({ requests: [{
          code: "ABCD-EFGH", channel: "feishu", sender_id: "alice", delivery_status: "sent",
        }] }));
      });
      vi.stubGlobal("fetch", fetchMock);
      const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

      const setVisibility = (state: DocumentVisibilityState) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: state,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      };

      try {
        render(<App />);
        await waitFor(() => {
          expect(fetchMock.mock.calls.filter(([input]) => (
            String(input) === "/api/settings/pairing"
          ))).toHaveLength(1);
        });

        act(() => setVisibility("hidden"));
        act(() => setVisibility("visible"));

        expect(fetchMock.mock.calls.filter(([input]) => (
          String(input) === "/api/settings/pairing"
        ))).toHaveLength(1);
        await act(async () => {
          resolvePairing(jsonResponse({ requests: [] }));
          await pendingPairing;
        });
        expect(screen.getByRole("dialog", { name: "Pair account" })).toBeVisible();
        expect(reads).toBe(2);
      } finally {
        if (visibilityDescriptor) {
          Object.defineProperty(document, "visibilityState", visibilityDescriptor);
        } else {
          Reflect.deleteProperty(document, "visibilityState");
        }
      }
    }
  }, 30_000);
});

describe("App layout", () => {
  it("manages remote connections, deep links, top-bar exit, and mobile host switching", async () => {
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      const originalHash = window.location.hash;
      const originalTitle = document.title;
      expect(within(topBar).queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
      fireEvent.pointerDown(await within(topBar).findByRole("button", { name: "Switch host" }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(await screen.findByRole("heading", { name: "Remote connections" })).toBeVisible();
      expect(screen.getByRole("main")).toContainElement(screen.getByRole("region", { name: "Remote connections" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(topBar).toBeVisible();
      fireEvent.click(await screen.findByRole("button", { name: "Connect to remote nanobot" }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "Other ways" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "SSH connection" }));
      const host = await screen.findByRole("textbox", { name: "SSH address" });
      expect(screen.getByRole("dialog", { name: "Add connection" })).toContainElement(host);
      expect(window.location.hash).toBe(originalHash);
      expect(document.title).toBe(originalTitle);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(topBar).getByTestId("topbar-new-chat-button"));
      expect(window.location.hash).toBe("#/new");
      expect(screen.queryByRole("textbox", { name: "SSH address" })).not.toBeInTheDocument();
      act(() => {
        window.history.replaceState(null, "", "#/remote");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByRole("button", { name: "Connect to remote nanobot" })).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(within(topBar).queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      const topBar = await screen.findByTestId("workspace-top-bar");
      await clickTopBarMenuItem(/^Settings/, topBar);
      const switchView = await within(topBar).findByRole("button", { name: "Switch view" });
      fireEvent.pointerDown(switchView, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remote connections" }));
      expect(await screen.findByRole("region", { name: "Remote connections" })).toBeVisible();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Remote connections");
      fireEvent.pointerDown(switchView, { button: 0, ctrlKey: false });
      expect(screen.getByRole("menuitem", { name: "Remote connections" })).toHaveAttribute("aria-current", "page");
      fireEvent.click(screen.getByRole("menuitem", { name: "Apps" }));
      expect(await screen.findByRole("heading", { name: "Apps" }, { timeout: 4000 })).toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Apps");
      expect(screen.queryByRole("region", { name: "Remote connections" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/apps");
    }

    await resetAppScenario();
    {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      fireEvent.pointerDown(within(topBar).getAllByRole("button", { name: "Switch host" })[0], { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Manage connections" }));
      expect(screen.getByRole("main")).toContainElement(screen.getByRole("region", { name: "Remote connections" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await screen.findByRole("heading", { name: "Remote connections" })).toBeVisible();
      expect(window.location.hash).not.toBe("#/remote");
      expect(screen.queryByRole("button", { name: "Remote connections" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Connect to remote nanobot" }));
      expect(await screen.findByRole("dialog", { name: "Connect to remote nanobot" })).toBeVisible();
    }

    await resetAppScenario();
    {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes("1024px"), media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
        removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })));
      const profile = { id: "3b968d52-081d-4898-9970-ff0a1fc93817", name: "Team server",
        host: "team", port: null, ssh_config: "", identity_file: "",
        config_path: "~/.nanobot/config.json", runtime_user: "", connected: false };
      requestMutationSpy.mockResolvedValue({ ...profile, hostname: "team-host", gateway_id: "remote-gateway",
        url: "http://127.0.0.1:23456/#/?bootstrapSecret=test-only" });
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [profile] },
      });
      render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await user.click(within(topBar).getAllByRole("button", { name: "Switch host" })[0]);
      await user.click(await screen.findByRole("menuitem", { name: "Team server team" }));
      const frame = await screen.findByTitle("nanobot on Team server");
      fireEvent.load(frame);
      await waitFor(() => expect(document.body.style.pointerEvents).not.toBe("none"));
      expect(frame).toBeVisible();
    }

    await resetAppScenario();
    {
      requestMutationSpy.mockResolvedValue({ hosts: [], files: [], incomplete: false });
      window.history.replaceState(null, "", "#/remote");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/remote-instances": { available: true, profiles: [] },
      });
      render(<App />);
      expect(await screen.findByRole("button", { name: "Connect to remote nanobot" })).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(getTopBar()).toBeVisible();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/remote");
    }
  }, 25_000);

  it("applies native host chrome from bootstrap or host bridge overrides", async () => {
    {
      vi.mocked(fetchBootstrap).mockResolvedValue({
        token: "tok",
        api_token: "api-tok",
        ws_path: "/",
        expires_in: 300,
        runtime_surface: "native",
      });
      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      expect(topBar).toHaveClass("host-drag-region");
      expect(document.documentElement).toHaveClass("native-host");

      await clickTopBarMenuItem(/^Settings/, topBar);
      const settingsNav = await screen.findByRole("navigation", { name: "Settings sections" });
      expect(settingsNav.closest("aside")).not.toHaveClass("pt-[4.25rem]");
    }

    await resetAppScenario();
    {
      Reflect.set(window, "nanobotHost", {});
      vi.mocked(fetchBootstrap).mockResolvedValue({
        token: "tok",
        api_token: "api-tok",
        ws_path: "/",
        expires_in: 300,
        runtime_surface: "browser",
      });
      mockFetchRoutes({
        "/api/settings": {
          ...baseSettingsPayload(),
          surface: "browser",
          runtime_surface: "browser",
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await waitFor(() => {
        expect(getTopBar()).toHaveClass("host-drag-region");
      });
      expect(document.documentElement).toHaveClass("native-host");
    }
  });
});

describe("App layout", () => {
  it("renders Automations surface, stable chat links, one-shot editing, expandable details, and zh-CN localization", async () => {
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "job-1",
              name: "Daily repo check",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: {
                message: "Check the repo status",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17),
                last_status: "ok",
                pending: false,
                run_history: [],
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "Release prep",
                preview: "Check release blockers",
              },
            },
            {
              id: "external-quiz",
              name: "WeChat quiz",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "cron", expr: "30 9-23 * * *", tz: "Asia/Shanghai" },
              payload: {
                message: "Send a quiz",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17, 11, 30),
                last_status: "ok",
                pending: false,
                run_history: [],
              },
              origin: {
                channel: "weixin",
                title: "",
                preview: "",
              },
            },
            {
              id: "dream",
              name: "dream",
              enabled: true,
              protected: true,
              schedule: { kind: "every", every_ms: 60_000 },
              payload: { message: "", kind: "system_event" },
              state: { next_run_at_ms: null, pending: false, run_history: [] },
              origin: null,
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Automations/, topBar);

      const heading = await screen.findByRole(
        "heading",
        { name: "Automations" },
        { timeout: 5_000 },
      );
      expect(heading).toBeInTheDocument();
      const automationsMain = heading.closest("main");
      expect(automationsMain).not.toBeNull();
      expect(within(automationsMain as HTMLElement).queryByText("Settings")).not.toBeInTheDocument();
      expect((await screen.findAllByText(
        "Daily repo check",
        {},
        { timeout: 5_000 },
      )).length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText("Check the repo status")).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Daily repo check/ }));
      expect(within(screen.getByRole("dialog", { name: "Daily repo check" })).getByText("Check the repo status")).toBeVisible();
      const detail = within(screen.getByRole("dialog", { name: "Daily repo check" }));
      expect(detail.queryByText("Release prep")).not.toBeInTheDocument();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      await user.click(detail.getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
        "href", "#/chat/websocket%3Achat-a",
      );
      await user.keyboard("{Escape}");
      expect(detail.getByRole("button", { name: "More actions" })).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByText("WeChat quiz")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /WeChat quiz/ }));
      expect(screen.getByText("WeChat")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByText("weixin:wx-chat")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
      expect(screen.queryByText("dream")).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Automations");
      expect(document.title).toBe("Automations");
    }

    await resetAppScenario();
    {
      const key = "websocket:linked-chat";
      scenario.mockSessions = [{
        key, channel: "websocket", chatId: "linked-chat", createdAt: null, updatedAt: null,
        title: "Stored title", preview: "Original preview",
      }];
      const sidebarState: SidebarStatePayload = {
        schema_version: 1, pinned_keys: [], session_order: [],
        title_overrides: { [key]: "推特大战场" }, project_name_overrides: {},
        tags_by_key: {}, collapsed_groups: {}, workbench: { version: 1, tabs: {} },
        view: { density: "comfortable", show_archived: false, sort: "updated_desc" },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/sidebar-state": sidebarState,
        "/api/webui/automations": { jobs: [{
          id: "reminder", name: "Drink water", enabled: true,
          schedule: { kind: "every", every_ms: 60_000 },
          payload: { message: "Take a break" },
          state: { next_run_at_ms: currentMonthTimestamp(17) },
          origin: { session_key: key, channel: "websocket", chat_id: "linked-chat",
            title: "Stored title", preview: "Original preview" },
        }] },
      });
      render(<App />);
      const topBar = await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      await findDrawerButton(drawer, "推特大战场");
      await clickTopBarMenuItem(/^Automations/, topBar);
      fireEvent.click(await screen.findByRole("button", { name: /Drink water/ }));
      const dialog = screen.getByRole("dialog", { name: "Drink water" });
      expect(within(dialog).queryByText("推特大战场")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("Stored title")).not.toBeInTheDocument();
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      await user.click(within(dialog).getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
        "href", "#/chat/websocket%3Alinked-chat",
      );
      for (const title of ["新会话名称", ""]) {
        act(() => {
          sidebarStateUpdateHandlers.forEach((handler) => handler({
            ...sidebarState, title_overrides: title ? { [key]: title } : {},
          }));
        });
        const expected = title || "Stored title";
        expect(within(dialog).queryByText(expected)).not.toBeInTheDocument();
        expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
          "href", "#/chat/websocket%3Alinked-chat",
        );
      }
      await user.keyboard("{Escape}");
      expect(within(dialog).getByRole("button", { name: "More actions" })).toHaveFocus();
      expect(requestMutationSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      const pastOneShot = {
        id: "past-one-shot",
        name: "Past one-shot",
        enabled: true,
        protected: false,
        delete_after_run: true,
        schedule: { kind: "at", at_ms: 1 },
        payload: {
          message: "Old one-shot message",
          kind: "agent_turn",
        },
        state: {
          next_run_at_ms: null,
          last_run_at_ms: currentMonthTimestamp(12),
          last_status: "ok",
          pending: false,
          run_history: [],
        },
        origin: {
          session_key: "websocket:chat-a",
          channel: "websocket",
          chat_id: "chat-a",
          title: "Release prep",
          preview: "Check release blockers",
        },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": { jobs: [pastOneShot] },
      });
      requestMutationSpy.mockResolvedValueOnce({
        jobs: [{
          ...pastOneShot,
          payload: { ...pastOneShot.payload, message: "Updated one-shot message" },
        }],
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Automations/);

      expect((await screen.findAllByText("Past one-shot")).length).toBeGreaterThanOrEqual(1);
      fireEvent.click(screen.getByRole("button", { name: /Past one-shot/ }));
      const runDetail = within(screen.getByRole("dialog", { name: "Past one-shot" }));
      expect(runDetail.getByText("Completed")).toBeVisible();
      expect(runDetail.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      fireEvent.click(runDetail.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
      fireEvent.click(screen.getByRole("button", { name: /Past one-shot/ }));
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      await screen.findByRole("dialog", { name: "Edit task" });
      const messageField = screen.getByDisplayValue("Old one-shot message");
      expect(messageField).toHaveAttribute("rows", "4");
      expect(messageField).toHaveClass("min-h-24", "max-h-52", "[field-sizing:content]", "resize-none");

      fireEvent.change(messageField, {
        target: { value: "Updated one-shot message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(requestMutationSpy).toHaveBeenCalledWith(
          "automation.update",
          {
            id: "past-one-shot",
            values: {
              name: "Past one-shot",
              message: "Updated one-shot message",
            },
          },
          20_000,
        );
      });
    }

    await resetAppScenario();
    {
      const longMessage = [
        "Review the release plan and prepare a concise status update for the channel.",
        "Include blockers, owners, follow-up dates, and any risky assumptions that changed since yesterday.",
        "Keep the output actionable and avoid repeating context that the team already confirmed in the thread.",
        "If a dependency looks stale, call it out explicitly and ask for a fresh owner update.",
        "This message is intentionally long enough to require progressive disclosure in the automation details panel.",
        "The full content should remain available without forcing the user into a small nested scroll area.",
      ].join("\n");
      const history = [
        { run_at_ms: currentMonthTimestamp(12), status: "error", duration_ms: 900, error: "oldest failure" },
        { run_at_ms: currentMonthTimestamp(13), status: "error", duration_ms: 800, error: "second oldest failure" },
        { run_at_ms: currentMonthTimestamp(14), status: "ok", duration_ms: 700 },
        { run_at_ms: currentMonthTimestamp(15), status: "ok", duration_ms: 600 },
        { run_at_ms: currentMonthTimestamp(16), status: "ok", duration_ms: 500 },
        { run_at_ms: currentMonthTimestamp(17), status: "ok", duration_ms: 400 },
      ];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "long-details",
              name: "Long detail automation",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 3_600_000 },
              payload: {
                message: longMessage,
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(18),
                last_status: "ok",
                pending: false,
                run_history: history,
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "Release prep",
                preview: "Check release blockers",
              },
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Automations/);

      fireEvent.click(await screen.findByRole(
        "button",
        { name: /Long detail automation.*Planned/ },
        { timeout: 5_000 },
      ));
      const detailPanel = await screen.findByRole("dialog", { name: "Long detail automation" });
      const message = Array.from(detailPanel.querySelectorAll("section p")).find(
        (node) => node.textContent === longMessage,
      ) as HTMLElement | undefined;
      expect(message).toBeTruthy();
      const preview = message!.closest(".expandable-text")!;
      expect(preview).toHaveAttribute("data-state", "closed");

      fireEvent.click(within(detailPanel).getByRole("button", { name: "Show more" }));
      expect(within(detailPanel).getByRole("button", { name: "Show less" })).toBeInTheDocument();
      expect(preview).toHaveAttribute("data-state", "open");
      expect(preview).toContainElement(message!);

      expect(within(detailPanel).queryByText(/oldest failure/)).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      await i18n.changeLanguage("zh-CN");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "job-zh",
              name: "每日检查",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: {
                message: "检查仓库状态",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17),
                last_run_at_ms: currentMonthTimestamp(16),
                last_status: "ok",
                pending: false,
                run_history: [
                  {
                    run_at_ms: currentMonthTimestamp(16),
                    status: "ok",
                    duration_ms: 500,
                  },
                ],
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "发布准备",
                preview: "检查发布阻塞项",
              },
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^任务/);

      const heading = await screen.findByRole("heading", { name: "任务" });
      expect(heading).toBeInTheDocument();
      const automationsMain = heading.closest("main");
      expect(automationsMain).not.toBeNull();
      expect(within(automationsMain as HTMLElement).queryByText("设置")).not.toBeInTheDocument();
      expect(screen.getAllByText("每日检查").length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText("检查仓库状态")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /每日检查.*计划运行/ }));
      const detail = within(screen.getByRole("dialog", { name: "每日检查" }));
      expect(detail.getByText("检查仓库状态")).toBeVisible();
      expect(detail.queryByText(/每 1天/)).not.toBeInTheDocument();
      fireEvent.click(detail.getByRole("button", { name: "任务信息" }));
      expect(within(screen.getByRole("dialog", { name: "任务信息" })).getByText(/每 1天/)).toBeVisible();
      expect(document.title).toBe("任务");
    }
  }, 25_000);
});

describe("PairingCodePopup", () => {
  it("scopes live-region announcements away from the dialog container and renders a selectionStart-aware caret", () => {
    const onApprove = vi.fn();
    const baseRequest = {
      code: "WXYZ-1234",
      channel: "feishu",
      sender_id: "alice",
      expires_in_seconds: 55,
      delivery_status: "sent" as const,
    };
    const { rerender } = render(
      <PairingCodePopup
        requests={[baseRequest]}
        total={1}
        busyCode={null}
        error={null}
        onApprove={onApprove}
        onDismiss={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Pair account" });
    expect(dialog).not.toHaveAttribute("aria-live");
    // Countdown ticks should not be inside a live region.
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();

    const input = within(dialog).getByRole("textbox", { name: "Pairing code" }) as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "ABCDEF", selectionStart: 6, selectionEnd: 6 } });
    expect(input.value).toBe("ABCD-EF");

    const slot = (index: number) => dialog.querySelector<HTMLElement>(`[data-slot-index="${index}"]`)!;
    // At end of partially filled code, caret is centered in empty slot 6.
    expect(slot(6)).toHaveAttribute("data-slot-active", "true");
    expect(slot(6).querySelector('[data-pairing-caret="center"]')).not.toBeNull();

    // Moving selectionStart to index 2 (before 'C') moves focus ring & leading caret to slot 2.
    act(() => {
      input.setSelectionRange(2, 2);
      fireEvent.select(input);
    });
    expect(slot(2)).toHaveAttribute("data-slot-active", "true");
    expect(slot(2).querySelector('[data-pairing-caret="start"]')).not.toBeNull();
    expect(slot(6)).not.toHaveAttribute("data-slot-active");
    expect(slot(6).querySelector("[data-pairing-caret]")).toBeNull();

    // Selecting a range highlights covered slots without showing a collapsed caret.
    act(() => {
      input.setSelectionRange(1, 4);
      fireEvent.select(input);
    });
    expect(slot(1)).toHaveAttribute("data-slot-selected", "true");
    expect(slot(2)).toHaveAttribute("data-slot-selected", "true");
    expect(slot(3)).toHaveAttribute("data-slot-selected", "true");
    expect(dialog.querySelector("[data-pairing-caret]")).toBeNull();

    // Entering an invalid 8-char code still shows trailing caret at slot 7 when at end.
    fireEvent.change(input, { target: { value: "AAAA-BBBB", selectionStart: 9, selectionEnd: 9 } });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("No pending request matches this code.");
    expect(slot(7)).toHaveAttribute("data-slot-active", "true");
    expect(slot(7).querySelector('[data-pairing-caret="end"]')).not.toBeNull();

    // Status announcements are scoped to the changing status element (expired / matching).
    rerender(
      <PairingCodePopup
        requests={[{ ...baseRequest, expires_in_seconds: 0 }]}
        total={1}
        busyCode={null}
        error={null}
        onApprove={onApprove}
        onDismiss={vi.fn()}
      />,
    );
    expect(dialog).not.toHaveAttribute("aria-live");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Pairing code expired.");
  });
});
