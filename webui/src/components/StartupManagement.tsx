import { cloneElement, type ReactElement } from "react";
import { RemoteDirectoryPlaceholder } from "./settings/shared/RemoteDirectoryPlaceholder";

function repeat(count: number, item: ReactElement) {
  return Array.from({ length: count }, (_, key) => cloneElement(item, { key }));
}
const block = <div className="startup-block" />;
const pair = repeat(2, block);
const triple = repeat(3, block);
const heading = <div className="startup-settings-heading">{block}</div>;
const agenda = <>{block}<div>{pair}</div></>;

type Control = "switch" | "field" | "timeout" | "segments" | "status" | "link" | "overview" | "preset";
function rows(controls: Control[], showHeading = true) {
  return <section>
    {showHeading && heading}
    <div className="startup-card">{controls.map((control, index) => (
      <div className="startup-setting" data-control={control} key={index}>
        <div className="startup-block startup-setting-icon" />
        <div className="startup-block startup-setting-label" />
        <div className="startup-block startup-setting-control" />
      </div>
    ))}</div>
  </section>;
}

const settings = <div className="startup-settings">
  <div className="startup-settings-overview">
    <div className="startup-card startup-usage">{triple}</div>
    {rows(["overview"])}{rows(["overview", "overview", "overview"])}
  </div>
  <div className="startup-notifications">{rows(["switch", "switch"])}<div className="startup-block startup-footnote" /></div>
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
  <div className="startup-block catalog-search startup-search" />
  <div className="catalog-body startup-catalog-frame">
    <div className="startup-catalog-heading">{block}</div>
    <div className="startup-catalog">
      <div className="startup-catalog-group">{block}</div>
      {repeat(6, <div className="startup-catalog-row">
        <div className="startup-block startup-catalog-icon" />
        <div className="startup-catalog-copy">{pair}</div>
        <div className="startup-block startup-catalog-action" />
      </div>)}
    </div>
  </div>
</div>;

const calendar = <div className="startup-automation">
  <div className="startup-automation-composer">{agenda}</div>
  <div className="startup-calendar">
    <div className="startup-calendar-toolbar">
      {pair}<div className="startup-block startup-calendar-filter" /><div className="startup-block startup-calendar-navigation" />
    </div>
    <div className="startup-calendar-weekdays">{repeat(7, block)}</div>
    <div className="startup-calendar-days">{repeat(42, <div>{block}</div>)}</div>
    <div className="startup-agenda">{repeat(3, <div>{agenda}</div>)}</div>
  </div>
</div>;

export function StartupManagement() {
  return <div className="startup-scroll"><div className="startup-management-layout">
    <div className="startup-settings-nav">{repeat(8, <div>{pair}</div>)}</div>
    <div className="startup-page">
      <div className="startup-back">{block}</div>
      {catalog}{calendar}{settings}
      <div className="startup-remote"><RemoteDirectoryPlaceholder /></div>
    </div>
  </div></div>;
}
