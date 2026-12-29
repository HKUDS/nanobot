import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi, afterEach } from "vitest";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { ImageGallery } from "@/components/ImageGallery";
import { MessageBubble } from "@/components/MessageBubble";
import { FileActionsProvider } from "@/components/FileActions";
import { FileReferenceChip, FileReferenceIcon, fileKindForPath } from "@/components/FileReferenceChip";
import type { FilePreviewPayload, UIMessage } from "@/lib/types";
import { ImageLightbox } from "@/components/ImageLightbox";
import { ImageViewport } from "@/components/ui/image-viewport";
import { AttachmentTile } from "@/components/AttachmentTile";
import { toMediaAttachment } from "@/lib/media";
import { PreviewPane } from "@/components/PreviewPane";
import { useRef, useState } from "react";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { FilePreviewStore, useFilePreviewState } from "@/hooks/useFilePreviewState";

describe("image-gallery", () => {
  const images = Array.from({ length: 8 }, (_, index) => ({ url: `/api/media/sign/image-${index}`, name: `${index}.png` }));
  const message: UIMessage = { id: "images", role: "assistant", content: "", createdAt: 1,
    media: [{ kind: "image", url: "/api/media/sign/chart", name: "chart.png" }] };

  describe("image presentation", () => {
    beforeAll(preloadMarkdownText);

    it("bounds large collections, keeps unavailable placeholders readable, and renders explicit load failures", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

      await user.click(refButton);
      expect(screen.getByRole("dialog")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Close image preview" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(refButton).toHaveFocus();
    });

    it("deduplicates rendered inline images while keeping code, link, namesake, and unrendered references intact", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const { container, rerender } = render(<MessageBubble message={{ ...message,
        content: "Before\n\n![Trend](/api/media/sign/chart)\n\nAfter", media: [...message.media!, ...message.media!] }} />);
      await screen.findByRole("img", { name: "Trend" });
      await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(1));
      expect(container.textContent).toMatch(/Before.*After/s);
      await user.click(screen.getByRole("button", { name: "View image: Trend" }));
      expect(await screen.findByRole("button", { name: "Zoom in" })).toBeVisible();
      await user.keyboard("{Escape}");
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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
});

describe("image-lightbox", () => {
  afterEach(() => vi.unstubAllGlobals());

  function renderImage() {
    const result = render(<ImageViewport src="data:image/png;base64,test" alt="Test chart" />);
    const viewport = screen.getByTestId("image-viewport");
    const image = screen.getByRole("img", { name: "Test chart" });
    Object.defineProperties(viewport, { clientWidth: { value: 800, configurable: true }, clientHeight: { value: 600, configurable: true } });
    Object.defineProperties(image, { offsetWidth: { value: 800, configurable: true }, offsetHeight: { value: 600, configurable: true } });
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    return { ...result, viewport, image };
  }

  function wheel(target: Element, deltaY: number, ctrlKey = true) {
    const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
    // happy-dom 16's WheelEvent extends UIEvent instead of MouseEvent and drops these fields.
    Object.defineProperties(event, { ctrlKey: { value: ctrlKey }, clientX: { value: 400 }, clientY: { value: 300 } });
    return fireEvent(target, event);
  }

  describe("image zoom", () => {
    it("pinches around the two-finger midpoint, then drags with the remaining finger", () => {
      const { viewport, image } = renderImage();
      fireEvent.pointerDown(viewport, { pointerId: 1, pointerType: "touch", button: 0, clientX: 300, clientY: 300 });
      fireEvent.pointerDown(viewport, { pointerId: 2, pointerType: "touch", button: 0, clientX: 500, clientY: 300 });
      fireEvent.pointerMove(viewport, { pointerId: 2, pointerType: "touch", clientX: 700, clientY: 300 });
      expect(image.style.transform).toBe("translate3d(100px, 0px, 0) scale(2)");
      fireEvent.pointerUp(viewport, { pointerId: 2, pointerType: "touch" });
      fireEvent.pointerMove(viewport, { pointerId: 1, pointerType: "touch", clientX: 400, clientY: 300 });
      expect(image.style.transform).toBe("translate3d(200px, 0px, 0) scale(2)");
      fireEvent.pointerMove(viewport, { pointerId: 1, pointerType: "touch", clientX: 9000, clientY: 9000 });
      expect(image.style.transform).toBe("translate3d(400px, 300px, 0) scale(2)");
      fireEvent.pointerCancel(viewport, { pointerId: 1 });
      fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 300, clientY: 300 });
      expect(image.style.transform).toBe("translate3d(400px, 300px, 0) scale(2)");
      expect(viewport.className).not.toContain("cursor-grabbing");
      fireEvent.pointerDown(viewport, { pointerId: 3, button: 0, clientX: 400, clientY: 300 });
      fireEvent.pointerMove(viewport, { pointerId: 3, clientX: 300, clientY: 300 });
      expect(image.style.transform).toBe("translate3d(300px, 300px, 0) scale(2)");
      fireEvent.lostPointerCapture(viewport, { pointerId: 3 });
      fireEvent.pointerMove(viewport, { pointerId: 3, clientX: 200, clientY: 300 });
      expect(image.style.transform).toBe("translate3d(300px, 300px, 0) scale(2)");
      expect(viewport.className).not.toContain("cursor-grabbing");
      fireEvent.click(screen.getByRole("button", { name: "Fit image" }));
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");
    });

    it("supports trackpad pinch without hijacking browser zoom outside the image", () => {
      const { viewport, image } = renderImage();
      expect(wheel(viewport, 20, false)).toBe(true);
      expect(wheel(viewport, -50)).toBe(false);
      expect(image.style.transform).toContain(`scale(${Math.exp(0.5)})`);
      expect(wheel(document.body, -50)).toBe(true);
      expect(wheel(document.body, 20, false)).toBe(true);
      expect(wheel(viewport, 20, false)).toBe(false);
      expect(image.style.transform).toContain("-20px");
      for (let i = 0; i < 10; i++) wheel(viewport, -50);
      expect(image.style.transform).toContain("scale(8)");
      expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
      for (let i = 0; i < 10; i++) wheel(viewport, 50);
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");
      expect(screen.getByRole("button", { name: "Zoom out" })).toBeDisabled();
    });

    it("supports double-click, keyboard and visible controls", () => {
      const { viewport, image } = renderImage();
      fireEvent.doubleClick(viewport, { clientX: 400, clientY: 300 });
      expect(image.style.transform).toContain("scale(2)");
      fireEvent.doubleClick(viewport, { clientX: 400, clientY: 300 });
      expect(image.style.transform).toContain("scale(1)");
      fireEvent.keyDown(viewport, { key: "=" });
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
      fireEvent.keyDown(viewport, { key: "-" });
      expect(image.style.transform).toContain("scale(1)");
      fireEvent.keyDown(viewport, { key: "+" });
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
      fireEvent.keyDown(viewport, { key: "0" });
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
      expect(image.style.transform).toContain("scale(1)");
    });

    it("pans with focused arrow keys only when zoomed and lets unzoomed arrow keys scroll naturally", () => {
      const { viewport, image } = renderImage();
      viewport.focus();
      for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
        expect(fireEvent.keyDown(viewport, { key }), `unzoomed ${key}`).toBe(true);
      }
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      expect(fireEvent.keyDown(viewport, { key: "ArrowRight" })).toBe(false);
      expect(image.style.transform).toBe("translate3d(-40px, 0px, 0) scale(1.5)");
      fireEvent.keyDown(viewport, { key: "ArrowDown" });
      expect(image.style.transform).toBe("translate3d(-40px, -40px, 0) scale(1.5)");
      fireEvent.keyDown(viewport, { key: "ArrowLeft" });
      fireEvent.keyDown(viewport, { key: "ArrowUp" });
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1.5)");
      for (let i = 0; i < 10; i++) {
        fireEvent.keyDown(viewport, { key: "ArrowRight" });
        fireEvent.keyDown(viewport, { key: "ArrowDown" });
      }
      expect(image.style.transform).toBe("translate3d(-200px, -150px, 0) scale(1.5)");
      fireEvent.keyDown(viewport, { key: "0" });
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");
      expect(fireEvent.keyDown(viewport, { key: "ArrowDown" })).toBe(true);
    });

    it("leaves outside keys and browser zoom shortcuts alone", () => {
      const { viewport, image } = renderImage();
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      expect(fireEvent.keyDown(document.body, { key: "+" })).toBe(true);
      expect(fireEvent.keyDown(document.body, { key: "ArrowRight" })).toBe(true);
      expect(fireEvent.keyDown(viewport, { key: "+", ctrlKey: true })).toBe(true);
      expect(fireEvent.keyDown(viewport, { key: "0", metaKey: true })).toBe(true);
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1.5)");
    });

    it("reclamps on resize and image load, then releases observers, wheel and pointer capture", () => {
      let onResize: (() => void) | undefined;
      const observe = vi.fn();
      const disconnect = vi.fn();
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: () => void) { onResize = callback; }
        observe = observe;
        disconnect = disconnect;
      });
      const { viewport, image, unmount } = renderImage();
      const captured = new Set<number>();
      viewport.setPointerCapture = (id) => { captured.add(id); };
      viewport.hasPointerCapture = (id) => captured.has(id);
      const release = vi.fn((id: number) => { captured.delete(id); });
      viewport.releasePointerCapture = release;
      expect(observe).toHaveBeenCalledWith(viewport);
      fireEvent.doubleClick(viewport, { clientX: 400, clientY: 300 });
      fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, clientX: 400, clientY: 300 });
      fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 9000, clientY: 9000 });
      expect(image.style.transform).toBe("translate3d(400px, 300px, 0) scale(2)");
      Object.defineProperties(viewport, { clientWidth: { value: 1200 }, clientHeight: { value: 900 } });
      act(() => onResize?.());
      expect(image.style.transform).toBe("translate3d(200px, 150px, 0) scale(2)");
      Object.defineProperties(image, { offsetWidth: { value: 500 }, offsetHeight: { value: 400 } });
      fireEvent.load(image);
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(2)");
      unmount();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith(1);
      expect(wheel(viewport, -50)).toBe(true);
    });

    it("keeps ArrowLeft/ArrowRight on gallery navigation when zoomed, supports direct wheel zoom and image download, and keeps +/-/0 active", () => {
      const images = [{ url: "data:image/png;base64,a", name: "A.png" }, { url: "data:image/png;base64,b", name: "B.png" }, { url: "data:image/png;base64,c", name: "C.png" }];
      const onIndexChange = vi.fn();
      const onOpenChange = vi.fn();
      render(<ImageLightbox images={images} index={1} onIndexChange={onIndexChange} onOpenChange={onOpenChange} />);
      const viewport = screen.getByTestId("image-zoom-viewport");
      const image = within(screen.getByRole("dialog")).getByRole("img", { name: "B.png" });
      Object.defineProperties(viewport, { clientWidth: { value: 800, configurable: true }, clientHeight: { value: 600, configurable: true } });
      Object.defineProperties(image, { offsetWidth: { value: 800, configurable: true }, offsetHeight: { value: 600, configurable: true } });
      viewport.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);

      const download = screen.getByRole("link", { name: "Download image" });
      expect(download).toHaveAttribute("href", "data:image/png;base64,b");
      expect(download).toHaveAttribute("download", "B.png");
      download.addEventListener("click", (event) => event.preventDefault(), { once: true });
      fireEvent.click(download);
      expect(onOpenChange).not.toHaveBeenCalled();

      fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
      fireEvent.keyDown(window, { key: "ArrowRight", metaKey: true });
      expect(onIndexChange).not.toHaveBeenCalled();

      fireEvent.keyDown(window, { key: "ArrowLeft" });
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(onIndexChange.mock.calls).toEqual([[0], [2]]);
      onIndexChange.mockClear();

      expect(wheel(viewport, -100, false)).toBe(false);
      expect(image.style.transform).toContain(`scale(${Math.exp(0.4)})`);
      expect(wheel(viewport, 100, false)).toBe(false);
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");

      const zoomIn = screen.getByRole("button", { name: "Zoom in" });
      zoomIn.focus();
      fireEvent.click(zoomIn);
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");

      fireEvent.keyDown(zoomIn, { key: "ArrowRight" });
      fireEvent.keyDown(zoomIn, { key: "ArrowLeft" });
      expect(onIndexChange.mock.calls).toEqual([[2], [0]]);
      expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1.5)");

      fireEvent.keyDown(zoomIn, { key: "ArrowDown" });
      expect(image.style.transform).toBe("translate3d(0px, -40px, 0) scale(1.5)");

      fireEvent.keyDown(zoomIn, { key: "+" });
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("225%");
      fireEvent.keyDown(zoomIn, { key: "-" });
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
      fireEvent.keyDown(zoomIn, { key: "0" });
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("100%");
    });

    it("shows loading, error, and retry states, disables zoom controls on error, and closes on unzoomed backdrop clicks", () => {
      const onOpenChange = vi.fn();
      render(
        <ImageLightbox
          images={[{ url: "/api/media/sign/broken.png", name: "broken.png" }]}
          index={0}
          onIndexChange={() => {}}
          onOpenChange={onOpenChange}
        />,
      );

      const dialog = screen.getByRole("dialog");
      expect(within(dialog).getByRole("status")).toBeInTheDocument();

      const img = within(dialog).getByRole("img", { name: "broken.png" });
      fireEvent.error(img);

      expect(within(dialog).getByRole("alert")).toHaveTextContent("Attachment unavailable");
      expect(within(dialog).getByRole("button", { name: "Zoom in" })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Zoom out" })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Fit image" })).toBeDisabled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
      expect(within(dialog).getByRole("status")).toBeInTheDocument();

      const retriedImg = within(dialog).getByRole("img", { name: "broken.png" });
      fireEvent.load(retriedImg);
      expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();

      fireEvent.click(retriedImg);
      expect(onOpenChange).not.toHaveBeenCalled();

      const viewport = screen.getByTestId("image-zoom-viewport");
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      fireEvent.click(viewport);
      expect(onOpenChange).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Fit image" }));
      fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 40, clientY: 10 });
      fireEvent.pointerUp(viewport, { pointerId: 1, clientX: 40, clientY: 10 });
      fireEvent.click(viewport);
      expect(onOpenChange).not.toHaveBeenCalled();

      fireEvent.pointerDown(viewport, { pointerId: 2, button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerUp(viewport, { pointerId: 2, clientX: 10, clientY: 10 });
      fireEvent.click(viewport);
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it("resets zoom when switching images and reopening the lightbox", () => {
      const images = [{ url: "data:image/png;base64,a", name: "A" }, { url: "data:image/png;base64,b", name: "B" }];
      const view = (index: number | null) => <ImageLightbox images={images} index={index} onIndexChange={() => {}} onOpenChange={() => {}} />;
      const { rerender } = render(view(0));
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
      rerender(view(1));
      expect(within(screen.getByRole("dialog")).getByRole("img", { name: "B" }).style.transform).toContain("scale(1)");
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      rerender(view(null));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      rerender(view(1));
      expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("100%");
    });
  });
});

