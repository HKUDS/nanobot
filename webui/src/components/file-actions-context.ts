import { createContext, useContext } from "react";

import type { FilePreviewPayload, FileReferenceMetadata } from "@/lib/types";

export interface FileActionsContextValue {
  resolveMetadata: (path: string) => Promise<FileReferenceMetadata>;
  loadPreview?: (path: string) => Promise<FilePreviewPayload>;
}

export const FileActionsContext = createContext<FileActionsContextValue | undefined>(undefined);

export const FileActionsProvider = FileActionsContext.Provider;

export function useFilePreviewLoader() {
  return useContext(FileActionsContext)?.loadPreview;
}
