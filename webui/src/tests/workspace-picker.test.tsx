import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { WorkspaceProjectPicker } from "@/components/thread/WorkspaceControls";
import type { WorkspaceDirectoriesPayload, WorkspacesPayload } from "@/lib/types";
import { workspaceBreadcrumbs, type BrowseWorkspaceDirectories } from "@/lib/workspace";

const scope = { project_path: "/srv/workspace", access_mode: "restricted" as const };
const catalog: WorkspacesPayload = {
  schema_version: 1,
  default_access_mode: "default",
  default_scope: scope,
  recent_projects: [{ name: "alpha", path: "/srv/alpha" }, { name: "beta", path: "/srv/beta" }],
  host: { name: "dev-server", platform: "Linux" },
  controls: { can_change_project: true, can_browse_directories: true },
};
const directory: WorkspaceDirectoriesPayload = {
  path: "/srv/workspace", parent: "/srv", entries: [{ name: "alpha", path: "/srv/workspace/alpha" }],
  truncated: false, host: "dev-server", platform: "Linux",
};

describe("Workspace project picker", () => {
  it("restores opening focus context, preserves breadcrumb roots, and adapts to narrow screens", async () => {
    const user = userEvent.setup();

    // 1. Focus restoration after pointer and keyboard entry + Escape
    for (const entry of ["pointer", "keyboard"] as const) {
      const onChange = vi.fn();
      render(<><input aria-label="Draft" /><WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={vi.fn().mockResolvedValue(directory)} onChange={onChange} /></>);
      const trigger = screen.getByRole("button", { name: "Switch directory" });
      if (entry === "pointer") {
        await user.click(screen.getByRole("textbox", { name: "Draft" }));
        await user.click(trigger);
      } else {
        act(() => trigger.focus());
        await user.keyboard("{Enter}");
      }
      await screen.findByRole("option", { name: "/srv/workspace/alpha" });
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      // FocusScope restores focus in a task after its exit cleanup.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      if (entry === "keyboard") expect(trigger, entry).toHaveFocus();
      else expect(screen.getByRole("textbox", { name: "Draft" }), entry).toHaveFocus();
      expect(onChange).not.toHaveBeenCalled();
      cleanup();
    }

    // 2. Host breadcrumb roots across POSIX, Windows, and UNC paths
    for (const [path, expected] of [
      ["/srv/中文 项目/src", ["/", "/srv", "/srv/中文 项目", "/srv/中文 项目/src"]],
      ["C:\\Projects\\alpha", ["C:\\", "C:\\Projects", "C:\\Projects\\alpha"]],
      ["\\\\server\\share\\alpha", ["\\\\server\\share\\", "\\\\server\\share\\alpha"]],
    ] as const) {
      expect(workspaceBreadcrumbs(path).map((crumb) => crumb.path), path).toEqual(expected);
    }

    // 3. One directory at a time on narrow screens while keeping saved locations reachable
    {
      const media = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
        matches: query === "(max-width: 639px)", media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      }));
      try {
        const browse = vi.fn((raw: string) => Promise.resolve(raw.replace(/\/$/, "") === scope.project_path ? directory : { ...directory, path: raw.replace(/\/$/, ""), entries: [] }));
        render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onLoadProjects={vi.fn().mockResolvedValue(catalog)} onBrowseDirectories={browse} onChange={vi.fn()} />);
        await user.click(screen.getByRole("button", { name: "Switch directory" }));
        await user.click(await screen.findByRole("option", { name: "/srv/workspace/alpha" }));
        expect(screen.getAllByRole("listbox")).toHaveLength(1);
        await screen.findByText("No subfolders");
        await user.click(screen.getByRole("button", { name: "Locations" }));
        await user.click(await screen.findByRole("button", { name: "/srv/beta" }));
        await screen.findByRole("listbox", { name: "/srv/beta" });
        expect(screen.getAllByRole("listbox")).toHaveLength(1);
        expect(screen.getByRole("button", { name: "Locations" })).toHaveAttribute("aria-expanded", "false");
        expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
      } finally {
        media.mockRestore();
      }
    }
  });

  it("handles Windows drives, Darwin/Linux roots, host disconnect status, and same-named shortcuts", async () => {
    const user = userEvent.setup();

    // 1. Distinguishes identically named shortcuts on two drives of a remote Windows host
    {
      const windowsScope = { ...scope, project_path: "C:\\work" };
      const other = { name: "work", path: "D:\\work" };
      const host = { name: "render-node", platform: "Windows" };
      const onChange = vi.fn();
      const browse = vi.fn(async (path: string) => ({ path, parent: null, entries: path === "E:\\" ? [{ name: "Design", path: "E:\\Design" }] : [], truncated: false, host: host.name, platform: host.platform }));
      render(<WorkspaceProjectPicker scope={windowsScope} defaultScope={windowsScope} controls={catalog.controls} onChange={onChange}
        onLoadProjects={async () => ({ ...catalog, default_scope: windowsScope, host, recent_projects: [other], locations: { desktop: "D:\\OneDrive\\Desktop", home: "C:\\Users\\me", drives: [
          { path: "C:\\", name: "", fixed: true }, { path: "D:\\", name: "Work", fixed: true }, { path: "E:\\", name: "", fixed: false },
        ] } })}
        onBrowseDirectories={browse} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const sidebar = within(screen.getByRole("navigation", { name: "Locations" }));
      expect(await sidebar.findByText(host.name)).toBeVisible();
      expect(sidebar.getByRole("button", { name: windowsScope.project_path })).toHaveTextContent("C:");
      const shortcut = sidebar.getByRole("button", { name: other.path });
      expect(shortcut).toHaveTextContent("D:");
      await user.click(shortcut);
      await screen.findByRole("listbox", { name: other.path });
      expect(shortcut).toHaveAttribute("aria-current", "location");
      await user.click(sidebar.getByRole("button", { name: "Desktop" }));
      await screen.findByRole("listbox", { name: "D:\\OneDrive\\Desktop" });
      const beforeOverview = browse.mock.calls.length;
      await user.click(sidebar.getByRole("button", { name: "This PC" }));
      const drives = await screen.findByRole("listbox", { name: "This PC" });
      expect(within(drives).getByRole("option", { name: "Local Disk (C:)" })).toBeVisible();
      expect(within(drives).getByRole("option", { name: "Work (D:)" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
      expect(browse).toHaveBeenCalledTimes(beforeOverview);
      await user.click(within(drives).getByRole("option", { name: "Drive (E:)" }));
      await screen.findByRole("listbox", { name: "E:\\" });
      await user.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByRole("listbox", { name: "This PC" });
      await user.click(screen.getByRole("button", { name: "Forward" }));
      await user.click(await screen.findByRole("option", { name: "E:\\Design" }));
      expect(onChange).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "E:\\Design" }));
      cleanup();
    }

    // 2. Browses home and device root without switching the project on Darwin and Linux
    for (const { platform, home, label, desktop } of [
      { platform: "Darwin", home: "/Users/lin", label: "lin", desktop: "/Users/lin/Desktop" },
      { platform: "Linux", home: "/home/lin", label: "Home", desktop: null },
    ]) {
      const onChange = vi.fn();
      const host = { name: "studio", platform };
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onChange={onChange}
        onLoadProjects={async () => ({ ...catalog, host, locations: { home, desktop, drives: [] } })}
        onBrowseDirectories={async (path) => ({ ...directory, path, platform, host: host.name, entries: [] })} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const sidebar = within(screen.getByRole("navigation", { name: "Locations" }));
      await user.click(await sidebar.findByRole("button", { name: label }));
      await screen.findByRole("listbox", { name: home });
      if (desktop) {
        await user.click(sidebar.getByRole("button", { name: "Desktop" }));
        await screen.findByRole("listbox", { name: desktop });
      } else {
        expect(sidebar.queryByRole("button", { name: "Desktop" }), platform).not.toBeInTheDocument();
      }
      await user.click(sidebar.getByRole("button", { name: host.name }));
      await screen.findByRole("listbox", { name: "/" });
      await user.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByRole("listbox", { name: desktop ?? home });
      expect(onChange, platform).not.toHaveBeenCalled();
      cleanup();
    }

    // 3. Drops connected indicator when host disconnects while browsing
    {
      const props = { scope, defaultScope: scope, controls: catalog.controls, onChange: vi.fn(),
        onLoadProjects: async () => catalog, onBrowseDirectories: async () => directory };
      const { rerender } = render(<WorkspaceProjectPicker {...props} hostOnline />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const sidebar = within(screen.getByRole("navigation", { name: "Locations" }));
      expect(await sidebar.findByRole("status")).toHaveTextContent("Connected");
      rerender(<WorkspaceProjectPicker {...props} hostOnline={false} />);
      expect(sidebar.queryByText("Connected")).not.toBeInTheDocument();
      expect(sidebar.getByText("dev-server")).toBeVisible();
      cleanup();
    }

    // 4. Keeps same-named saved folders independently selectable by full paths
    for (const [firstParent, secondParent] of [
      ["/srv/alpha/", "/srv/beta/"],
      ["C:\\Projects\\alpha\\", "C:\\Projects\\beta\\"],
    ]) {
      const firstPath = `${firstParent}src`;
      const secondPath = `${secondParent}src`;
      const onChange = vi.fn();
      const onBrowse = vi.fn((path: string) => Promise.resolve({ ...directory, path: path.replace(/[\\/]$/, ""), entries: [] }));
      const onLoadProjects = vi.fn().mockResolvedValue({ ...catalog, recent_projects: [
        { name: "src", path: firstPath }, { name: "src", path: secondPath },
      ] });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onLoadProjects={onLoadProjects} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const first = await screen.findByRole("button", { name: firstPath });
      const second = screen.getByRole("button", { name: secondPath });
      expect(first, firstPath).toHaveTextContent(/^src$/);
      expect(second, secondPath).toHaveTextContent(/^src$/);
      act(() => first.focus());
      expect(first).toHaveFocus();
      await user.click(second);
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: secondPath }));
      cleanup();
    }
  });

  it("manages navigation history, last-visited folder, sibling column restoration, and ancestor columns", async () => {
    const user = userEvent.setup();

    // 1. Separates navigation history from parent navigation and only applies on confirmation
    {
      const onChange = vi.fn();
      const browse = vi.fn((raw: string) => {
        const path = raw.replace(/\/$/, "") || "/";
        return Promise.resolve({ ...directory, path, parent: path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/", entries: [] });
      });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onLoadProjects={vi.fn().mockResolvedValue(catalog)} onBrowseDirectories={browse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("button", { name: "/srv/beta" }));
      await screen.findByRole("listbox", { name: "/srv/beta" });
      await user.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByRole("listbox", { name: scope.project_path });
      await user.click(screen.getByRole("button", { name: "Forward" }));
      await screen.findByRole("listbox", { name: "/srv/beta" });
      await user.click(within(screen.getByRole("navigation", { name: "Current location" })).getByRole("button", { name: "srv" }));
      await screen.findByRole("listbox", { name: "/srv" });
      await user.click(within(screen.getByRole("navigation", { name: "Current location" })).getByRole("button", { name: "/" }));
      await screen.findByRole("listbox", { name: "/" });
      expect(screen.queryByRole("button", { name: "Parent folder" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      cleanup();
    }

    // 2. Returns directly to the last visited folder after backward and branching navigation
    {
      const onChange = vi.fn();
      const browse = vi.fn((raw: string) => Promise.resolve({ ...directory, path: raw.replace(/\/$/, ""), entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onLoadProjects={vi.fn().mockResolvedValue(catalog)} onBrowseDirectories={browse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const lastVisited = screen.getByRole("button", { name: "Last visited folder" });
      expect(lastVisited).toBeDisabled();
      await user.click(await screen.findByRole("button", { name: "/srv/alpha" }));
      await screen.findByRole("listbox", { name: "/srv/alpha" });
      await user.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByRole("listbox", { name: scope.project_path });
      await user.click(lastVisited);
      await screen.findByRole("listbox", { name: "/srv/alpha" });
      await user.click(screen.getByRole("button", { name: "/srv/beta" }));
      await screen.findByRole("listbox", { name: "/srv/beta" });
      await user.click(lastVisited);
      await screen.findByRole("listbox", { name: "/srv/alpha" });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      expect(screen.getByRole("button", { name: "Last visited folder" })).toBeDisabled();
      cleanup();
    }

    // 3. Restores directory columns, scroll, and selection when returning to a sibling visit
    {
      let rootChanged = false;
      const browse = vi.fn((raw: string) => {
        const path = raw.replace(/\/$/, "");
        const names = path === scope.project_path ? ["memory", "prompts"] : path.endsWith("/memory") ? ["reference"] : [];
        if (rootChanged && path === scope.project_path) names.push("new-folder");
        return Promise.resolve({ ...directory, path, entries: names.map((name) => ({ name, path: `${path}/${name}` })) });
      });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={browse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("option", { name: "/srv/workspace/memory" }));
      await screen.findByRole("option", { name: "/srv/workspace/memory/reference" });
      const parent = screen.getByRole("listbox", { name: scope.project_path });
      parent.scrollTop = 44;
      fireEvent.scroll(parent);
      await user.click(screen.getByRole("option", { name: "/srv/workspace/prompts" }));
      await screen.findByText("No subfolders");
      await user.click(screen.getByRole("button", { name: "Last visited folder" }));
      await screen.findByRole("option", { name: "/srv/workspace/memory/reference" });
      expect(screen.getAllByRole("listbox")).toHaveLength(2);
      expect(screen.getByRole("option", { name: "/srv/workspace/memory" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("listbox", { name: scope.project_path }).scrollTop).toBe(44);
      await user.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByRole("listbox", { name: "/srv/workspace/prompts" });
      expect(screen.getAllByRole("listbox")).toHaveLength(2);
      expect(screen.getByRole("option", { name: "/srv/workspace/prompts" })).toHaveAttribute("aria-selected", "true");
      await user.click(screen.getByRole("button", { name: "Forward" }));
      await screen.findByRole("option", { name: "/srv/workspace/memory/reference" });
      expect(screen.getAllByRole("listbox")).toHaveLength(2);
      await user.click(within(screen.getByRole("navigation", { name: "Current location" })).getByRole("button", { name: "workspace" }));
      await screen.findByRole("listbox", { name: scope.project_path });
      rootChanged = true;
      const systemNow = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => systemNow() + 31_000);
      try {
        await user.click(screen.getByRole("button", { name: "Back" }));
        await screen.findByRole("option", { name: "/srv/workspace/new-folder" });
        expect(screen.getByRole("option", { name: "/srv/workspace/memory" })).toHaveAttribute("aria-selected", "true");
        expect(screen.getAllByRole("listbox")).toHaveLength(2);
      } finally {
        clock.mockRestore();
      }
      cleanup();
    }

    // 4. Keeps ancestor columns and replaces descendants when another folder is opened
    {
      const onChange = vi.fn();
      const onBrowse = vi.fn((rawPath: string, _query: string, showHidden: boolean) => {
        const path = rawPath.replace(/\/$/, "");
        const names = path === scope.project_path ? ["alpha", "beta"] : path.endsWith("/alpha") ? ["child"] : path.endsWith("/beta") ? ["other"] : [];
        if (showHidden) names.push(".hidden");
        return Promise.resolve({ ...directory, path, entries: names.map((name) => ({ name, path: `${path}/${name}` })) });
      });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("option", { name: "/srv/workspace/alpha" }));
      await user.click(await screen.findByRole("option", { name: "/srv/workspace/alpha/child" }));
      expect(screen.getAllByRole("listbox")).toHaveLength(3);
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      expect(screen.getAllByRole("listbox")).toHaveLength(3);
      await user.click(screen.getByRole("listbox", { name: "/srv/workspace/alpha/child" }));
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      expect(screen.getAllByRole("listbox")).toHaveLength(3);
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      await user.clear(screen.getByRole("combobox"));
      await user.type(screen.getByRole("combobox"), "/srv/workspace/beta/");
      await screen.findByRole("option", { name: "/srv/workspace/beta/other" });
      await user.keyboard("{Escape}");
      expect(screen.getAllByRole("listbox")).toHaveLength(3);
      expect(screen.queryByRole("option", { name: "/srv/workspace/beta/other" })).not.toBeInTheDocument();
      expect(screen.getByRole("option", { name: "/srv/workspace/alpha" })).toHaveAttribute("aria-selected", "true");
      expect(onChange).not.toHaveBeenCalled();
      expect(onBrowse.mock.calls.filter((call) => call[0].replace(/\/$/, "") === scope.project_path)).toHaveLength(1);
      await user.click(screen.getByRole("switch", { name: "Show hidden" }));
      await screen.findByRole("option", { name: "/srv/workspace/.hidden" });
      await screen.findByRole("option", { name: "/srv/workspace/alpha/.hidden" });
      await screen.findByRole("option", { name: "/srv/workspace/alpha/child/.hidden" });
      await user.click(screen.getByRole("option", { name: "/srv/workspace/beta" }));
      await screen.findByRole("option", { name: "/srv/workspace/beta/other" });
      expect(screen.getAllByRole("listbox")).toHaveLength(2);
      expect(screen.queryByRole("option", { name: "/srv/workspace/alpha/child" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/workspace/beta" }));
    }
  });

  it("handles directory filtering, caching, horizontal wheel scrolling, virtualization, and hidden toggle", async () => {
    const user = userEvent.setup();

    // 1. Keeps saved locations separate from directory filtering
    {
      const onChange = vi.fn();
      const onBrowse = vi.fn().mockResolvedValue(directory);
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onLoadProjects={vi.fn().mockResolvedValue(catalog)} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const shortcut = await screen.findByRole("button", { name: "/srv/beta" });
      await user.type(screen.getByRole("textbox", { name: "Filter folders" }), "al");
      await waitFor(() => expect(onBrowse).toHaveBeenLastCalledWith("/srv/workspace", "al", false, true));
      expect(shortcut).toBeInTheDocument();
      expect(screen.getAllByRole("listbox")).toHaveLength(1);
      onBrowse.mockResolvedValue({ ...directory, path: "/srv/beta", entries: [] });
      await user.click(shortcut);
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      expect(screen.getAllByRole("listbox")).toHaveLength(1);
      expect(screen.getByRole("textbox", { name: "Filter folders" })).toHaveValue("");
      expect(onChange).not.toHaveBeenCalled();
      await user.type(screen.getByRole("textbox", { name: "Filter folders" }), "oth");
      await waitFor(() => expect(onBrowse).toHaveBeenLastCalledWith("/srv/beta", "oth", false, true));
      expect(shortcut).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/beta", access_mode: "restricted" }));
      cleanup();
    }

    // 2. Shows cached directories without loading again when revisiting or reopening
    {
      const onBrowse = vi.fn((path: string) => Promise.resolve(path.replace(/\/$/, "") === scope.project_path
        ? directory : { ...directory, path: "/srv/workspace/alpha", entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("option", { name: "/srv/workspace/alpha" }));
      await screen.findByText("No subfolders");
      expect(onBrowse).toHaveBeenCalledTimes(2);
      await user.click(screen.getByRole("button", { name: "/srv/workspace" }));
      expect(screen.getByRole("option", { name: "/srv/workspace/alpha" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading folders" })).not.toBeInTheDocument();
      expect(onBrowse).toHaveBeenCalledTimes(2);
      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      expect(screen.getByRole("option", { name: "/srv/workspace/alpha" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading folders" })).not.toBeInTheDocument();
      expect(onBrowse).toHaveBeenCalledTimes(2);
      cleanup();
    }

    // 3. Scrolls deep directory columns horizontally with Shift and preserves ordinary wheel events
    {
      const onBrowse = vi.fn((path: string) => Promise.resolve(path.replace(/\/$/, "") === scope.project_path
        ? directory : { ...directory, path: "/srv/workspace/alpha", entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("option", { name: "/srv/workspace/alpha" }));
      await screen.findByText("No subfolders");
      const viewport = screen.getAllByRole("listbox")[0].closest("[data-workspace-columns]") as HTMLElement;
      Object.defineProperties(viewport, { clientWidth: { value: 300 }, scrollWidth: { value: 600 } });
      viewport.scrollLeft = 0;
      const wheel = (options: WheelEventInit) => fireEvent(viewport, Object.assign(
        new Event("wheel", { bubbles: true, cancelable: true }),
        { deltaX: 0, deltaY: 0, deltaMode: 0, shiftKey: false, ctrlKey: false, metaKey: false, ...options },
      ));
      expect(wheel({ deltaY: 120, shiftKey: true })).toBe(false);
      expect(viewport.scrollLeft).toBe(120);
      expect(wheel({ deltaY: -2, deltaMode: 1, shiftKey: true })).toBe(false);
      expect(viewport.scrollLeft).toBe(88);
      wheel({ deltaY: 120 });
      expect(viewport.scrollLeft).toBe(88);
      wheel({ deltaY: 120, shiftKey: true, ctrlKey: true });
      expect(viewport.scrollLeft).toBe(88);
      cleanup();
    }

    // 4. Keeps a wide directory bounded while scrolling and completing an offscreen keyboard result
    {
      const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(220);
      onTestFinished(() => height.mockRestore());
      try {
        const entries = Array.from({ length: 500 }, (_, index) => ({ name: `folder-${index}`, path: `/srv/workspace/folder-${index}` }));
        const onBrowse = vi.fn((rawPath: string) => {
          const path = rawPath.replace(/\/$/, "");
          return Promise.resolve({ ...directory, path, entries: path === scope.project_path ? entries : [{ name: "child", path: `${path}/child` }] });
        });
        render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
        await user.click(screen.getByRole("button", { name: "Switch directory" }));
        const first = await screen.findByRole("option", { name: entries[0].path });
        expect(first).toHaveAttribute("aria-setsize", "500");
        expect(first).toHaveAttribute("aria-posinset", "1");
        const viewport = screen.getByRole("listbox");
        expect(within(viewport).getAllByRole("option").length).toBeLessThan(20);
        viewport.scrollTop = 250 * 44;
        fireEvent.scroll(viewport);
        expect(await screen.findByRole("option", { name: entries[250].path })).toHaveAttribute("aria-posinset", "251");
        act(() => viewport.focus());
        await user.keyboard("{End}");
        const last = await screen.findByRole("option", { name: entries[499].path });
        expect(viewport).toHaveAttribute("aria-activedescendant", last.id);
        expect(within(viewport).getAllByRole("option").length).toBeLessThan(20);
        await user.keyboard("{Enter}");
        expect(await screen.findByRole("option", { name: `${entries[499].path}/child` })).toBeInTheDocument();
      } finally {
        height.mockRestore();
      }
      cleanup();
    }

    // 5. Browses folders immediately, toggles hidden entries, and selects the resolved directory
    {
      const onChange = vi.fn();
      const onBrowse = vi.fn().mockResolvedValue(directory);
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await screen.findByRole("option", { name: "/srv/workspace/alpha" });
      expect(onBrowse).toHaveBeenLastCalledWith("/srv/workspace", "", false, true);
      await user.click(screen.getByRole("switch", { name: "Show hidden" }));
      await waitFor(() => expect(onBrowse).toHaveBeenLastCalledWith("/srv/workspace", "", true, true));
      onBrowse.mockResolvedValue({ ...directory, path: "/srv/workspace/alpha", entries: [] });
      await user.click(screen.getByRole("option", { name: "/srv/workspace/alpha" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/workspace/alpha" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Switch directory" })).not.toHaveFocus());
    }
  });

  it("handles errors, loading confirmation, path validation, minimal host capabilities, and late close responses", async () => {
    const user = userEvent.setup();

    // 1. Distinguishes empty folder, failed listing, and filter with no matches
    {
      const browse = vi.fn().mockRejectedValueOnce(new Error("Permission denied"))
        .mockResolvedValue({ ...directory, entries: [] });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={browse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Permission denied");
      expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByText("No subfolders");
      expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
      await user.type(screen.getByRole("textbox", { name: "Filter folders" }), "missing");
      await screen.findByText("No matching folders");
      expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
      cleanup();
    }

    // 2. Keeps the chosen folder selectable while its contents are loading
    {
      const project = { name: "alpha", path: "/srv/workspace/alpha" };
      let finish!: (result: WorkspaceDirectoriesPayload) => void;
      const browse = vi.fn((path: string) => path === scope.project_path
        ? Promise.resolve(directory)
        : new Promise<WorkspaceDirectoriesPayload>((resolve) => { finish = resolve; }));
      const resolve = vi.fn().mockResolvedValue(project);
      const onChange = vi.fn();
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={{ ...catalog.controls, can_resolve_project: true }} onBrowseDirectories={browse} onResolveProject={resolve} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("option", { name: project.path }));
      await waitFor(() => expect(screen.getByRole("listbox", { name: project.path })).toHaveAttribute("aria-busy", "true"));
      expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(resolve).toHaveBeenCalledWith(project.path);
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: project.path }));
      await act(async () => { finish({ ...directory, path: project.path, entries: [] }); });
      cleanup();
    }

    // 3. Keeps invalid paths editable and validates the project before closing
    {
      const onChange = vi.fn();
      const onResolve = vi.fn().mockRejectedValueOnce(new Error("project_path must be an existing directory"))
        .mockResolvedValueOnce({ name: "alpha", path: "/srv/alpha" });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={{ ...catalog.controls, can_resolve_project: true }} onResolveProject={onResolve} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.clear(screen.getByRole("combobox"));
      await user.type(screen.getByRole("combobox"), "/srv/missing");
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent("existing directory");
      expect(screen.getByRole("combobox")).toHaveValue("/srv/missing");
      await waitFor(() => expect(screen.getByRole("combobox")).toHaveFocus());
      expect(onChange).not.toHaveBeenCalled();
      await user.clear(screen.getByRole("combobox"));
      await user.type(screen.getByRole("combobox"), "/srv/alpha");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/alpha" })));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      cleanup();
    }

    // 4. Uses manual paths without new requests on a host missing optional capabilities
    {
      const onChange = vi.fn();
      const onBrowse = vi.fn();
      const onResolve = vi.fn();
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={{ can_change_project: true }} onBrowseDirectories={onBrowse} onResolveProject={onResolve} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      expect(screen.queryByRole("option", { name: "Browse folders…" })).not.toBeInTheDocument();
      await user.type(screen.getByRole("combobox"), "relative-path");
      expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent("Enter an absolute folder path");
      expect(onChange).not.toHaveBeenCalled();
      await user.clear(screen.getByRole("combobox"));
      await user.type(screen.getByRole("combobox"), "/srv/alpha");
      await user.keyboard("{Enter}");
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/alpha" }));
      expect(onBrowse).not.toHaveBeenCalled();
      expect(onResolve).not.toHaveBeenCalled();
      cleanup();
    }

    // 5. Does not apply a directory response after closing the dialog
    {
      const onChange = vi.fn();
      let finish!: (value: WorkspaceDirectoriesPayload) => void;
      const onBrowse = vi.fn(() => new Promise<WorkspaceDirectoriesPayload>((resolve) => { finish = resolve; }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await waitFor(() => expect(onBrowse).toHaveBeenCalled());
      await user.keyboard("{Escape}");
      finish(directory);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    }
  });

  it("pins and unpins favorites with rollback and stars directories with the keyboard", async () => {
    const user = userEvent.setup();

    // 1. Pins folders without selecting and keeps favorites ahead of recent projects
    {
      const onChange = vi.fn();
      const favorites = [{ name: "beta", path: "/srv/beta" }];
      let reject!: (error: Error) => void;
      const onFavorite = vi.fn().mockResolvedValueOnce(favorites)
        .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; })).mockResolvedValueOnce([]);
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onLoadProjects={vi.fn().mockResolvedValue({ ...catalog, controls: { ...catalog.controls, can_manage_favorites: true } })} onFavoriteProject={onFavorite} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(await screen.findByRole("button", { name: "Pin beta" }));
      expect(onFavorite).toHaveBeenLastCalledWith("/srv/beta", true);
      await screen.findByRole("button", { name: "Unpin beta" });
      const favoriteSection = screen.getByRole("heading", { name: "Favorites" }).closest("section")!;
      expect(within(favoriteSection).getByRole("button", { name: "/srv/beta" })).toBeInTheDocument();
      const recentSection = screen.getByRole("heading", { name: "Recent projects" }).closest("section")!;
      expect(within(recentSection).queryByRole("button", { name: "/srv/beta" })).not.toBeInTheDocument();
      expect(screen.getByRole("combobox")).toHaveFocus();
      expect(onChange).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Unpin beta" }));
      expect(within(recentSection).getByRole("button", { name: "Pin beta" })).toBeDisabled();
      expect(screen.queryByRole("heading", { name: "Favorites" })).not.toBeInTheDocument();
      await act(async () => reject(new Error("disk full")));
      expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
      expect(screen.getByRole("heading", { name: "Favorites" })).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Unpin beta" }));
      expect(await screen.findByRole("button", { name: "Pin beta" })).toHaveAttribute("aria-pressed", "false");
      expect(onFavorite).toHaveBeenLastCalledWith("/srv/beta", false);
      expect(onChange).not.toHaveBeenCalled();
      cleanup();
    }

    // 2. Stars a directory with the keyboard without navigating or selecting it
    {
      const onChange = vi.fn();
      const onFavorite = vi.fn().mockResolvedValue([{ name: "alpha", path: "/srv/workspace/alpha" }]);
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls}
        onLoadProjects={vi.fn().mockResolvedValue({ ...catalog, controls: { ...catalog.controls, can_manage_favorites: true } })}
        onBrowseDirectories={vi.fn().mockResolvedValue(directory)} onFavoriteProject={onFavorite} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const option = await screen.findByRole("option", { name: "/srv/workspace/alpha" });
      const star = await within(option.parentElement!).findByRole("button", { name: "Pin alpha" });
      act(() => star.focus());
      await user.keyboard("{Enter}");
      expect(onFavorite).toHaveBeenCalledWith("/srv/workspace/alpha", true);
      await waitFor(() => expect(screen.getAllByRole("button", { name: "Unpin alpha" })).toHaveLength(2));
      expect(option).toHaveAttribute("aria-selected", "false");
      expect(screen.getByRole("listbox")).toHaveAccessibleName("/srv/workspace");
      expect(onChange).not.toHaveBeenCalled();
    }
  });

  it("supports address editing, Tab path completion across platforms, suggestions, and exact directories", async () => {
    const user = userEvent.setup();

    // 1. Address editing, arrows, Meta+Shift+G, and explicit confirmation
    {
      const onChange = vi.fn();
      const browse = vi.fn((path: string) => Promise.resolve({ ...directory, path: path.replace(/\/$/, ""), entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={browse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await screen.findByText("No subfolders");
      await user.click(screen.getByRole("button", { name: `Edit path: ${scope.project_path}` }));
      const input = screen.getByRole("combobox") as HTMLInputElement;
      await waitFor(() => expect(input).toHaveFocus());
      expect(input).toHaveValue(`${scope.project_path}/`);
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(`${scope.project_path}/`.length);
      await user.clear(input);
      await user.type(input, "/srv/alpha");
      expect(fireEvent.keyDown(input, { key: "ArrowRight" })).toBe(true);
      expect(fireEvent.keyDown(input, { key: "ArrowLeft" })).toBe(true);
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      await screen.findByRole("listbox", { name: scope.project_path });
      act(() => screen.getByRole("button", { name: `Edit path: ${scope.project_path}` }).focus());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.getByRole("combobox")).toHaveFocus());
      await user.keyboard("{Escape}");
      await user.keyboard("{Meta>}{Shift>}g{/Shift}{/Meta}");
      await user.clear(screen.getByRole("combobox"));
      await user.type(screen.getByRole("combobox"), "/srv/alpha{Enter}");
      await screen.findByRole("listbox", { name: "/srv/alpha" });
      expect(onChange).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/alpha" }));
      cleanup();
    }

    // 2. Confirms the edited address when clicking Confirm
    {
      const onChange = vi.fn();
      const browse = vi.fn((path: string) => Promise.resolve({ ...directory, path: path.replace(/\/$/, ""), entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={browse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await screen.findByText("No subfolders");
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      await user.clear(screen.getByRole("combobox"));
      await user.type(screen.getByRole("combobox"), "/srv/beta/");
      await screen.findByRole("listbox", { name: "/srv/beta" });
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/beta" }));
      cleanup();
    }

    // 3. Completes paths in the same input across POSIX, Windows, and UNC
    for (const [draft, completed, expected] of [
      ["/srv/al", "/srv/alpha", "/srv/alpha/"],
      ["C:\\Projects\\al", "C:\\Projects\\alpha", "C:\\Projects\\alpha\\"],
      ["\\\\server\\share\\al", "\\\\server\\share\\alpha", "\\\\server\\share\\alpha\\"],
    ]) {
      const onChange = vi.fn();
      const onBrowse = vi.fn((path: string) => Promise.resolve({ ...directory, path: completed, partial: path === draft, entries: path === draft ? [{ name: "alpha", path: completed }] : [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const input = screen.getByRole("combobox");
      await user.clear(input);
      await user.type(input, draft);
      await screen.findByRole("option", { name: completed });
      await user.keyboard("{Tab}");
      expect(input, draft).toHaveValue(expected);
      expect(input).toHaveFocus();
      expect(screen.getByRole("combobox")).toBe(input);
      expect(onChange).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(true);
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: completed }));
      cleanup();
    }

    // 4. Completes a partial path from address suggestions without applying it
    {
      const onBrowse = vi.fn((path: string) => Promise.resolve({ ...directory, path: path === "/srv/al" ? "/srv" : path, parent: "/srv", partial: path === "/srv/al", entries: path === "/srv/al" ? [{ name: "alpha", path: "/srv/alpha" }, { name: "alpine", path: "/srv/alpine" }] : [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const input = screen.getByRole("combobox");
      await user.clear(input);
      await user.type(input, "/srv/al");
      await screen.findByRole("option", { name: "/srv/alpine" });
      expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      const popup = screen.getByRole("listbox", { name: "Suggested folders" });
      expect(input).toHaveAttribute("aria-controls", popup.id);
      await user.keyboard("{ArrowDown}{ArrowDown}");
      expect(input).toHaveAttribute("aria-activedescendant", within(popup).getByRole("option", { name: "alpine" }).id);
      await user.keyboard("{Tab}");
      expect(input).toHaveValue("/srv/alpine/");
      expect(screen.getAllByRole("combobox")).toHaveLength(1);
      expect(screen.getAllByRole("listbox")).toHaveLength(1);
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
      expect(input).toHaveFocus();
      cleanup();
    }

    // 5. Completes an exact directory without entering a child (loaded=false and true)
    for (const loaded of [false, true]) {
      const onBrowse = vi.fn((rawPath: string) => {
        const path = rawPath.replace(/\/$/, "");
        return Promise.resolve({ ...directory, path, partial: false, entries: [{ name: "docs", path: `${path}/docs` }] });
      });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await screen.findByRole("option", { name: "/srv/workspace/docs" });
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "/srv/alpha" } });
      if (loaded) await screen.findByRole("option", { name: "/srv/alpha/docs" });
      fireEvent.keyDown(input, { key: "Tab" });
      await waitFor(() => expect(input, `loaded=${loaded}`).toHaveValue("/srv/alpha/"));
      await screen.findByRole("option", { name: "/srv/alpha/docs" });
      expect(within(screen.getByRole("listbox", { name: "Suggested folders" })).getByRole("option", { name: "docs" })).toBeVisible();
      await user.tab();
      expect(input).not.toHaveFocus();
      expect(input).toHaveValue("/srv/alpha/");
      cleanup();
    }
  });

  it("handles Tab/path race conditions, filter preservation on cancel, and hjkl/arrow key guards", async () => {
    const user = userEvent.setup();

    // 1. Ignores a Tab completion after the user changes the path
    {
      let finish!: (value: WorkspaceDirectoriesPayload) => void;
      const onBrowse = vi.fn((path: string) => path === "/srv/al" ? new Promise<WorkspaceDirectoriesPayload>((resolve) => { finish = resolve; }) : Promise.resolve({ ...directory, entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const input = screen.getByRole("combobox");
      await user.clear(input);
      await user.type(input, "/srv/al");
      await user.keyboard("{Tab}");
      await user.type(input, "ternative");
      finish({ ...directory, entries: [{ name: "alpha", path: "/srv/alpha" }] });
      await waitFor(() => expect(input).toHaveValue("/srv/alternative"));
      expect(input).toHaveFocus();
      cleanup();
    }

    // 2. Reuses an in-flight partial-path listing when Tab completes it
    {
      let finish!: (value: WorkspaceDirectoriesPayload) => void;
      const onBrowse = vi.fn<BrowseWorkspaceDirectories>((path: string) => path === "/srv/al"
        ? new Promise<WorkspaceDirectoriesPayload>((resolve) => { finish = resolve; })
        : Promise.resolve({ ...directory, path, entries: [] }));
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={vi.fn()} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const input = screen.getByRole("combobox");
      await user.clear(input);
      await user.type(input, "/srv/al");
      await user.keyboard("{Tab}");
      await waitFor(() => expect(onBrowse).toHaveBeenCalledWith("/srv/al", "", false, true));
      await new Promise((resolve) => setTimeout(resolve, 200));
      act(() => finish({ ...directory, path: "/srv", partial: true, entries: [{ name: "alpha", path: "/srv/alpha" }] }));
      await waitFor(() => expect(input).toHaveValue("/srv/alpha/"));
      expect(onBrowse.mock.calls.filter((call) => call[0] === "/srv/al" || (call[0] === "/srv/" && call[1] === "al"))).toHaveLength(1);
      cleanup();
    }

    // 3. Updates folders while typing and ignores results from older paths
    {
      let finishOld!: (value: WorkspaceDirectoriesPayload) => void;
      const onBrowse = vi.fn((path: string) => path === "/srv/old/" ? new Promise<WorkspaceDirectoriesPayload>((resolve) => { finishOld = resolve; }) : Promise.resolve({ ...directory, path, entries: [{ name: path === "/srv/new/" ? "new-child" : "initial-child", path: `${path.replace(/\/$/, "")}/child` }] }));
      const onChange = vi.fn();
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await screen.findByRole("option", { name: "/srv/workspace/child" });
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const input = screen.getByRole("combobox");
      await user.clear(input);
      await user.type(input, "/srv/old/");
      expect(screen.queryByRole("option", { name: "/srv/workspace/child" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
      await waitFor(() => expect(onBrowse).toHaveBeenCalledWith("/srv/old/", "", false, true));
      await user.clear(input);
      await user.type(input, "/srv/new/");
      await screen.findByRole("option", { name: "/srv/new/child" });
      finishOld({ ...directory, path: "/srv/old/", entries: [{ name: "stale-child", path: "/srv/old/child" }] });
      await waitFor(() => expect(screen.queryByRole("option", { name: "/srv/old/child" })).not.toBeInTheDocument());
      expect(screen.getByRole("combobox")).toBe(input);
      expect(input).toHaveFocus();
      await user.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ project_path: "/srv/new/" }));
      cleanup();
    }

    // 4. Preserves directory filtering when path editing is canceled with Escape or outside click
    for (const cancel of ["Escape", "outside"] as const) {
      const onChange = vi.fn();
      const onBrowse = vi.fn((raw: string, query: string) => {
        const path = raw.replace(/\/$/, "");
        const names = path === scope.project_path ? ["alpha", "beta"] : ["child"];
        return Promise.resolve({ ...directory, path, entries: names.filter((name) => name.includes(query)).map((name) => ({ name, path: `${path}/${name}` })) });
      });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={onBrowse} onChange={onChange} />);
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      await screen.findByRole("option", { name: "/srv/workspace/alpha" });
      const input = screen.getByRole("textbox", { name: "Filter folders" });
      await user.type(input, "alp");
      await waitFor(() => expect(onBrowse).toHaveBeenLastCalledWith("/srv/workspace", "alp", false, true));
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      expect(input).toBeDisabled();
      expect(screen.getByRole("combobox")).toHaveValue("/srv/workspace/");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "/srv/other/" } });
      await screen.findByRole("option", { name: "/srv/other/child" });
      if (cancel === "Escape") await user.keyboard("{Escape}");
      else await user.click(screen.getByRole("listbox", { name: "/srv/other" }));
      expect(input, cancel).toBeEnabled();
      expect(input, cancel).toHaveValue("alp");
      await screen.findByRole("option", { name: "/srv/workspace/alpha" });
      expect(screen.queryByRole("option", { name: "/srv/workspace/beta" })).not.toBeInTheDocument();
      expect(screen.queryByRole("option", { name: "/srv/other/child" })).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
      cleanup();
    }

    // 5. Moves directory highlight with ArrowDown/ArrowUp while ignoring hjkl and horizontal/Alt arrow keys
    {
      const onChange = vi.fn();
      const browse = vi.fn((raw: string, query: string) => {
        const path = raw.replace(/\/$/, "");
        const entries = ["alpha", "beta"].map((name) => ({ name, path: `${path}/${name}` }));
        return Promise.resolve({ ...directory, path, entries: entries.filter((entry) => entry.name.includes(query)) });
      });
      render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={catalog.controls} onBrowseDirectories={browse} onChange={onChange} />);
      const trigger = screen.getByRole("button", { name: "Switch directory" });
      await user.click(trigger);
      const alpha = await screen.findByRole("option", { name: "/srv/workspace/alpha" });
      const beta = await screen.findByRole("option", { name: "/srv/workspace/beta" });
      const column = screen.getByRole("listbox");
      act(() => column.focus());
      const requests = browse.mock.calls.length;
      await user.keyboard("hjkl{ArrowLeft}{ArrowRight}{Alt>}{ArrowLeft}{ArrowRight}{ArrowUp}{/Alt}");
      expect(column).not.toHaveAttribute("aria-activedescendant");
      expect(column).toHaveFocus();
      expect(alpha).not.toHaveFocus();
      expect(browse).toHaveBeenCalledTimes(requests);
      expect(trigger).not.toHaveFocus();
      expect(onChange).not.toHaveBeenCalled();

      await user.keyboard("{ArrowDown}");
      expect(column).toHaveAttribute("aria-activedescendant", alpha.id);
      await user.keyboard("{ArrowDown}");
      expect(column).toHaveAttribute("aria-activedescendant", beta.id);
      await user.keyboard("{ArrowUp}");
      expect(column).toHaveAttribute("aria-activedescendant", alpha.id);
      expect(onChange).not.toHaveBeenCalled();

      const filter = screen.getByRole("textbox", { name: "Filter folders" });
      await user.type(filter, "hjkl");
      expect(filter).toHaveValue("hjkl");
      expect(screen.getByRole("listbox", { name: "/srv/workspace" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
      const editor = screen.getByRole("combobox");
      await user.clear(editor);
      await user.type(editor, "/srv/hjkl");
      await user.keyboard("{ArrowDown}{ArrowUp}");
      expect(editor).toHaveValue("/srv/hjkl");
      expect(editor).not.toHaveAttribute("aria-activedescendant");
    }
  });

  it("renders errors and truncation outside the virtualized listbox, keeps errors visible in mobile Locations, and guards IME keyCode 229", async () => {
    const user = userEvent.setup();
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(max-width: 639px)", media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    }));
    try {
      const truncatedDir: WorkspaceDirectoriesPayload = {
        ...directory,
        truncated: true,
        entries: Array.from({ length: 20 }, (_, i) => ({ name: `dir-${i}`, path: `/srv/workspace/dir-${i}` })),
      };
      const onResolve = vi.fn().mockRejectedValue(new Error("Project path rejected"));
      render(
        <WorkspaceProjectPicker
          scope={scope}
          defaultScope={scope}
          controls={{ ...catalog.controls, can_resolve_project: true }}
          onLoadProjects={vi.fn().mockResolvedValue(catalog)}
          onBrowseDirectories={vi.fn().mockResolvedValue(truncatedDir)}
          onResolveProject={onResolve}
          onChange={vi.fn()}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      const listbox = await screen.findByRole("listbox", { name: "/srv/workspace" });
      const truncatedNotice = await screen.findByText("Showing 500 folders. Continue typing the path to narrow the list.");
      expect(listbox.contains(truncatedNotice)).toBe(false);

      await user.click(screen.getByRole("button", { name: "Confirm" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Project path rejected");
      expect(listbox.contains(alert)).toBe(false);

      // Error remains outside the hidden directory pane when mobile switches to Locations.
      await user.click(screen.getByRole("button", { name: "Locations" }));
      expect(screen.getByRole("alert")).toHaveTextContent("Project path rejected");
      expect(screen.getByRole("alert").closest(".hidden")).toBeNull();
      cleanup();
    } finally {
      media.mockRestore();
    }

    const onChange = vi.fn();
    render(<WorkspaceProjectPicker scope={scope} defaultScope={scope} controls={{ can_change_project: true }} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    const editor = screen.getByRole("combobox");
    await user.clear(editor);
    await user.type(editor, "/srv/alpha");
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
