import {
  requestMutationSpy, pairingChangeHandlers, readyHandlers, jsonResponse, mockFetchRoutes,
  baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";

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

      // Snooze the popup and reopen it from the Channels page toolbar badge.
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
          // Bound the old automatic retry loop while reproducing it.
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
