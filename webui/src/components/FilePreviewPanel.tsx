import { useCallback, useEffect, useRef, useState } from "react";
import { FilePreviewPanelView, type FilePreviewPanelState } from "@/components/FilePreviewPanelView";
import { ApiError, fetchFilePreview } from "@/lib/api";
import type { FilePreviewPayload } from "@/lib/types";

interface FilePreviewPanelProps {
  sessionKey: string;
  path: string;
  token: string;
  loadPreview?: (path: string) => Promise<FilePreviewPayload>;
  initialPreview?: FilePreviewPayload;
  onOpenFilePreview?: (path: string) => void;
  onResolvePath?: (path: string, canonicalPath: string) => void;
}

function preview(payload?: FilePreviewPayload, previous?: FilePreviewPanelState): FilePreviewPanelState {
  if (!payload) return previous?.status === "loading" ? previous : { status: "loading" };
  return previous?.status === "ready" && previous.payload === payload ? previous : { status: "ready", payload };
}

export function FilePreviewPanel(props: FilePreviewPanelProps) {
  const { path, sessionKey, loadPreview, onOpenFilePreview } = props;
  const [state, setState] = useState(() => preview(props.initialPreview));
  const [imageOpen, setImageOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const lastRetry = useRef(0);
  // Token renewal or a new cache entry alone must not reload or close an open image.
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    let cancelled = false;
    setImageOpen(false);
    const cached = retry === lastRetry.current ? latest.current.initialPreview : undefined;
    lastRetry.current = retry;
    setState(previous => preview(cached, previous));
    (loadPreview?.(path) ?? fetchFilePreview(latest.current.token, sessionKey, path))
      .then(payload => {
        if (cancelled) return;
        setState(previous => preview(payload, previous));
        latest.current.onResolvePath?.(path, payload.path);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState(error instanceof ApiError ? {
          status: "error", message: error.message,
          routeMissing: error.status === 404 && /API route not found/i.test(error.message),
        } : { status: "error" });
      });
    return () => { cancelled = true; };
  }, [path, sessionKey, loadPreview, retry]);

  const handleRetry = useCallback(() => setRetry(count => count + 1), []);
  const reportImageError = useCallback(() => setState({ status: "error" }), []);
  return <FilePreviewPanelView key={`${sessionKey}:${path}`} path={path} state={state} imageOpen={imageOpen}
    onOpenFilePreview={onOpenFilePreview}
    onImageOpenChange={setImageOpen} onImageError={reportImageError} onRetry={handleRetry} />;
}
