import { isAppsSection, SETTINGS_SECTION_KEYS, type SettingsFocusTarget, type SettingsSectionKey } from "@/components/settings/contracts";

export const RESTART_STARTED_KEY = "nanobot-webui.restartStartedAt";
export const RESTART_ROUTE_KEY = "nanobot-webui.restartRoute";
const RESTART_ROUTE_TTL_MS = 5 * 60 * 1000;

export type ShellView = "overview" | "chat" | "settings" | "apps" | "automations" | "remote";
export type ShellRoute = {
  view: ShellView;
  activeKey: string | null;
  settingsSection: SettingsSectionKey;
  settingsFocus?: SettingsFocusTarget;
  temporary?: boolean;
  landing?: boolean;
};

export function defaultShellRoute(): ShellRoute {
  return { view: "chat", activeKey: null, settingsSection: "overview" };
}

export function overviewShellRoute(): ShellRoute {
  return { view: "overview", activeKey: null, settingsSection: "overview" };
}

export function shellViewForSettingsSection(section: SettingsSectionKey): ShellView {
  if (isAppsSection(section)) return "apps";
  return section === "automations" ? section : "settings";
}

export function changesSettingsSurface(current: ShellRoute, next: ShellRoute): boolean {
  return !["chat", "overview", "remote"].includes(current.view) &&
    (current.view !== next.view || current.settingsSection !== next.settingsSection);
}

export function rememberRestartRoute(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RESTART_ROUTE_KEY, window.location.hash || "#/new");
  } catch { /* Storage may be disabled. */ }
}

function writeHash(hash: string, state: unknown, replace: boolean) {
  const { history, location } = window;
  history[replace ? "replaceState" : "pushState"](state, "", location.pathname + location.search + hash);
}

function readHash() {
  const hash = window.location.hash.replace(/^#/, "");
  if (hash && hash !== "/" && hash !== "/new") return hash;
  try {
    const { localStorage } = window;
    const started = Number(localStorage.getItem(RESTART_STARTED_KEY));
    const saved = localStorage.getItem(RESTART_ROUTE_KEY);
    localStorage.removeItem(RESTART_ROUTE_KEY);
    if (!started || !saved || Date.now() - started > RESTART_ROUTE_TTL_MS) return hash;
    const restored = saved.replace(/^#/, "");
    writeHash(`#${restored}`, null, true);
    return restored;
  } catch {
    return hash;
  }
}

export function readShellRoute(): ShellRoute {
  const chat = defaultShellRoute();
  if (typeof window === "undefined") return chat;
  const hash = readHash();
  if (!hash || hash === "/") return { ...chat, landing: true };
  const [path, query] = hash.split("?", 2);
  const temporary = path.startsWith("/temporary/");
  if (temporary || path.startsWith("/chat/")) {
    try {
      const id = decodeURIComponent(path.slice(path.indexOf("/", 1) + 1)).trim();
      if (!id) return chat;
      return temporary ? { ...chat, activeKey: `websocket:${id}`, temporary } : { ...chat, activeKey: id };
    } catch {
      return chat;
    }
  }

  const params = new URLSearchParams(query);
  const saved: unknown = window.history.state?.nanobotReturnChat;
  const back = saved && typeof saved === "object" && "hash" in saved && saved.hash === window.location.hash ? saved : null;
  const origin = {
    activeKey: params.get("chat")?.trim() || (back && "key" in back && typeof back.key === "string" ? back.key : null),
    temporary: !!back && "temporary" in back && back.temporary === true,
  };
  const requested = params.get("section");
  const section = SETTINGS_SECTION_KEYS.find(key => key === requested) ?? "overview";
  switch (path) {
    case "/overview": return { ...overviewShellRoute(), ...origin };
    case "/remote": return { ...origin, view: "remote", settingsSection: "overview" };
    case "/apps": return { ...origin, view: "apps", settingsSection: isAppsSection(section) ? section : "apps" };
    case "/skills": return { ...origin, view: "apps", settingsSection: "skills" };
    case "/channels": return { ...origin, view: "apps", settingsSection: "channels" };
    case "/automations": return { ...origin, view: "automations", settingsSection: "automations" };
    case "/settings": {
      const focus = params.get("focus");
      let settingsFocus: SettingsFocusTarget | undefined;
      if (section === "advanced" && (focus === "sandbox" || focus === "sandbox-launcher")) settingsFocus = focus;
      if (section === "models" && (focus?.startsWith("image-input:") || focus?.startsWith("provider:"))) {
        settingsFocus = focus as `image-input:${string}` | `provider:${string}`;
      }
      return { ...origin, view: shellViewForSettingsSection(section), settingsSection: section, settingsFocus };
    }
    default: return chat;
  }
}

function shellRouteHash({ view, activeKey, temporary, settingsSection, settingsFocus }: ShellRoute): string {
  if (view === "chat") {
    if (temporary && activeKey?.startsWith("websocket:")) {
      return `#/temporary/${encodeURIComponent(activeKey.slice("websocket:".length))}`;
    }
    return activeKey ? `#/chat/${encodeURIComponent(activeKey)}` : "#/new";
  }
  const params = new URLSearchParams();
  if ((view === "settings" && settingsSection !== "overview") || (view === "apps" && settingsSection !== "apps")) {
    params.set("section", settingsSection);
    if (view === "settings" && settingsFocus) params.set("focus", settingsFocus);
  }
  return `#/${view}${params.toString() ? `?${params}` : ""}`;
}

export function shellRouteKey(route: ShellRoute): string {
  return `${shellRouteHash(route)}|${route.landing ? "1" : "0"}|${route.activeKey ?? ""}|${route.temporary ? "1" : "0"}|${route.settingsFocus ?? ""}`;
}

export function writeShellRoute(route: ShellRoute, replace = false): void {
  if (typeof window === "undefined") return;
  const hash = shellRouteHash(route);
  const nanobotReturnChat = route.view === "chat" ? null : { hash, key: route.activeKey, temporary: route.temporary === true };
  writeHash(hash, { ...window.history.state, nanobotReturnChat }, replace || window.location.hash === hash);
}
