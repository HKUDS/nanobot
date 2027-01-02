import { createPortal } from "react-dom";
import { type ReactNode, useState, StrictMode, useRef, type ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within, render as renderUI } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import { EMPTY_WORKBENCH_STATE, addWorkbenchPane, setWorkbenchLayout, setWorkbenchPaneLayoutOrder, workbenchTab, workbenchTabForPane } from "@/application/shell/workbench-model";
import { SidebarPanel, useHasOpenSidebarPanel } from "@/components/ui/sidebar-panel";
import { SidebarSelectionHighlight } from "@/components/SidebarSelectionHighlight";
import { usePromptNavigatorTrigger } from "@/components/thread/useThreadPaneLayout";
import { ThreadToastViewport } from "@/components/ui/toast";
import { RecoveryNotice } from "@/components/thread/RecoveryNotice";
import { SandboxNotice } from "@/components/thread/SandboxNotice";
import { useSandboxNotice } from "@/components/thread/useSandboxNotice";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { InboundEvent, ToolProgressEvent, ContextSnapshot } from "@/lib/types";
import { createStreamClient } from "./stream-client";
import { GoalIsland } from "@/components/thread/GoalIsland";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThreadHeader } from "@/components/thread/ThreadHeader";
import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { setAppLanguage } from "@/i18n";
import { focusWithTab } from "./focus-with-tab";
import { ComposerUsagePopover } from "@/components/thread/ComposerUsagePopover";

describe("pane-workbench", () => {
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
      // Preview highlights the target slot without mutating pane order mid-drag.
      expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
      expect(screen.getByTestId("workbench-pane-alpha")).toHaveAttribute("data-drop-target", "true");
      expect(screen.getByTestId("pane-drop-preview-alpha")).toBeInTheDocument();
      expect(onHorizontalOrder).not.toHaveBeenCalled();
      // Returning to the source slot clears preview and dropping produces no change.
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 750, clientY: 500 });
      expect(screen.getByTestId("workbench-pane-alpha")).not.toHaveAttribute("data-drop-target");
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 750, clientY: 500 });
      expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Alpha", "Beta"]);
      expect(onHorizontalOrder).not.toHaveBeenCalled();
      // Dropping on the target slot commits the swap cleanly once.
      fireEvent.pointerDown(colHandle, { button: 0, pointerId: 2, clientX: 750, clientY: 990 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 2, clientX: 250, clientY: 500 });
      fireEvent.pointerUp(window, { pointerId: 2, clientX: 250, clientY: 500 });
      expect(Array.from(colGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
      expect(onHorizontalOrder).toHaveBeenCalledOnce();
      expect(onHorizontalOrder).toHaveBeenCalledWith(["beta", "alpha"]);
      cleanup();

      const onVerticalOrder = vi.fn();
      render(<WorkbenchHarness initialLayout="rows" onPaneOrderChange={onVerticalOrder} />);
      const rowGrid = screen.getByTestId("pane-grid");
      const rowHandle = screen.getByRole("button", { name: "Move Beta pane" });
      fireEvent.pointerDown(rowHandle, { button: 0, pointerId: 1, clientX: 500, clientY: 990 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 500, clientY: 250 });
      expect(screen.getByTestId("workbench-pane-alpha")).toHaveAttribute("data-drop-target", "true");
      expect(onVerticalOrder).not.toHaveBeenCalled();
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 500, clientY: 250 });
      expect(Array.from(rowGrid.children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
      expect(onVerticalOrder.mock.calls).toEqual([[["beta", "alpha"]]]);
      cleanup();

      render(<WorkbenchHarness />);
      const keyHandle = screen.getByRole("button", { name: "Move Beta pane" });
      act(() => keyHandle.focus());
      expect(keyHandle).toHaveFocus();
      fireEvent.keyDown(keyHandle, { key: "ArrowLeft" });
      expect(Array.from(screen.getByTestId("pane-grid").children).map((pane) => pane.getAttribute("aria-label"))).toEqual(["Beta", "Alpha"]);
    });

    it("keeps resize dividers visible at rest and prevents asymmetric main-stack drag oscillation with drop preview and Escape cancel", () => {
      const onOrder = vi.fn();
      function MainStackHarness() {
        const [order, setOrder] = useState(["alpha", "beta", "gamma"]);
        const titles: Record<string, string> = { alpha: "Alpha", beta: "Beta", gamma: "Gamma" };
        return (
          <PaneWorkbench
            panes={order.map((key) => ({ key, title: titles[key] }))}
            activePaneKey="alpha"
            layout="main-stack"
            splitRatios={[0.62, 0.5]}
            showLayoutControl
            onActivatePane={vi.fn()}
            onAddPane={vi.fn()}
            onLayoutChange={vi.fn()}
            onPaneOrderChange={(next) => {
              onOrder(next);
              setOrder(next);
            }}
            onSplitRatiosChange={vi.fn()}
            renderPane={(pane) => <span>{pane.title}</span>}
          />
        );
      }

      HTMLElement.prototype.getBoundingClientRect = function getAsymmetricRect() {
        if (this.dataset.testid === "pane-grid") return rect(0, 0, 1000, 1000);
        if (this.dataset.testid === "workbench-pane-alpha") return rect(0, 0, 620, 1000);
        if (this.dataset.testid === "workbench-pane-beta") return rect(620, 0, 380, 500);
        if (this.dataset.testid === "workbench-pane-gamma") return rect(620, 500, 380, 500);
        return originalGetBoundingClientRect.call(this);
      };

      render(<MainStackHarness />);
      const separators = screen.getAllByRole("separator");
      expect(separators).toHaveLength(2);
      for (const separator of separators) {
        const spans = Array.from(separator.querySelectorAll("span"));
        expect(spans).toHaveLength(2);
        expect(spans[0].className).not.toContain("bg-transparent");
        expect(spans[1].className).not.toContain("opacity-0");
      }

      const handle = screen.getByRole("button", { name: "Move Alpha pane" });
      // Hovering back and forth across the asymmetric 620px boundary never mutates order mid-drag.
      fireEvent.pointerDown(handle, { button: 0, pointerId: 9, clientX: 300, clientY: 990 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 9, clientX: 625, clientY: 250 });
      expect(screen.getByTestId("workbench-pane-beta")).toHaveAttribute("data-drop-target", "true");
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 9, clientX: 615, clientY: 250 });
      expect(screen.getByTestId("workbench-pane-beta")).not.toHaveAttribute("data-drop-target");
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 9, clientX: 625, clientY: 750 });
      expect(screen.getByTestId("workbench-pane-gamma")).toHaveAttribute("data-drop-target", "true");
      expect(onOrder).not.toHaveBeenCalled();

      // Escape cancels without committing.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("workbench-pane-gamma")).not.toHaveAttribute("data-drop-target");
      expect(onOrder).not.toHaveBeenCalled();

      // Dropping on Gamma commits once.
      fireEvent.pointerDown(handle, { button: 0, pointerId: 10, clientX: 300, clientY: 990 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 10, clientX: 700, clientY: 750 });
      fireEvent.pointerUp(window, { pointerId: 10, clientX: 700, clientY: 750 });
      expect(onOrder).toHaveBeenCalledOnce();
      expect(onOrder).toHaveBeenCalledWith(["beta", "gamma", "alpha"]);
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
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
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

        expect(screen.getByTestId("pane-grid")).toHaveAttribute("data-effective-layout", "grid");
        const layoutTrigger = screen.getByRole("button", { name: "Layout" });
        await user.click(layoutTrigger);
        expect(screen.getByRole("menuitemradio", { name: "Grid" })).toHaveAttribute("aria-checked", "true");
        const columnsItem = screen.getByRole("menuitemradio", { name: /Columns/ });
        expect(columnsItem).toHaveAttribute("aria-disabled", "true");
        expect(columnsItem).toHaveTextContent("Needs wider window");
        await user.keyboard("{Escape}");
        expect(layoutTrigger).toHaveFocus();

        const addTrigger = screen.getByTestId("workbench-add-pane-trigger");
        await user.click(addTrigger);
        expect(screen.getByTestId("workbench-attach-topic-topic-16")).toBeInTheDocument();
        await user.keyboard("{Escape}");
        expect(addTrigger).toHaveFocus();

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
});

