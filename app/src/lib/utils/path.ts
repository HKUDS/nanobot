/**
 * Paths come from the gateway's machine, which may not be this one.
 */
export function fileName(path: string): string {
  return path.split(/[/\\]/u).findLast(Boolean) ?? path
}

export function parentPath(path: string): string {
  return path.replace(/[/\\]+[^/\\]*$/u, '')
}

export function samePath(a: string, b: string): boolean {
  const tidy = (path: string) =>
    path.replaceAll('\\', '/').replace(/(?<=.)\/+$/u, '')
  return tidy(a) === tidy(b)
}

/**
 * A path as seen from a folder, or whole when it lies elsewhere.
 */
export function relativePath(path: string, folder: string): string {
  const base = folder.replace(/[/\\]+$/u, '')
  return base &&
    path.startsWith(base) &&
    /^[/\\]/u.test(path.slice(base.length))
    ? path.slice(base.length + 1)
    : path
}
