import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileActions, FileActionsProvider } from "@/components/FileActions";
import { FileReferenceChip } from "@/components/FileReferenceChip";
import { ToastProvider } from "@/components/ui/toast";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { FileReferenceMetadata } from "@/lib/types";

vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));
const details = { path: "/workspace/notes.md", relative_path: "notes.md" };

function resetScenario() {
  cleanup();
  vi.mocked(copyTextToClipboard).mockReset().mockResolvedValue(true);
}

describe("File actions", () => {
  beforeEach(() => vi.mocked(copyTextToClipboard).mockReset().mockResolvedValue(true));
  afterEach(() => cleanup());

  it("resolves metadata lazily, copies paths, supports keyboard/context triggers, and handles external files", async () => {
    const user = userEvent.setup();
    const resolveMetadata = vi.fn().mockResolvedValue(details);
    render(<FileActionsProvider value={{ resolveMetadata }}>
      <FileReferenceChip path="notes.md:12" onOpen={vi.fn()} />
    </FileActionsProvider>);
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /File actions/ })).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md:12" }), { clientX: 100, clientY: 200 });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).not.toHaveAttribute("data-disabled"));
    expect(resolveMetadata).toHaveBeenCalledWith("notes.md:12");
    expect(screen.queryByRole("menuitem", { name: "Preview" })).not.toBeInTheDocument();
    expect(screen.queryByText("Paths refer to the gateway machine.")).not.toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith(details.path);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "notes.md:12" })).toHaveFocus();
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md:12" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Copy relative path" })).not.toHaveAttribute("data-disabled"));
    await user.click(screen.getByRole("menuitem", { name: "Copy relative path" }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith("notes.md");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "notes.md:12" })).toHaveFocus();

    resetScenario();
    const onOpen = vi.fn();
    render(<FileReferenceChip path="src/app.ts" onOpen={onOpen} />);
    const reference = screen.getByRole("button", { name: "src/app.ts" });
    await user.click(reference);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("src/app.ts");
    fireEvent.contextMenu(reference);
    expect(await screen.findByRole("menuitem", { name: "Copy reference" })).toBeVisible();
    await user.keyboard("{Escape}");
    fireEvent.keyDown(reference, { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menuitem", { name: "Copy reference" })).toBeVisible();
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    fireEvent.keyDown(reference, { key: "ContextMenu" });
    expect(await screen.findByRole("menuitem", { name: "Copy reference" })).toBeVisible();
    expect(onOpen).toHaveBeenCalledTimes(1);

    resetScenario();
    render(<FileActions path="/media/image.png" metadata={{ path: "/media/image.png", relative_path: null }}><button>image.png</button></FileActions>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "image.png" }));
    expect(screen.getByRole("menuitem", { name: "Copy relative path" })).toHaveAttribute("data-disabled");
    expect(screen.queryByRole("menuitem", { name: "Preview" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("/media/image.png");
  });

  it("degrades to original reference on resolution or legacy errors and coalesces accessible copy toasts", async () => {
    const user = userEvent.setup();
    vi.mocked(copyTextToClipboard).mockResolvedValue(false);
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn().mockRejectedValue(new Error("404")) }}>
      <FileReferenceChip path="missing.txt" onOpen={vi.fn()} />
    </FileActionsProvider>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "missing.txt" }));
    expect(await screen.findByText(/Could not resolve this file/)).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).toHaveAttribute("data-disabled");
    await user.click(screen.getByRole("menuitem", { name: "Copy reference" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("missing.txt");
    expect(await screen.findByText("Could not copy. Please try again.")).toBeVisible();

    resetScenario();
    render(<ToastProvider><FileActions path="notes.md" metadata={details}><button>notes.md</button></FileActions></ToastProvider>);
    const reference = screen.getByRole("button", { name: "notes.md" });
    for (let i = 0; i < 2; i++) {
      fireEvent.contextMenu(reference);
      await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("status")).toHaveTextContent("Copied");
    }
    vi.mocked(copyTextToClipboard).mockResolvedValueOnce(false);
    fireEvent.contextMenu(reference);
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy. Please try again.");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(reference).toHaveFocus();

    resetScenario();
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn().mockResolvedValue({ path: "/workspace/notes.md", content: "old preview response" }) }}>
      <FileReferenceChip path="notes.md" onOpen={vi.fn()} />
    </FileActionsProvider>);
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
    expect(await screen.findByText(/Could not resolve this file/)).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Copy absolute path" })).toHaveAttribute("data-disabled");
    await user.click(screen.getByRole("menuitem", { name: "Copy reference" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("notes.md");
  });

  it("ignores stale metadata and late clipboard results across session, menu reopen, and reference changes", async () => {
    const user = userEvent.setup();
    let resolveOld!: (value: FileReferenceMetadata) => void;
    const previous = { resolveMetadata: () => new Promise<FileReferenceMetadata>((resolve) => { resolveOld = resolve; }) };
    const current = { resolveMetadata: vi.fn().mockResolvedValue({ path: "/new/notes.md", relative_path: "notes.md" }) };
    const sessionView = (value: typeof current | typeof previous) => <FileActionsProvider value={value}><FileReferenceChip path="notes.md" onOpen={vi.fn()} /></FileActionsProvider>;
    const { rerender: rerenderSession } = render(sessionView(previous));
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
    rerenderSession(sessionView(current));
    await waitFor(() => expect(current.resolveMetadata).toHaveBeenCalled());
    await act(async () => resolveOld(details));
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenCalledWith("/new/notes.md");

    for (const result of [true, false]) {
      resetScenario();
      let finish!: (value: boolean) => void;
      vi.mocked(copyTextToClipboard).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      render(<FileActions path="notes.md" metadata={details}><button>notes.md</button></FileActions>);
      const reference = screen.getByRole("button", { name: "notes.md" });
      fireEvent.contextMenu(reference);
      await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
      await user.keyboard("{Escape}");
      fireEvent.contextMenu(reference);
      await act(async () => finish(result));
      expect(screen.getByRole("menu"), `late result=${result}`).toBeVisible();
      expect(screen.queryByRole("status"), `late result=${result}`).not.toBeInTheDocument();
      await user.click(screen.getByRole("menuitem", { name: "Copy relative path" }));
      expect(copyTextToClipboard).toHaveBeenLastCalledWith("notes.md");
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    }

    resetScenario();
    let finishRef!: (value: boolean) => void;
    vi.mocked(copyTextToClipboard).mockImplementationOnce(() => new Promise((resolve) => { finishRef = resolve; }));
    const refView = (path: string, metadata: FileReferenceMetadata) => <FileActions path={path} metadata={metadata}><button>{path}</button></FileActions>;
    const { rerender: rerenderRef } = render(refView("notes.md", details));
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.md" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    rerenderRef(refView("other.md", { path: "/workspace/other.md", relative_path: "other.md" }));
    await act(async () => finishRef(true));
    expect(screen.getByRole("menu")).toBeVisible();
    await user.click(screen.getByRole("menuitem", { name: "Copy absolute path" }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith("/workspace/other.md");
  });
});