describe("sidebar-panel", () => {
  describe("sidebar presence", () => {
    it("retains the same surface until both slot and content finish closing", async () => {
      const view = (open: boolean) => <SidebarPanel open={open} width={420} aria-label="Details"><input aria-label="Draft" /></SidebarPanel>;
      const { rerender } = render(view(true));
      const panel = screen.getByRole("complementary", { name: "Details" });
      expect(panel).not.toHaveClass("overflow-hidden");
      expect(panel).toHaveClass("overflow-visible");
      let finishSlot!: () => void;
      let finishSurface!: () => void;
      const slot = new Promise<void>((resolve) => { finishSlot = resolve; });
      const surface = new Promise<void>((resolve) => { finishSurface = resolve; });
      Object.defineProperty(panel, "getAnimations", { value: () => [{ finished: slot }] });
      Object.defineProperty(panel.firstElementChild, "getAnimations", { value: () => [{ finished: surface }] });
      rerender(view(false));
      expect(panel).toBeInTheDocument();
      expect(panel).toHaveAttribute("inert");
      expect(panel).toHaveAttribute("aria-hidden", "true");
      await act(async () => { finishSurface(); });
      expect(panel).toBeInTheDocument();
      await act(async () => { finishSlot(); });
      expect(panel).not.toBeInTheDocument();
    });

    it("does not let an interrupted exit discard the reopened editor", async () => {
      const view = (open: boolean) => <SidebarPanel open={open} width={420} aria-label="Details"><input aria-label="Draft" defaultValue="Unsaved" /></SidebarPanel>;
      const { rerender } = render(view(true));
      const panel = screen.getByRole("complementary", { name: "Details" });
      const input = screen.getByRole("textbox", { name: "Draft" });
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      Object.defineProperty(panel, "getAnimations", { value: () => [{ finished }] });
      rerender(view(false));
      rerender(view(true));
      await act(async () => { finish(); });
      expect(screen.getByRole("complementary", { name: "Details" })).toBe(panel);
      expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
      expect(input).toHaveValue("Unsaved");
      expect(panel).not.toHaveAttribute("inert");
    });

    it("releases immediately without surface motion, ignoring activity inside it", () => {
      const ref = vi.fn();
      const view = (open: boolean) => <SidebarPanel ref={ref} open={open} width={420} aria-label="Details"><span data-testid="activity" /></SidebarPanel>;
      const { rerender } = render(view(true));
      const panel = screen.getByRole("complementary", { name: "Details" });
      const getActivityAnimations = vi.fn();
      Object.defineProperty(screen.getByTestId("activity"), "getAnimations", { value: getActivityAnimations });
      rerender(view(false));
      expect(panel).not.toBeInTheDocument();
      expect(ref).toHaveBeenLastCalledWith(null);
      expect(getActivityAnimations).not.toHaveBeenCalled();
    });

    it("keeps useHasOpenSidebarPanel active until the exit animation completes", async () => {
      function PresenceProbe() {
        return <span data-testid="sidebar-open">{String(useHasOpenSidebarPanel())}</span>;
      }
      const view = (open: boolean) => (
        <>
          <PresenceProbe />
          <SidebarPanel open={open} width={420} aria-label="Details">
            <span>Body</span>
          </SidebarPanel>
        </>
      );
      const { rerender } = render(view(true));
      const panel = screen.getByRole("complementary", { name: "Details" });
      expect(screen.getByTestId("sidebar-open")).toHaveTextContent("true");

      let finishExit!: () => void;
      const exitFinished = new Promise<void>((resolve) => { finishExit = resolve; });
      Object.defineProperty(panel, "getAnimations", { value: () => [{ finished: exitFinished }] });

      rerender(view(false));
      expect(panel).toBeInTheDocument();
      expect(screen.getByTestId("sidebar-open")).toHaveTextContent("true");

      await act(async () => { finishExit(); });
      expect(panel).not.toBeInTheDocument();
      expect(screen.getByTestId("sidebar-open")).toHaveTextContent("false");
    });
  });
});

