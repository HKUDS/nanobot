import { StartupConversation } from "./StartupConversation";
import { StartupManagement } from "./StartupManagement";

export type StartupSurface = "landing" | "overview" | "chat" | "settings" | "skills" | "apps" | "channels" | "automations" | "extensions" | "remote";

/** Also inlined in index.html: keep document startup independent of app modules. */
export function readStartupLayout(settingsSections: readonly string[]) {
  let hash = window.location.hash.slice(1);
  try {
    if ((!hash || hash === "/" || hash === "/new")
      && Date.now() - Number(localStorage.getItem("nanobot-webui.restartStartedAt") || 0) < 300_000) {
      hash = (localStorage.getItem("nanobot-webui.restartRoute") || hash).replace(/^#/, "");
    }
  } catch {
    // With storage disabled, the URL still determines the first paint.
  }
  const [path, query = ""] = hash.split("?", 2);
  const requested = new URLSearchParams(query).get("section");
  const section = requested && settingsSections.includes(requested) ? requested : "overview";
  let surface: StartupSurface = "chat";
  if (!path || path === "/") surface = "landing";
  else if (path === "/overview") surface = "overview";
  else if (path === "/settings") surface = section === "skills" || section === "apps" || section === "channels" || section === "automations" || section === "extensions" ? section : "settings";
  else if (path === "/apps") surface = section === "skills" || section === "channels" ? section : "apps";
  else if (path === "/skills" || path === "/channels" || path === "/automations" || path === "/extensions" || path.startsWith("/extensions/") || path === "/remote") surface = path === "/extensions" || path.startsWith("/extensions/") ? "extensions" : path.slice(1) as StartupSurface;
  const now = new Date();
  const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
  const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const calendarWeeks = Math.ceil(((firstDay.getDay() + 6) % 7 + days) / 7);
  return { surface, section, calendarWeeks, existingChat: /^\/(chat|temporary)\/.+/.test(path) };
}

interface StartupSkeletonProps {
  surface?: StartupSurface;
  section?: string;
  existingChat?: boolean;
  calendarWeeks?: number;
  embedded?: boolean;
  label?: string;
}

/** With no surface the build emits all bodies; the inline script selects the route before paint. */
export function StartupSkeleton({ surface, section = "overview", existingChat = false,
  calendarWeeks = 5, embedded = false, label = "Loading nanobot…" }: StartupSkeletonProps) {
  const Root = embedded ? "section" : "main";
  const conversation = surface === "chat" || surface === "overview";
  return (
    <Root className="startup-shell" aria-busy="true" data-startup-surface={surface ?? "landing"}
      data-startup-section={section} data-existing-chat={existingChat} data-calendar-weeks={calendarWeeks}>
      <span className="startup-status" role="status" data-boot-copy>{label}</span>
      {!embedded && <div className="startup-topbar" aria-hidden="true">
        <div className="startup-block startup-mark" /><div className="startup-block startup-crumb" />
        <div className="startup-utilities">{Array.from({ length: 7 }, (_, i) => <div key={i} className="startup-block" />)}</div>
      </div>}
      <div className="startup-content" aria-hidden="true">
        {(!surface || conversation) && <StartupConversation />}
        {(!surface || (!conversation && surface !== "landing")) && <StartupManagement />}
      </div>
    </Root>
  );
}
