import { useCallback, useMemo, useRef } from "react";
import { createFilePreviewResource } from "@/lib/file-preview-resource";
import { ApiError, fetchFilePreviewAvailability, fetchFilePreview, fetchFileReferenceMetadata } from "@/lib/api";
import type { FilePreviewPayload, FileReferenceMetadata } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

type FilePreviewAvailabilityCacheEntry = {
  available?: boolean;
  promise: Promise<boolean>;
  revision: number;
};

interface ThreadFileScope {
  previewSessionKey: string | null;
  chatId: string | null;
  temporary: boolean;
}

export function useThreadFileAvailability({ previewSessionKey, chatId, temporary }: ThreadFileScope, messageCount: number) {
  const { client, getToken } = useClient();
  const filePreviewAvailabilityCache = useMemo(
    () => new Map<string, FilePreviewAvailabilityCacheEntry>(),
    [previewSessionKey],
  );
  const filePreviewAvailabilityRevisionRef = useRef(messageCount);
  filePreviewAvailabilityRevisionRef.current = messageCount;
  const resolveFilePreviewAvailability = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.resolve(false);
    const currentRevision = filePreviewAvailabilityRevisionRef.current;
    const cached = filePreviewAvailabilityCache.get(path);
    if (
      cached
      && (cached.available !== false || cached.revision === currentRevision)
    ) {
      return cached.promise;
    }
    const request = temporary
      ? client.requestMutation<{ available: boolean }>("temporary_chat.file_preview", {
          chat_id: chatId, path, probe: true,
        }).then((result) => result.available)
      : fetchFilePreviewAvailability(getToken(), previewSessionKey, path);
    const pending = request.catch(
      (error: unknown) => {
        if (error instanceof ApiError) {
          if (error.status === 404 && /API route not found/i.test(error.message)) {
            return true;
          }
          if ([400, 403, 404, 413, 415].includes(error.status)) return false;
        }
        return false;
      },
    );
    const entry: FilePreviewAvailabilityCacheEntry = {
      promise: pending,
      revision: currentRevision,
    };
    filePreviewAvailabilityCache.set(path, entry);
    void pending.then((available) => {
      if (filePreviewAvailabilityCache.get(path) === entry) {
        entry.available = available;
      }
    });
    return pending;
  }, [
    filePreviewAvailabilityCache,
    getToken,
    previewSessionKey,
    temporary,
    client,
    chatId,
  ]);
  return resolveFilePreviewAvailability;
}

export function useThreadFiles({ previewSessionKey, chatId, temporary }: ThreadFileScope) {
  const { client, getToken } = useClient();
  const loadTemporaryFilePreview = useCallback((path: string) =>
    client.requestMutation<FilePreviewPayload>("temporary_chat.file_preview", {
      chat_id: chatId, path,
    }).catch((error: unknown) => {
      if (error instanceof Error && "status" in error && typeof error.status === "number") {
        throw new ApiError(error.status, error.message);
      }
      throw error;
    }), [client, chatId]);

  const resolveFileMetadata = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary
      ? client.requestMutation<FileReferenceMetadata>("temporary_chat.file_preview", {
        chat_id: chatId, path, metadata: true,
      })
      : fetchFileReferenceMetadata(getToken(), previewSessionKey, path);
  }, [chatId, client, getToken, previewSessionKey, temporary]);
  const loadFilePreview = useCallback((path: string) => {
    if (!previewSessionKey) return Promise.reject(new Error("No active session"));
    return temporary ? loadTemporaryFilePreview(path) : fetchFilePreview(getToken(), previewSessionKey, path);
  }, [previewSessionKey, temporary, loadTemporaryFilePreview, getToken]);
  const filePreviews = useMemo(() => createFilePreviewResource(loadFilePreview), [loadFilePreview]);
  const fileActions = useMemo(() => ({
    resolveMetadata: resolveFileMetadata,
    loadPreview: filePreviews.load,
  }), [resolveFileMetadata, filePreviews]);
  return { fileActions, filePreviews };
}