describe("sidebar-selection-highlight", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function Harness({
    activeId,
    targetByRef,
    tick = 0,
  }: {
    activeId: string | null;
    targetByRef: boolean;
    tick?: number;
  }) {
    const target = useRef<HTMLButtonElement>(null);
    return <SidebarSelectionHighlight activeId={activeId} scope="test" data-testid="highlight-container"
      data-tick={tick}
      targetRef={targetByRef ? target : undefined}
      targetSelector={targetByRef ? undefined : "[aria-current=page]"}>
      <button ref={activeId === "first" ? target : undefined} aria-current={activeId === "first" ? "page" : undefined}>First</button>
      <button ref={activeId === "second" ? target : undefined} aria-current={activeId === "second" ? "page" : undefined}>Second</button>
    </SidebarSelectionHighlight>;
  }

  describe("sidebar selection highlight geometry", () => {
    it.each([true, false])("updates the animated width as its target resizes (target by ref: %s)", (targetByRef) => {
      let width = 272.25;
      let frameId = 0;
      const frames = new Map<number, FrameRequestCallback>();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.set(++frameId, callback);
        return frameId;
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        frames.delete(id);
      });
      const paint = () => act(() => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach((callback) => callback(performance.now()));
      });
      const resizes: Array<() => void> = [];
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: () => void) { resizes.push(callback); }
        observe() {}
        disconnect() {}
      });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const container = this.dataset.testid === "highlight-container";
        const second = this.textContent === "Second";
        const inset = container ? 0 : second ? 24 : 8;
        const x = 100.5 + inset;
        const y = container ? 20.5 : second ? 100.5 : 60.5;
        const w = container ? width : width - inset - 8;
        return { x, y, left: x, top: y, right: x + w, bottom: y + 32, width: w, height: 32, toJSON() {} };
      });
      const { rerender } = render(<Harness activeId="first" targetByRef={targetByRef} />);
      const highlight = screen.getByTestId("test-selection-highlight");
      expect(highlight).toHaveStyle({ left: "0px", top: "0px", width: "256.25px", height: "32px", transform: "translate3d(8px, 40px, 0)" });
      paint();

      rerender(<Harness activeId="first" targetByRef={targetByRef} />);
      width = 300;
      act(() => resizes.at(-1)?.());
      width = 420;
      act(() => resizes.at(-1)?.());
      expect(frames.size).toBe(1);
      expect(highlight).toHaveStyle({ width: "256.25px" });
      paint();
      expect(highlight).toHaveStyle({ width: "404px" });
      expect(highlight.style.transitionProperty).not.toBe("none");
      width = 320;
      act(() => resizes.at(-1)?.());
      paint();
      expect(highlight).toHaveStyle({ width: "304px" });
      expect(highlight.style.transitionProperty).not.toBe("none");
      rerender(<Harness activeId="second" targetByRef={targetByRef} />);
      paint();
      expect(highlight).toHaveStyle({ width: "288px", transform: "translate3d(24px, 80px, 0)" });
      expect(highlight.style.transitionProperty).not.toBe("none");
      act(() => resizes.at(-1)?.());
      expect(frames.size).toBe(1);
      rerender(<Harness activeId={null} targetByRef={targetByRef} />);
      expect(frames.size).toBe(0);
      expect(highlight).toHaveStyle({ opacity: "0" });
    });

    it.each([true, false])("reuses ResizeObserver and window resize listener across unrelated rerenders and target switches (target by ref: %s)", (targetByRef) => {
      let firstTop = 60.5;
      let width = 264;
      let frameId = 0;
      const frames = new Map<number, FrameRequestCallback>();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.set(++frameId, callback);
        return frameId;
      });
      const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        frames.delete(id);
      });
      const paint = () => act(() => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach((callback) => callback(performance.now()));
      });

      let observerCreations = 0;
      const observe = vi.fn();
      const unobserve = vi.fn();
      const disconnect = vi.fn();
      vi.stubGlobal("ResizeObserver", class {
        constructor(public callback: () => void) { observerCreations += 1; }
        observe = observe;
        unobserve = unobserve;
        disconnect = disconnect;
      });

      const originalAdd = window.addEventListener.bind(window);
      const originalRemove = window.removeEventListener.bind(window);
      let resizeAddCalls = 0;
      let resizeRemoveCalls = 0;
      vi.spyOn(window, "addEventListener").mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === "resize") resizeAddCalls += 1;
        originalAdd(type, listener, options);
      }) as typeof window.addEventListener);
      vi.spyOn(window, "removeEventListener").mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === "resize") resizeRemoveCalls += 1;
        originalRemove(type, listener, options);
      }) as typeof window.removeEventListener);

      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const container = this.dataset.testid === "highlight-container";
        const second = this.textContent === "Second";
        const x = container ? 100.5 : second ? 124.5 : 108.5;
        const y = container ? 20.5 : second ? 100.5 : firstTop;
        const w = container ? (width ? width + 16 : 0) : width;
        return { x, y, left: x, top: y, right: x + w, bottom: y + 32, width: w, height: width ? 32 : 0, toJSON() {} };
      });

      const { rerender, unmount } = render(<Harness activeId="first" targetByRef={targetByRef} tick={0} />);
      const highlight = screen.getByTestId("test-selection-highlight");
      expect(highlight.style.transitionProperty).toBe("none");
      expect(highlight).toHaveStyle({ transform: "translate3d(8px, 40px, 0)", opacity: "1" });

      firstTop = 68.5;
      rerender(<Harness activeId="first" targetByRef={targetByRef} tick={1} />);
      expect(highlight.style.transitionProperty).toBe("none");
      expect(highlight).toHaveStyle({ transform: "translate3d(8px, 48px, 0)" });
      paint();
      expect(highlight.style.transitionProperty).not.toBe("none");

      cancelFrame.mockClear();
      for (let tick = 2; tick <= 26; tick += 1) {
        rerender(<Harness activeId="first" targetByRef={targetByRef} tick={tick} />);
      }
      expect(frames.size).toBe(1);
      expect(cancelFrame).not.toHaveBeenCalled();
      firstTop = 76.5;
      paint();
      expect(highlight).toHaveStyle({ transform: "translate3d(8px, 56px, 0)" });

      for (let tick = 27; tick <= 51; tick += 1) {
        rerender(<Harness activeId="first" targetByRef={targetByRef} tick={tick} />);
        paint();
      }

      expect(observerCreations).toBe(1);
      expect(observe).toHaveBeenCalledTimes(2);
      expect(unobserve).not.toHaveBeenCalled();
      expect(disconnect).not.toHaveBeenCalled();
      expect(resizeAddCalls).toBe(1);
      expect(resizeRemoveCalls).toBe(0);

      const firstButton = screen.getByRole("button", { name: "First" });
      const secondButton = screen.getByRole("button", { name: "Second" });
      rerender(<Harness activeId="second" targetByRef={targetByRef} tick={52} />);
      paint();
      expect(observerCreations).toBe(1);
      expect(unobserve).toHaveBeenCalledWith(firstButton);
      expect(observe).toHaveBeenLastCalledWith(secondButton);
      expect(resizeAddCalls).toBe(1);
      expect(resizeRemoveCalls).toBe(0);
      expect(highlight).toHaveStyle({ transform: "translate3d(24px, 80px, 0)" });

      rerender(<Harness activeId={null} targetByRef={targetByRef} tick={53} />);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(resizeRemoveCalls).toBe(1);
      expect(highlight).toHaveStyle({ opacity: "0" });

      rerender(<Harness activeId="second" targetByRef={targetByRef} tick={54} />);
      expect(observerCreations).toBe(1);
      expect(highlight.style.transitionProperty).toBe("none");
      paint();
      expect(highlight.style.transitionProperty).not.toBe("none");

      width = 0;
      act(() => { window.dispatchEvent(new Event("resize")); });
      paint();
      expect(highlight).toHaveStyle({ opacity: "0" });
      width = 264;
      act(() => { window.dispatchEvent(new Event("resize")); });
      paint();
      expect(highlight).toHaveStyle({ opacity: "1", transform: "translate3d(24px, 80px, 0)" });
      expect(highlight.style.transitionProperty).toBe("none");
      paint();
      expect(highlight.style.transitionProperty).not.toBe("none");

      unmount();
      expect(disconnect).toHaveBeenCalledTimes(2);
      expect(resizeRemoveCalls).toBe(2);

      const strict = render(<StrictMode><Harness activeId="first" targetByRef={targetByRef} /></StrictMode>);
      expect(screen.getByTestId("test-selection-highlight")).toHaveStyle({ opacity: "1", transform: "translate3d(8px, 56px, 0)" });
      strict.unmount();
    });
  });
});

