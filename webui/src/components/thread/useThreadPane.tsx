import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { Pane, paneSidebar } from "@/application/pane/pane";
import type { PaneTarget } from "@/application/pane/view";
import { FileActionsProvider } from "@/components/file-actions-context";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { useFilePreviewState, type FilePreviewStore } from "@/hooks/useFilePreviewState";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { lazyNamed } from "@/lib/lazy-with-preload";
import { useClient } from "@/providers/ClientProvider";
import { useThreadFiles } from "./useThreadFiles";
import { usePanelEscape, useThreadPaneLayout } from "./useThreadPaneLayout";

const FilePreviewPanel = lazyNamed(() => import("@/components/FilePreviewPanel"), m => m.FilePreviewPanel);
const PreviewPane = lazyNamed(() => import("@/components/PreviewPane"), m => m.PreviewPane);

export function preloadThreadPreviewPane(): Promise<void[]> {
  return Promise.all([FilePreviewPanel.preload(), PreviewPane.preload()]);
}

const FILE_PREVIEW_CLOSE_ANIMATION_MS = 320;

export interface ThreadPaneOptions {
  filePreviewStore?: FilePreviewStore;
  multiplePanes?: boolean;
  headerActive?: boolean;
  composerActive?: boolean;
  composerPortalTarget?: HTMLElement | null;
}

export function useThreadPane(target: PaneTarget, {
  filePreviewStore, multiplePanes = false, headerActive = true, composerActive = true, composerPortalTarget,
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
  const { closeFile, openFile, context, subagent, cancelExit } = useMemo(() => {
    let timer: number | undefined;
    const cancelExit = () => {
      cancelResize();
      window.clearTimeout(timer);
      timer = undefined;
    };
    const closeFile = (id?: string) => {
      cancelResize();
      const finish = pane.closeFile(id);
      if (finish) timer = window.setTimeout(() => {
        timer = undefined;
        finish();
      }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
    };
    const inspector = (kind: "context" | "subagent") => (open: boolean) => {
      if (open) cancelExit();
      pane.setInspector(kind, open);
    };
    const openFile = (path: string) => { cancelExit(); pane.openFile(path); };
    return { closeFile, openFile, context: inspector("context"), subagent: inspector("subagent"), cancelExit };
  }, [cancelResize, pane]);
  useEffect(() => cancelExit, [cancelExit, previewSessionKey]);
  usePanelEscape(previewOpen && headerActive, closeFile);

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
    multiplePanes, headerActive, composerActive,
    fileActions: previewSessionKey ? fileActions : undefined, onOpenFilePreview,
    context: {
      sessionKey: previewSessionKey, sidebarHost, forceDrawer: multiplePanes,
      open: sidebar.contextOpen, onOpenChange: context, onOpenFile: openFile,
    },
    subagent: {
      sidebarHost, forceDrawer: multiplePanes, dismissToken: sidebar.subagentDismissToken,
      onDetailOpenChange: subagent, onOpenFilePreview,
    },
    turns: pane,
    submittedTurnId: snapshot.submitted?.chatId === chatId ? snapshot.submitted.turnId : null,
  };
}
