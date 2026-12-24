import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserNotificationSettings } from "@/components/settings/notifications/BrowserNotificationSettings";
import { NotificationSettings } from "@/components/settings/notifications/NotificationSettings";
import { BrowserNotifications, useBrowserNotificationLifecycle } from "@/components/BrowserNotifications";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { enableBrowserNotifications, NOTIFICATION_OPEN_EVENT, notificationChatUrl, notificationProblem, showBrowserNotification, taskNoticeKey } from "@/lib/browser-notifications";
import { DEFAULT_LOCAL_PREFS, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";
import type { TaskNotice } from "@/lib/nanobot-client";
import i18n from "@/i18n";
import fixtures from "../../../packages/client-events/fixtures.json";
import { acceptsCompactionPhase, decodeNotification } from "../../../packages/client-events/notifications";
import { notificationExcerpt, notificationTitleExcerpt } from "@/lib/notification-excerpt";

describe("browser-notifications", () => {
  const requestPermission = vi.fn();
  const postMessage = vi.fn();
  const worker = { postMessage };
  const getRegistration = vi.fn();

  function Harness({ enabled = false }: { enabled?: boolean }) {
    const [preferences, setPreferences] = useState({ ...DEFAULT_LOCAL_PREFS, browserNotifications: enabled });
    return <BrowserNotificationSettings localPrefs={preferences} onChangeLocalPrefs={setPreferences} />;
  }

  function LifecycleHarness({ settings = true }: { settings?: boolean }) {
    useBrowserNotificationLifecycle();
    const preferences = useLocalPreferences();
    return settings ? <BrowserNotificationSettings localPrefs={preferences}
      onChangeLocalPrefs={(update) => writeLocalPreferences(typeof update === "function" ? update(readLocalPreferences()) : update)} /> : null;
  }

  function setupNotificationEnv() {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("Notification", { permission: "default", requestPermission });
    vi.stubGlobal("MessageChannel", class {
      port1 = { onmessage: null as ((event: MessageEvent) => void) | null, close: vi.fn() };
      port2 = { reply: (data: unknown) => this.port1.onmessage?.({ data } as MessageEvent) };
    });
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: Object.assign(new EventTarget(), { getRegistration, controller: worker }) });
    getRegistration.mockReset().mockResolvedValue({ active: worker });
    postMessage.mockReset().mockImplementation((data, ports) => { queueMicrotask(() => ports[0].reply(data.type === "nanobot:notification-probe" ? "ready" : "submitted")); });
    requestPermission.mockReset().mockImplementation(() => {
      vi.stubGlobal("Notification", { permission: "granted", requestPermission });
      return Promise.resolve("granted");
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true });
  }

  function teardownNotificationEnv() {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
    delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    Reflect.deleteProperty(document, "visibilityState");
    localStorage.clear();
  }

  function resetNotificationEnv() {
    teardownNotificationEnv();
    setupNotificationEnv();
  }

  beforeEach(setupNotificationEnv);
  afterEach(teardownNotificationEnv);

  describe("notification permission and delivery boundary", () => {
    it("validates permission boundaries, synchronous gesture requests, registration failures, and wait timeouts", async () => {
      vi.stubGlobal("isSecureContext", false);
      expect(notificationProblem()).toBe("insecure");
      vi.stubGlobal("isSecureContext", true);
      vi.stubGlobal("Notification", undefined);
      expect(notificationProblem()).toBe("unsupported");
      vi.stubGlobal("Notification", { permission: "denied" });
      expect(notificationProblem()).toBe("denied");
      resetNotificationEnv();

      for (const permission of ["default", "denied"] as const) {
        requestPermission.mockResolvedValue(permission);
        expect(await enableBrowserNotifications(), permission).toBe(permission === "default" ? "dismissed" : "denied");
        resetNotificationEnv();
      }

      const enabling = enableBrowserNotifications();
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(await enabling).toBeNull();
      getRegistration.mockResolvedValue({ installing: worker });
      expect(await enableBrowserNotifications()).toBe("workerUnavailable");
      resetNotificationEnv();

      requestPermission.mockRejectedValue(new Error("permission blocked"));
      expect(await enableBrowserNotifications()).toBe("permissionFailed");
      requestPermission.mockResolvedValue("granted");
      getRegistration.mockRejectedValue(new Error("storage blocked"));
      expect(await enableBrowserNotifications()).toBe("workerUnavailable");
      resetNotificationEnv();

      vi.useFakeTimers();
      vi.stubGlobal("Notification", { permission: "granted" });
      getRegistration.mockImplementationOnce(() => new Promise(() => {}));
      const boundedEnable = enableBrowserNotifications();
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await boundedEnable).toBe("workerUnavailable");
      postMessage.mockImplementation(() => {});
      const showing = showBrowserNotification("Task completed", { key: "one", url: notificationChatUrl("one", false) });
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await showing).toBe("workerUnavailable");
      resetNotificationEnv();

      vi.useFakeTimers();
      vi.stubGlobal("Notification", { permission: "granted" });
      postMessage.mockImplementation(() => {});
      const legacyEnable = enableBrowserNotifications();
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await legacyEnable).toBe("workerUnavailable");
      expect(requestPermission).not.toHaveBeenCalled();
    });

    it("delivers via worker without Notification constructor, skips when visible/disabled, gates reply previews, and builds credential-free URLs", async () => {
      const constructor = vi.fn(() => { throw new TypeError("Mobile constructor unavailable"); });
      vi.stubGlobal("Notification", Object.assign(constructor, { permission: "granted" }));
      const options = { key: "one", url: notificationChatUrl("one", false) };
      expect(await showBrowserNotification("Task completed", options)).toBe("submitted");
      expect(constructor).not.toHaveBeenCalled();
      postMessage.mockImplementation(() => { throw new Error("worker stopped"); });
      expect(await showBrowserNotification("Task completed", options)).toBe("workerUnavailable");
      resetNotificationEnv();

      vi.stubGlobal("Notification", { permission: "granted" });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      expect(await showBrowserNotification("Task completed", options)).toBe("skipped");
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      let finish!: (registration: unknown) => void;
      getRegistration.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const pending = showBrowserNotification("Task completed", options);
      writeLocalPreferences(DEFAULT_LOCAL_PREFS);
      finish({ active: worker });
      expect(await pending).toBe("skipped");
      expect(await showBrowserNotification("Task completed", options)).toBe("skipped");
      expect(postMessage).not.toHaveBeenCalled();
      resetNotificationEnv();

      vi.stubGlobal("Notification", { permission: "granted" });
      writeLocalPreferences({ ...readLocalPreferences(), notificationReplyPreview: true });
      const previewPending = showBrowserNotification("Task completed", {
        key: "one",
        url: notificationChatUrl("one", false),
        readPreview: () => ({ title: "secret prompt", body: "secret" }),
      });
      writeLocalPreferences({ ...readLocalPreferences(), notificationReplyPreview: false });
      expect(await previewPending).toBe("submitted");
      expect(postMessage.mock.calls[0][0].body).toBe("Task completed");
      expect(postMessage.mock.calls[0][0].title).toBeUndefined();
      expect(JSON.stringify(postMessage.mock.calls[0][0])).not.toContain("secret");

      window.history.replaceState(null, "", "/?token=secret#/chat/old");
      expect(notificationChatUrl("a/b", false)).toBe(`${window.location.origin}/#/chat/websocket%3Aa%2Fb`);
      expect(notificationChatUrl("temp", true)).toBe(`${window.location.origin}/#/temporary/temp`);
      window.history.replaceState(null, "", "/");
    });
  });

  describe("notification settings", () => {
    it("keeps sound independent, explains unavailable support, and supports permission retry, test, disable, and opt-in reply preview", async () => {
      vi.stubGlobal("Notification", undefined);
      function Page() {
        const [preferences, setPreferences] = useState(DEFAULT_LOCAL_PREFS);
        return <NotificationSettings localPrefs={preferences} onChangeLocalPrefs={setPreferences} />;
      }
      render(<Page />);
      expect(screen.getByRole("switch", { name: "Browser notifications" })).toBeDisabled();
      const sound = screen.getByRole("switch", { name: "Completion sound" });
      expect(sound).toHaveAttribute("aria-checked", "false");
      fireEvent.click(sound);
      expect(sound).toHaveAttribute("aria-checked", "true");
      expect(screen.getByRole("switch", { name: "Browser notifications" })).toHaveAttribute("aria-checked", "false");
      resetNotificationEnv();

      vi.stubGlobal("Notification", undefined);
      render(<Harness />);
      expect(screen.getByRole("switch", { name: "Browser notifications" })).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent("This browser doesn’t support notifications");
      resetNotificationEnv();

      requestPermission.mockResolvedValueOnce("default").mockImplementationOnce(() => {
        vi.stubGlobal("Notification", { permission: "granted", requestPermission });
        return Promise.resolve("granted");
      });
      render(<Harness />);
      const toggle = screen.getByRole("switch", { name: "Browser notifications" });
      fireEvent.click(toggle);
      await screen.findByText("Permission was not granted. Turn on notifications and choose Allow.");
      expect(toggle).toHaveAttribute("aria-checked", "false");
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
      await waitFor(() => expect(screen.getByRole("button", { name: "Test notification" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Test notification" }));
      await screen.findByText(/Sent to the browser/);
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(screen.queryByRole("button", { name: "Test notification" })).not.toBeInTheDocument();
      resetNotificationEnv();

      vi.stubGlobal("Notification", { permission: "granted", requestPermission });
      render(<Harness />);
      expect(screen.queryByRole("switch", { name: "Show reply preview" })).not.toBeInTheDocument();
      const notificationsToggle = screen.getByRole("switch", { name: "Browser notifications" });
      fireEvent.click(notificationsToggle);
      const previewToggle = await screen.findByRole("switch", { name: "Show reply preview" });
      expect(previewToggle).toHaveAttribute("aria-checked", "false");
      fireEvent.click(previewToggle);
      expect(previewToggle).toHaveAttribute("aria-checked", "true");
      fireEvent.click(previewToggle);
      expect(previewToggle).toHaveAttribute("aria-checked", "false");
      fireEvent.click(notificationsToggle);
      expect(screen.queryByRole("switch", { name: "Show reply preview" })).not.toBeInTheDocument();
    });

    it("reconciles external revocation, supports unavailable worker retry, and ignores late permission results after unmount", async () => {
      vi.stubGlobal("Notification", { permission: "granted" });
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true, notificationSound: true });
      const { rerender } = render(<LifecycleHarness settings={false} />);
      vi.stubGlobal("Notification", { permission: "denied" });
      fireEvent.focus(window);
      expect(readLocalPreferences()).toMatchObject({ browserNotifications: false, notificationSound: true });
      rerender(<LifecycleHarness />);
      expect(screen.getByRole("status")).toHaveTextContent("Notification permission was revoked");
      expect(screen.queryByRole("button", { name: "Test notification" })).not.toBeInTheDocument();
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      vi.stubGlobal("Notification", { permission: "granted", requestPermission });
      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(screen.getByRole("switch")).toBeEnabled();
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      fireEvent.click(screen.getByRole("switch"));
      await waitFor(() => expect(screen.getByRole("switch", { name: "Browser notifications" })).toHaveAttribute("aria-checked", "true"));
      resetNotificationEnv();

      vi.stubGlobal("Notification", { permission: "granted" });
      getRegistration.mockResolvedValue(null);
      render(<Harness enabled />);
      await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("notification service is not ready"));
      fireEvent.click(screen.getByRole("switch", { name: "Browser notifications" }));
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      getRegistration.mockResolvedValue({ active: worker });
      const retry = screen.getByRole("button", { name: "Check again" });
      await waitFor(() => expect(retry).toBeEnabled());
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument());
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      resetNotificationEnv();

      let resolve!: (permission: string) => void;
      requestPermission.mockImplementation(() => new Promise((done) => { resolve = done; }));
      const save = vi.fn();
      const { unmount } = render(<BrowserNotificationSettings localPrefs={DEFAULT_LOCAL_PREFS} onChangeLocalPrefs={save} />);
      fireEvent.click(screen.getByRole("switch"));
      unmount();
      await act(async () => { resolve("granted"); });
      expect(save).not.toHaveBeenCalled();
    });
  });

  it("subscribes to task notices with localized text, opt-in reply previews, and cancellation/interruption/recovery keying", async () => {
    vi.stubGlobal("Notification", { permission: "granted" });
    await i18n.changeLanguage("zh-CN");
    let handler!: (notice: TaskNotice) => void;
    const unsubscribe = vi.fn();
    const client = { readTurnReply: vi.fn(), readTurnPrompt: vi.fn(), onTaskNotice: (value: typeof handler) => { handler = value; return unsubscribe; } };
    const { unmount } = render(<BrowserNotifications client={client} />);
    writeLocalPreferences({ ...readLocalPreferences(), notificationReplyPreview: true });
    const failedEvent = { event: "turn_end", chat_id: "other", turn_id: "turn", outcome: "failed", failure_message: "PRIVATE TOKEN" } as const;
    handler({ event: failedEvent, temporary: false });
    await waitFor(() => expect(postMessage).toHaveBeenCalled());
    expect(postMessage.mock.calls[0][0]).toMatchObject({ body: "任务失败，点击查看详情。", url: notificationChatUrl("other", false) });
    expect(JSON.stringify(postMessage.mock.calls[0][0])).not.toContain("PRIVATE TOKEN");
    expect(client.readTurnReply).not.toHaveBeenCalled();
    expect(client.readTurnPrompt).not.toHaveBeenCalled();
    expect(taskNoticeKey({ event: failedEvent, temporary: false })).toBe('["other","turn","end"]');
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
    resetNotificationEnv();

    vi.stubGlobal("Notification", { permission: "granted" });
    await i18n.changeLanguage("en");
    const readTurnReply = vi.fn((chat: string, turn: string) => chat === "one" && turn === "second" ? "Two tests passed." : undefined);
    const readTurnPrompt = vi.fn((chat: string, turn: string) => chat === "one" && turn === "second" ? "Run the suite" : undefined);
    render(<BrowserNotifications client={{ readTurnReply, readTurnPrompt, onTaskNotice: (value) => { handler = value; return () => {}; } }} />);
    const completeEvent = { event: "turn_end", chat_id: "one", turn_id: "first" } as const;
    handler({ event: completeEvent, temporary: false });
    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(readTurnReply).not.toHaveBeenCalled();
    expect(readTurnPrompt).not.toHaveBeenCalled();
    writeLocalPreferences({ ...readLocalPreferences(), notificationReplyPreview: true });
    handler({ event: { ...completeEvent, turn_id: "second" }, temporary: false });
    handler({ event: { event: "turn_end", chat_id: "temp", turn_id: "empty" }, temporary: true });
    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(3));
    expect(postMessage.mock.calls[1][0]).toMatchObject({ title: "Run the suite", body: "Two tests passed.", url: notificationChatUrl("one", false) });
    expect(postMessage.mock.calls[2][0]).toMatchObject({ body: "Task completed. Click to view the result.", url: notificationChatUrl("temp", true) });
    expect(postMessage.mock.calls[2][0].title).toBeUndefined();
    resetNotificationEnv();

    vi.stubGlobal("Notification", { permission: "granted" });
    const outcomeClient = { readTurnReply: vi.fn(), readTurnPrompt: vi.fn(), onTaskNotice: (value: typeof handler) => { handler = value; return () => {}; } };
    render(<BrowserNotifications client={outcomeClient} />);
    const cancelledEvent = { event: "turn_end", chat_id: "one", turn_id: "turn", outcome: "cancelled" } as const;
    handler({ event: cancelledEvent, temporary: false });
    expect(taskNoticeKey({ event: cancelledEvent, temporary: false })).toBeNull();
    expect(postMessage).not.toHaveBeenCalled();
    handler({ event: { ...cancelledEvent, outcome: "interrupted" }, temporary: false });
    await waitFor(() => expect(postMessage).toHaveBeenCalled());
    expect(postMessage.mock.calls[0][0]).toMatchObject({ body: "Task needs attention. Click to continue." });

    const recoveryEvent = { event: "recovery_state", chat_id: "one", recovery_id: "attempt", status: "awaiting_user" } as const;
    expect(taskNoticeKey({ event: recoveryEvent, temporary: false })).toBe('["one","attempt","awaiting_user"]');
    expect(taskNoticeKey({ event: { ...recoveryEvent, status: "recovered" }, temporary: false })).toBeNull();
  });

  it("keeps validated notification navigation alive through sign-out and reveals the owning host", () => {
    const client = { readTurnReply: vi.fn(), readTurnPrompt: vi.fn(), onTaskNotice: () => () => {} };
    function AuthBoundary({ authenticated }: { authenticated: boolean }) {
      useBrowserNotificationLifecycle();
      return authenticated ? <BrowserNotifications client={client} /> : null;
    }
    const { rerender } = render(<AuthBoundary authenticated />);
    const reveal = vi.fn();
    window.addEventListener(NOTIFICATION_OPEN_EVENT, reveal);
    const url = notificationChatUrl("clicked", false);
    const send = (source: unknown, target: string) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
      source: source as Window, data: { type: "nanobot:notification-click", url: target },
    }));
    send(window, url);
    send(worker, "https://wrong-host.example/#/chat/other");
    expect(reveal).not.toHaveBeenCalled();
    send(worker, url);
    expect(window.location.hash).toBe("#/chat/websocket%3Aclicked");
    expect(reveal).toHaveBeenCalledOnce();
    window.location.hash = "#/settings?section=notifications";
    rerender(<AuthBoundary authenticated={false} />);
    send(worker, url);
    expect(window.location.hash).toBe("#/chat/websocket%3Aclicked");
    rerender(<AuthBoundary authenticated />);
    expect(window.location.hash).toBe("#/chat/websocket%3Aclicked");
    window.removeEventListener(NOTIFICATION_OPEN_EVENT, reveal);
    window.history.replaceState(null, "", "/");
  });
});

