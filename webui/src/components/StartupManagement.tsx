import { RemoteDirectoryPlaceholder } from "./settings/shared/RemoteDirectoryPlaceholder";

function Block({ className = "" }: { className?: string }) {
  return <div className={`startup-block ${className}`} />;
}

function Catalog() {
  return (
    <div className="startup-panel apps-catalog-layout">
      <div className="catalog-tabs startup-tabs"><Block /><Block /><Block /></div>
      <div className="catalog-controls startup-controls">
        <div className="catalog-choices startup-primary-choices"><Block /><Block /><Block /><Block /></div>
        <div className="catalog-choices startup-secondary-choices"><Block /><Block /><Block /></div>
      </div>
      <Block className="catalog-search startup-search" />
      <div className="catalog-body startup-catalog-frame">
        <div className="startup-catalog-heading"><Block /></div>
        <div className="startup-catalog">
          <div className="startup-catalog-group"><Block /></div>
          {Array.from({ length: 6 }, (_, index) => <div key={index} className="startup-catalog-row">
            <Block className="startup-catalog-icon" />
            <div className="startup-catalog-copy"><Block /><Block /></div>
            <Block className="startup-catalog-action" />
          </div>)}
        </div>
      </div>
    </div>
  );
}

function AutomationCalendar() {
  return (
    <div className="startup-automation">
      <div className="startup-automation-composer"><Block /><div><Block /><Block /></div></div>
      <div className="startup-calendar"><div className="startup-calendar-toolbar"><Block /><Block /><Block className="startup-calendar-filter" /><Block className="startup-calendar-navigation" /></div>
        <div className="startup-calendar-weekdays">{Array.from({ length: 7 }, (_, index) => <Block key={index} />)}</div>
        <div className="startup-calendar-days">{Array.from({ length: 42 }, (_, index) => <div key={index}><Block /></div>)}</div>
        <div className="startup-agenda">{[0, 1, 2].map(index => <div key={index}><Block /><div><Block /><Block /></div></div>)}</div>
      </div>
    </div>
  );
}

type Control = "switch" | "field" | "timeout" | "segments" | "status" | "link" | "overview" | "preset";
function Rows({ controls, heading = true }: { controls: Control[]; heading?: boolean }) {
  return <section>
    {heading && <div className="startup-settings-heading"><Block /></div>}
    <div className="startup-card">{controls.map((control, index) => <div className="startup-setting" data-control={control} key={index}>
      <Block className="startup-setting-icon" /><Block className="startup-setting-label" /><Block className="startup-setting-control" />
    </div>)}</div>
  </section>;
}

// Only the selected body is painted. Keep these independent of settings controllers,
// translations and icons: this markup is rendered at build time, before the URL is known.
function Settings() {
  return <div className="startup-settings">
    <div className="startup-settings-overview">
      <div className="startup-card startup-usage"><Block /><Block /><Block /></div>
      <Rows controls={["overview"]} /><Rows controls={["overview", "overview", "overview"]} />
    </div>
    <div className="startup-notifications"><Rows controls={["switch", "switch"]} /><Block className="startup-footnote" /></div>
    <div className="startup-models"><Rows controls={["preset"]} /><div className="startup-model-actions"><Block /><Block /></div></div>
    <div className="startup-capabilities"><div className="startup-settings-heading"><Block /></div>{[0, 1, 2, 3].map(i => <Rows key={i} controls={["switch"]} heading={false} />)}</div>
    <div className="startup-runtime"><Rows controls={["switch"]} /><Rows controls={["switch", "timeout"]} /><Rows controls={["switch", "switch", "switch", "switch"]} /><Rows controls={["field"]} /><Rows controls={["status", "status"]} /></div>
    <div className="startup-advanced"><Rows controls={["switch", "segments"]} /><Rows controls={["switch", "field", "field", "field", "field", "field"]} /><Rows controls={["field", "field", "field"]} /></div>
    <div className="startup-appearance"><div className="startup-settings-heading"><Block /></div>
      <div className="startup-themes">{[0, 1, 2].map(i => <div className="startup-card" key={i}><Block /><Block /></div>)}</div>
      <div className="startup-settings-heading"><Block /></div><div className="startup-card startup-reading"><Block /><Block /></div>
      <Rows controls={["switch"]} heading={false} /><Rows controls={["segments", "field", "switch"]} />
    </div>
    <div className="startup-about"><div className="startup-about-brand"><Block /><Block /></div><Rows controls={["status"]} heading={false} /><Rows controls={["link", "link", "link"]} heading={false} /></div>
  </div>;
}

export function StartupManagement() {
  return <div className="startup-scroll"><div className="startup-management-layout">
    <div className="startup-settings-nav">
      {Array.from({ length: 8 }, (_, index) => <div key={index}><Block /><Block /></div>)}
    </div>
    <div className="startup-page">
      <div className="startup-page-header"><div className="startup-back"><Block /></div><div className="startup-title"><Block /></div></div>
      <Catalog /><AutomationCalendar /><Settings />
      <div className="startup-remote"><div className="startup-remote-description"><Block /><Block /></div><RemoteDirectoryPlaceholder /></div>
    </div>
  </div></div>;
}
