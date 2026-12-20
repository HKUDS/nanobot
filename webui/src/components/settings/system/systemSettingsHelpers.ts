export function hasActionKey(actionKey: string | null, expected: string): boolean {
  if (!actionKey) return false;
  return actionKey === expected || actionKey.split("\n").includes(expected);
}

export function hasActionPrefix(actionKey: string | null, prefix: string): boolean {
  if (!actionKey) return false;
  return actionKey.split("\n").some((entry) => entry.startsWith(prefix));
}

export function actionKeyItemName(key: string): string {
  const sep = key.indexOf(":");
  return sep >= 0 ? key.slice(sep + 1) : key;
}

const activeAppsCatalogRetryHandlers: Array<() => void> = [];

export function registerAppsCatalogRetry(handler: () => void): () => void {
  activeAppsCatalogRetryHandlers.push(handler);
  return () => {
    const index = activeAppsCatalogRetryHandlers.lastIndexOf(handler);
    if (index >= 0) activeAppsCatalogRetryHandlers.splice(index, 1);
  };
}

export function retryActiveAppsCatalog(): void {
  activeAppsCatalogRetryHandlers.at(-1)?.();
}

let activeNanobotFeatureErrorOwner: string | null = null;

export function setNanobotFeatureErrorOwner(owner: string | null): void {
  activeNanobotFeatureErrorOwner = owner;
}

export function getNanobotFeatureErrorOwner(): string | null {
  return activeNanobotFeatureErrorOwner;
}
