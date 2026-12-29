import { StartupConversation } from "./StartupConversation";
import { cloneElement, type ReactElement } from "react";
import { RemoteDirectoryPlaceholder } from "./settings/shared/RemoteDirectoryPlaceholder";
const repeat = (count: number, item: ReactElement) => Array.from({ length: count }, (_, key) => cloneElement(item, { key }));
const block = <div className="startup-block" />;
const b = (cls: string) => <div className={`startup-block ${cls}`} />;
const pair = repeat(2, block);
const triple = repeat(3, block);
const heading = <div className="startup-settings-heading">{block}</div>;
const agenda = <>{block}<div>{pair}</div></>;
type Control = "switch" | "field" | "timeout" | "segments" | "status" | "link" | "overview" | "preset";
const rows = (controls: Control[], showHeading = true) => <section>
  {showHeading && heading}
  <div className="startup-card">{controls.map((control, index) => <div className="startup-setting" data-control={control} key={index}>
    {b("startup-setting-icon")}{b("startup-setting-label")}{b("startup-setting-control")}
  </div>)}</div>
</section>;
const settings = <div className="startup-settings">
  <div className="startup-settings-overview">
    <div className="startup-card startup-usage">{triple}</div>
    {rows(["overview"])}{rows(["overview", "overview", "overview"])}
  </div>
  <div className="startup-notifications">{rows(["switch", "switch"])}{b("startup-footnote")}</div>
  <div className="startup-models">{rows(["preset"])}<div className="startup-model-actions">{pair}</div></div>
  <div className="startup-capabilities">{heading}{repeat(4, rows(["switch"], false))}</div>
  <div className="startup-runtime">
    {rows(["switch"])}{rows(["switch", "timeout"])}{rows(["switch", "switch", "switch", "switch"])}
    {rows(["field"])}{rows(["status", "status"])}
  </div>
  <div className="startup-advanced">
    {rows(["switch", "segments"])}{rows(["switch", "field", "field", "field", "field", "field"])}{rows(["field", "field", "field"])}
  </div>
  <div className="startup-appearance">
    {heading}<div className="startup-themes">{repeat(3, <div className="startup-card">{pair}</div>)}</div>
    {heading}<div className="startup-card startup-reading">{pair}</div>
    {rows(["switch"], false)}{rows(["segments", "field", "switch"])}
  </div>
  <div className="startup-about">
    <div className="startup-about-brand">{pair}</div>
    {rows(["status"], false)}{rows(["link", "link", "link"], false)}
  </div>
</div>;
const catalog = <div className="startup-panel apps-catalog-layout">
  <div className="catalog-tabs startup-tabs">{triple}</div>
  <div className="catalog-controls startup-controls">
    <div className="catalog-choices startup-primary-choices">{repeat(4, block)}</div>
    <div className="catalog-choices startup-secondary-choices">{triple}</div>
  </div>
  {b("catalog-search startup-search")}
  <div className="catalog-body startup-catalog-frame">
    <div className="startup-catalog-heading">{block}</div>
    <div className="startup-catalog">
      <div className="startup-catalog-group">{block}</div>
      {repeat(6, <div className="startup-catalog-row">{b("startup-catalog-icon")}<div className="startup-catalog-copy">{pair}</div>{b("startup-catalog-action")}</div>)}
    </div>
  </div>
</div>;
const calendar = <div className="startup-automation">
  <div className="startup-automation-composer">{agenda}</div>
  <div className="startup-calendar">
    <div className="startup-calendar-toolbar">{pair}{b("startup-calendar-filter")}{b("startup-calendar-navigation")}</div>
    <div className="startup-calendar-weekdays">{repeat(7, block)}</div>
    <div className="startup-calendar-days">{repeat(42, <div>{block}</div>)}</div>
    <div className="startup-agenda">{repeat(3, <div>{agenda}</div>)}</div>
  </div>
</div>;
export type StartupSurface = "landing" | "overview" | "chat" | "settings" | "skills" | "apps" | "channels" | "automations" | "remote";
export function readStartupLayout(settingsSections: readonly string[]) {
  let hash = window.location.hash.slice(1);
  try {
    if ((!hash || hash === "/" || hash === "/new") && Date.now() - Number(localStorage.getItem("nanobot-webui.restartStartedAt") || 0) < 300_000) {
      hash = (localStorage.getItem("nanobot-webui.restartRoute") || hash).replace(/^#/, "");
    }
  } catch { /* With storage disabled, the URL still determines the first paint. */ }
  const [path, query = ""] = hash.split("?", 2);
  const requested = new URLSearchParams(query).get("section");
  const section = requested && settingsSections.includes(requested) ? requested : "overview";
  let surface: StartupSurface = "chat";
  if (!path || path === "/") surface = "landing";
  else if (path === "/overview") surface = "overview";
  else if (path === "/settings") surface = section === "skills" || section === "apps" || section === "channels" || section === "automations" ? section : "settings";
  else if (path === "/apps") surface = section === "skills" || section === "channels" ? section : "apps";
  else if (path === "/skills" || path === "/channels" || path === "/automations" || path === "/remote") surface = path.slice(1) as StartupSurface;
  const now = new Date();
  const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
  const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const calendarWeeks = Math.ceil(((firstDay.getDay() + 6) % 7 + days) / 7);
  return { surface, section, calendarWeeks, existingChat: /^\/(chat|temporary)\/.+/.test(path) };
}
export function StartupSkeleton({ surface, section = "overview", existingChat = false, calendarWeeks = 5, embedded = false, label = "Loading nanobot…" }: {
  surface?: StartupSurface; section?: string; existingChat?: boolean; calendarWeeks?: number; embedded?: boolean; label?: string;
}) {
  const Root = embedded ? "section" : "main";
  const conversation = surface === "chat" || surface === "overview";
  return <Root className="startup-shell" aria-busy="true" data-startup-surface={surface ?? "landing"}
    data-startup-section={section} data-existing-chat={existingChat} data-calendar-weeks={calendarWeeks}>
    <span className="startup-status" role="status" data-boot-copy>{label}</span>
    {!embedded && <div className="startup-topbar" aria-hidden="true">
      {b("startup-mark")}{b("startup-crumb")}
      <div className="startup-utilities">{repeat(7, block)}</div>
    </div>}
    <div className="startup-content" aria-hidden="true">
      {(!surface || conversation) && <StartupConversation />}
      {(!surface || (!conversation && surface !== "landing")) && <div className="startup-scroll"><div className="startup-management-layout">
        <div className="startup-settings-nav">{repeat(8, <div>{pair}</div>)}</div>
        <div className="startup-page">
          <div className="startup-back">{block}</div>{catalog}{calendar}{settings}
          <div className="startup-remote"><RemoteDirectoryPlaceholder /></div>
        </div>
      </div></div>}
    </div>
  </Root>;
}
