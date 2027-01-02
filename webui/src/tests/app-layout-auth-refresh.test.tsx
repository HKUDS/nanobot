import {
  connectSpy, clientOptions, updateUrlSpy, statusHandlers, mockFetchRoutes, baseSettingsPayload,
  resetAppScenario, topicKey, openArchiveTarget,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BootstrapAuthRequiredError, deriveWsUrl, fetchBootstrap } from "@/lib/bootstrap";
import App from "@/App";

describe("App layout", () => {
  it("switches draft and waiting message owners when a bootstrap refresh changes gateway", async () => {
    const key = topicKey("a");
    const queue = "nanobot.webui.composerQueuedGuidance.v1:chat-a";
    localStorage.setItem(queue, JSON.stringify([{ id: "local", text: "local follow-up" }]));
    await openArchiveTarget(key, {});
    const input = await screen.findByRole("textbox", { name: "Message Topic a" });
    expect(screen.queryByText("local follow-up")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "first draft" } });
    vi.mocked(deriveWsUrl).mockReturnValue(`ws://${location.host}/`);
    await act(async () => {
      await expect(clientOptions!.onReauth!(new AbortController().signal)).resolves.toBeNull();
    });
    await waitFor(() => expect(connectSpy).toHaveBeenCalledTimes(2));
    act(() => statusHandlers.forEach(handler => handler("open")));
    expect(await screen.findByText("local follow-up")).toBeVisible();
    expect(await screen.findByRole("textbox", { name: "Message Topic a" })).toHaveValue("");
  });

  it("manages bootstrap token refresh cancellation, sign-out race, and pre-expiry renewal", async () => {
    {
      const { unmount } = render(<App />);
      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      let complete!: (boot: Awaited<ReturnType<typeof fetchBootstrap>>) => void;
      vi.mocked(fetchBootstrap).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
      vi.mocked(deriveWsUrl).mockImplementation((_path, token) => `ws://test?token=${token}`);
      const controller = new AbortController();
      const refresh = clientOptions!.onReauth!(controller.signal);
      controller.abort();
      await act(async () => {
        complete({ token: "stale", api_token: "stale-api", ws_path: "/" });
        await expect(refresh).resolves.toBeNull();
      });
      expect(updateUrlSpy).not.toHaveBeenCalled();
      vi.mocked(fetchBootstrap).mockResolvedValueOnce({ token: "fresh", api_token: "fresh-api", ws_path: "/" });
      await act(async () => {
        await expect(clientOptions!.onReauth!(new AbortController().signal)).resolves.toBe("ws://test?token=fresh");
      });
      expect(updateUrlSpy).toHaveBeenCalledWith("ws://test?token=fresh");
      unmount();
    }

    await resetAppScenario();
    {
      vi.mocked(fetchBootstrap).mockResolvedValueOnce({
        token: "old", api_token: "old-api", ws_path: "/", expires_in: 0.001,
      });
      let complete!: (boot: Awaited<ReturnType<typeof fetchBootstrap>>) => void;
      vi.mocked(fetchBootstrap).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
      vi.mocked(deriveWsUrl).mockImplementation((_path, token) => `ws://test?token=${token}`);

      mockFetchRoutes({ "/api/settings": baseSettingsPayload() });
      window.history.replaceState(null, "", "/#/settings");
      await import("@/components/settings/SettingsView");
      render(<App />);
      const signOut = await screen.findByRole("button", { name: "Sign out" }, { timeout: 4_000 });
      await waitFor(() => expect(fetchBootstrap).toHaveBeenCalledTimes(2), { timeout: 8_000 });
      fireEvent.click(signOut);
      const signOutDialog = await screen.findByRole("alertdialog", { name: "Sign out of nanobot?" });
      fireEvent.click(within(signOutDialog).getByRole("button", { name: "Sign out" }));
      await screen.findByLabelText("WebUI password");

      await act(async () => complete({ token: "late", api_token: "late-api", ws_path: "/" }));
      expect(updateUrlSpy).not.toHaveBeenCalled();
      expect(screen.getByLabelText("WebUI password")).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        vi.mocked(fetchBootstrap)
          .mockResolvedValueOnce({
            token: "tok-1",
            api_token: "api-tok-1",
            ws_path: "/",
            expires_in: 30,
          })
          .mockResolvedValueOnce({
            token: "tok-2",
            api_token: "api-tok-2",
            ws_path: "/",
            expires_in: 300,
          });
        vi.mocked(deriveWsUrl).mockImplementation(
          (_wsPath, token) => `ws://test?token=${token}`,
        );

        const { unmount } = render(<App />);
        await act(async () => {});

        expect(connectSpy).toHaveBeenCalled();
        expect(fetchBootstrap).toHaveBeenCalledTimes(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });

        expect(fetchBootstrap).toHaveBeenCalledTimes(2);
        expect(updateUrlSpy).toHaveBeenCalledWith("ws://test?token=tok-2");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      vi.useFakeTimers();
      try {
        vi.mocked(fetchBootstrap)
          .mockResolvedValueOnce({
            token: "tok-1",
            api_token: "api-tok-1",
            ws_path: "/",
            expires_in: 30,
          })
          .mockRejectedValueOnce(new Error("Network error"))
          .mockRejectedValueOnce(new Error("Network error"))
          .mockResolvedValueOnce({
            token: "tok-recovered",
            api_token: "api-tok-recovered",
            ws_path: "/",
            expires_in: 300,
          });
        vi.mocked(deriveWsUrl).mockImplementation(
          (_wsPath, token) => `ws://test?token=${token}`,
        );

        const { unmount } = render(<App />);
        await act(async () => {});
        expect(fetchBootstrap).toHaveBeenCalledTimes(1);

        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(fetchBootstrap).toHaveBeenCalledTimes(2);
        expect(updateUrlSpy).not.toHaveBeenCalled();

        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        expect(fetchBootstrap).toHaveBeenCalledTimes(3);
        expect(updateUrlSpy).not.toHaveBeenCalled();

        await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
        expect(fetchBootstrap).toHaveBeenCalledTimes(4);
        expect(updateUrlSpy).toHaveBeenCalledWith("ws://test?token=tok-recovered");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }

    await resetAppScenario();
    {
      await import("@/components/thread/ThreadShell");
      vi.useFakeTimers();
      try {
        vi.mocked(fetchBootstrap)
          .mockResolvedValueOnce({
            token: "tok-1",
            api_token: "api-tok-1",
            ws_path: "/",
            expires_in: 30,
          })
          .mockRejectedValueOnce(new BootstrapAuthRequiredError("bootstrap failed: HTTP 401"))
          .mockResolvedValueOnce({
            token: "tok-2",
            api_token: "api-tok-2",
            ws_path: "/",
            expires_in: 300,
          });
        vi.mocked(deriveWsUrl).mockReturnValue("ws://test");

        const { unmount } = render(<App />);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await act(async () => {});
        const composer = screen.getByRole("textbox", { name: "Message input" });
        fireEvent.change(composer, { target: { value: "keep this unsent draft" } });

        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        expect(screen.getByRole("heading", { level: 1, name: "Connect to nanobot" })).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Your session expired. Sign in again to continue.",
        );

        fireEvent.change(screen.getByLabelText("WebUI password"), { target: { value: "fresh-secret" } });
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await act(async () => {});

        expect(screen.getByRole("textbox", { name: "Message input" })).toHaveValue("keep this unsent draft");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }
  }, 20_000);
});
