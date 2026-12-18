import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { preloadMarkdownText } from "@/components/MarkdownText";

import { ImageGallery } from "@/components/ImageGallery";
import { MessageBubble } from "@/components/MessageBubble";
import { FileActionsProvider } from "@/components/FileActions";
import { FileReferenceChip } from "@/components/FileReferenceChip";
import type { FilePreviewPayload, UIMessage } from "@/lib/types";

const images = Array.from({ length: 8 }, (_, index) => ({ url: `/api/media/sign/image-${index}`, name: `${index}.png` }));
const message: UIMessage = { id: "images", role: "assistant", content: "", createdAt: 1,
  media: [{ kind: "image", url: "/api/media/sign/chart", name: "chart.png" }] };

describe("image presentation", () => {
  beforeAll(preloadMarkdownText);

  it("bounds large collections, keeps unavailable placeholders readable, and renders explicit load failures", async () => {
    const user = userEvent.setup();
    const { container } = render(<ImageGallery images={images} />);
    expect(container.querySelectorAll("img")).toHaveLength(4);
    expect(screen.getByText("+4")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "View all 8 images" }));
    expect(screen.getByText("4 / 8")).toBeVisible();
    await user.keyboard("{End}");
    expect(screen.getByText("8 / 8")).toBeVisible();
    expect(within(screen.getByRole("dialog")).getByRole("img", { name: "7.png" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View all 8 images" })).toHaveFocus();
    cleanup();

    render(<ImageGallery images={[...Array.from({ length: 4 }, () => ({ name: "old.png" })), images[0]]} />);
    await user.click(screen.getByRole("button", { name: "View all 5 images" }));
    expect(within(screen.getByRole("dialog")).getByRole("img", { name: "0.png" })).toBeVisible();
    cleanup();

    render(<ImageGallery images={[images[0]]} />);
    fireEvent.error(screen.getByRole("img"));
    expect(screen.getByText("Attachment unavailable")).toBeVisible();
    expect(screen.getByLabelText("Attachment unavailable: 0.png")).toHaveAttribute("title", "0.png");
    expect(screen.queryByText("0.png")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("opens 5th+ inline image reference without reopening in a loop on close and restores focus to the trigger", async () => {
    const user = userEvent.setup();
    render(
      <MessageBubble
        message={{
          id: "overflow-ref",
          role: "user",
          content: "Please check [Image #5: 4.png] carefully",
          createdAt: 1,
          media: images.slice(0, 6).map((item) => ({ kind: "image" as const, ...item })),
        }}
      />,
    );

    const refButton = screen.getByRole("button", { name: "[Image #5: 4.png]" });
    await user.click(refButton);

    const dialog = screen.getByRole("dialog");
    expect(screen.getByText("5 / 6")).toBeVisible();
    expect(within(dialog).getByRole("img", { name: "4.png" })).toBeVisible();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(refButton).toHaveFocus();

    // Closing via the close button also stays closed and restores focus to the inline reference.
    await user.click(refButton);
    expect(screen.getByRole("dialog")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Close image preview" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(refButton).toHaveFocus();
  });

  it("deduplicates rendered inline images while keeping code, link, namesake, and unrendered references intact", async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<MessageBubble message={{ ...message,
      content: "Before\n\n![Trend](/api/media/sign/chart)\n\nAfter", media: [...message.media!, ...message.media!] }} />);
    await screen.findByRole("img", { name: "Trend" });
    await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(1));
    expect(container.textContent).toMatch(/Before.*After/s);
    await user.click(screen.getByRole("button", { name: "View image: Trend" }));
    expect(await screen.findByRole("button", { name: "Zoom in" })).toBeVisible();
    await user.keyboard("{Escape}");
    // Removing inline content must restore the attachment; no global remembered suppression.
    rerender(<MessageBubble message={{ ...message, content: "File ready" }} />);
    expect(await screen.findByRole("button", { name: "View image: chart.png" })).toBeVisible();
    cleanup();

    const codeView = render(<MessageBubble message={{ ...message,
      content: "```md\n![example](/api/media/sign/chart)\n```\n\n[chart.png](/api/media/sign/chart)",
      media: [...message.media!, { kind: "image", url: "/api/media/other/chart", name: "chart.png" }] }} />);
    await waitFor(() => expect(codeView.container.querySelector("pre")).toBeInTheDocument());
    expect(codeView.container.querySelectorAll("img")).toHaveLength(2);
    cleanup();

    const refView = render(<MessageBubble message={{ ...message,
      content: "![Trend][chart]\n\n[chart]: /api/media/sign/chart" }} />);
    await screen.findByText("![Trend][chart]");
    expect(screen.getByRole("button", { name: "View image: chart.png" })).toBeVisible();
    await waitFor(() => expect(refView.container.querySelectorAll("img")).toHaveLength(1));
  });

  it("uses aspect hints and loaded dimensions for portraits, settles mixed galleries, and preserves focus on regrouping", async () => {
    const user = userEvent.setup();
    render(<MessageBubble message={{ id: "portrait", role: "user", content: "", createdAt: 1,
      images: [{ url: "/portrait.png", name: "portrait.png" }] }} />);
    const image = screen.getByRole("img", { name: "portrait.png" });
    Object.defineProperties(image, { naturalWidth: { value: 600 }, naturalHeight: { value: 900 } });
    fireEvent.load(image);
    const open = screen.getByRole("button", { name: "View image: portrait.png" });
    expect(Number.parseFloat(open.style.width)).toBeCloseTo(320 * 2 / 3);
    expect(open.style.height).toBe("320px");
    expect(screen.queryByText("portrait.png")).not.toBeInTheDocument();
    await user.click(open);
    expect(within(screen.getByRole("dialog")).getByRole("img", { name: "portrait.png" })).toBeVisible();
    cleanup();

    render(<ImageGallery size="compact" images={[{ url: "/api/media/local/wrappedPayload==#nb-size=600x4800", name: "portrait.png" }]} />);
    const hintedOpen = screen.getByRole("button", { name: "View image: portrait.png" });
    expect(hintedOpen.closest("[data-image-gallery]")).toHaveStyle({ width: "40px" });
    expect(hintedOpen.style.width).toBe("40px");
    expect(hintedOpen.style.height).toBe("320px");
    const hintedImage = screen.getByRole("img");
    Object.defineProperties(hintedImage, { naturalWidth: { value: 120 }, naturalHeight: { value: 90 } });
    fireEvent.load(hintedImage);
    expect(hintedOpen.style.width).toBe("120px");
    expect(hintedOpen.style.height).toBe("90px");
    cleanup();

    const mixedView = render(<ImageGallery images={images.slice(0, 4)} size="compact" />);
    for (const tileImage of screen.getAllByRole("img")) {
      Object.defineProperties(tileImage, { naturalWidth: { value: 800 }, naturalHeight: { value: 800 } });
      fireEvent.load(tileImage);
    }
    const tiles = Array.from(mixedView.container.querySelectorAll<HTMLElement>("[data-image-gallery] > button"));
    expect(tiles.map((tile) => Number.parseFloat(tile.style.top))).toEqual([0, 0, 184, 184]);
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(
      [0, 1, 2, 3].map((index) => `View image: ${index}.png`));
    await user.click(screen.getByRole("button", { name: "View image: 2.png" }));
    expect(screen.getByText("3 / 4")).toBeVisible();
    expect(within(screen.getByRole("dialog")).getByRole("img", { name: "2.png" })).toBeVisible();
    cleanup();

    const regroupView = render(<ImageGallery images={images.slice(0, 4)} size="compact" />);
    const thumbnails = regroupView.container.querySelectorAll("[data-image-gallery] img");
    const opener = screen.getByRole("button", { name: "View image: 2.png" });
    await user.click(opener);
    for (const thumb of thumbnails) {
      Object.defineProperties(thumb, { naturalWidth: { value: 600 }, naturalHeight: { value: 900 } });
      fireEvent.load(thumb);
    }
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "View image: 2.png" })).toBe(opener);
    expect(opener).toHaveFocus();
    cleanup();

    let resolveDecode!: () => void;
    const originalDecode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = vi.fn(
      () => new Promise<void>((resolve) => { resolveDecode = resolve; }),
    );
    try {
      const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
      const swapView = render(
        <ImageGallery
          size="compact"
          images={[{ url: dataUrl, name: "swap.png" }]}
        />,
      );
      const swapButton = screen.getByRole("button", { name: "View image: swap.png" });
      const swapImg = screen.getByRole("img", { name: "swap.png" });
      Object.defineProperties(swapImg, { naturalWidth: { value: 600 }, naturalHeight: { value: 900 } });
      fireEvent.load(swapImg);
      expect(Number.parseFloat(swapButton.style.width)).toBeCloseTo(320 * 2 / 3);
      expect(swapButton.style.height).toBe("320px");
      expect(swapImg).toHaveAttribute("src", dataUrl);

      swapView.rerender(
        <ImageGallery
          size="compact"
          images={[{ url: "/api/media/sig/swap.png#nb-size=600x900", name: "swap.png" }]}
        />,
      );
      // Same DOM node stays mounted with the decoded data: preview and exact #nb-size frame while remote media pre-decodes.
      expect(screen.getByRole("button", { name: "View image: swap.png" })).toBe(swapButton);
      expect(screen.getByRole("img", { name: "swap.png" })).toBe(swapImg);
      expect(Number.parseFloat(swapButton.style.width)).toBeCloseTo(320 * 2 / 3);
      expect(swapButton.style.height).toBe("320px");
      expect(swapImg).toHaveAttribute("src", dataUrl);

      await act(async () => {
        resolveDecode();
        await Promise.resolve();
      });
      expect(swapImg).toHaveAttribute("src", "/api/media/sig/swap.png#nb-size=600x900");
    } finally {
      HTMLImageElement.prototype.decode = originalDecode;
    }
  });
});

