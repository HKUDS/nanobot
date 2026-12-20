import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ImageLightbox } from "@/components/ImageLightbox";
import { ImageViewport } from "@/components/ui/image-viewport";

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

  it("pans with focused arrow keys within the image bounds", () => {
    const { viewport, image } = renderImage();
    viewport.focus();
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

  it("navigates at 1x, pans with arrow keys when zoomed, keeps +/-/0 active after toolbar focus, and ignores modifier navigation combos", () => {
    const images = [{ url: "data:image/png;base64,a", name: "A" }, { url: "data:image/png;base64,b", name: "B" }, { url: "data:image/png;base64,c", name: "C" }];
    const onIndexChange = vi.fn();
    render(<ImageLightbox images={images} index={1} onIndexChange={onIndexChange} onOpenChange={() => {}} />);
    const viewport = screen.getByTestId("image-zoom-viewport");
    const image = within(screen.getByRole("dialog")).getByRole("img", { name: "B" });
    Object.defineProperties(viewport, { clientWidth: { value: 800, configurable: true }, clientHeight: { value: 600, configurable: true } });
    Object.defineProperties(image, { offsetWidth: { value: 800, configurable: true }, offsetHeight: { value: 600, configurable: true } });

    // Modifier-key arrow shortcuts belong to browser history navigation.
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(window, { key: "ArrowRight", metaKey: true });
    expect(onIndexChange).not.toHaveBeenCalled();

    // Unzoomed gallery navigates with plain Left/Right arrows.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onIndexChange.mock.calls).toEqual([[0], [2]]);
    onIndexChange.mockClear();

    // After clicking a toolbar button, dialog-wide +/-/0 and zoomed arrow panning still work.
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    zoomIn.focus();
    fireEvent.click(zoomIn);
    expect(screen.getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");

    fireEvent.keyDown(zoomIn, { key: "ArrowRight" });
    fireEvent.keyDown(zoomIn, { key: "ArrowDown" });
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(image.style.transform).toBe("translate3d(-40px, -40px, 0) scale(1.5)");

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

    // Retry clears error and mounts a fresh image element.
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("status")).toBeInTheDocument();

    const retriedImg = within(dialog).getByRole("img", { name: "broken.png" });
    fireEvent.load(retriedImg);
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();

    // Clicking the image does not close the lightbox; clicking the backdrop at 1x does.
    fireEvent.click(retriedImg);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Zoomed backdrop clicks do not close the lightbox.
    const viewport = screen.getByTestId("image-zoom-viewport");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(viewport);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Dragging across the unzoomed backdrop does not close; a plain click does.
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
