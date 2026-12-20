import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import * as api from "@/lib/api";

const getToken = () => "token";
const transport = { requestMutation: vi.fn().mockResolvedValue({ jobs: [] }) };

describe("useSessionAutomationCounts", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("keeps the latest bindings if a job moves while the first read is pending", async () => {
    let finish!: (counts: ReadonlyMap<string, number>) => void;
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts")
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(new Map([["websocket:new", 2]]));
    const { result } = renderHook(() => useSessionAutomationCounts(getToken, true));
    expect(result.current.counts).toBeNull();
    await act(async () => { await api.changeAutomationChat(transport, "job", { target_id: "new", revision: "old", message: "task" }); });
    await waitFor(() => expect(result.current.counts?.get("websocket:new")).toBe(2));
    expect(fetch.mock.calls[0][1].aborted).toBe(true);
    await act(async () => finish(new Map()));
    expect(result.current.counts?.get("websocket:new")).toBe(2);
  });

  it("invalidates a known zero on successful mutation, fails closed, and retries on focus", async () => {
    const fetch = vi.spyOn(api, "fetchSessionAutomationCounts").mockResolvedValueOnce(new Map())
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Map([["websocket:new", 1]]));
    const { result, rerender } = renderHook((enabled) => useSessionAutomationCounts(getToken, enabled), { initialProps: false });
    expect(fetch).not.toHaveBeenCalled();
    rerender(true);
    await waitFor(() => expect(result.current.counts?.size).toBe(0));
    await act(async () => {
      await api.changeAutomationChat(transport, "job", { target_id: "new", revision: "old", message: "task" });
    });
    expect(result.current.counts).toBeNull();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(result.current.counts?.get("websocket:new")).toBe(1);
  });
});
