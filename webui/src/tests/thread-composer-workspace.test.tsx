import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { workspacePickerProps, resetComposerTest, rect } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import type { WorkspaceScopePayload } from "@/lib/types";

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("explains workspace permissions on hover/dropdown and updates access mode via menu or keyboard", async () => {
    const user = userEvent.setup();
    for (const [mode, label, description] of [
      ["restricted", "Workspace only", "Read and edit only this directory; skills and memory stay read-only."],
      ["full", "Full access", "Access any directory and run commands on this machine."],
    ] as const) {
      resetComposerTest();
      render(<ThreadComposer onSend={vi.fn()} workspaceScope={{ project_path: "/tmp/project", project_name: "project", access_mode: mode, restrict_to_workspace: mode === "restricted" }} onWorkspaceScopeChange={vi.fn()} />);
      const access = screen.getByRole("button", { name: `Workspace access mode: ${label}` });
      expect(access, mode).toHaveTextContent(label);
      expect(document.getElementById(access.getAttribute("aria-describedby")!), mode).toHaveTextContent(description);
      await user.hover(access);
      expect(await screen.findByRole("tooltip"), mode).toHaveTextContent(description);
    }

    resetComposerTest();
    const onWorkspaceScopeChange = vi.fn();
    const restricted: WorkspaceScopePayload = {
      project_path: "/tmp/project", project_name: "project",
      access_mode: "restricted", restrict_to_workspace: true,
    };
    const composer = (workspaceScope: WorkspaceScopePayload, disabled = false) => (
      <ThreadComposer onSend={vi.fn()} placeholder="Type your message..."
        workspaceScope={workspaceScope} workspaceScopeDisabled={disabled}
        onWorkspaceScopeChange={onWorkspaceScopeChange} />
    );
    const { rerender } = render(composer(restricted));
    const access = screen.getByRole("button", { name: "Workspace access mode: Workspace only" });
    const full = { ...restricted, access_mode: "full" as const, restrict_to_workspace: false };
    await user.click(access);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Read and edit only this directory; skills and memory stay read-only.")).toBeVisible();
    expect(within(menu).getByText("Access any directory and run commands on this machine.")).toBeVisible();
    expect(screen.getByRole("menuitemradio", { name: "Workspace only" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "Full access" })).toHaveAttribute("aria-checked", "false");
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    await user.click(access);
    await user.click(screen.getByRole("menuitemradio", { name: "Full access" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(1);
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith(full);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    rerender(composer(full));
    expect(access).toHaveAccessibleName("Workspace access mode: Full access");
    await user.click(access);
    expect(screen.getByRole("menuitemradio", { name: "Full access" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(access).toHaveFocus());
    await user.keyboard("{Enter}{Home}{Enter}");
    expect(onWorkspaceScopeChange).toHaveBeenLastCalledWith(restricted);
    rerender(composer(full, true));
    expect(access).toBeDisabled();
    await user.click(access);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).toHaveBeenCalledTimes(2);
  });

  it("opens searchable project selection across platforms and preserves access mode when browsing or entering paths", async () => {
    const user = userEvent.setup();
    const onWorkspaceScopeChange = vi.fn();
    const defaultScope = {
      project_path: "/Users/test/.nanobot/workspace",
      project_name: "workspace",
      access_mode: "restricted" as const,
      restrict_to_workspace: true,
    };
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={{ ...defaultScope, access_mode: "full", restrict_to_workspace: false }}
        workspaceDefaultScope={defaultScope} {...workspacePickerProps(defaultScope)}
        workspaceControls={{ can_change_project: true, can_browse_directories: true, can_resolve_project: true }}
        onWorkspaceScopeChange={onWorkspaceScopeChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    expect(await screen.findByRole("button", { name: "/Users/test/.nanobot/workspace" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "relative/project" } });
    expect(screen.queryByRole("option", { name: "relative/project" })).not.toBeInTheDocument();
    expect(onWorkspaceScopeChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "/Users/test/project-alpha" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: "/Users/test/project-alpha", project_name: "project-alpha", access_mode: "full", restrict_to_workspace: false,
    }));
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    await user.click(screen.getByRole("button", { name: /^Edit path:/ }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "~/Pictures/Photos" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onWorkspaceScopeChange).toHaveBeenLastCalledWith(expect.objectContaining({
      project_path: "/Users/test/Pictures/Photos", project_name: "Photos", access_mode: "full", restrict_to_workspace: false,
    }));

    for (const [osName, projectPath, selectedPath] of [
      ["Windows", "D:\\Users\\test\\.nanobot\\workspace", "D:\\path\\to\\project"],
      ["Windows UNC", "\\\\server\\share\\workspace", "\\\\server\\share\\project"],
      ["macOS", "/Users/test/.nanobot/workspace", "/Users/name/project"],
      ["Linux", "/home/test/.nanobot/workspace", "/home/name/project"],
    ] as const) {
      resetComposerTest();
      const onPathChange = vi.fn();
      const osScope = { project_path: projectPath, project_name: "workspace", access_mode: "restricted" as const, restrict_to_workspace: true };
      render(
        <ThreadComposer
          onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
          workspaceScope={osScope} workspaceDefaultScope={osScope} {...workspacePickerProps(osScope)}
          workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onPathChange}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Switch directory" }));
      fireEvent.change(await screen.findByRole("combobox"), { target: { value: selectedPath } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" }), osName).toBeEnabled());
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
      await waitFor(() => expect(onPathChange, osName).toHaveBeenCalledWith(expect.objectContaining({ project_path: selectedPath })));
    }

    resetComposerTest();
    const onNativeChange = vi.fn();
    const nativeScope = { project_path: "/Users/test/.nanobot/workspace", project_name: "workspace", access_mode: "full" as const, restrict_to_workspace: false };
    const project = { path: `${nativeScope.project_path}/project`, name: "project" };
    const onBrowseWorkspaceDirectories = vi.fn((rawPath: string) => {
      const path = rawPath.replace(/\/$/, "");
      return Promise.resolve({
        path, parent: path === nativeScope.project_path ? "/Users/test/.nanobot" : nativeScope.project_path,
        entries: path === nativeScope.project_path ? [project] : [],
        truncated: false, host: "dev-mac", platform: "Darwin",
      });
    });
    const onResolveWorkspaceProject = vi.fn().mockResolvedValue(project);
    Object.defineProperty(window, "nanobotHost", {
      configurable: true,
      value: { getRuntimeInfo: vi.fn(), restartEngine: vi.fn(), openLogs: vi.fn(), exportDiagnostics: vi.fn() },
    });
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={nativeScope} workspaceDefaultScope={nativeScope} {...workspacePickerProps(nativeScope)}
        workspaceControls={{ can_change_project: true, can_browse_directories: true, can_resolve_project: true }}
        onBrowseWorkspaceDirectories={onBrowseWorkspaceDirectories}
        onResolveWorkspaceProject={onResolveWorkspaceProject}
        onWorkspaceScopeChange={onNativeChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    expect(screen.getByRole("dialog", { name: "Choose directory" })).toBeInTheDocument();
    await user.click(await screen.findByRole("option", { name: project.path }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    expect(onNativeChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose directory" })).not.toBeInTheDocument());
    expect(onResolveWorkspaceProject).toHaveBeenCalledWith(project.path);
    expect(onNativeChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: project.path, project_name: project.name, access_mode: "full", restrict_to_workspace: false,
    }));

    resetComposerTest();
    const onFullChange = vi.fn();
    const fullScope = { project_path: "/srv/nanobot/workspace", project_name: "workspace", access_mode: "full" as const, restrict_to_workspace: false };
    render(
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant="hero"
        workspaceScope={fullScope} workspaceDefaultScope={fullScope} {...workspacePickerProps(fullScope)}
        workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onFullChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Switch directory" }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "/srv/nas-project" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onFullChange).toHaveBeenCalledWith(expect.objectContaining({
      project_path: "/srv/nas-project", access_mode: "full", restrict_to_workspace: false,
    }));
  });

  it("locks project selection independently of permission menu and keeps controls mounted across composer widths", async () => {
    const user = userEvent.setup();
    const onWorkspaceScopeChange = vi.fn();
    const defaultScope = {
      project_path: "/Users/test/.nanobot/workspace", project_name: "workspace",
      access_mode: "full" as const, restrict_to_workspace: false,
    };
    const composer = (workspaceControlsHidden: boolean, variant: "hero" | "thread" = "hero", workspaceProjectLocked = false) => (
      <ThreadComposer
        onSend={vi.fn()} placeholder="Ask anything..." variant={variant}
        workspaceControlsHidden={workspaceControlsHidden} workspaceProjectLocked={workspaceProjectLocked}
        workspaceScope={defaultScope} workspaceDefaultScope={defaultScope} {...workspacePickerProps(defaultScope)}
        workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={onWorkspaceScopeChange}
      />
    );
    const { container, rerender } = render(composer(false));
    const trigger = screen.getByRole("button", { name: "Switch directory" });
    expect(trigger).toHaveTextContent("workspace");
    const access = screen.getByRole("button", { name: "Workspace access mode: Full access" });
    const footer = container.querySelector(".thread-composer-footer-primary")!;
    expect(Array.from(footer.querySelectorAll("button"))).toEqual([
      screen.getByRole("button", { name: "Attach files" }), access,
    ]);
    const meta = container.querySelector(".thread-composer-meta")!;
    expect(meta).toContainElement(trigger);
    expect(container.querySelector(".thread-composer-surface")!.nextElementSibling).toBe(meta);
    rerender(composer(true));
    expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Workspace access mode: Full access" })).not.toBeInTheDocument();
    rerender(composer(false));
    expect(screen.getByRole("button", { name: "Switch directory" })).toBeEnabled();
    rerender(composer(false, "thread"));
    expect(screen.getByRole("button", { name: "Switch directory" })).toBeEnabled();
    rerender(composer(false, "thread", true));
    expect(screen.queryByRole("button", { name: "Switch directory" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Workspace access mode: Full access" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Workspace only" }));
    expect(onWorkspaceScopeChange).toHaveBeenCalledWith({ ...defaultScope, access_mode: "restricted", restrict_to_workspace: true });
    rerender(composer(true, "thread", true));
    expect(screen.queryByText("workspace")).not.toBeInTheDocument();

    resetComposerTest();
    let width = 390;
    vi.stubGlobal("innerWidth", width);
    vi.spyOn(HTMLFormElement.prototype, "getBoundingClientRect").mockImplementation(() => rect({ width, height: 160 }));
    const resizeScope = { project_path: "/srv/workspace", project_name: "workspace", access_mode: "full" as const };
    const resizeView = render(<ThreadComposer variant="hero" onSend={vi.fn()} workspaceScope={resizeScope}
      workspaceDefaultScope={resizeScope} {...workspacePickerProps(resizeScope)} workspaceControls={{ can_change_project: true }} onWorkspaceScopeChange={vi.fn()} />);
    const resizeInput = screen.getByRole("textbox");
    const row = resizeView.container.querySelector(".thread-composer-meta")!;
    const resizeTrigger = screen.getByRole("button", { name: "Switch directory" });
    const resizeAccess = screen.getByRole("button", { name: "Workspace access mode: Full access" });
    expect(row.querySelector(".thread-composer-workspace-group")).toContainElement(resizeTrigger);
    expect(resizeView.container.querySelector(".thread-composer-footer-primary")).toContainElement(resizeAccess);
    width = 800;
    vi.stubGlobal("innerWidth", width);
    fireEvent(window, new Event("resize"));
    expect(resizeView.container.querySelector(".thread-composer-meta")).toBe(row);
    expect(screen.getByRole("button", { name: "Switch directory" })).toBe(resizeTrigger);
    expect(screen.getByRole("button", { name: "Workspace access mode: Full access" })).toBe(resizeAccess);
    expect(screen.getByRole("textbox")).toBe(resizeInput);
  });
});