describe("thread-pane-layout", () => {
  function Harness({ element }: { element: HTMLElement | null }) {
    const showTrigger = usePromptNavigatorTrigger(element);
    return <div data-testid="trigger-state">{String(showTrigger)}</div>;
  }

  function mockCoarsePointer(matches: boolean) {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(any-pointer: coarse)" ? matches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  }

  afterEach(() => {
    cleanup();
    document.documentElement.style.fontSize = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("usePromptNavigatorTrigger", () => {
    it("short-circuits layout measurement and ResizeObserver when any-pointer is coarse", () => {
      mockCoarsePointer(true);
      const resizeObserverCtor = vi.fn();
      vi.stubGlobal("ResizeObserver", class {
        constructor() { resizeObserverCtor(); }
        observe() {}
        disconnect() {}
      });
      const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
      const element = document.createElement("div");
      const rectSpy = vi.spyOn(element, "getBoundingClientRect");

      render(<Harness element={element} />);

      expect(screen.getByTestId("trigger-state")).toHaveTextContent("true");
      expect(rectSpy).not.toHaveBeenCalled();
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(resizeObserverCtor).not.toHaveBeenCalled();
    });

    it("defers desktop width measurement to ResizeObserver and caches root font size across resizes", async () => {
      mockCoarsePointer(false);
      const callbacks: ResizeObserverCallback[] = [];
      vi.stubGlobal("ResizeObserver", class {
        constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
        observe() {}
        disconnect() {}
      });
      document.documentElement.style.fontSize = "16px";
      const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
      const element = document.createElement("div");
      const rectSpy = vi.spyOn(element, "getBoundingClientRect");

      render(<Harness element={element} />);

      expect(rectSpy).not.toHaveBeenCalled();
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("trigger-state")).toHaveTextContent("false");

      const emitWidth = (width: number) => {
        act(() => {
          const entry = { target: element, contentRect: { width, height: 800 } } as unknown as ResizeObserverEntry;
          for (const cb of callbacks) cb([entry], {} as ResizeObserver);
        });
      };

      emitWidth(1100);
      expect(screen.getByTestId("trigger-state")).toHaveTextContent("false");
      expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);

      for (const width of [1040, 980, 944, 900, 1020, 800]) {
        emitWidth(width);
      }
      expect(screen.getByTestId("trigger-state")).toHaveTextContent("true");
      expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);
      expect(rectSpy).not.toHaveBeenCalled();

      emitWidth(1000);
      expect(screen.getByTestId("trigger-state")).toHaveTextContent("false");
      act(() => {
        document.documentElement.style.fontSize = "20px";
      });
      await waitFor(() => expect(screen.getByTestId("trigger-state")).toHaveTextContent("true"));
      expect(getComputedStyleSpy).toHaveBeenCalledTimes(2);
    });
  });
});

