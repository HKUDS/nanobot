import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DiffViewportContext } from "@/components/thread/activity/DiffViewportContext";
import { FileEditTimelineRow, type FileEditSummary } from "@/components/thread/activity/FileEditRow";
import { TrajectoryFileEditRow } from "@/components/thread/activity/TrajectoryTimeline";
import { DiffSyntaxHighlight } from "@/components/thread/activity/DiffSyntaxHighlight";
import type { UIFileEdit } from "@/lib/types";

vi.mock("@/components/thread/activity/DiffSyntaxHighlight", async (importOriginal) => {
  const { PlainDiffLines } = await importOriginal<typeof import("@/components/thread/activity/DiffSyntaxHighlight")>();
  return { DiffSyntaxHighlight: vi.fn(PlainDiffLines) };
});

const patch = (before: string, after: string) => ({ format: "unified", text: `--- a/test.ts\n+++ b/test.ts\n@@ -1 +1 @@\n-${before}\n+${after}\n` });
const first: UIFileEdit = { tool: "edit_file", call_id: "first", path: "test.ts", status: "done", added: 1, deleted: 1, diff: patch("original", "one") };
const row: FileEditSummary = { ...first, key: "test.ts", pending: false, binary: false, history: [first], live: true };
const show = (edit: FileEditSummary) => <TrajectoryFileEditRow edit={edit} displayMode="collapsed_diff" onOpenFilePreview={() => {}} />;

describe("file edit row", () => {
  it("keeps the open net patch through pending and failed attempts without re-highlighting unchanged text", () => {
    vi.mocked(DiffSyntaxHighlight).mockClear();
    const { rerender } = render(show(row));
    const toggle = screen.getByTestId("file-edit-diff-toggle");
    fireEvent.click(toggle);
    const body = screen.getByTestId("file-edit-diff");
    expect(body).toHaveTextContent("one");
    const initialRenders = vi.mocked(DiffSyntaxHighlight).mock.calls.length;
    const pending = { ...first, call_id: "second", status: "editing" as const, diff: undefined };
    rerender(show({ ...row, status: "editing", history: [first, pending], diff: { ...first.diff! } }));
    const failed = { ...pending, status: "error" as const, error: "target not found" };
    rerender(show({ ...row, status: "error", history: [first, failed], diff: { ...first.diff! } }));
    expect(screen.getByText("Edit failed")).toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("file-edit-diff")).toBe(body);
    expect(vi.mocked(DiffSyntaxHighlight).mock.calls).toHaveLength(initialRenders);
    const third = { ...first, call_id: "third", diff: patch("one", "three") };
    rerender(show({ ...row, history: [first, failed, third], diff: patch("original", "three") }));
    expect(body).toHaveTextContent("three");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps an inline patch open and its line limit intact as the patch grows", () => {
    const inline = (edit: FileEditSummary) => <TrajectoryFileEditRow edit={edit} displayMode="diff" />;
    const { rerender } = render(inline(row));
    const growing = (count: number) => ({ ...row, added: count, deleted: 0, diff: {
      format: "unified", text: `--- a/test.ts\n+++ b/test.ts\n@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+line ${i + 1}`).join("\n")}\n`,
    } });
    rerender(inline(growing(161)));
    fireEvent.click(screen.getByTestId("file-edit-diff-expand-lines"));
    rerender(inline(growing(162)));
    expect(screen.getByText("line 162")).toBeVisible();
    expect(screen.getByTestId("file-edit-diff-toggle")).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByTestId("file-edit-diff-collapse-lines"));
    rerender(inline(growing(561)));
    fireEvent.click(screen.getByTestId("file-edit-diff-expand-lines"));
    rerender(inline(growing(562)));
    expect(screen.getByText("line 360")).toBeVisible();
    expect(screen.queryByText("line 361")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("file-edit-diff-expand-all"));
    rerender(inline(growing(563)));
    expect(screen.getByText("line 563")).toBeVisible();
  });

  it("distinguishes reverted and unavailable changes and opens the file when there is no combined diff", () => {
    const history = [first, { ...first, call_id: "undo", diff: patch("one", "original") }];
    const reverted = { ...row, history, added: 0, deleted: 0, diff: undefined };
    const { rerender } = render(<FileEditTimelineRow edit={reverted} />);
    expect(screen.getByText("No net changes")).toBeVisible();
    rerender(<FileEditTimelineRow edit={{ ...reverted, netUnavailable: true }} />);
    expect(screen.getByText("Diff unavailable")).toBeVisible();
    const openFile = vi.fn();
    rerender(<TrajectoryFileEditRow edit={{ ...reverted, netUnavailable: true }} displayMode="collapsed_diff" onOpenFilePreview={openFile} />);
    fireEvent.click(screen.getByTestId("activity-file-reference"));
    expect(openFile).toHaveBeenCalledWith("test.ts");
  });

  it("allows expanding inline diffs in default summary mode with clear status labels, paginated line expansion, and collapse scroll anchoring", () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const scrollTo = vi.fn();
    const scroller = document.createElement("div");
    scroller.scrollTop = 900;
    scroller.scrollTo = scrollTo;
    scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
    const content = document.createElement("div");

    try {
      const longEdit: FileEditSummary = {
        ...row,
        operation: "create",
        added: 450,
        deleted: 0,
        diff: {
          format: "unified",
          text: `--- a/new.ts\n+++ b/new.ts\n@@ -0,0 +1,450 @@\n${Array.from({ length: 450 }, (_, i) => `+line ${i + 1}`).join("\n")}\n`,
        },
      };
      render(
        <DiffViewportContext.Provider value={{ scroller: { current: scroller }, content: { current: content } }}>
          <TrajectoryFileEditRow edit={longEdit} displayMode="summary" onOpenFilePreview={() => {}} />
        </DiffViewportContext.Provider>,
      );

      expect(screen.getByTestId("file-edit-status")).toHaveTextContent("Created");
      expect(screen.queryByText("A")).not.toBeInTheDocument();
      const toggle = screen.getByTestId("file-edit-diff-toggle");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("file-edit-diff")).not.toBeInTheDocument();

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("line 160")).toBeVisible();
      expect(screen.queryByText("line 161")).not.toBeInTheDocument();
      expect(screen.getByTestId("file-edit-diff-expand-lines")).toHaveTextContent("Show 200 more lines");
      expect(screen.getByTestId("file-edit-diff-expand-all")).toHaveTextContent("Show all (450)");

      fireEvent.click(screen.getByTestId("file-edit-diff-expand-lines"));
      expect(screen.getByText("line 360")).toBeVisible();
      expect(screen.queryByText("line 361")).not.toBeInTheDocument();
      expect(screen.getByTestId("file-edit-diff-expand-lines")).toHaveTextContent("Show 90 more lines");
      expect(screen.queryByTestId("file-edit-diff-expand-all")).not.toBeInTheDocument();

      const rowHeader = toggle.closest("[data-trajectory-anchor]") as HTMLElement;
      rowHeader.getBoundingClientRect = () => new DOMRect(0, -120, 600, 26);

      fireEvent.click(screen.getByTestId("file-edit-diff-collapse-lines"));
      expect(screen.queryByText("line 161")).not.toBeInTheDocument();
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 672 }));
    } finally {
      raf.mockRestore();
    }
  });
});
