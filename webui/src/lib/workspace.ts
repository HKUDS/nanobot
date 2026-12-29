import type { WorkspaceAccessMode, WorkspaceScopePayload, WorkspaceDirectoriesPayload } from "@/lib/types";
const WINDOWS_DRIVE = /^([A-Za-z]):[\\/]/;
export function scopeWithAccessMode(scope: WorkspaceScopePayload, accessMode: WorkspaceAccessMode): WorkspaceScopePayload {
  return { ...scope, access_mode: accessMode, restrict_to_workspace: accessMode === "restricted" };
}
export function normalizeWorkspaceScope(scope: WorkspaceScopePayload): WorkspaceScopePayload {
  return scopeWithAccessMode(
    { ...scope, project_name: scope.project_name ?? projectNameFromPath(scope.project_path) },
    scope.access_mode === "restricted" ? "restricted" : "full",
  );
}
export const projectNameFromPath = (path: string): string =>
  path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).pop() || path;
export function isAbsoluteWorkspacePath(path: string): boolean {
  const t = path.trim();
  return t === "~" || t.startsWith("~/") || t.startsWith("~\\") || t.startsWith("/") || t.startsWith("\\\\") || WINDOWS_DRIVE.test(t);
}
export const normalizeWorkspacePath = (path: string | null | undefined): string =>
  (path ?? "").replace(/\\/g, "/").replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`).replace(/\/+$/, "") || "/";
export const sameWorkspacePath = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && normalizeWorkspacePath(a) === normalizeWorkspacePath(b);
export function workspacePathCompletionQuery(path: string): { path: string; query: string } | null {
  const draft = path.trim();
  if (!isAbsoluteWorkspacePath(draft)) return null;
  if (draft === "~") return { path: "~", query: "" };
  const parts = /^(.*[\\/])([^\\/]*)$/.exec(draft);
  return parts ? { path: parts[1], query: parts[2] } : null;
}
export function workspaceDirectoryPrefix(path: string): string {
  if (!path) return "";
  const win = WINDOWS_DRIVE.test(path) || path.includes("\\");
  return (win ? path.replace(/\//g, "\\") : path).replace(/[\\/]+$/, "") + (win ? "\\" : "/");
}
export function windowsDriveRoot(path: string | null | undefined): string | null {
  const match = path ? WINDOWS_DRIVE.exec(path.trim()) : null;
  return match ? `${match[1].toUpperCase()}:\\` : null;
}
export function workspaceBreadcrumbs(path: string): { name: string; path: string }[] {
  const win = WINDOWS_DRIVE.test(path) || path.startsWith("\\\\");
  const sep = win ? "\\" : "/", norm = win ? path.replace(/\//g, "\\") : path;
  const root = win ? norm.match(/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/)?.[0]
    : norm.startsWith("/") ? "/" : norm.startsWith("~") ? "~" : undefined;
  if (!root) return [{ name: path, path }];
  const crumbs = [{ name: root, path: root }];
  let current = root.replace(/[\\/]$/, "");
  for (const name of norm.slice(root.length).split(sep).filter(Boolean)) {
    current += sep + name;
    crumbs.push({ name, path: current });
  }
  return crumbs;
}
export type BrowseWorkspaceDirectories = (path: string, query: string, showHidden: boolean, allowPartial?: boolean) => Promise<WorkspaceDirectoriesPayload>;