describe("recovery-notice", () => {
  const render = (element: ReactElement) => renderUI(element, { wrapper: ThreadToastViewport });
  const openDetails = () => fireEvent.click(screen.getByRole("button", { name: "Details" }));

  const INTERRUPTED = {
    status: "awaiting_user" as const,
    recovery_id: "recovery-1",
    reason: "tool_state_unknown",
  };

  describe("RecoveryNotice", () => {
    it("manages continuation lifecycle across acceptance, remount, uncertain tools, failure, unavailability, and re-entry", async () => {
      const onContinue = vi.fn().mockResolvedValue(undefined);
      const onDismiss = vi.fn().mockResolvedValue(undefined);

      const { unmount } = render(
        <RecoveryNotice state={INTERRUPTED} onContinue={onContinue} onDismiss={onDismiss} />,
      );
      const notice = screen.getByRole("alert");
      expect(notice).toHaveTextContent("A tool may already have run");
      expect(notice.closest(".toast-card")).toHaveAttribute("data-toast-timed", "false");
      openDetails();
      expect(screen.getByRole("dialog")).toHaveTextContent("Tools will not be replayed automatically.");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      expect(onContinue).toHaveBeenCalledOnce();
      unmount();

      render(
        <RecoveryNotice
          state={{ status: "resuming", recovery_id: "recovery-1" }}
          onContinue={onContinue}
          onDismiss={onDismiss}
        />,
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      cleanup();

      const failingContinue = vi.fn().mockRejectedValue(new Error("offline"));
      render(
        <RecoveryNotice
          state={INTERRUPTED}
          onContinue={failingContinue}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent("Try the recovery action again");
      });
      cleanup();

      for (const status of ["awaiting_user", "failed"] as const) {
        const retryContinue = vi.fn().mockResolvedValue(undefined);
        const { rerender } = render(
          <RecoveryNotice
            state={INTERRUPTED}
            onContinue={retryContinue}
            onDismiss={vi.fn().mockResolvedValue(undefined)}
          />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

        rerender(
          <RecoveryNotice
            state={{ status: "resuming", recovery_id: "recovery-1" }}
            onContinue={retryContinue}
            onDismiss={vi.fn().mockResolvedValue(undefined)}
          />,
        );
        rerender(
          <RecoveryNotice
            state={{ ...INTERRUPTED, status, reason: "loop_guard" }}
            onContinue={retryContinue}
            onDismiss={vi.fn().mockResolvedValue(undefined)}
          />,
        );
        await waitFor(() => expect(screen.getByRole("alert"), status).toBeInTheDocument());
        cleanup();
      }

      render(
        <RecoveryNotice
          state={{ ...INTERRUPTED, can_continue: false }}
          onContinue={vi.fn().mockResolvedValue(undefined)}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    });

    it("handles blocked image recovery and saved-reply connection recovery", async () => {
      const onInspectImagePreset = vi.fn();
      const state = { ...INTERRUPTED, reason: "model_request_failed", failure_error_kind: "unsupported_image" };
      const actions = { onContinue: vi.fn(), onDismiss: vi.fn(), onInspectImagePreset };
      const { rerender } = render(<RecoveryNotice state={state} {...actions} imageInputBlocked />);
      openDetails();
      expect(screen.getByRole("dialog")).toHaveTextContent("This request includes images");
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "View preset" }));
      expect(onInspectImagePreset).toHaveBeenCalledOnce();

      rerender(<RecoveryNotice state={state} {...actions} imageInputBlocked={false} />);
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      cleanup();

      const onContinue = vi.fn().mockResolvedValue(undefined);
      const onDismiss = vi.fn().mockResolvedValue(undefined);
      const view = render(
        <RecoveryNotice
          state={{ ...INTERRUPTED, reason: "model_request_failed", failure_error_kind: "connection", reply_preserved: true }}
          onContinue={onContinue}
          onDismiss={onDismiss}
        />,
      );
      expect(screen.getByRole("alert")).toHaveTextContent("Model connection failed");
      openDetails();
      expect(screen.getByRole("dialog")).toHaveTextContent("Reply saved. You can continue.");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      expect(onContinue).toHaveBeenCalledOnce();

      view.rerender(
        <RecoveryNotice
          state={{ ...INTERRUPTED, recovery_id: "no-output", reason: "model_request_failed", failure_error_kind: "connection" }}
          onContinue={onContinue}
          onDismiss={onDismiss}
        />,
      );
      expect(screen.getByRole("alert")).toHaveTextContent("Model connection failed");
      openDetails();
      expect(screen.getByRole("dialog")).toHaveTextContent("Try again later or choose another model.");
    });

    it("promotes Open model settings for authorization, billing, and connection failures with diagnostics", () => {
      const onOpenAuthSettings = vi.fn();
      render(
        <RecoveryNotice
          state={{
            ...INTERRUPTED,
            reason: "model_request_failed",
            failure_error_kind: "authentication",
            failure_provider: "openai",
            failure_model: "openai/gpt-4o",
            failure_detail: "401 Incorrect API key provided",
          }}
          providerLabel="OpenAI"
          onContinue={vi.fn().mockResolvedValue(undefined)}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
          onOpenSettings={onOpenAuthSettings}
        />,
      );
      expect(screen.getByRole("alert")).toHaveTextContent("Model provider authorization failed");
      expect(screen.getByRole("alert")).not.toHaveTextContent("Task interrupted");
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
      expect(onOpenAuthSettings).toHaveBeenCalledOnce();

      openDetails();
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("OpenAI");
      expect(dialog).toHaveTextContent("openai/gpt-4o");
      expect(dialog).toHaveTextContent("401 Incorrect API key provided");
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
      cleanup();

      for (const errorKind of ["billing", "connection"] as const) {
        const onOpenSettings = vi.fn();
        render(
          <RecoveryNotice
            state={{
              ...INTERRUPTED,
              reason: "model_request_failed",
              failure_error_kind: errorKind,
              failure_provider: "deepseek",
              failure_model: "deepseek-chat",
              failure_detail: "Connection refused by upstream",
            }}
            onContinue={vi.fn().mockResolvedValue(undefined)}
            onDismiss={vi.fn().mockResolvedValue(undefined)}
            onOpenSettings={onOpenSettings}
          />,
        );
        expect(screen.queryByRole("button", { name: "Continue" }), errorKind).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
        expect(onOpenSettings, errorKind).toHaveBeenCalledOnce();

        openDetails();
        const diagnostics = screen.getByTestId("recovery-diagnostics");
        expect(diagnostics, errorKind).toHaveTextContent("deepseek");
        expect(diagnostics, errorKind).toHaveTextContent("deepseek-chat");
        expect(diagnostics, errorKind).toHaveTextContent("Connection refused by upstream");
        expect(screen.getByRole("button", { name: "Continue" }), errorKind).toBeEnabled();
        cleanup();
      }
    });
  });
});

