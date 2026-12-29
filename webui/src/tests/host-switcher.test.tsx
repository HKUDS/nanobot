import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionBadge } from "@/components/ConnectionBadge";
import { HostNavigationContext, HostSwitcher, type HostPicker } from "@/components/remote/HostSwitcher";
import { RemoteHostMenu } from "@/components/remote/HostSwitcherView";
import { preloadHostSwitcherViews } from "@/components/remote/LazyHostSwitcher";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { SettingsSidebar } from "@/components/settings/SettingsSidebar";
import { ToastProvider } from "@/components/ui/toast";
import { readRecentRemotes, rememberRecentRemote } from "@/lib/remote-instances";
import { workspaceTopBarProps } from "@/tests/fixtures/workspace-top-bar";

vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client: {
  status: "open", onStatus: () => () => {},
} }) }));

function picker(count: number): HostPicker {
  return {
    kind: "shell", name: "Local", hostname: "My-Mac", localName: "My-Mac",
    currentId: null, recentIds: [], pending: null, error: "", offline: false,
    profiles: Array.from({ length: count }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: index === 1 ? "研发服务器" : `Server ${index + 1}`,
      host: `ubuntu@host-${index + 1}.test`, state: "closed",
    })),
    select: vi.fn(), manage: vi.fn(), cancel: vi.fn(), clearError: vi.fn(), restoreFocus: vi.fn(),
  };
}

async function openMenu(value: HostPicker) {
  const view = render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
  await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Switch host" }));
  await screen.findByRole("menu");
  return view;
}

