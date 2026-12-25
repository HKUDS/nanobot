import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { Pane, paneSidebar } from "@/application/pane/pane";
import type { PaneTarget } from "@/application/pane/view";
import { FileActionsProvider } from "@/components/file-actions-context";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { useFilePreviewState, type FilePreviewStore } from "@/hooks/useFilePreviewState";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { useClient } from "@/providers/ClientProvider";
import { useThreadFiles } from "./useThreadFiles";
import { useThreadPaneLayout } from "./useThreadPaneLayout";

const FilePreviewPanel = lazyWithPreload(() =>
  import("@/components/FilePreviewPanel").then(({ FilePreviewPanel: component }) => ({ default: component })),
);
const PreviewPane = lazyWithPreload(() =>
  import("@/components/PreviewPane").then(({ PreviewPane: component }) => ({ default: component })),
);

export function preloadThreadPreviewPane(): Promise<void[]> {
  return Promise.all([FilePreviewPanel.preload(), PreviewPane.preload()]);
}

const FILE_PREVIEW_CLOSE_ANIMATION_MS = 320;

interface ThreadPaneOptions {
  filePreviewStore?: FilePreviewStore;
  multiplePanes: boolean;
  headerActive: boolean;
  composerActive: boolean;
  composerPortalTarget?: HTMLElement | null;
}

export function useThreadPane(target: PaneTarget, {
  filePreviewStore, multiplePanes, headerActive, composerActive, composerPortalTarget,
}: ThreadPaneOptions) {
  const { token } = useClient();
  const { previewSessionKey, chatId } = target;
  const { fileActions, filePreviews } = useThreadFiles(target);
  const { store, state, resolveFile, selectTab, setWidth } = useFilePreviewState(previewSessionKey, filePreviewStore);
  const [pane] = useState(() => new Pane(previewSessionKey, multiplePanes, store));
  const snapshot = useSyncExternalStore(pane.subscribe, pane.getSnapshot, pane.getSnapshot);
  const sidebar = paneSidebar(snapshot, previewSessionKey, state);
  const previewOpen = !!sidebar.active;
  useLayoutEffect(() => {
    pane.visit(previewSessionKey, multiplePanes, store);
  }, [pane, previewSessionKey, multiplePanes, store]);

  const shellRef = useRef<HTMLElement | null>(null);
  const [sidebarHost, setHost] = useState<HTMLElement | null>(null);
  const setSidebarHost = useCallback((node: HTMLElement | null) => { shellRef.current = node; setHost(node); }, []);
  const layout = useThreadPaneLayout({
    composerPortalTarget, composerActive, multiplePanes, sidebarOpen: sidebar.open, contextSidebarHost: sidebarHost,
  });
  const { width, panelRef, startResize, cancelResize } = useFilePreviewResize(shellRef, previewOpen, state.width, setWidth);
  const closeTimer = useRef<number | null>(null);
  const cancelExit = useCallback(() => {
    cancelResize();
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, [cancelResize]);
  useEffect(() => cancelExit, [cancelExit, previewSessionKey]);

  const closeFile = useCallback((id?: string) => {
    cancelResize();
    const finish = pane.closeFile(id);
    if (finish) closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      finish();
    }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
  }, [cancelResize, pane]);
  const openFile = useCallback((path: string) => {
    cancelExit();
    pane.openFile(path);
  }, [cancelExit, pane]);
  const onContextChange = useCallback((open: boolean) => {
    if (open) cancelExit();
    pane.setInspector("context", open);
  }, [cancelExit, pane]);
  const onSubagentChange = useCallback((open: boolean) => {
    if (open) cancelExit();
    pane.setInspector("subagent", open);
  }, [cancelExit, pane]);

  useEffect(() => {
    if (!previewOpen || !headerActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (hasAnyOverlayMounted()) return;
      event.preventDefault();
      closeFile();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewOpen, headerActive, closeFile]);

  const previewPane = sidebar.active && previewSessionKey ? (
    <ToastProvider key={previewSessionKey} scopeKey={previewSessionKey}>
      <FileActionsProvider value={fileActions}>
        <Suspense fallback={null}>
          <PreviewPane
            tabs={sidebar.tabs}
            activeId={sidebar.active.id}
            width={width}
            isClosing={sidebar.closing}
            onSelect={selectTab}
            onCloseTab={closeFile}
            onClose={() => closeFile()}
            panelRef={panelRef}
            onResizeStart={startResize}
          >
            <LocalToastViewport surface="preview" />
            <FilePreviewPanel
              key={sidebar.active.id}
              sessionKey={previewSessionKey}
              path={sidebar.active.value}
              token={token}
              loadPreview={filePreviews.load}
              initialPreview={filePreviews.peek(sidebar.active.value)}
              onOpenFilePreview={openFile}
              onResolvePath={resolveFile}
            />
          </PreviewPane>
        </Suspense>
      </FileActionsProvider>
    </ToastProvider>
  ) : null;

  const onOpenFilePreview = previewSessionKey ? openFile : undefined;
  return {
    shellRef, setSidebarHost, sidebarOpen: sidebar.open, layout, previewOpen, previewPane,
    fileActions: previewSessionKey ? fileActions : undefined, onOpenFilePreview,
    context: {
      sessionKey: previewSessionKey, sidebarHost, forceDrawer: multiplePanes,
      open: sidebar.contextOpen, onOpenChange: onContextChange, onOpenFile: openFile,
    },
    subagent: {
      sidebarHost, forceDrawer: multiplePanes, dismissToken: sidebar.subagentDismissToken,
      onDetailOpenChange: onSubagentChange, onOpenFilePreview,
    },
    turns: pane,
    submittedTurnId: snapshot.submitted?.chatId === chatId ? snapshot.submitted.turnId : null,
  };
}