describe("sandbox-notice", () => {
  function Harness({ client, chatId = "sandbox-chat", enabled = true, onOpen = () => {} }: {
    client: NanobotClient;
    chatId?: string;
    enabled?: boolean;
    onOpen?: () => void;
  }) {
    const notice = useSandboxNotice(client, chatId, enabled);
    return <>
      <input aria-label="Draft" defaultValue="Keep my draft" />
      <ThreadToastViewport>
        {notice.issue ? <SandboxNotice issue={notice.issue} onDismiss={notice.dismiss} onOpenSettings={onOpen} /> : null}
      </ThreadToastViewport>
    </>;
  }

  function start(receive: (event: InboundEvent) => void, turnId = "turn-one") {
    receive({ event: "user_message", chat_id: "sandbox-chat", turn_id: turnId, starts_turn: true, text: "Run a command" });
  }

  function tool(receive: (event: InboundEvent) => void, values: Partial<ToolProgressEvent> = {}, turnId = "turn-one") {
    receive({ event: "message", chat_id: "sandbox-chat", turn_id: turnId, text: "", kind: "progress",
      tool_events: [{ name: "exec", phase: "error", call_id: "command-one", error_code: "sandbox_launcher_missing", ...values }] });
  }

  describe("Live sandbox guidance", () => {
    it.each([
      ["sandbox_path_unavailable", "Check its full path and access permissions"],
      ["sandbox_start_failed", "Check the gateway installation and system restrictions"],
    ])("explains the known launcher failure %s", (error_code, copy) => {
      const { client, receive } = createStreamClient();
      render(<Harness client={client} />);
      act(() => { start(receive); tool(receive, { error_code }); });
      expect(screen.getByRole("status")).toHaveTextContent(copy);
    });
    it("uses structured errors, keeps input focus, and offers one explicit recovery action", () => {
      const { client, receive } = createStreamClient();
      const onOpen = vi.fn();
      render(<Harness client={client} onOpen={onOpen} />);
      const draft = screen.getByRole("textbox", { name: "Draft" });
      draft.focus();
      act(() => {
        start(receive);
        tool(receive, { error_code: undefined, error: "Error: sandbox launcher not found: bwrap" });
        tool(receive, { error_code: "__proto__" });
        tool(receive, { name: "write_file" });
      });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => tool(receive));
      expect(screen.getByRole("status")).toBeVisible();
      expect(draft).toHaveFocus();
      expect(draft).toHaveValue("Keep my draft");
      expect(screen.getByRole("status")).toHaveTextContent("sandbox launcher");
      expect(screen.getByRole("status")).not.toHaveTextContent(/bwrap|sandbox-exec/);
      expect(onOpen).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Open sandbox settings" }));
      expect(onOpen).toHaveBeenCalledOnce();
    });

    it("keeps a repeated failure dismissed for the turn and clears it after a real successful command", () => {
      const { client, receive } = createStreamClient();
      render(<Harness client={client} />);
      act(() => { start(receive); tool(receive); });
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      act(() => tool(receive, { call_id: "command-two" }));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => {
        receive({ event: "turn_end", chat_id: "sandbox-chat", turn_id: "turn-one" });
        start(receive, "turn-two");
        tool(receive, { call_id: "command-three" }, "turn-two");
      });
      expect(screen.getByRole("status")).toBeVisible();
      act(() => tool(receive, { phase: "end", error_code: undefined }, "turn-two"));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => tool(receive, { call_id: "late-command" }));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it("does not replay old failures when opening a chat or enable controls for old hosts", () => {
      const { client, receive } = createStreamClient();
      start(receive);
      tool(receive);
      const view = render(<Harness client={client} enabled={false} />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      view.rerender(<Harness client={client} />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => tool(receive));
      expect(screen.getByRole("status")).toBeVisible();
    });

    it("does not carry a notice or its action into another host or chat", () => {
      const first = createStreamClient();
      const second = createStreamClient();
      const view = render(<Harness client={first.client} />);
      act(() => { start(first.receive); tool(first.receive); });
      expect(screen.getByRole("status")).toBeVisible();
      view.rerender(<Harness client={second.client} />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => tool(first.receive, { error_code: "sandbox_unprotected_installation" }));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => { start(second.receive); tool(second.receive, { error_code: "sandbox_unprotected_installation" }); });
      expect(screen.getByRole("status")).toHaveTextContent(/protected location/);
      view.rerender(<Harness client={second.client} chatId="other-chat" />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
  });
});

describe("goal-island", () => {
  const goal = { active: true, ui_summary: "Ship the release", objective: "Verify the full release checklist." };

  function Conversation({ blocked = false }: { blocked?: boolean }) {
    return <>
      <ThreadHeader title="Release planning" onToggleSidebar={vi.fn()} theme="light" onToggleTheme={vi.fn()}
        goal={<GoalIsland goal={{ ...goal, active: !blocked, status: blocked ? "blocked" : "active", ...(blocked ? { recap: "Waiting for approval." } : {}) }} cancelDisabled={false} onCancel={async () => {}} />} />
      <ThreadComposer onSend={vi.fn()} persistDraft={false} goalState={goal} />
    </>;
  }

  describe("GoalIsland", () => {
    it("shows the summary and complete objective, dismissing through Escape and outside input without losing its draft", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<Conversation />);
      const input = screen.getByRole("textbox", { name: "Message input" });
      await user.type(input, "Keep my draft");
      const trigger = screen.getByRole("button", { name: "Show full goal" });
      await user.click(trigger);
      const dialog = await screen.findByRole("dialog", { name: "Goal" });
      expect(dialog).toHaveTextContent(goal.ui_summary);
      expect(dialog).toHaveTextContent(goal.objective);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(input).toHaveFocus();
      await user.click(trigger);
      await user.click(input);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(input).toHaveValue("Keep my draft");
      expect(input).toHaveFocus();
    });

    it("returns keyboard-opened details to their trigger on Escape", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<Conversation />);
      await user.click(screen.getByRole("textbox", { name: "Message input" }));
      const trigger = screen.getByRole("button", { name: "Show full goal" });
      trigger.focus();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("dialog", { name: "Goal" })).toBeVisible();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });

    it("updates the active goal to blocked with the gateway recap while keeping the expanded view", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const { rerender } = render(<Conversation />);
      await user.click(screen.getByRole("button", { name: "Show full goal" }));
      expect(screen.getByRole("heading", { name: goal.ui_summary })).toBeVisible();
      rerender(<Conversation blocked />);
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("Blocked");
      expect(dialog).toHaveTextContent(/Waiting for approval\..*Verify the full release checklist\./);
    });

    it("keeps visible keyboard focus ring and mobile touch-target on the footer pill trigger", () => {
      render(<GoalIsland goal={goal} cancelDisabled={false} onCancel={async () => {}} placement="footer" />);
      const trigger = screen.getByRole("button", { name: "Show full goal" });
      expect(trigger).toHaveClass("touch-target", "focus-visible:ring-2", "focus-visible:ring-ring");
    });
  });
});

