import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { FileActionsProvider } from "@/components/file-actions-context";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { useFilePreviewState, type FilePreviewState, type FilePreviewStore } from "@/hooks/useFilePreviewState";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { useClient } from "@/providers/ClientProvider";
import { useThreadFiles } from "./useThreadFiles";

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
  previewSessionKey: string | null;
  chatId: string | null;
  temporary: boolean;
  filePreviewStore?: FilePreviewStore;
  multiplePanes: boolean;
  headerActive: boolean;
}

/** The pane's file, context and task views share one sidebar and one session lifetime. */
export function useThreadPane({
  previewSessionKey, chatId, temporary, filePreviewStore, multiplePanes, headerActive,
}: ThreadPaneOptions) {
  const { token } = useClient();
  const { fileActions, filePreviews } = useThreadFiles({ previewSessionKey, chatId, temporary });
  const shellRef = useRef<HTMLElement | null>(null);
  const [submittedViewportTurn, setSubmittedViewportTurn] = useState<{ chatId: string; turnId: string } | null>(null);
  const { state: previewState, openFile, resolveFile, selectTab, closeTab, close: closePreview, setWidth: setFilePreviewWidth } =
    useFilePreviewState(previewSessionKey, filePreviewStore);
  const [contextSidebarOpen, setContextSidebarOpen] = useState(false);
  const [subagentSidebarOpen, setSubagentSidebarOpen] = useState(false);
  const [subagentDismissToken, setSubagentDismissToken] = useState(0);
  useLayoutEffect(() => {
    if (multiplePanes || !previewSessionKey) setContextSidebarOpen(false);
    if (!previewSessionKey) setSubagentSidebarOpen(false);
  }, [multiplePanes, previewSessionKey]);
  const [contextSidebarHost, setContextSidebarHost] = useState<HTMLElement | null>(null);
  const setSidebarHost = useCallback((node: HTMLElement | null) => { shellRef.current = node; setContextSidebarHost(node); }, []);
  const [closingPreview, setClosingPreview] = useState<{ key: string; state: FilePreviewState } | null>(null);
  const filePreviewClosing = closingPreview?.key === previewSessionKey;
  const visiblePreview = filePreviewClosing ? closingPreview.state : previewState;
  const activePreview = (contextSidebarOpen || subagentSidebarOpen) ? undefined : visiblePreview.tabs.find((tab) => tab.id === visiblePreview.activeId);
  const previewOpen = Boolean(activePreview);
  const sidebarOpen = previewOpen || contextSidebarOpen || subagentSidebarOpen;
  const { width: filePreviewWidth, panelRef: previewPanelRef, startResize: handleFilePreviewResizeStart, cancelResize: cancelPreviewResize } = useFilePreviewResize(
    shellRef, previewOpen, previewState.width, setFilePreviewWidth,
  );
  const filePreviewCloseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
    setSubmittedViewportTurn(null);
  }, [cancelPreviewResize, previewSessionKey]);

  useEffect(() => {
    return () => {
      if (filePreviewCloseTimerRef.current !== null) {
        window.clearTimeout(filePreviewCloseTimerRef.current);
      }
    };
  }, []);

  const handleCloseFilePreview = useCallback(() => {
    if (!previewSessionKey || !previewState.activeId || filePreviewClosing) return;
    cancelPreviewResize();
    setClosingPreview({ key: previewSessionKey, state: previewState });
    // Record the closed state immediately, even if navigation interrupts the animation.
    closePreview();
    filePreviewCloseTimerRef.current = window.setTimeout(() => {
      filePreviewCloseTimerRef.current = null;
      setClosingPreview(null);
    }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
  }, [cancelPreviewResize, previewSessionKey, filePreviewClosing, previewState, closePreview]);

  const cancelPreviewClose = useCallback(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
  }, [cancelPreviewResize]);

  const handleOpenFilePreview = useCallback((path: string) => {
    setContextSidebarOpen(false);
    setSubagentSidebarOpen(false);
    setSubagentDismissToken((token) => token + 1);
    cancelPreviewClose();
    openFile(path);
  }, [cancelPreviewClose, openFile]);

  const handleContextSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      cancelPreviewClose(); closePreview();
      setSubagentSidebarOpen(false);
      setSubagentDismissToken((token) => token + 1);
    }
    setContextSidebarOpen(open);
  }, [cancelPreviewClose, closePreview]);

  const handleSubagentSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      setContextSidebarOpen(false);
      cancelPreviewClose(); closePreview();
    }
    setSubagentSidebarOpen(open);
  }, [cancelPreviewClose, closePreview]);

  const handleClosePreviewTab = useCallback((id: string) => {
    if (previewState.tabs.length === 1) handleCloseFilePreview();
    else {
      cancelPreviewResize();
      closeTab(id);
    }
  }, [cancelPreviewResize, previewState.tabs.length, handleCloseFilePreview, closeTab]);

  // Markdown blocks can retain rendered links while their text is unchanged.
  // Keep their callback stable, but always act on the current pane/session state.
  const openFilePreviewRef = useRef(handleOpenFilePreview);
  openFilePreviewRef.current = handleOpenFilePreview;
  const openFilePreview = useCallback((path: string) => openFilePreviewRef.current(path), []);

  useEffect(() => {
    if (!previewOpen || !headerActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // Let a dialog/menu above the pane consume Escape without closing this preview.
      if (hasAnyOverlayMounted()) return;
      event.preventDefault();
      handleCloseFilePreview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewOpen, headerActive, handleCloseFilePreview]);

  const previewPane = activePreview && previewSessionKey ? (
    <ToastProvider key={previewSessionKey} scopeKey={previewSessionKey}>
      <FileActionsProvider value={fileActions}>
        <Suspense fallback={null}>
          <PreviewPane
            tabs={visiblePreview.tabs}
            activeId={activePreview.id}
            width={filePreviewWidth}
            isClosing={filePreviewClosing}
            onSelect={selectTab}
            onCloseTab={handleClosePreviewTab}
            onClose={handleCloseFilePreview}
            panelRef={previewPanelRef}
            onResizeStart={handleFilePreviewResizeStart}
          >
            <LocalToastViewport surface="preview" />
            <FilePreviewPanel
              key={activePreview.id}
              sessionKey={previewSessionKey}
              path={activePreview.value}
              token={token}
              loadPreview={filePreviews.load}
              initialPreview={filePreviews.peek(activePreview.value)}
              onOpenFilePreview={openFilePreview}
              onResolvePath={resolveFile}
            />
          </PreviewPane>
        </Suspense>
      </FileActionsProvider>
    </ToastProvider>
  ) : null;

  return {
    shellRef, setSidebarHost, contextSidebarHost, sidebarOpen,
    contextSidebarOpen, handleContextSidebarOpenChange,
    subagentDismissToken, handleSubagentSidebarOpenChange,
    previewOpen, previewPane, fileActions, openFilePreview, handleOpenFilePreview,
    submittedViewportTurn, setSubmittedViewportTurn,
  };
}
