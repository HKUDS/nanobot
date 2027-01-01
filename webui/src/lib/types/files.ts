export interface FileReferenceMetadata {
  path: string;
  relative_path: string | null;
}

interface FilePreviewMetadata {
  path: string;
  display_path: string;
  project_path: string;
  size: number;
}

export type FilePreviewPayload = FilePreviewMetadata & (
  | { kind?: "text"; language: string; content: string; truncated: boolean }
  | { kind: "image"; mime_type: string; data_url: string }
  | { kind: "video" | "download"; url: string }
);
