import { snapshotEditRange, type TextRange } from "./text-edit";

export interface LocalAttachment {
  path: string;
  name: string;
  size: number;
  mime: string;
  kind: "image" | "video" | "file";
  url: string;
}

export function attachmentReferences(items: readonly { kind?: LocalAttachment["kind"]; name?: string }[]) {
  const counts = { image: 0, file: 0, video: 0 };
  return items.map(({ kind = "file", name }) => {
    const number = ++counts[kind];
    return { number, label: `[${kind.charAt(0).toUpperCase()}${kind.slice(1)} #${number}${name ? ": " + name : ""}]` };
  });
}

export function* attachmentLabelRanges(text: string, labels: readonly string[]) {
  for (let start = labels.length ? text.indexOf("[") : -1; start >= 0; start = text.indexOf("[", start + 1)) {
    const index = labels.findIndex(label => text.startsWith(label, start));
    if (index < 0) continue;
    const label = labels[index]!;
    const end = start + label.length;
    yield { start, end, label, index };
    start = end - 1;
  }
}

export function isLocalAttachment(value: unknown): value is LocalAttachment {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.path === "string" && row.path.length > 0 && row.path.length <= 4096
    && typeof row.name === "string" && typeof row.mime === "string"
    && typeof row.size === "number" && Number.isSafeInteger(row.size) && row.size > 0
    && typeof row.kind === "string" && ["image", "video", "file"].includes(row.kind)
    && typeof row.url === "string" && (row.url === "" || row.url.startsWith("/api/media/"));
}
export type DraftAttachment =
  | { data_url: string; name?: string; path?: never }
  | { path: string; name?: string; data_url?: never };
export type AttachmentReference =
  | { reference: string; name?: string; path?: never }
  | { path: string; name?: string; reference?: never };

export function pastedFilePath(text: string): string | null {
  let value = text.trim();
  if (!value || value.includes("\0") || /[\r\n]/.test(value)) return null;
  const quoted = (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"));
  if (quoted) value = value.slice(1, -1);
  if (!value || /["`<>|]/.test(value) || /^[a-z][a-z\d+.-]*:\/\//i.test(value)
    || /^[a-z]:[\\/]fakepath[\\/]/i.test(value)) return null;
  if (/^(?:[a-z]:[\\/]|\/|\\\\|\.{1,2}[\\/]|~[\\/])/i.test(value)) return value;
  return (quoted || !/\s/.test(value)) && /(?:[\\/]|\.[\w-]+$)/u.test(value)
    ? value : null;
}

export class PastedPathRange {
  private bounds: TextRange | null;
  constructor(private value: string, bounds: TextRange) { this.bounds = bounds; }

  update(next: string, caret: number): TextRange | null {
    const range = this.bounds;
    if (!range || next === this.value) return range;
    const { start, end, nextEnd } = snapshotEditRange(this.value, next, caret);
    if (end <= range.start) {
      const shift = nextEnd - end;
      this.bounds = { start: range.start + shift, end: range.end + shift };
    } else if (start < range.end) {
      this.bounds = null;
    }
    this.value = next;
    return this.bounds;
  }
}

export interface UploadCapability { path: string; token: string }

const UPLOAD_REQUEST_TIMEOUT_MS = 315_000;

export function uploadCapability(value: unknown): UploadCapability | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  return row.path === "/api/attachments" && typeof row.token === "string" && row.token.length > 0
    ? { path: row.path, token: row.token } : null;
}

export async function uploadAttachments(
  drafts: readonly DraftAttachment[], capability: UploadCapability | null,
  baseUrl: string, stillConnected: () => boolean,
): Promise<AttachmentReference[]> {
  const references: AttachmentReference[] = [];
  for (const draft of drafts) {
    if (!stillConnected()) throw new Error("Connection changed during attachment upload");
    if (draft.path !== undefined) {
      references.push({ path: draft.path, ...(draft.name ? { name: draft.name } : {}) });
      continue;
    }
    if (!capability) throw new Error("Attachment upload connection is not ready");
    const url = new URL(capability.path, baseUrl.replace(/^ws:/, "http:").replace(/^wss:/, "https:"));
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("HTTP upload is unavailable");
    url.search = "";
    url.username = "";
    url.password = "";
    const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(draft.data_url);
    if (!match?.[1] || !match[2]) throw new Error("Invalid attachment preview");
    const raw = atob(match[2]);
    const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
    const response = await fetch(url, {
      method: "POST", redirect: "error", credentials: "same-origin",
      headers: {
        Authorization: `Bearer ${capability.token}`,
        "Content-Type": match[1],
        ...(draft.name ? { "X-Attachment-Name": encodeURIComponent(draft.name) } : {}),
      },
      body: new Blob([bytes], { type: match[1] }),
      signal: AbortSignal.timeout(UPLOAD_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Attachment upload failed (${response.status})`);
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || !("reference" in result)
      || typeof result.reference !== "string") throw new Error("Invalid upload response");
    references.push({ reference: result.reference, ...(draft.name ? { name: draft.name } : {}) });
  }
  if (!stillConnected()) throw new Error("Connection changed during attachment upload");
  return references;
}