beforeEach(() => window.localStorage.clear());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("host switcher", () => {
  it("reports host identity, pending switches, switch errors, offline status, and embedded sidebar status", async () => {
    {
      const value = { ...picker(1), name: "team-host", hostname: "team-host" };
      render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
      expect(screen.getByRole("status").textContent).toBe("team-host, Connected");
      const trigger = screen.getByRole("button", { name: "Switch host" });
      expect(trigger).not.toHaveAttribute("title");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).hover(trigger);
      const tooltip = await screen.findByRole("tooltip");
      expect(within(tooltip).getByText("team-host")).toBeVisible();
      expect(within(tooltip).getByText("Connected")).toBeVisible();
      cleanup();
    }

    {
      const value = picker(1);
      value.currentId = value.profiles[0].id;
      value.name = value.profiles[0].name;
      value.profiles[0].state = "connecting";
      value.pending = value.profiles[0];
      render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
      expect(screen.getByRole("status")).not.toHaveTextContent("Connected");
      expect(screen.getByRole("status")).toHaveTextContent("Connecting");
      cleanup();
    }

    {
      const value = picker(2);
      value.pending = value.profiles[0];
      render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
      const trigger = screen.getByRole("button", { name: "Switch host" });
      expect(within(trigger).getByText("Local", { exact: true })).toBeVisible();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).hover(trigger);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Connecting to Server 1");
      expect(within(trigger).getByRole("status")).toHaveTextContent("Local, My-Mac, Connected. Connecting to Server 1");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(trigger);
      expect(screen.getByRole("menuitem", { name: "Local nanobot My-Mac" })).toHaveAttribute("aria-current", "true");
      expect(screen.getByRole("menuitem", { name: "Server 1 ubuntu@host-1.test" })).not.toHaveAttribute("aria-current");
      cleanup();
    }

    {
      const value = { ...picker(2), error: "Destination SSH is unreachable" };
      render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
      const trigger = screen.getByRole("button", { name: "Switch host" });
      expect(within(trigger).getByRole("status")).toHaveTextContent("Local, My-Mac, Connected");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).hover(trigger);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(value.error);
      expect(trigger).not.toHaveTextContent("Offline");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(trigger);
      expect(screen.getByRole("alert")).toHaveTextContent(value.error);
      cleanup();
    }

    {
      const value = { ...picker(2), offline: true, name: "Team server", hostname: "team-host" };
      render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
      expect(screen.getByRole("status")).toHaveTextContent("Team server, team-host, Server connection lost");
      cleanup();
    }

    {
      const value = { kind: "embedded" as const, name: "Team server", hostname: "team-host", pendingName: "Another server", open: vi.fn(), manage: vi.fn() };
      const view = render(<HostNavigationContext.Provider value={value}><HostSwitcher /></HostNavigationContext.Provider>);
      const trigger = screen.getByRole("button", { name: "Switch host" });
      expect(within(trigger).getByText("Team server", { exact: true })).toBeVisible();
      expect(within(trigger).getByRole("status")).toHaveTextContent("Team server, team-host, Connected. Connecting to Another server");
      view.rerender(<HostNavigationContext.Provider value={{ ...value, pendingName: undefined, error: "Destination SSH is unreachable" }}><HostSwitcher /></HostNavigationContext.Provider>);
      expect(within(trigger).getByRole("status")).toHaveTextContent("Team server, team-host, Connected");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).hover(trigger);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Destination SSH is unreachable");
    }
  });

  it("shows search only above threshold, filters hosts by name/locale/local, and keeps search focused on pointer hover", async () => {
    for (const count of [0, 1, 5]) {
      await openMenu(picker(count));
      expect(screen.queryByRole("textbox"), `count=${count}`).not.toBeInTheDocument();
      expect(screen.getAllByRole("menuitem"), `count=${count}`).toHaveLength(count + 2);
      cleanup();
    }

    for (const count of [6, 10, 20]) {
      await openMenu(picker(count));
      const input = screen.getByRole("textbox", { name: "Search hosts" });
      await waitFor(() => expect(input).toHaveFocus());
      const group = screen.getByRole("group", { name: "Switch host" });
      expect(within(group).getAllByRole("menuitem"), `count=${count}`).toHaveLength(count + 1);
      expect(group).toHaveClass("overflow-y-auto", "min-h-0");
      expect(group).not.toContainElement(screen.getByRole("menuitem", { name: "Manage connections" }));
      fireEvent.change(input, { target: { value: "HOST-6.TEST" } });
      await waitFor(() => expect(within(group).getAllByRole("menuitem")).toHaveLength(1));
      expect(within(group).getByText("Server 6")).toBeVisible();
      expect(input).toHaveFocus();
      cleanup();
    }

    {
      await openMenu(picker(20));
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Server 20" } });
      expect(screen.getByRole("menuitem", { name: "Server 20 ubuntu@host-20.test" })).toBeVisible();
      fireEvent.change(input, { target: { value: "研发" } });
      expect(screen.getByRole("menuitem", { name: "研发服务器 ubuntu@host-2.test" })).toBeVisible();
      fireEvent.change(input, { target: { value: "My-Mac" } });
      expect(screen.getByRole("menuitem", { name: "Local nanobot My-Mac" })).toBeVisible();
      await waitFor(() => expect(screen.queryByText("Server 20")).not.toBeInTheDocument());
      cleanup();
    }

    {
      await openMenu(picker(10));
      const input = screen.getByRole("textbox");
      await waitFor(() => expect(input).toHaveFocus());
      const row = screen.getByRole("menuitem", { name: "Server 1 ubuntu@host-1.test" });
      fireEvent.pointerMove(row, { pointerType: "mouse", clientX: 25 });
      fireEvent.pointerOut(row, { pointerType: "mouse" });
      expect(input).toHaveFocus();
      fireEvent.change(input, { target: { value: "Server 10" } });
      expect(screen.getByRole("menuitem", { name: "Server 10 ubuntu@host-10.test" })).toBeVisible();
    }
  });

  it("handles keyboard navigation, IME composition, empty results, clear search, and Escape focus restore", async () => {
    {
      const value = picker(10);
      await openMenu(value);
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "host-10" } });
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{ArrowDown}");
      expect(screen.getByRole("menuitem", { name: "Server 10 ubuntu@host-10.test" })).toHaveFocus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{ArrowUp}");
      expect(input).toHaveFocus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{Enter}");
      expect(value.select).toHaveBeenCalledWith(value.profiles[9].id);
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      cleanup();
    }

    {
      const value = picker(10);
      await openMenu(value);
      const input = screen.getByRole("textbox");
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "研发" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      fireEvent.keyDown(input, { key: "Escape", isComposing: true });
      expect(value.select).not.toHaveBeenCalled();
      expect(screen.getByRole("menu")).toBeVisible();
      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(value.select).toHaveBeenCalledWith(value.profiles[1].id);
      cleanup();
    }

    {
      const value = picker(10);
      await openMenu(value);
      await waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{Enter}");
      expect(value.select).not.toHaveBeenCalled();
      cleanup();
    }

    {
      const value = picker(10);
      await openMenu(value);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "missing" } });
      expect(await screen.findByText("No matching hosts")).toBeVisible();
      expect(screen.getAllByRole("button", { name: "Clear search" })).toHaveLength(1);
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{Enter}");
      expect(value.select).not.toHaveBeenCalled();
      expect(value.manage).not.toHaveBeenCalled();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{ArrowDown}{Enter}");
      expect(screen.getByRole("textbox")).toHaveValue("");
      expect(screen.getByRole("textbox")).toHaveFocus();
      expect(value.manage).not.toHaveBeenCalled();
      cleanup();
    }

    {
      const value = picker(10);
      await openMenu(value);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Server 10" } });
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("{Escape}");
      await waitFor(() => expect(value.restoreFocus).toHaveBeenCalled());
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Switch host" }));
      expect(await screen.findByRole("textbox")).toHaveValue("");
      expect(screen.getAllByRole("menuitem")).toHaveLength(12);
    }
  });

  it("pins recent order, supports RemoteHostMenu, handles shrinking lists, touch focus, and cancel/errors", async () => {
    {
      const value = picker(20);
      value.currentId = value.profiles[19].id;
      value.recentIds = [value.profiles[8].id, value.currentId, "deleted-id"];
      const rendered = await openMenu(value);
      const names = () => within(screen.getByRole("group")).getAllByRole("menuitem").map((item) => item.getAttribute("aria-label") || item.textContent);
      expect(names().slice(0, 4)).toEqual(["Local nanobotMy-Mac", "Server 20 ubuntu@host-20.test", "Server 9 ubuntu@host-9.test", "Server 1 ubuntu@host-1.test"]);
      const before = names();
      rendered.rerender(<HostNavigationContext.Provider value={{ ...value, recentIds: [value.profiles[5].id] }}><HostSwitcher /></HostNavigationContext.Provider>);
      expect(names()).toEqual(before);
      cleanup();
    }

    {
      const value = picker(20);
      render(<RemoteHostMenu picker={value} anchor={{ left: 48, top: 540, width: 160, height: 32 }} onClose={vi.fn()} />);
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "host-20" } });
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("menuitem", { name: "Server 20 ubuntu@host-20.test" }));
      expect(value.select).toHaveBeenCalledWith(value.profiles[19].id);
      cleanup();
    }

    {
      const value = picker(10);
      const rendered = await openMenu(value);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "host-10" } });
      rendered.rerender(<HostNavigationContext.Provider value={{ ...value, profiles: value.profiles.slice(0, 5) }}><HostSwitcher /></HostNavigationContext.Provider>);
      const input = screen.getByRole("textbox");
      expect(input).toHaveValue("host-10");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).clear(input);
      expect(within(screen.getByRole("group")).getAllByRole("menuitem")).toHaveLength(6);
      cleanup();
    }

    {
      const original = window.matchMedia.bind(window);
      const spy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ ...original(query), matches: query === "(pointer: coarse)" }));
      try {
        await openMenu(picker(20));
        expect(screen.getByRole("menu")).toHaveFocus();
        expect(screen.getByRole("textbox")).not.toHaveFocus();
        await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("menuitem", { name: "Server 20 ubuntu@host-20.test" }));
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      } finally {
        spy.mockRestore();
      }
      cleanup();
    }

    {
      const value = picker(20);
      value.pending = value.profiles[3]; value.error = "Try again";
      await openMenu(value);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "missing" } });
      expect(screen.getByRole("alert")).toHaveTextContent("Try again");
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Close" }));
      expect(value.clearError).toHaveBeenCalledOnce();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("menuitem", { name: "Cancel switch" }));
      expect(value.cancel).toHaveBeenCalledOnce();
    }
  });

  it("reports background switch errors via Toast with Retry and Manage connections when ToastProvider is present", async () => {
    const value = picker(2);
    value.error = "Can't reach SSH on this server.";
    value.errorId = value.profiles[0].id;
    render(
      <ToastProvider>
        <HostNavigationContext.Provider value={value}>
          <HostSwitcher />
        </HostNavigationContext.Provider>
      </ToastProvider>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Can't reach SSH on this server.");
    expect(alert).toHaveTextContent("Server 1");
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Retry" }));
    expect(value.select).toHaveBeenCalledWith(value.profiles[0].id);
  });

  it("keeps the fallback ConnectionBadge dot status colors independent of caller text and hover classes", () => {
    const callerClassName = "text-muted-foreground hover:text-foreground";
    {
      render(
        <HostNavigationContext.Provider value={null}>
          <HostSwitcher className={callerClassName} />
        </HostNavigationContext.Provider>,
      );
      const badge = screen.getByRole("status");
      const dot = badge.querySelector("[aria-hidden]");
      expect(dot).not.toBeNull();
      expect(dot?.className).toContain("text-emerald-700");
      expect(dot?.className).toContain("dark:text-emerald-400");
      expect(dot?.className).not.toMatch(/\btext-muted-foreground\b/);
      expect(dot?.className).not.toMatch(/\bhover:text-foreground\b/);
      cleanup();
    }

    for (const [status, expectedClasses] of [
      ["open", ["text-emerald-700", "dark:text-emerald-400"]],
      ["connecting", ["text-amber-700", "dark:text-amber-300"]],
      ["reconnecting", ["text-amber-700", "dark:text-amber-300"]],
      ["error", ["text-destructive"]],
    ] as const) {
      render(<ConnectionBadge status={status} className={callerClassName} />);
      const dot = screen.getByRole("status").querySelector("[aria-hidden]");
      expect(dot, `status=${status}`).not.toBeNull();
      for (const expectedClass of expectedClasses) {
        expect(dot?.className, `status=${status}`).toContain(expectedClass);
      }
      expect(dot?.className, `status=${status}`).not.toMatch(/\btext-muted-foreground\b/);
      expect(dot?.className, `status=${status}`).not.toMatch(/\bhover:text-foreground\b/);
      cleanup();
    }
  });

  it("keeps remote host identity uncollapsed, full-opacity, and visible across chat, mobile, and settings", async () => {
    await preloadHostSwitcherViews();
    const localPicker = picker(1);
    const { rerender } = render(
      <HostNavigationContext.Provider value={localPicker}>
        <WorkspaceTopBar {...workspaceTopBarProps()} view="chat" mobile={false} />
      </HostNavigationContext.Provider>,
    );
    const localTrigger = await screen.findByRole("button", { name: "Switch host" });
    expect(localTrigger).toHaveAttribute("data-host-scope", "local");
    expect(localTrigger).toHaveClass("hidden", "md:inline-flex");
    expect(localTrigger.querySelector("[data-sidebar-host-label]")).toBeNull();

    const embeddedRemote = {
      kind: "embedded" as const,
      name: "prod-server-01",
      hostname: "prod-01.example.test",
      open: vi.fn(),
      manage: vi.fn(),
    };
    for (const [view, mobile] of [["chat", false], ["chat", true], ["settings", false], ["settings", true]] as const) {
      rerender(
        <HostNavigationContext.Provider value={embeddedRemote}>
          <WorkspaceTopBar {...workspaceTopBarProps()} view={view} mobile={mobile} />
        </HostNavigationContext.Provider>,
      );
      const trigger = await screen.findByRole("button", { name: "Switch host" });
      expect(trigger, `${view}:${mobile}`).toHaveAttribute("data-host-scope", "remote");
      expect(trigger, `${view}:${mobile}`).toHaveAttribute("data-host-state", "connected");
      expect(trigger, `${view}:${mobile}`).toHaveClass("remote-host-identity-pill", "inline-flex");
      expect(trigger.className, `${view}:${mobile}`).not.toMatch(/\bhidden\b/);
      expect(trigger.closest('[class*="opacity-75"]'), `${view}:${mobile}`).toBeNull();
      expect(within(trigger).getByText("prod-server-01", { exact: true }), `${view}:${mobile}`).toBeVisible();
    }

    const offlineRemote: HostPicker = {
      ...picker(1),
      currentId: picker(1).profiles[0].id,
      name: "prod-server-01",
      hostname: "prod-01.example.test",
      offline: true,
    };
    rerender(
      <HostNavigationContext.Provider value={offlineRemote}>
        <WorkspaceTopBar {...workspaceTopBarProps()} view="settings" mobile />
      </HostNavigationContext.Provider>,
    );
    const offlineTrigger = await screen.findByRole("button", { name: "Switch host" });
    expect(offlineTrigger).toHaveAttribute("data-host-scope", "remote");
    expect(offlineTrigger).toHaveAttribute("data-host-state", "failed");
    expect(offlineTrigger.querySelector("[data-host-connection-indicator]")).toHaveTextContent("Server connection lost");
    cleanup();

    render(
      <HostNavigationContext.Provider value={embeddedRemote}>
        <SettingsSidebar activeSection="models" onSelectSection={vi.fn()} onBackToChat={vi.fn()} hideHostSwitcher={false} />
      </HostNavigationContext.Provider>,
    );
    const settingsTrigger = screen.getByRole("button", { name: "Switch host" });
    expect(settingsTrigger).toHaveAttribute("data-host-scope", "remote");
    expect(settingsTrigger).toHaveClass("remote-host-identity-pill");
    expect(within(settingsTrigger).getByText("prod-server-01", { exact: true })).toBeVisible();
  });
});

describe("recent host preferences", () => {
  it("keeps bounded unique profile IDs, ignores malformed storage, and survives disabled storage", () => {
    window.localStorage.setItem("nanobot.recent-remote-instances", "not json");
    expect(readRecentRemotes()).toEqual([]);
    const ids = picker(25).profiles.map(({ id }) => id);
    window.localStorage.setItem("nanobot.recent-remote-instances", JSON.stringify([null, "http://secret", ids[0], ...ids]));
    expect(readRecentRemotes()).toEqual(ids.slice(0, 20));
    const next = rememberRecentRemote(ids[5], readRecentRemotes());
    expect(next).toHaveLength(20);
    expect(next[0]).toBe(ids[5]);
    expect(readRecentRemotes()).toEqual(next);

    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => { throw new Error("disabled"); });
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("disabled"); });
    expect(readRecentRemotes()).toEqual([]);
    expect(rememberRecentRemote(picker(1).profiles[0].id, [])).toEqual([picker(1).profiles[0].id]);
  });
});