describe("notifications", () => {
  describe("shared notification contract", () => {
    it("validates Python wire fixtures, rejects malformed payloads, and ignores other event families", () => {
      const retry = { event: "retry_status", chat_id: "chat", state: "waiting",
        attempt: 1, max_attempts: 4, error_kind: "connection", retry_after_s: 2 };
      for (const invalid of [
        { attempt: 0 }, { attempt: 1.5 }, { max_attempts: 0 }, { max_attempts: NaN },
        { retry_after_s: -1 }, { retry_after_s: Infinity }, { state: "unknown" },
      ]) expect(decodeNotification({ ...retry, ...invalid }), JSON.stringify(invalid)).toBeNull();

      for (const [index, event] of fixtures.entries()) {
        expect(decodeNotification(event), `fixture ${index}`).toEqual(event);
        expect(decodeNotification({ ...event, turn_id: "turn" }), `fixture ${index} turn_id`).toMatchObject(event);
        expect(decodeNotification({ ...event, chat_id: 42 }), `fixture ${index} chat_id`).toBeNull();
        expect(decodeNotification({ ...event, turn_id: 42 }), `fixture ${index} bad turn_id`).toBeNull();
      }

      expect(decodeNotification({ event: "delta", text: "hello" })).toBeUndefined();
      expect(decodeNotification({ ...fixtures[0], phase: "unknown" })).toBeNull();
      expect(decodeNotification({ ...fixtures[0], compaction_id: "" })).toBeNull();
      for (const reason of [null, 42, "unknown"]) {
        expect(decodeNotification({ ...fixtures[0], reason }), String(reason)).toBeNull();
      }
    });

    it("allows one terminal transition, including terminal-first hydration", () => {
      for (const phase of ["started", "succeeded", "failed", "cancelled"] as const) {
        expect(acceptsCompactionPhase(undefined, phase)).toBe(true);
        expect(acceptsCompactionPhase("started", phase)).toBe(phase !== "started");
        for (const terminal of ["succeeded", "failed", "cancelled"] as const) {
          expect(acceptsCompactionPhase(terminal, phase)).toBe(false);
        }
      }
    });
  });
});