describe("attachment-tile", () => {
  beforeAll(preloadMarkdownText);

  describe("video attachments", () => {
    it("reserves the signed display ratio before metadata and keeps the native player", () => {
      const url = "/api/media/sig/movie#nb-size=360x640";
      const { container, rerender } = render(<AttachmentTile attachment={{ kind: "video", url }} />);
      const player = container.querySelector("video")!;
      expect(player.style.aspectRatio).toBe("360 / 640");
      expect(player).toHaveAttribute("src", url);
      expect(player).toHaveAttribute("controls");
      expect(player).toHaveAttribute("preload", "metadata");
      rerender(<AttachmentTile inline variant="compact" attachment={{ kind: "video", url: "/api/media/sig/legacy" }} />);
      expect(container.querySelector("video")).toHaveClass("aspect-video", "object-contain");
    });
  });

  describe("attachment download cards", () => {
    it("keeps a download-only card in an unrelated WebView2 host", async () => {
      const postMessage = vi.fn();
      vi.stubGlobal("chrome", { webview: { postMessage } });
      try {
        render(<AttachmentTile attachment={{ kind: "file", name: "report.pdf", url: "/api/media/signed/report", document: "ticket" }} />);
        await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "report.pdf" }));
        expect(postMessage).not.toHaveBeenCalled();
        expect(screen.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("download", "report.pdf");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each(["WebKit", "WebView2"])("hands a local ticket to %s while keeping Save As separate", async (engine) => {
      const postMessage = vi.fn().mockResolvedValue(true);
      if (engine === "WebKit") {
        vi.stubGlobal("webkit", { messageHandlers: { nanobotDocument: { postMessage } } });
      } else {
        vi.stubGlobal("chrome", { webview: { postMessage } });
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Edge nanobot-documents/1");
      }
      try {
        const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
        const file = { kind: "file" as const, name: "花城 广州.pptx", url: "/api/media/signed/deck", document: "ticket" };
        const { rerender } = render(<AttachmentTile attachment={toMediaAttachment(file)} />);
        await user.click(screen.getByRole("button", { name: file.name }));
        expect(postMessage).toHaveBeenCalledWith(engine === "WebKit" ? "ticket" : { nanobotDocument: "ticket" });
        const save = screen.getByRole("link", { name: "Download 花城 广州.pptx" });
        expect(save).toHaveAttribute("download", file.name);
        await user.pointer({ target: save, keys: "[MouseRight]" });
        expect(postMessage).toHaveBeenCalledTimes(2);
        rerender(<AttachmentTile attachment={{ ...file, url: "/api/media/local/remote" }} />);
        await user.click(screen.getByRole("button", { name: file.name }));
        expect(postMessage).toHaveBeenCalledTimes(2);
        rerender(<AttachmentTile attachment={{ ...file, document: undefined }} />);
        await user.click(screen.getByRole("button", { name: file.name }));
        expect(postMessage).toHaveBeenCalledTimes(2);
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    });

    it("keeps named download actions distinct and shows the file extension", () => {
      render(<>
        <AttachmentTile attachment={{ kind: "file", name: "猫咪图鉴完整包.ZiP", url: "/api/media/signed/archive" }} />
        <AttachmentTile attachment={{ kind: "file", name: "source.tar.gz", url: "/api/media/signed/source" }} />
      </>);

      const archive = screen.getByRole("link", { name: "Download 猫咪图鉴完整包.ZiP" });
      expect(archive).toHaveAttribute("download", "猫咪图鉴完整包.ZiP");
      expect(archive).toHaveAttribute("href", "/api/media/signed/archive");
      expect(archive).toHaveAttribute("title", "猫咪图鉴完整包.ZiP");
      expect(archive.closest("[data-file-attachment]")).toHaveTextContent("zip");
      expect(archive.querySelector('[data-icon="download"]')).toHaveAttribute("aria-hidden", "true");
      expect(screen.getByRole("link", { name: "Download source.tar.gz" }).closest("[data-file-attachment]")).toHaveTextContent("tar.gz");
    });

    it("changes a pending file to a download only after its URL arrives", () => {
      const attachment = { kind: "file" as const, name: "report.pdf" };
      const { rerender } = render(<AttachmentTile attachment={attachment} pending />);
      expect(screen.getByText("Sending")).toBeVisible();
      expect(screen.queryByRole("link")).not.toBeInTheDocument();

      rerender(<AttachmentTile attachment={{ ...attachment, url: "/api/media/signed/report" }} />);
      expect(screen.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("href", "/api/media/signed/report");
      expect(screen.getByText("pdf")).toBeVisible();

      rerender(<AttachmentTile attachment={attachment} />);
      expect(screen.getByText("Attachment unavailable")).toBeVisible();
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    });

    it("keeps unnamed and extensionless attachments identifiable", () => {
      render(<>
        <AttachmentTile attachment={{ kind: "file", url: "/api/media/signed/archive.zip?signature=example#payload.txt" }} />
        <AttachmentTile attachment={{ kind: "file", name: "LICENSE", url: "/api/media/signed/license" }} />
      </>);
      const unnamed = screen.getByRole("link", { name: "Download File attachment" });
      expect(unnamed).toHaveAttribute("download", "File attachment");
      expect(unnamed.closest("[data-file-attachment]")).toHaveTextContent("zip");
      expect(screen.getByRole("link", { name: "Download LICENSE" }).closest("[data-file-attachment]")).toHaveTextContent("File attachment");
    });
  });

  describe("delivered file type cards", () => {
    it.each(["user", "assistant"] as const)("keeps %s file information and named downloads separate", async (role) => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const { container } = render(<MessageBubble message={{ id: `files-${role}`, role, content: "Files ready", createdAt: 1,
        media: [
          { kind: "file", name: "render-config.json", url: "/api/media/signed/first" },
          { kind: "file", name: "another-config.json", url: "/api/media/signed/second" },
        ] }} />);
      const cards = container.querySelectorAll("[data-file-attachment]");
      expect(Array.from(cards).map((card) => card.textContent)).toEqual([
        "render-config.jsonjson",
        "another-config.jsonjson",
      ]);
      const first = within(cards[0] as HTMLElement);
      const download = first.getByRole("link", { name: "Download render-config.json" });
      expect(download).toHaveAttribute("href", "/api/media/signed/first");
      expect(download).toHaveAttribute("download", "render-config.json");
      await user.click(first.getByRole("button", { name: "render-config.json" }));
      expect(await screen.findByRole("dialog", { name: "render-config.json" })).toHaveTextContent("render-config.json");
      await user.keyboard("{Escape}");
      expect(first.getByRole("button", { name: "render-config.json" })).toHaveFocus();
      expect(within(cards[1] as HTMLElement).getByRole("link", { name: "Download another-config.json" })).toHaveAttribute("href", "/api/media/signed/second");
    });

    it("distinguishes multiple PDF documents by real filename in compact horizontal cards while keeping video fallback square", () => {
      const { container } = render(<>
        <AttachmentTile attachment={{ kind: "file", name: "PRD_Spec.pdf", url: "/api/media/signed/prd" }} />
        <AttachmentTile attachment={{ kind: "file", name: "Budget_2026.pdf", url: "/api/media/signed/budget" }} />
        <AttachmentTile attachment={{ kind: "video", name: "demo.mp4" }} />
      </>);

      const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-file-attachment]"));
      expect(cards).toHaveLength(3);
      expect(cards[0]).toHaveClass("w-44");
      expect(cards[0]).toHaveTextContent("PRD_Spec.pdf");
      expect(cards[0]).toHaveTextContent("pdf");
      expect(cards[1]).toHaveClass("w-44");
      expect(cards[1]).toHaveTextContent("Budget_2026.pdf");
      expect(cards[2]).toHaveClass("w-24");
    });

    it("keeps a file link inside its paragraph instead of extracting it into an attachment card", async () => {
      const { container } = render(<MessageBubble message={{ id: "inline-file", role: "assistant", createdAt: 1,
        content: "Before [notes.txt](https://example.com/notes.txt) after.",
        media: [{ kind: "file", name: "report.pdf", url: "/api/media/signed/report" }] }} />);
      const link = await screen.findByRole("link", { name: "notes.txt" });
      expect(link.closest("p")).toHaveTextContent("Before notes.txt after.");
      expect(link).toHaveAttribute("href", "https://example.com/notes.txt");
      expect(container.querySelectorAll("[data-file-attachment]")).toHaveLength(1);
      expect(screen.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("download", "report.pdf");
    });
  });
});

describe("file-reference-icon", () => {
  describe("shared file icons", () => {
    it("uses a consistent monochrome file-family icon across file extensions", () => {
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["chart.png", "file-image"],
        ["chart.svg", "file-image"],
        ["chart.avif", "file-image"],
        ["index.html", "file-code"],
        ["styles.css", "file-code"],
        ["app.js", "file-code"],
        ["app.ts", "file-code"],
        ["app#draft.ts", "file-code"],
        ["app.tsx", "file-code"],
        ["script.py", "file-code"],
        ["analysis.ipynb", "file-code"],
        ["DATA.JSON", "file-json"],
        ["README.md", "file-text"],
        ["notes.txt", "file-text"],
        ["build.log", "file-text"],
        ["demo.mp4", "file-video"],
        ["https://files.example.com/demo.mp4?signature=abc#download.zip", "file-video"],
        ["archive.zip", "file-archive"],
        ["backup.tar.gz", "file-archive"],
        ["voice.mp3", "file-audio"],
        ["recording.flac", "file-audio"],
        ["REPORT#2.PDF", "file-text"],
        ["proposal.docx", "file-text"],
        ["budget.xlsx", "file-spreadsheet"],
        ["results.csv", "file-spreadsheet"],
        ["slides.pptx", "file-chart"],
        ["slides.odp", "file-chart"],
        ["payload.bin", "file"],
      ];

      for (const [path, icon] of cases) {
        const { container } = render(<FileReferenceIcon kind={fileKindForPath(path)} />);
        const svg = container.querySelector("svg")!;
        expect(svg, path).toHaveAttribute("data-icon", icon);
        expect(svg, path).toHaveAttribute("viewBox", "0 0 16 16");
        expect(svg, path).toHaveAttribute("stroke", "currentColor");
        expect(svg, path).toHaveAttribute("stroke-width", "1.25");
        expect(svg, path).toHaveAttribute("fill", "none");
        expect(svg, path).toHaveAttribute("aria-hidden", "true");
        expect(svg, path).toHaveClass("h-[1em]", "w-[1em]", "shrink-0");
        expect(svg.querySelector("text, [fill], [stroke]"), path).toBeNull();
        cleanup();
      }
    });

    it("shares reply and tab glyphs while keeping attachment type cards and actions distinct", () => {
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["chart.png", "png"],
        ["index.html", "html"],
        ["DATA.JSON", "json"],
        ["script.py", "py"],
        ["notes.md", "md"],
        ["archive.zip", "zip"],
        ["report.pdf", "pdf"],
        ["budget.xlsx", "xlsx"],
        ["slides.pptx", "pptx"],
        ["song.mp3", "mp3"],
      ];

      for (const [path, type] of cases) {
        const open = vi.fn();
        const references = render(<>
          <FileReferenceChip path={path} onOpen={open} />
          <PreviewPane tabs={[{ id: path, value: path }]} activeId={path}
            width={544} isClosing={false} onSelect={() => {}} onCloseTab={() => {}}
            onClose={() => {}} onResizeStart={() => {}}><p>Preview</p></PreviewPane>
        </>);
        const attachments = render(<AttachmentTile attachment={{ kind: "file", name: path, url: `/download/${path}` }} />);
        const reference = within(references.container).getByRole("button", { name: path });
        const tab = within(references.container).getByRole("tab", { name: path });
        const information = within(attachments.container).getByRole("button", { name: path });
        const download = within(attachments.container).getByRole("link", { name: `Download ${path}` });
        const glyph = reference.querySelector("svg")!.innerHTML;
        expect(tab.querySelector("svg")!.innerHTML, path).toBe(glyph);
        expect(tab.querySelector("svg"), path).toHaveClass("size-3.5");
        expect(tab.querySelector("svg"), path).not.toHaveClass("translate-y-[0.12em]");
        expect(within(information).getByText(type), path).toBeVisible();
        expect(information.querySelector("svg"), path).toHaveAttribute("data-icon", "file-text");
        expect(download.querySelector("svg"), path).toHaveAttribute("data-icon", "download");
        expect(download.querySelector("svg"), path).toHaveClass("size-4");
        expect(download, path).toHaveAttribute("href", `/download/${path}`);
        expect(download, path).toHaveAttribute("download", path);
        fireEvent.click(reference);
        expect(open, path).toHaveBeenCalledWith(path);
        fireEvent.click(information);
        expect(screen.getByRole("dialog", { name: path }), path).toHaveTextContent(path);
        expect(open, path).toHaveBeenCalledTimes(1);
        cleanup();
      }
    });

    it("keeps iconless activity references keyboard-operable and retains unavailable media attachment identity", () => {
      const open = vi.fn();
      render(<FileReferenceChip path="src/app.tsx" previewPath="/repo/src/app.tsx"
        display="path" showIcon={false} onOpen={open} />);

      const reference = screen.getByRole("button", { name: "src/app.tsx" });
      expect(reference).toHaveClass("text-content-link", "hover:text-content-link-hover");
      expect(reference).toHaveTextContent("src/app.tsx");
      expect(reference.querySelector("svg")).toBeNull();
      expect(reference).toHaveAttribute("tabindex", "0");
      fireEvent.keyDown(reference, { key: "Enter" });
      expect(open).toHaveBeenCalledWith("/repo/src/app.tsx");
      cleanup();

      for (const [kind, label] of [
        ["image", "Image attachment"],
        ["video", "Video attachment"],
      ] as const) {
        render(<AttachmentTile attachment={{ kind, name: "Unavailable" }} />);
        const information = screen.getByRole("button", { name: "Unavailable" });
        expect(within(information).getByText(label), kind).toBeVisible();
        expect(information, kind).toHaveAccessibleDescription("Attachment unavailable");
        expect(screen.queryByRole("link"), kind).not.toBeInTheDocument();
        expect(screen.getByText("Attachment unavailable"), kind).toBeVisible();
        cleanup();
      }
    });
  });
});