describe("thread-history-status", () => {
  describe("ThreadHistoryStatus", () => {
    it("exposes real loading immediately and switches to a distinct exhausted state on completion", () => {
      const props = { error: null, onRetry: vi.fn() };
      const { container, rerender } = render(<ThreadHistoryStatus {...props} loading />);
      expect(screen.getByText("Loading earlier messages")).toHaveClass("sr-only");
      expect(container.firstElementChild).toHaveAttribute("data-state", "loading");
      expect(screen.getByRole("status").querySelectorAll(".thread-history-blocks > span")).toHaveLength(9);

      rerender(<ThreadHistoryStatus {...props} loading={false} exhausted />);
      expect(screen.getByText("No earlier messages")).toHaveClass("text-xs");
      expect(container.firstElementChild).toHaveAttribute("data-state", "exhausted");
    });

    it("hides completed feedback without offering another loading action", () => {
      const onRetry = vi.fn();
      const { container, rerender } = render(<ThreadHistoryStatus loading error={null} onRetry={onRetry} />);
      expect(container.firstElementChild).toHaveAttribute("data-state", "loading");
      rerender(<ThreadHistoryStatus loading={false} error={null} onRetry={onRetry} />);
      expect(container.firstElementChild).toHaveAttribute("data-state", "ready");
      expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
      expect(container.firstElementChild).toHaveClass("invisible");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(onRetry).not.toHaveBeenCalled();
      rerender(<ThreadHistoryStatus loading error={null} onRetry={onRetry} />);
      expect(container.firstElementChild).not.toHaveClass("invisible");
      expect(screen.getByRole("status")).toBeInTheDocument();
    });

    it("shows decorative Blocks while previewing a pull without offering a loading action", () => {
      const onRetry = vi.fn();
      const { container } = render(<ThreadHistoryStatus loading={false} error={null} preview onRetry={onRetry} />);
      expect(container.firstElementChild).toHaveAttribute("data-state", "ready");
      expect(container.firstElementChild).not.toHaveClass("invisible");
      const blocks = screen.getByRole("status").querySelector(".thread-history-blocks")!;
      expect(blocks.children).toHaveLength(9);
      expect(blocks).toHaveAttribute("aria-hidden", "true");
      fireEvent.click(blocks);
      expect(onRetry).not.toHaveBeenCalled();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.getByRole("status").textContent).toBe("");
    });

    it("offers error Blocks with the actual failure on keyboard focus and resumes loading on retry", () => {
      const onRetry = vi.fn();
      const { container, rerender } = render(<ThreadHistoryStatus loading={false} error="offline" onRetry={onRetry} />);
      const retry = screen.getByRole("button", { name: "Loading failed. Retry" });
      expect(retry.querySelectorAll(".thread-history-blocks > span")).toHaveLength(9);
      expect(screen.getByText("Loading failed. Retry")).toHaveClass("sr-only");
      focusWithTab(retry);
      expect(screen.getByRole("tooltip")).toHaveTextContent("offline");
      fireEvent.click(retry);
      expect(onRetry).toHaveBeenCalledTimes(1);
      rerender(<ThreadHistoryStatus loading error={null} onRetry={onRetry} />);
      expect(container.firstElementChild).toHaveAttribute("data-state", "loading");
      expect(screen.getByRole("status").querySelectorAll(".thread-history-blocks > span")).toHaveLength(9);
    });

    it("supports bottom placement, operation-aware labels, floating pills, and localized copy", async () => {
      const props = { error: null, onRetry: vi.fn() };
      const { container, rerender } = render(
        <ThreadHistoryStatus {...props} loading operation="newer" placement="bottom" floating />,
      );
      expect(container.firstElementChild).toHaveAttribute("data-placement", "bottom");
      expect(container.firstElementChild).toHaveAttribute("data-floating", "true");
      expect(container.firstElementChild).toHaveClass("bottom-0", "z-20");
      expect(screen.getByText("Loading newer messages")).toHaveClass("sr-only");

      rerender(<ThreadHistoryStatus {...props} loading operation="jump" placement="top" floating />);
      expect(container.firstElementChild).toHaveAttribute("data-placement", "top");
      expect(screen.getByText("Jumping to message")).toHaveClass("sr-only");

      try {
        await act(async () => { await setAppLanguage("zh-CN"); });
        rerender(<ThreadHistoryStatus {...props} loading operation="newer" placement="bottom" floating />);
        expect(screen.getByText("正在加载更新的消息")).toHaveClass("sr-only");
      } finally {
        await act(async () => { await setAppLanguage("en"); });
      }
    });
  });
});

