import type { TFunction } from "i18next";
import type { McpPresetInfo } from "@/lib/types";

export function mcpDescription(preset: McpPresetInfo, t: TFunction) {
  return t(`settings.mcp.presetDescriptions.${preset.name}`, {
    defaultValue: preset.description || preset.note || preset.name,
  });
}

export function appInitials({ display_name, name }: Pick<McpPresetInfo, "name" | "display_name">) {
  return display_name.split(/\s+/).filter(Boolean).slice(0, 2)
    .map(part => part[0]?.toUpperCase()).join("") || name.slice(0, 2).toUpperCase();
}

export function mcpActivity(actionKey: string | null, name: string) {
  const pending = (action: string) => hasActionKey(actionKey, `${action}:${name}`);
  const test = pending("test");
  const enable = pending("enable");
  const reconnect = pending("reconnect");
  const remove = pending("remove");
  const proxy = pending("proxy");
  const tools = pending("tools");
  const oauth = pending("oauth");
  const manage = test || tools || remove || reconnect || proxy;
  const connect = reconnect || enable || oauth;
  return {
    test, enable, remove, proxy, tools, oauth, manage, connect,
    busy: manage || connect || pending("sign_out"),
  };
}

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