describe("preview-pane", () => {
  describe("preview tabs", () => {
    it("reuses a gateway-resolved file without merging same-named files or sessions", () => {
      const store = new FilePreviewStore();
      store.open("a", "reports/REPORT.md");
      store.resolveFile("a", "reports/REPORT.md", "/workspace/reports/REPORT.md");
      store.open("a", "/workspace/reports/./details.md");
      store.resolveFile("a", "/workspace/reports/./details.md", "/workspace/reports/details.md");
      store.update("a", { width: 620 });
      store.open("a", "/workspace/reports/./REPORT.md");
      store.resolveFile("a", "/workspace/reports/./REPORT.md", "/workspace/reports/REPORT.md");
      expect(store.get("a").tabs.map(tab => tab.value)).toEqual([
        "reports/REPORT.md", "/workspace/reports/./details.md",
      ]);
      expect(store.get("a")).toMatchObject({ activeId: "file:reports/REPORT.md", width: 620 });
      store.open("a", "archive/REPORT.md");
      store.resolveFile("a", "archive/REPORT.md", "/workspace/archive/REPORT.md");
      store.open("b", "reports/REPORT.md");
      store.resolveFile("b", "reports/REPORT.md", "/workspace/reports/REPORT.md");
      expect(store.get("a").tabs).toHaveLength(3);
      expect(store.get("b").tabs).toHaveLength(1);
    });

    it("deduplicates targets, keeps selection and width per session, and closes neighboring tabs", () => {
      const store = new FilePreviewStore();
      const storage = vi.spyOn(Storage.prototype, "setItem");
      store.open("a", "chart.png");
      store.open("a", "index.html");
      store.open("a", "data.json");
      store.update("a", { width: 620 });
      store.open("a", "index.html");
      expect(store.get("a").tabs).toHaveLength(3);
      expect(store.get("a").activeId).toBe("file:index.html");
      store.closeTab("a", "file:chart.png");
      expect(store.get("a").activeId).toBe("file:index.html");
      store.closeTab("a", "file:index.html");
      expect(store.get("a").activeId).toBe("file:data.json");
      store.select("a", "missing");
      store.closeTab("a", "missing");
      expect(store.get("a").activeId).toBe("file:data.json");
      store.open("b", "other.txt");
      expect(store.get("a").width).toBe(620);
      store.closeTab("a", "file:data.json");
      expect(store.get("a")).toMatchObject({ tabs: [], activeId: null, width: 620 });
      expect(store.get("b").tabs).toHaveLength(1);
      store.open("a", "chart.png");
      store.close("a");
      expect(store.get("a")).toMatchObject({ tabs: [], activeId: null, width: 620 });
      store.delete("b");
      store.clear();
      expect(store.get("a").tabs).toEqual([]);
      expect(store.get("b").tabs).toEqual([]);
      expect(storage).not.toHaveBeenCalled();
      storage.mockRestore();
    });

    it("keeps one shell, supports keyboard tabs and close buttons, and never reloads the same tab", async () => {
      const store = new FilePreviewStore();
      store.open("a", "chart.png");
      store.open("a", "index.html");
      store.open("a", "data.json");
      function View() {
        const { state, selectTab, closeTab, close } = useFilePreviewState("a", store);
        return state.activeId ? <PreviewPane tabs={state.tabs} activeId={state.activeId} width={544}
          isClosing={false} onSelect={selectTab} onCloseTab={closeTab} onClose={close} onResizeStart={() => {}}>
          <p>{state.activeId}</p>
        </PreviewPane> : null;
      }
      render(<View />);
      const shell = screen.getByTestId("preview-pane");
      const highlight = screen.getByTestId("preview-tabs-selection-highlight");
      expect(highlight).toHaveAttribute("data-active-id", "file:data.json");
      expect(highlight).toHaveClass("sidebar-selection-highlight", "bg-[var(--control-active-fill)]");
      await waitFor(() => expect(shell.style.getPropertyValue("--file-preview-slot-width")).toBe("544px"));
      fireEvent.click(screen.getByRole("tab", { name: "chart.png" }));
      expect(screen.getByTestId("preview-pane")).toBe(shell);
      expect(screen.getByTestId("preview-tabs-selection-highlight")).toBe(highlight);
      expect(highlight).toHaveAttribute("data-active-id", "file:chart.png");
      expect(shell.style.getPropertyValue("--file-preview-slot-width")).toBe("544px");
      expect(screen.getByRole("tabpanel")).toHaveTextContent("file:chart.png");
      fireEvent.keyDown(screen.getByRole("tab", { name: "chart.png" }), { key: "ArrowRight" });
      expect(screen.getByRole("tab", { name: "index.html" })).toHaveFocus();
      expect(screen.getByRole("tab", { name: "index.html" })).toHaveAttribute("aria-selected", "true");
      act(() => store.open("a", "index.html"));
      expect(screen.getAllByRole("tab")).toHaveLength(3);
      fireEvent.keyDown(screen.getByRole("tab", { name: "index.html" }), { key: "Delete" });
      expect(screen.queryByRole("tab", { name: "index.html" })).not.toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "data.json" })).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Close chart.png" }));
      expect(screen.getByRole("tab", { name: "data.json" })).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByRole("button", { name: "Close preview pane" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Close data.json" }));
      expect(screen.queryByTestId("preview-pane")).not.toBeInTheDocument();
    });

    it("reveals the whole active tab including its close button after the tab strip resizes", () => {
      let resize: (() => void) | undefined;
      const observe = vi.fn();
      const disconnect = vi.fn();
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: () => void) { resize = callback; }
        observe = observe;
        disconnect = disconnect;
      });
      try {
        const tab = { id: "file:chart.png", value: "chart.png" };
        const view = render(<PreviewPane tabs={[tab]} activeId={tab.id} width={544} isClosing={false}
          onSelect={() => {}} onCloseTab={() => {}} onClose={() => {}} onResizeStart={() => {}}>
          <p>Preview</p>
        </PreviewPane>);
        const wholeTab = screen.getByRole("tab", { name: "chart.png" }).parentElement!;
        const reveal = vi.fn();
        wholeTab.scrollIntoView = reveal;
        expect(wholeTab).toContainElement(screen.getByRole("button", { name: "Close chart.png" }));
        expect(observe).toHaveBeenCalledWith(screen.getByRole("tablist"));
        act(() => resize?.());
        expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
        view.unmount();
        expect(disconnect).toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("moves focus into narrow overlay previews and restores opener focus on close", () => {
      const originalInnerWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { value: 640, configurable: true });
      try {
        const store = new FilePreviewStore();
        function Harness() {
          const { state, openFile, selectTab, closeTab, close } = useFilePreviewState("a", store);
          return (
            <div>
              <button type="button" onClick={() => openFile("notes.md")}>Open notes.md</button>
              {state.activeId ? (
                <PreviewPane
                  tabs={state.tabs}
                  activeId={state.activeId}
                  width={544}
                  isClosing={false}
                  onSelect={selectTab}
                  onCloseTab={closeTab}
                  onClose={close}
                  onResizeStart={() => {}}
                >
                  <p>Preview body</p>
                </PreviewPane>
              ) : null}
            </div>
          );
        }

        render(<Harness />);
        const trigger = screen.getByRole("button", { name: "Open notes.md" });
        trigger.focus();
        fireEvent.click(trigger);

        expect(screen.getByRole("tab", { name: "notes.md" })).toHaveFocus();

        fireEvent.click(screen.getByRole("button", { name: "Close notes.md" }));
        expect(screen.queryByTestId("preview-pane")).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
      } finally {
        Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true });
      }
    });

    it("defers focus restoration until narrow overlay close animation ends and opener becomes visible again", () => {
      const originalInnerWidth = window.innerWidth;
      Object.defineProperty(window, "innerWidth", { value: 640, configurable: true });
      try {
        function NarrowAnimatedHarness({ phase }: { phase: "closed" | "open" | "closing" }) {
          const covered = phase !== "closed";
          return (
            <div>
              <div style={{ visibility: covered ? "hidden" : "visible" }}>
                <button type="button">Open report.md</button>
              </div>
              {covered ? (
                <PreviewPane
                  tabs={[{ id: "file:report.md", value: "report.md" }]}
                  activeId="file:report.md"
                  width={544}
                  isClosing={phase === "closing"}
                  onSelect={() => {}}
                  onCloseTab={() => {}}
                  onClose={() => {}}
                  onResizeStart={() => {}}
                >
                  <p>Report body</p>
                </PreviewPane>
              ) : null}
            </div>
          );
        }

        const { rerender } = render(<NarrowAnimatedHarness phase="closed" />);
        const trigger = screen.getByRole("button", { name: "Open report.md" });
        trigger.focus();
        expect(trigger).toHaveFocus();

        rerender(<NarrowAnimatedHarness phase="open" />);
        expect(screen.getByRole("tab", { name: "report.md" })).toHaveFocus();

        rerender(<NarrowAnimatedHarness phase="closing" />);
        expect(trigger).not.toHaveFocus();

        rerender(<NarrowAnimatedHarness phase="closed" />);
        expect(screen.queryByTestId("preview-pane")).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
      } finally {
        Object.defineProperty(window, "innerWidth", { value: originalInnerWidth, configurable: true });
      }
    });

    it("supports WAI-ARIA keyboard resizing and ignores non-primary or mismatched pointers", () => {
      function ResizableHarness() {
        const shellRef = useRef<HTMLDivElement>(null);
        const [storedWidth, setStoredWidth] = useState(500);
        const { width, panelRef, startResize } = useFilePreviewResize(shellRef, true, storedWidth, setStoredWidth);
        return (
          <div ref={shellRef} data-testid="shell">
            <PreviewPane
              tabs={[{ id: "file:app.ts", value: "app.ts" }]}
              activeId="file:app.ts"
              width={width}
              isClosing={false}
              onSelect={() => {}}
              onCloseTab={() => {}}
              onClose={() => {}}
              panelRef={panelRef}
              onResizeStart={startResize}
            >
              <p>Code</p>
            </PreviewPane>
          </div>
        );
      }

      render(<ResizableHarness />);
      const shell = screen.getByTestId("shell");
      shell.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 800);
      fireEvent(window, new Event("resize"));

      const separator = screen.getByRole("separator", { name: "Resize file preview" });
      expect(separator).toHaveAttribute("aria-orientation", "vertical");
      expect(separator).toHaveAttribute("aria-valuemin", "360");
      expect(separator).toHaveAttribute("aria-valuemax", "860");
      expect(separator).toHaveAttribute("aria-valuenow", "500");

      fireEvent.keyDown(separator, { key: "ArrowLeft" });
      expect(separator).toHaveAttribute("aria-valuenow", "524");
      fireEvent.keyDown(separator, { key: "ArrowRight" });
      expect(separator).toHaveAttribute("aria-valuenow", "500");
      fireEvent.keyDown(separator, { key: "Home" });
      expect(separator).toHaveAttribute("aria-valuenow", "360");
      fireEvent.keyDown(separator, { key: "End" });
      expect(separator).toHaveAttribute("aria-valuenow", "860");

      fireEvent.pointerDown(separator, { button: 2, pointerId: 10, clientX: 700 });
      expect(document.body.style.cursor).not.toBe("col-resize");
      fireEvent.pointerMove(window, { pointerId: 10, clientX: 600 });
      expect(separator).toHaveAttribute("aria-valuenow", "860");

      fireEvent.pointerDown(separator, { button: 0, pointerId: 1, clientX: 780 });
      expect(document.body.style.cursor).toBe("col-resize");
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 500 });
      fireEvent.pointerUp(window, { pointerId: 2, clientX: 500 });
      expect(document.body.style.cursor).toBe("col-resize");
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 680 });
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 680 });
      expect(document.body.style.cursor).toBe("");
      expect(separator).toHaveAttribute("aria-valuenow", "600");
    });
  });
});
