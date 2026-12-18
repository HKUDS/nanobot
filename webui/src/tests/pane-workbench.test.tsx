import { createPortal } from "react-dom";
import { type ReactNode, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import {
  EMPTY_WORKBENCH_STATE,
  addWorkbenchPane,
  setWorkbenchLayout,
  setWorkbenchPaneLayoutOrder,
  workbenchTab,
  workbenchTabForPane,
} from "@/components/workbench/workbench-model";

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

function WorkbenchHarness({
  initialLayout = "columns",
  onPaneOrderChange = () => {},
  onSplitRatiosChange = () => {},
}: {
  initialLayout?: "columns" | "rows";
  onPaneOrderChange?: (paneKeys: string[]) => void;
  onSplitRatiosChange?: (splitRatios: number[]) => void;
} = {}) {
  const [activePaneKey, setActivePaneKey] = useState("beta");
  const [state, setState] = useState(() => {
    const initial = addWorkbenchPane(EMPTY_WORKBENCH_STATE, "alpha", "beta");
    const tabKey = workbenchTabForPane(initial, "alpha").tabKey;
    return setWorkbenchLayout(initial, tabKey, initialLayout);
  });
  const tabKey = workbenchTabForPane(state, "alpha").tabKey;
  const tab = workbenchTab(state, tabKey);
  if (!tab) return null;
  const titles: Record<string, string> = { alpha: "Alpha", beta: "Beta" };

  return (
    <PaneWorkbench
      panes={tab.layoutPaneKeys.map((key) => ({ key, title: titles[key] }))}
      activePaneKey={activePaneKey}
      layout={tab.layout}
      splitRatios={tab.splitRatios}
      showLayoutControl
      onActivatePane={setActivePaneKey}
      onAddPane={vi.fn()}
      onLayoutChange={(layout) => setState((current) => (
        setWorkbenchLayout(current, tabKey, layout)
      ))}
      onPaneOrderChange={(paneKeys) => {
        onPaneOrderChange(paneKeys);
        setState((current) => (
          setWorkbenchPaneLayoutOrder(current, tabKey, paneKeys)
        ));
      }}
      onSplitRatiosChange={onSplitRatiosChange}
      renderPane={(pane, context) => (
        <>
          <button type="button" data-multiple-panes={context.multiplePanes}>Focus {pane.title}</button>
          {context.headerPortalTarget && context.active ? createPortal(
            context.headerActions,
            context.headerPortalTarget,
          ) : null}
          {context.composerPortalTarget ? createPortal(
            <div hidden={!context.active}>
              <textarea aria-label={`Composer ${pane.title}`} />
            </div>,
            context.composerPortalTarget,
          ) : null}
        </>
      )}
    />
  );
}

function BspWorkbenchHarness() {
  const panes = ["alpha", "beta", "gamma", "delta"].map((key) => ({ key, title: key }));
  return (
    <PaneWorkbench
      panes={panes}
      activePaneKey="delta"
      layout="bsp"
      splitRatios={[]}
      showLayoutControl
      onActivatePane={vi.fn()}
      onAddPane={vi.fn()}
      onLayoutChange={vi.fn()}
      onPaneOrderChange={vi.fn()}
      onSplitRatiosChange={vi.fn()}
      renderPane={(pane) => <span>{pane.title}</span>}
    />
  );
}

describe("PaneWorkbench", () => {
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalAnimate = HTMLElement.prototype.animate;
  const animate = vi.fn(() => ({
    addEventListener: vi.fn(),
    cancel: vi.fn(),
  }) as unknown as Animation);

  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
    HTMLElement.prototype.animate = animate;
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.dataset.testid === "pane-grid") return rect(0, 0, 1000, 1000);
      if (!this.classList.contains("workbench-pane")) {
        return originalGetBoundingClientRect.call(this);
      }
      const layout = this.parentElement?.dataset.layout;
      const index = Array.from(this.parentElement?.children ?? []).indexOf(this);
      return layout === "rows"
        ? rect(0, index * 500, 1000, 500)
        : rect(index * 500, 0, 500, 1000);
    };
  });

  afterEach(() => {
    cleanup();
    HTMLElement.prototype.animate = originalAnimate;
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("keeps single conversation header and composer local and explains disabled add-pane control", async () => {
    const composer = <textarea aria-label="Composer Alpha" />;
    render(<PaneWorkbench panes={[{ key: "alpha", title: "Alpha" }]} activePaneKey="alpha"
      layout="columns" chrome showLayoutControl={false} onActivatePane={vi.fn()} onAddPane={vi.fn()}
      onLayoutChange={vi.fn()} onPaneOrderChange={vi.fn()}
      renderPane={(_pane, context) => {
        expect(context.headerPortalTarget).toBeUndefined();
        expect(context.multiplePanes).toBe(false);
        return <div data-testid="local-toolbar">
          {context.headerActions}
          {context.composerPortalTarget === undefined ? composer : context.composerPortalTarget
            ? createPortal(composer, context.composerPortalTarget) : null}
        </div>;
      }} />);
    expect(screen.getByTestId("workbench-header-host")).toBeEmptyDOMElement();
    const conversation = screen.getByTestId("local-toolbar");
    expect(within(conversation).getByRole("button", { name: "Add pane" })).toBeVisible();
    expect(within(conversation).getByRole("textbox", { name: "Composer Alpha" })).toBeVisible();
    cleanup();

    render(
      <PaneWorkbench
        panes={[{ key: "alpha", title: "Alpha" }]}
        activePaneKey="alpha"
        layout="columns"
        showLayoutControl={false}
        addPaneDisabled
        addPaneDisabledLabel="Maximum 4 panes"
        onActivatePane={vi.fn()}
        onAddPane={vi.fn()}
        onLayoutChange={vi.fn()}
        onPaneOrderChange={vi.fn()}
        renderPane={(_pane, context) => context.headerActions}
      />,
    );
    const addPane = screen.getByRole("button", { name: "Add pane" });
    expect(addPane).toBeDisabled();
    expect(addPane).not.toHaveAttribute("title");
    fireEvent.pointerMove(addPane.parentElement!, { pointerType: "mouse" });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Maximum 4 panes");
  });

  it("focuses panes without reordering and reorders via pointer drag and arrow keys", () => {
    render(<WorkbenchHarness />);
    const focusGrid = screen.getByTestId("pane-grid");
    expect(Array.from(focusGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
    expect(screen.getByRole("button", { name: "Focus Alpha" })).toHaveAttribute("data-multiple-panes", "true");
    expect(screen.getByRole("button", { name: "Focus Beta" })).toHaveAttribute("data-multiple-panes", "true");
    expect(within(screen.getByTestId("workbench-composer-host")).getByLabelText("Composer Beta")).toBeVisible();
    expect(screen.getByLabelText("Composer Alpha")).not.toBeVisible();
    fireEvent.pointerDown(within(screen.getByRole("region", { name: "Alpha" })).getByRole("button", { name: "Focus Alpha" }));
    expect(Array.from(focusGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
    expect(screen.getByLabelText("Composer Alpha")).toBeVisible();
    expect(screen.getByLabelText("Composer Beta")).not.toBeVisible();
    cleanup();

    const onHorizontalOrder = vi.fn();
    render(<WorkbenchHarness onPaneOrderChange={onHorizontalOrder} />);
    const colGrid = screen.getByTestId("pane-grid");
    const colHandle = screen.getByRole("button", { name: "Move Beta pane" });
    expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
    fireEvent.pointerDown(colHandle, { button: 0, pointerId: 1, clientX: 750, clientY: 990 });
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 250, clientY: 500 });
    expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
    expect(onHorizontalOrder).toHaveBeenCalledOnce();
    expect(onHorizontalOrder).toHaveBeenCalledWith(["beta", "alpha"]);
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 750, clientY: 500 });
    expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
    expect(onHorizontalOrder).toHaveBeenLastCalledWith(["alpha", "beta"]);
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 750, clientY: 500 });
    expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
    expect(onHorizontalOrder).toHaveBeenCalledTimes(2);
    cleanup();

    const onVerticalOrder = vi.fn();
    render(<WorkbenchHarness initialLayout="rows" onPaneOrderChange={onVerticalOrder} />);
    const rowGrid = screen.getByTestId("pane-grid");
    const rowHandle = screen.getByRole("button", { name: "Move Beta pane" });
    fireEvent.pointerDown(rowHandle, { button: 0, pointerId: 1, clientX: 500, clientY: 990 });
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 500, clientY: 250 });
    expect(Array.from(rowGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 500, clientY: 750 });
    expect(Array.from(rowGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
    expect(onVerticalOrder.mock.calls).toEqual([[["beta", "alpha"]], [["alpha", "beta"]]]);
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 500, clientY: 750 });
    cleanup();

    render(<WorkbenchHarness />);
    const keyHandle = screen.getByRole("button", { name: "Move Beta pane" });
    act(() => keyHandle.focus());
    expect(keyHandle).toHaveFocus();
    fireEvent.keyDown(keyHandle, { key: "ArrowLeft" });
    expect(Array.from(screen.getByTestId("pane-grid").children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
  });

  it("resizes pane boundaries via pointer drag and arrow keys", () => {
    const onPointerSplit = vi.fn();
    render(<WorkbenchHarness onSplitRatiosChange={onPointerSplit} />);
    const grid = screen.getByTestId("pane-grid");
    const separator = screen.getByRole("separator", { name: "Resize pane boundary 1" });
    fireEvent.pointerDown(separator, { button: 0, pointerId: 7, clientX: 500, clientY: 400 });
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 7, clientX: 700, clientY: 400 });
    expect(grid.style.gridTemplateColumns).toBe("minmax(0, 700fr) minmax(0, 300fr)");
    expect(onPointerSplit).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 700, clientY: 400 });
    expect(onPointerSplit).toHaveBeenCalledOnce();
    expect(onPointerSplit).toHaveBeenCalledWith([0.7]);
    cleanup();

    const onKeySplit = vi.fn();
    render(<WorkbenchHarness onSplitRatiosChange={onKeySplit} />);
    fireEvent.keyDown(screen.getByRole("separator", { name: "Resize pane boundary 1" }), { key: "ArrowLeft" });
    expect(onKeySplit).toHaveBeenCalledWith([0.47]);
  });

  it("switches layouts with animation, retargets panes smoothly, and lays out alternating BSP splits", async () => {
    render(<WorkbenchHarness />);
    const header = screen.getByTestId("workbench-header-host");
    expect(within(header).getAllByRole("button", { name: "Layout" })).toHaveLength(1);
    fireEvent.pointerDown(within(header).getByRole("button", { name: "Layout" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Rows" }));
    expect(screen.getByTestId("pane-grid")).toHaveAttribute("data-layout", "rows");
    await waitFor(() => expect(animate).toHaveBeenCalledTimes(2));

    fireEvent.pointerDown(within(header).getByRole("button", { name: "Layout" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "BSP" }));
    expect(screen.getByTestId("pane-grid")).toHaveAttribute("data-layout", "bsp");
    await waitFor(() => expect(animate).toHaveBeenCalledTimes(4));
    cleanup();
    animate.mockClear();

    const common = {
      layout: "columns" as const,
      showLayoutControl: false,
      onActivatePane: vi.fn(),
      onAddPane: vi.fn(),
      onLayoutChange: vi.fn(),
      onPaneOrderChange: vi.fn(),
      renderPane: (pane: { title: string }) => <span>{pane.title}</span>,
    };
    const { rerender } = render(
      <PaneWorkbench
        {...common}
        panes={[
          { key: "alpha", reactKey: "tab-root", title: "Alpha" },
          { key: "beta", reactKey: "pane:beta", title: "Beta" },
        ]}
        activePaneKey="alpha"
      />,
    );
    animate.mockClear();
    rerender(
      <PaneWorkbench
        {...common}
        panes={[
          { key: "beta", reactKey: "pane:beta", title: "Beta" },
          { key: "gamma", reactKey: "tab-root", title: "Gamma" },
        ]}
        activePaneKey="gamma"
      />,
    );
    await waitFor(() => expect(animate).toHaveBeenCalledWith(
      [
        { transform: "translate(-500px, 0px) scale(1, 1)" },
        { transform: "translate(0, 0) scale(1, 1)" },
      ],
      { duration: 260, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    ));
    cleanup();

    render(<BspWorkbenchHarness />);
    const alpha = screen.getByTestId("workbench-pane-alpha");
    const beta = screen.getByTestId("workbench-pane-beta");
    const gamma = screen.getByTestId("workbench-pane-gamma");
    const delta = screen.getByTestId("workbench-pane-delta");
    expect([alpha.style.gridColumn, alpha.style.gridRow]).toEqual(["1 / 2", "1 / 3"]);
    expect([beta.style.gridColumn, beta.style.gridRow]).toEqual(["2 / 4", "1 / 2"]);
    expect([gamma.style.gridColumn, gamma.style.gridRow]).toEqual(["2 / 3", "2 / 3"]);
    expect([delta.style.gridColumn, delta.style.gridRow]).toEqual(["3 / 4", "2 / 3"]);
  });

  it("renders only the active pane and hides workbench controls on mobile", () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.includes("max-width: 767px"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
    const panes = ["alpha", "beta", "gamma", "delta"].map((key) => ({ key, title: key }));
    const props = {
      panes,
      layout: "bsp" as const,
      showLayoutControl: true,
      onActivatePane: vi.fn(),
      onAddPane: vi.fn(),
      onLayoutChange: vi.fn(),
      onPaneOrderChange: vi.fn(),
      renderPane: (pane: { key: string; title: string }, context: {
        headerActions: ReactNode;
        multiplePanes: boolean;
        composerPortalTarget: HTMLElement | null | undefined;
      }) => <>{context.headerActions}<span data-multiple-panes={context.multiplePanes}>{pane.title}</span>
        {context.composerPortalTarget ? createPortal(
          <textarea aria-label={`Composer ${pane.title}`} />, context.composerPortalTarget,
        ) : null}
      </>,
    };

    const { rerender } = render(<PaneWorkbench {...props} activePaneKey="gamma" />);
    expect(screen.getByTestId("pane-grid").children).toHaveLength(1);
    expect(screen.getByTestId("workbench-pane-gamma")).toBeInTheDocument();
    expect(screen.getByText("gamma", { selector: "span" })).toHaveAttribute("data-multiple-panes", "false");
    expect(within(screen.getByTestId("workbench-composer-host")).getByRole("textbox", { name: "Composer gamma" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Layout" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add pane" })).not.toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();

    rerender(<PaneWorkbench {...props} activePaneKey="delta" />);
    expect(screen.getByTestId("pane-grid").children).toHaveLength(1);
    expect(screen.getByTestId("workbench-pane-delta")).toBeInTheDocument();
    expect(within(screen.getByTestId("workbench-composer-host")).getByRole("textbox", { name: "Composer delta" })).toBeVisible();
    expect(screen.queryByTestId("workbench-pane-gamma")).not.toBeInTheDocument();
  });

  it("keeps detach out of vertical ArrowDown in target switcher, restores focus on Escape, reflects forced-grid fallback, and lists >12 attachable topics", async () => {
    const user = userEvent.setup();
    const onActivatePane = vi.fn();
    const onDetachPane = vi.fn();
    const onAddPane = vi.fn();
    const onAttachPane = vi.fn();
    const onLayoutChange = vi.fn();
    const attachableTopics = Array.from({ length: 16 }, (_, index) => ({
      key: `topic-${index + 1}`,
      title: `Existing topic ${index + 1}`,
      projectName: "Demo",
    }));

    const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const originalResizeObserver = globalThis.ResizeObserver;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 900 });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    try {
      render(
        <PaneWorkbench
          panes={[
            { key: "p1", title: "Pane 1" },
            { key: "p2", title: "Pane 2" },
            { key: "p3", title: "Pane 3" },
          ]}
          activePaneKey="p1"
          layout="columns"
          showLayoutControl
          attachableTopics={attachableTopics}
          onActivatePane={onActivatePane}
          onDetachPane={onDetachPane}
          onAddPane={onAddPane}
          onAttachPane={onAttachPane}
          onLayoutChange={onLayoutChange}
          onPaneOrderChange={vi.fn()}
          renderPane={(pane, ctx) => (
            <>
              {ctx.active ? ctx.headerActions : null}
              <span>{pane.title}</span>
              {ctx.active && ctx.composerPortalTarget && ctx.composerTargetControl
                ? createPortal(ctx.composerTargetControl, ctx.composerPortalTarget)
                : null}
            </>
          )}
        />,
      );

      // NAN-840: 3 columns at 900px forces Grid fallback; Layout menu reflects Grid and annotates Columns.
      expect(screen.getByTestId("pane-grid")).toHaveAttribute("data-effective-layout", "grid");
      const layoutTrigger = screen.getByRole("button", { name: "Layout" });
      await user.click(layoutTrigger);
      expect(screen.getByRole("menuitemradio", { name: "Grid" })).toHaveAttribute("aria-checked", "true");
      const columnsItem = screen.getByRole("menuitemradio", { name: /Columns/ });
      expect(columnsItem).toHaveAttribute("aria-disabled", "true");
      expect(columnsItem).toHaveTextContent("Needs wider window");
      // Escape restores focus to Layout trigger button.
      await user.keyboard("{Escape}");
      expect(layoutTrigger).toHaveFocus();

      // NAN-840: + Add pane renders all 16 topics (>12) and restores focus on Escape.
      const addTrigger = screen.getByTestId("workbench-add-pane-trigger");
      await user.click(addTrigger);
      expect(screen.getByTestId("workbench-attach-topic-topic-16")).toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(addTrigger).toHaveFocus();

      // NAN-836: Split-pane target switcher ArrowDown moves between panes without hitting Remove; ArrowRight accesses Remove.
      const targetTrigger = screen.getByTestId("workbench-composer-target");
      targetTrigger.focus();
      await user.keyboard("{ArrowDown}");
      expect(screen.getByRole("menuitem", { name: "Pane 1" })).toHaveFocus();
      await user.keyboard("{ArrowDown}");
      expect(screen.getByRole("menuitem", { name: "Pane 2" })).toHaveFocus();
      await user.keyboard("{ArrowRight}");
      expect(screen.getByRole("button", { name: "Remove Pane 2 from split" })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(onDetachPane).toHaveBeenCalledWith("p2");
      expect(onActivatePane).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("ResizeObserver", originalResizeObserver);
      if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });
});