describe("notification-excerpt", () => {
  describe("notificationExcerpt", () => {
    it("joins two visible lines without exposing reasoning or link targets", () => {
      const reply = "<think>private</think>\n## **Done**\n\n![plot](plot.png)\n[Report](https://host/?token=secret) is `ready`.\nDetails follow.";
      expect(notificationExcerpt(reply)).toBe("Done Report is ready.…");
      expect(notificationExcerpt("Ready ![plot](plot.png) [File #2: local.txt] now.")).toBe("Ready now.");
      expect(notificationExcerpt("Updated `items[0]` when x < 3.")).toBe("Updated items[0] when x < 3.");
    });

    it("previews technical replies with code generics, comparisons, and underscored identifiers", () => {
      expect(notificationExcerpt("<think>check a < b</think>\nFixed `Promise<string>` and `<Button />`."))
        .toBe("Fixed Promise<string> and <Button />.");
      expect(notificationExcerpt("Checked `matrix[i][j]` and `handlers[0](event)` when x<y && a>b."))
        .toBe("Checked matrix[i][j] and handlers[0](event) when x<y && a>b.");
      expect(notificationExcerpt("Set _private_var and `__init__` for 2 * 3 * 4 with _italic_ and ***both***."))
        .toBe("Set _private_var and __init__ for 2 * 3 * 4 with italic and both.");
      expect(notificationExcerpt("All tests passed.\n\n```tsx\nconst m = new Map<string, number>();\nreturn <App />;\n```"))
        .toBe("All tests passed. const m = new Map<string, number>();…");
    });

    it("counts Unicode code points including the ellipsis", () => {
      const exact = "🚀".repeat(120);
      expect(notificationExcerpt(exact)).toBe(exact);
      expect(notificationExcerpt(exact + "!")).toBe("🚀".repeat(119) + "…");
    });

    it("formats single-line prompt titles without quoted context", () => {
      expect(notificationTitleExcerpt("南京今天天气怎么样")).toBe("南京今天天气怎么样");
      expect(notificationTitleExcerpt("南京今天天气怎么样\n顺便看明天")).toBe("南京今天天气怎么样…");
      expect(notificationTitleExcerpt("> [!QUOTE]\n> Previous reply\n\nExplain this part.")).toBe("Explain this part.");
      expect(notificationTitleExcerpt("> [!QUOTE]\n> Previous reply only")).toBeUndefined();
      const exactTitle = "🚀".repeat(60);
      expect(notificationTitleExcerpt(exactTitle)).toBe(exactTitle);
      expect(notificationTitleExcerpt(exactTitle + "!")).toBe("🚀".repeat(59) + "…");
    });

    it.each([undefined, " \n ", "![report](/api/media/report.pdf)", "[Image #1: local.png]"])(
      "offers no preview when there is no visible text (%s)", raw => {
        expect(notificationExcerpt(raw)).toBeUndefined();
      },
    );

    it("prefers a generic notification to leaking private or incomplete markup", () => {
      for (const raw of [
        "answer <thi",
        "<think>private",
        "<think>outer <think>inner</think> secret</think>Public",
        "<!-- hidden -->Done",
        "See <https://host/?token=secret> now",
        "See <a href=\"https://host/?token=secret\">Report</a>",
        "See <a href=\"https://host/?token=secret",
        "<details><summary>Info</summary>secret</details>",
        "[Report](https://secret",
        "![](data:image/png;base64," + "x".repeat(8_000) + ")",
      ]) {
        expect(notificationExcerpt(raw)).toBeUndefined();
      }
    });
  });
});