describe("file quick look", () => {
  const preview: FilePreviewPayload = { kind: "image", path: "chart.png", display_path: "chart.png",
    project_path: "/workspace", size: 100, mime_type: "image/png", data_url: "data:image/png;base64,dGVzdA==" };

  it("loads image previews on hover/focus, hides long image paths, and keeps non-image tooltips text-only", async () => {
    const user = userEvent.setup();
    const loadPreview = vi.fn().mockResolvedValue(preview);
    const onOpen = vi.fn();
    const { container } = render(<FileActionsProvider value={{ resolveMetadata: vi.fn(), loadPreview }}>
      <FileReferenceChip path="chart.png" onOpen={onOpen} />
    </FileActionsProvider>);
    expect(loadPreview).not.toHaveBeenCalled();
    await user.hover(screen.getByRole("button", { name: "chart.png" }));
    expect(loadPreview).not.toHaveBeenCalled();
    await screen.findByRole("tooltip");
    await waitFor(() => expect(loadPreview).toHaveBeenCalledWith("chart.png"));
    const quickLook = screen.getByTestId("file-image-quick-look");
    expect(quickLook.textContent).toBe("");
    expect(quickLook).toHaveClass("w-max");
    for (const className of ["h-36", "w-full"]) {
      expect(quickLook).not.toHaveClass(className);
    }
    expect(quickLook.querySelector("img")).toHaveClass("rounded-mark", "object-contain");
    expect(quickLook.querySelector("img")).toHaveClass("h-auto", "w-auto", "max-h-36");
    expect(screen.getByRole("tooltip")).toHaveTextContent("File preview");
    await user.click(screen.getByRole("button", { name: "chart.png" }));
    expect(onOpen).toHaveBeenCalledWith("chart.png");
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    expect(container.querySelector("img")).not.toBeInTheDocument();
    cleanup();

    const filename = "a-long-descriptive-filename-for-a-generated-project-overview.png";
    const longPath = `/workspace/projects/weekly-reports/exported-charts/${filename}`;
    const longLoader = vi.fn().mockResolvedValue(preview);
    const onLongOpen = vi.fn();
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn(), loadPreview: longLoader }}>
      <FileReferenceChip path="Project overview" tooltipPath={longPath} previewPath={longPath} onOpen={onLongOpen} />
    </FileActionsProvider>);
    fireEvent.focus(screen.getByRole("button", { name: longPath }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).not.toHaveTextContent(filename);
    expect(tooltip).not.toHaveTextContent("/workspace/");
    await waitFor(() => expect(longLoader).toHaveBeenCalledWith(longPath));
    expect(screen.getByTestId("file-image-quick-look").textContent).toBe("");
    await user.click(screen.getByRole("button", { name: longPath }));
    expect(onLongOpen).toHaveBeenCalledWith(longPath);
    cleanup();

    const jsonPath = "/workspace/projects/reports/data.json";
    const jsonLoader = vi.fn();
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn(), loadPreview: jsonLoader }}>
      <FileReferenceChip path="data.json" tooltipPath={jsonPath} onOpen={vi.fn()} />
    </FileActionsProvider>);
    fireEvent.focus(screen.getByRole("button", { name: jsonPath }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(jsonPath);
    expect(jsonLoader).not.toHaveBeenCalled();
  });

  it("ignores stale preview responses and replaces load or image failures with a quiet message", async () => {
    let resolveOld!: (payload: FilePreviewPayload) => void;
    const oldLoader = vi.fn(() => new Promise<FilePreviewPayload>((resolve) => { resolveOld = resolve; }));
    const newLoader = vi.fn().mockRejectedValue(new Error("404"));
    const view = (loadPreview: typeof oldLoader) => <FileActionsProvider value={{ resolveMetadata: vi.fn(), loadPreview }}>
      <FileReferenceChip path="chart.png" onOpen={vi.fn()} />
    </FileActionsProvider>;
    const { rerender } = render(view(oldLoader));
    fireEvent.focus(screen.getByRole("button", { name: "chart.png" }));
    await waitFor(() => expect(oldLoader).toHaveBeenCalled());
    rerender(view(newLoader));
    await act(async () => resolveOld(preview));
    expect(document.querySelector('img[src^="data:image"]')).not.toBeInTheDocument();
    expect(screen.getByText("Could not preview this file.")).toBeVisible();
    expect(screen.getByRole("button", { name: "chart.png" })).toBeVisible();
    cleanup();

    const brokenLoader = vi.fn().mockResolvedValue(preview);
    render(<FileActionsProvider value={{ resolveMetadata: vi.fn(), loadPreview: brokenLoader }}>
      <FileReferenceChip path="chart.png" onOpen={vi.fn()} />
    </FileActionsProvider>);
    fireEvent.focus(screen.getByRole("button", { name: "chart.png" }));
    await waitFor(() => expect(document.querySelector('img[src^="data:image"]')).toBeInTheDocument());
    fireEvent.error(screen.getByTestId("file-image-quick-look").querySelector("img")!);
    expect(screen.queryByTestId("file-image-quick-look")).not.toBeInTheDocument();
    expect(screen.getByText("Could not preview this file.")).toBeVisible();
    expect(screen.getAllByText("chart.png")).toHaveLength(1);
  });
});