describe("composer-usage-popover", () => {
  const first: ContextSnapshot = { id: "1", contextWindowTokens: 10000, usage: { prompt_tokens: 1000 },
    graph: { nodes: [{ path: "/a.md", name: "a.md", state: "loaded", tokens: 100 }], edges: [] } };

  describe("Context sidebar", () => {
    it("stays open while writing a message and updates the graph as new snapshots arrive", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const content = (snapshots: ContextSnapshot[]) => <><textarea aria-label="Message" />
        <ComposerUsagePopover context={null} rounds={[]} snapshots={snapshots} /></>;
      const view = render(content([first]));
      await user.click(screen.getByTestId("composer-context-usage"));
      const sidebar = screen.getByRole("complementary", { name: "Context usage" });
      await user.type(screen.getByRole("textbox"), "Continue reading");
      expect(sidebar).toBeVisible();
      expect(screen.getByRole("textbox")).toHaveValue("Continue reading");
      view.rerender(content([first, { ...first, id: "2", usage: { prompt_tokens: 2000 }, graph: {
        nodes: [...first.graph.nodes, { path: "/b.md", name: "b.md", state: "loaded", tokens: 200 }], edges: [],
      } }]));
      expect(await within(sidebar).findByRole("button", { name: /\/b\.md/ })).toBeInTheDocument();
      expect(within(sidebar).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");
      expect(screen.getByRole("textbox")).toHaveFocus();
      await user.click(within(sidebar).getByRole("button", { name: "Expand context panel" }));
      const expanded = await screen.findByRole("dialog", { name: "Context usage" });
      expect(within(expanded).getByRole("button", { name: /\/b\.md/ })).toBeInTheDocument();
      expect(within(expanded).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");
      await user.click(within(expanded).getByRole("button", { name: "Collapse context panel" }));
      expect(within(sidebar).getByRole("button", { name: "Expand context panel" })).toBeVisible();
      await user.click(screen.getByTestId("composer-context-usage"));
      await waitFor(() => expect(screen.getByTestId("composer-context-usage")).toHaveFocus());
    });

    it("closes the sidebar from its own control", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<ComposerUsagePopover context={null} rounds={[]} snapshots={[first]} />);
      await user.click(screen.getByTestId("composer-context-usage"));
      const sidebar = screen.getByRole("complementary", { name: "Context usage" });
      await user.click(within(sidebar).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("complementary")).not.toBeInTheDocument());
      expect(screen.getByTestId("composer-context-usage")).toHaveFocus();
    });

    it("mounts in the conversation's side slot and closes with Escape from its controls", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const host = document.createElement("section");
      Object.defineProperty(host, "clientWidth", { value: 900 });
      document.body.append(host);
      const view = render(<ComposerUsagePopover sidebarHost={host} context={null} rounds={[]} snapshots={[first]} />);
      await user.click(screen.getByTestId("composer-context-usage"));
      const sidebar = within(host).getByRole("complementary");
      act(() => within(sidebar).getByRole("button", { name: "Expand context panel" }).focus());
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.getByTestId("composer-context-usage")).toHaveFocus());
      expect(screen.getByTestId("composer-context-usage")).toHaveAttribute("aria-expanded", "false");
      view.unmount(); host.remove();
    });
    it("keeps the open sidebar and playback when its trigger moves between responsive slots", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const toolbar = document.createElement("span");
      const footer = document.createElement("span");
      document.body.append(toolbar, footer);
      const content = (host: HTMLElement) => <ComposerUsagePopover context={null} rounds={[]}
        snapshots={[first, { ...first, id: "2", usage: { prompt_tokens: 2000 } }]}>
        {(renderControl) => createPortal(renderControl?.({ showLabel: false, compactLabel: false }), host)}
      </ComposerUsagePopover>;
      const view = render(content(toolbar));
      await user.click(within(toolbar).getByTestId("composer-context-usage"));
      const sidebar = screen.getByRole("complementary");
      await user.click(within(sidebar).getByRole("button", { name: "Play context history" }));
      view.rerender(content(footer));
      expect(screen.getByRole("complementary")).toBe(sidebar);
      expect(within(sidebar).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "10");
      expect(within(footer).getByTestId("composer-context-usage")).toHaveAttribute("aria-expanded", "true");
      let finishExit!: () => void;
      const finished = new Promise<void>((resolve) => { finishExit = resolve; });
      Object.defineProperty(sidebar, "getAnimations", { value: vi.fn(() => [{ finished }]) });
      await user.click(within(footer).getByTestId("composer-context-usage"));
      expect(sidebar).toBeInTheDocument();
      expect(sidebar).toHaveAttribute("inert");
      expect(sidebar.style.getPropertyValue("--file-preview-slot-width")).toBe("420px");
      await user.click(within(footer).getByTestId("composer-context-usage"));
      expect(screen.getByRole("complementary")).toBe(sidebar);
      await user.click(within(footer).getByTestId("composer-context-usage"));
      await act(async () => finishExit());
      await waitFor(() => expect(screen.queryByRole("complementary")).not.toBeInTheDocument());
      view.unmount(); toolbar.remove(); footer.remove();
    });

    it("resets session playback without replacing the open sidebar", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const content = (sessionKey: string, snapshots: ContextSnapshot[]) => (
        <ComposerUsagePopover sessionKey={sessionKey} context={null} rounds={[]} snapshots={snapshots} />
      );
      const view = render(content("first-session", [first, { ...first, id: "2", usage: { prompt_tokens: 2000 } }]));
      await user.click(screen.getByTestId("composer-context-usage"));
      const sidebar = screen.getByRole("complementary");
      await within(sidebar).findByRole("button", { name: /\/a\.md/ });
      fireEvent.click(within(sidebar).getByRole("button", { name: "Play context history" }));
      expect(within(sidebar).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "10");
      view.rerender(content("second-session", [{ ...first, id: "other", usage: { prompt_tokens: 3000 },
        graph: { nodes: [{ path: "/other.md", name: "other.md", state: "loaded", tokens: 300 }], edges: [] } }]));
      expect(screen.getByRole("complementary")).toBe(sidebar);
      expect(within(sidebar).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "30");
      expect(await within(sidebar).findByRole("button", { name: /\/other\.md/ })).toBeInTheDocument();
      expect(within(sidebar).queryByRole("button", { name: /\/a\.md/ })).not.toBeInTheDocument();
    });

    it("opens a pane-contained drawer with a visible close control on narrow panes", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const host = document.createElement("section");
      Object.defineProperty(host, "clientWidth", { value: 600 });
      document.body.append(host);
      const view = render(<ComposerUsagePopover sidebarHost={host} context={null} rounds={[]} snapshots={[first]} />);
      await user.click(screen.getByTestId("composer-context-usage"));
      const drawer = within(host).getByRole("dialog", { name: "Context usage" });
      await user.click(within(drawer).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(screen.getByTestId("composer-context-usage")).toHaveFocus();
      view.unmount(); host.remove();
    });

  });
});
