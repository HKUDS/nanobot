import { useCallback, useEffect, useRef, useState, type ReactNode, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { ToggleButton } from "@/components/ui/toggle-button";
import { SettingsGroup, SettingsRow, SettingsSectionTitle, RestartRequiredNotice, RestartSettingsFooter } from "@/components/settings/shared/SettingsControls";
import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import { TimezonePicker } from "@/components/settings/shared/TimezonePicker";
import { SettingsTextEditor } from "@/components/settings/shared/SettingsTextEditor";
import { SharedProxyEditor } from "@/components/settings/shared/SharedProxyEditor";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { SandboxSettings } from "@/components/settings/system/SandboxSettings";
import { Input } from "@/components/ui/input";
import { RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS, SANDBOX_LAUNCHER_GROUP, type RuntimeConfigField, type RuntimeConfigPage } from "@/components/settings/system/runtime-config-fields";
import { updateRuntimeConfigSettings } from "@/lib/api";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { RuntimeConfigValue, SettingsPayload } from "@/lib/types";
import type { ApplySettingsPayload, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";
import { AnimatedPresencePanel } from "@/components/ui/motion-primitives";
const PRESETS = [900, 1800, 3600, 21600, 43200, 86400];
type ControlProps = Pick<ComponentProps<typeof Input>, "id" | "disabled" | "aria-label" | "aria-describedby" | "aria-invalid">;
type Draft = string | boolean;
const listValues = (raw: string) => raw.split("\n").map(l => l.trim()).filter(Boolean);
const displayValue = (v: RuntimeConfigValue | undefined): Draft =>
  typeof v === "boolean" ? v : Array.isArray(v) ? v.join("\n") : v == null ? "" : String(v);
function formatDuration(seconds: number, locale: string): string {
  const [unit, divisor] = seconds % 3600 === 0 ? ["hour", 3600] as const
    : seconds % 60 === 0 ? ["minute", 60] as const : ["second", 1] as const;
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(seconds / divisor);
}
function sectionForGroup(groupId: string): SettingsSectionKey {
  const page = RUNTIME_CONFIG_GROUPS.find(g => g.id === groupId)?.page;
  return page === "runtime" || groupId === "observability" ? "runtime"
    : page === "advanced" || groupId === SANDBOX_LAUNCHER_GROUP ? "advanced" : "capabilities";
}
function ShellRuntimeControl({ value, maximum, controlProps, error, onChange, onReject }: {
  value: string; maximum?: number; controlProps: ControlProps; error?: { id: string; message: string };
  onChange: (value: string) => void; onReject: (message: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const tr = (k: string, v?: Record<string, unknown>) => t(`settings.runtimeConfig.${k}`, v);
  const [customSelected, setCustomSelected] = useState(false);
  const presets = PRESETS.filter(s => maximum === undefined || s <= maximum);
  if (maximum !== undefined && !presets.includes(maximum)) presets.push(maximum);
  const custom = customSelected || controlProps["aria-invalid"] === true || (value !== "0" && !presets.includes(Number(value)));
  const limitId = `${controlProps.id}-limit`;
  const describedBy = `${controlProps["aria-describedby"] ?? ""}${maximum === undefined ? "" : ` ${limitId}`}`.trim();
  const unit = new Intl.NumberFormat(i18n.language, { style: "unit", unit: "second", unitDisplay: "short" })
    .formatToParts(2).find(p => p.type === "unit")?.value;
  return <div className="w-full space-y-1.5">
    <ProviderPicker
      triggerProps={{ ...controlProps, id: custom ? `${controlProps.id}-preset` : controlProps.id, "aria-describedby": describedBy }}
      value={custom ? "custom" : value} emptyLabel={tr("commandRuntime.custom")}
      providers={[
        ...presets.map(s => ({ name: String(s), label: formatDuration(s, i18n.language) })),
        { name: "0", label: tr("commandRuntime.noLimit") }, { name: "custom", label: tr("commandRuntime.custom") }
      ]}
      onChange={next => { setCustomSelected(next === "custom"); if (next !== "custom") onChange(next); }} />
    <AnimatedPresencePanel open={custom}>
      <div className="relative">
        <Input {...controlProps} aria-label={tr("commandRuntime.customLabel")} aria-describedby={describedBy}
          type="number" inputMode="numeric" min={1} max={maximum} step={1} autoComplete="off" value={value === "0" ? "" : value}
          className="h-9 rounded-full pr-12 text-[13px] aria-[invalid=true]:border-destructive [&::-webkit-inner-spin-button]:appearance-none"
          onChange={e => {
            const next = e.target.value;
            const seconds = Number(next);
            if (next !== "" && (!Number.isSafeInteger(seconds) || seconds < 1 || (maximum !== undefined && seconds > maximum))) {
              return onReject(maximum === undefined ? tr("numberError")
                : tr("commandRuntime.rangeError", { max: maximum.toLocaleString(i18n.language) }));
            }
            setCustomSelected(true); onChange(next);
          }} />
        <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[12px] text-muted-foreground">{unit}</span>
      </div>
    </AnimatedPresencePanel>
    {maximum !== undefined ? <p id={limitId} className="text-[12px] leading-4 text-muted-foreground">
      {tr("commandRuntime.limit", { duration: formatDuration(maximum, i18n.language) })}
    </p> : null}
    <AnimatedPresencePanel open={Boolean(error)}>
      {error ? <p id={error.id} role="alert" className="text-[12px] leading-4 text-destructive">{error.message}</p> : null}
    </AnimatedPresencePanel>
  </div>;
}
function IdleCompactionControl({ id, value, savedMinutes, disabled, errorId, onChange, onCommit }: {
  id: string; value: string; savedMinutes: number; disabled: boolean; errorId?: string;
  onChange: (next: string) => void; onCommit: (next: string) => void;
}) {
  const { t } = useTranslation();
  const tr = (key: string) => t(`settings.runtimeConfig.idleCompaction.${key}`);
  const [editing, setEditing] = useState(false);
  const enabled = editing || value !== "0";
  const lastMinutes = useRef(savedMinutes > 0 ? String(savedMinutes) : "15");
  useEffect(() => { if (savedMinutes > 0) lastMinutes.current = String(savedMinutes); }, [savedMinutes]);
  const toggleId = `${id}-enabled`;
  return <>
    <SettingsRow title={tr("label")} description={tr("help")}>
      <ToggleButton id={toggleId} checked={enabled} disabled={disabled} label={tr("label")} onChange={next => {
        if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0) lastMinutes.current = value;
        setEditing(false); onCommit(next ? lastMinutes.current : "0");
      }} />
    </SettingsRow>
    <AnimatedPresencePanel open={enabled}>
      <SettingsRow title={tr("wait")}>
        <div className="flex items-center gap-2">
          <Input id={id} type="text" inputMode="numeric" value={value} disabled={disabled} aria-label={tr("wait")}
            aria-describedby={`${id}-unit${errorId ? ` ${errorId}` : ""}`} aria-invalid={Boolean(errorId) || undefined}
            className="h-9 w-28 rounded-full text-[13px]" autoComplete="off"
            onChange={e => onChange(e.target.value)} onFocus={() => setEditing(true)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); setEditing(false); onCommit(value); } }}
            onBlur={e => {
              if (e.relatedTarget?.id === toggleId || (e.relatedTarget instanceof Element && e.relatedTarget.closest("[data-settings-reset]"))) return;
              setEditing(false);
            }} />
          <span id={`${id}-unit`} className="text-[13px] text-muted-foreground">{tr("minutes")}</span>
        </div>
      </SettingsRow>
    </AnimatedPresencePanel>
  </>;
}
export function useRuntimeConfigSettings(
  settings: SettingsPayload | null, client: NanobotClient, applyPayload: ApplySettingsPayload,
) {
  const { t, i18n } = useTranslation();
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<Record<string, boolean>>({});
  // Saves can finish or queue another group before React renders the previous result.
  const [state, publish] = useState<{
    drafts: Record<string, Draft>; errors: Record<string, string>; invalidField: string | null;
  }>({ drafts: {}, errors: {}, invalidField: null });
  const focusInvalid = useRef(false);
  useEffect(() => {
    if (state.invalidField && saving === null && focusInvalid.current) {
      focusInvalid.current = false;
      document.getElementById(`runtime-${state.invalidField}`)?.focus();
    }
  }, [state, saving]);
  const live = useRef({ settings, ...state });
  live.current.settings = settings;
  const delay = useRef(600);
  const timer = useRef<number>();
  const clearTimer = () => window.clearTimeout(timer.current);
  const queue = useRef<{ tail: Promise<boolean>; inFlight: string[] }>({ tail: Promise.resolve(true), inFlight: [] }).current;
  function setGroup(group: string, message = "", invalidField: string | null = null, focus = false) {
    const next = { drafts: live.current.drafts, errors: { ...live.current.errors, [group]: message }, invalidField };
    live.current = { settings: live.current.settings, ...next };
    focusInvalid.current = focus;
    publish(next);
  }
  const stored = (path: string) => displayValue(live.current.settings?.runtime_config?.[path]);
  // Settings search indexes visible fields, so invalidate its reader only when values change.
  const value = useCallback((path: string): Draft => live.current.drafts[path] ?? stored(path), [state.drafts, settings?.runtime_config]);
  const visible = (f: RuntimeConfigField) => !f.when || (Array.isArray(f.when.value)
    ? f.when.value.includes(String(value(f.when.path))) : value(f.when.path) === f.when.value);
  const dirty = ({ path }: RuntimeConfigField) => live.current.drafts[path] !== undefined && live.current.drafts[path] !== stored(path);
  const hasManualErrorInGroup = (group: string) => Boolean(
    live.current.errors[group] && live.current.invalidField
    && RUNTIME_CONFIG_FIELDS.some(f => f.group === group && f.path === live.current.invalidField && f.manual),
  );
  const discard = (group: string, submitted?: Record<string, Draft>, manualOnly = false) => {
    const next = { ...live.current.drafts };
    for (const { path, group: owner, manual } of RUNTIME_CONFIG_FIELDS) {
      if (owner === group && (!manualOnly || manual) && (!submitted || (path in submitted && next[path] === submitted[path]))) delete next[path];
    }
    live.current.drafts = next;
    if (submitted && hasManualErrorInGroup(group) && !Object.keys(submitted).includes(live.current.invalidField!)) {
      setGroup(group, live.current.errors[group], live.current.invalidField, false);
    } else setGroup(group);
  };
  const change = (field: RuntimeConfigField, next: Draft) => {
    delay.current = ["boolean", "toggle", "select"].includes(field.kind) ? 0 : 600;
    live.current.drafts = { ...live.current.drafts, [field.path]: next };
    setSaved(prev => ({ ...prev, [field.group]: false }));
    if (!field.manual && hasManualErrorInGroup(field.group)) setGroup(field.group, live.current.errors[field.group], live.current.invalidField, false);
    else setGroup(field.group);
  };
  const reject = (field: RuntimeConfigField, message: string, focus = true) => {
    setSaved(prev => ({ ...prev, [field.group]: false }));
    setGroup(field.group, message, field.path, focus);
  };
  const submit = async (group: string, values: Record<string, RuntimeConfigValue>) => {
    const payload = await updateRuntimeConfigSettings(client, values);
    if (Object.keys(values).some(p => p.startsWith("tools.cli_apps.") || p === "network.proxy")) invalidateToolsCatalog(client);
    live.current.settings = payload;
    applyPayload(payload);
    setSaved(prev => ({ ...prev, [group]: true }));
  };
  const runSave = async (
    group: string, edits: Record<string, Draft> = {},
    { focusOnError = true, scope = "all" }: { focusOnError?: boolean; scope?: "all" | "auto" | "manual" } = {},
  ): Promise<boolean> => {
    const current = live.current.settings;
    if (!current?.runtime_config) return true;
    const values: Record<string, RuntimeConfigValue> = {};
    const submitted: Record<string, Draft> = {};
    for (const field of RUNTIME_CONFIG_FIELDS) {
      if (field.group !== group || !visible(field) || (scope === "auto" && field.manual) || (scope === "manual" && !field.manual)) continue;
      const { path, kind, min } = field;
      const raw = edits[path] ?? value(path);
      if (raw === stored(path)) continue;
      submitted[path] = raw;
      if (kind === "idle-compaction") {
        if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) {
          reject(field, t("settings.runtimeConfig.idleCompaction.numberError"), focusOnError);
          return false;
        }
        values[path] = Number(raw);
      } else if (kind === "number" || kind === "duration") {
        const max = kind === "duration" ? current.advanced.exec_max_runtime_limit : field.max;
        const parsed = Number(raw);
        if (!String(raw).trim() || !Number.isInteger(parsed) || (min !== undefined && parsed < min) || (max !== undefined && parsed > max)) {
          const bounds = { min: min?.toLocaleString(i18n.language), max: max?.toLocaleString(i18n.language) };
          setGroup(group, min === undefined ? t("settings.runtimeConfig.numberError")
            : t(max === undefined ? "settings.runtimeConfig.numberMinError" : "settings.runtimeConfig.numberRangeError", bounds), path, focusOnError);
          return false;
        }
        values[path] = parsed;
      } else values[path] = kind === "list" ? listValues(String(raw)) : kind === "nullable" ? (String(raw).trim() || null) : raw;
    }
    const changed = Object.keys(submitted);
    if (!changed.length) return true;
    setSaving(group);
    const keepManualError = scope === "auto" && hasManualErrorInGroup(group);
    setGroup(group, keepManualError ? live.current.errors[group] : "", live.current.invalidField, focusInvalid.current);
    try {
      await submit(group, values);
      discard(group, submitted);
      return true;
    } catch (error) {
      const message = (error as Error).message;
      const sandboxReason = message.match(/sandbox_launcher_([a-z_]+)/)?.[1];
      const failedPath = sandboxReason ? "tools.exec.sandbox_launcher"
        : changed.find(p => message.startsWith(p)) ?? (changed.length === 1 ? changed[0] : null);
      const errorText = sandboxReason ? t(`settings.sandbox.reasons.${sandboxReason}`, { defaultValue: t("settings.sandbox.saveError") }) : message;
      setGroup(group, errorText, failedPath, focusOnError);
      return false;
    } finally { setSaving(null); }
  };
  const save = (...args: Parameters<typeof runSave>) => {
    const run = () => runSave(...args);
    queue.inFlight.push(args[0]);
    queue.tail = queue.tail.then(run, run);
    void queue.tail.finally(() => queue.inFlight.shift());
    return queue.tail;
  };
  const manualDirtyGroups = (section?: SettingsSectionKey) => new Set(
    RUNTIME_CONFIG_FIELDS.filter(f => f.manual && visible(f) && dirty(f) && (!section || sectionForGroup(f.group) === section)).map(f => f.group),
  );
  const nextAutoGroup = (section?: SettingsSectionKey, skipErrored = false) =>
    RUNTIME_CONFIG_FIELDS.find(f => !f.manual && dirty(f) && visible(f)
      && (!skipErrored || !live.current.errors[f.group] || hasManualErrorInGroup(f.group))
      && (!section || sectionForGroup(f.group) === section))?.group;
  const saveGroups = async (next: () => string | undefined, focusOnError = true, scope: "all" | "auto" | "manual" = "all"): Promise<string | null> => {
    if (queue.inFlight.length && !(await queue.tail)) return "";
    while (live.current.settings?.runtime_config) {
      const group = next();
      if (!group) break;
      if (!(await save(group, {}, { focusOnError, scope }))) return group;
    }
    return null;
  };
  const flushAuto = async (section?: SettingsSectionKey, background = false) => {
    clearTimer();
    return (await saveGroups(() => nextAutoGroup(section, background), !background, "auto")) === null;
  };
  const editOwner = (section: SettingsSectionKey) => ({
    needsCompletion: () => queue.inFlight.some(g => sectionForGroup(g) === section) || !!nextAutoGroup(section),
    commit: () => flushAuto(section),
    reset() {
      for (const { id } of RUNTIME_CONFIG_GROUPS) if (sectionForGroup(id) === section) discard(id);
      if (section === "runtime") discard("observability");
    },
  });
  const hasManualDrafts = (section?: SettingsSectionKey) => manualDirtyGroups(section).size > 0;
  const discardManual = (section?: SettingsSectionKey) => { for (const g of manualDirtyGroups(section)) discard(g, undefined, true); };
  const saveManual = async (section?: SettingsSectionKey) => {
    const failed = await saveGroups(() => manualDirtyGroups(section).values().next().value, true, "manual");
    return failed === null ? { ok: true } : { ok: false, failedSection: failed ? sectionForGroup(failed) : undefined };
  };
  const manualDirty = hasManualDrafts();
  const latest = useRef({ save, flushAuto, hasManualDrafts, pending: nextAutoGroup(undefined, true) });
  latest.current = { save, flushAuto, hasManualDrafts, pending: nextAutoGroup(undefined, true) };
  useEffect(() => {
    if (saving || !latest.current.pending) return;
    timer.current = window.setTimeout(() => {
      const { pending, save: run } = latest.current;
      if (pending) void run(pending, {}, { focusOnError: false, scope: "auto" });
    }, delay.current);
    return clearTimer;
  }, [state.drafts, saving]);
  useEffect(() => {
    if (!manualDirty) return;
    const warn = (e: BeforeUnloadEvent) => { if (latest.current.hasManualDrafts()) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [manualDirty]);
  useEffect(() => () => { void latest.current.flushAuto(undefined, true); }, []);
  return {
    value, visible, dirty, discard, change, reject, save, editOwner, hasManualDrafts, discardManual, saveManual,
    saving, errors: state.errors, invalidField: state.invalidField, saved,
    saveList: (f: RuntimeConfigField, next: string) => submit(f.group, { [f.path]: listValues(next) }),
    toggle: (path: string, enabled: boolean) => { const f = RUNTIME_CONFIG_FIELDS.find(i => i.path === path); if (f) change(f, enabled); },
    commit: (f: RuntimeConfigField, next: Draft) => {
      if (next === value(f.path) && !dirty(f)) return;
      change(f, next); void save(f.group, { [f.path]: next }, { scope: f.manual ? "all" : "auto" });
    },
    saveProxy: async (next: string) => {
      setSaving("proxy");
      try { await submit("proxy", { "network.proxy": next.trim() || null }); discard("proxy"); }
      finally { setSaving(null); }
    },
  };
}
export type RuntimeConfigController = ReturnType<typeof useRuntimeConfigSettings>;
export function RuntimeConfigSettings({
  page, settings, state, client, sandboxSupported = false, onRestart, isRestarting, remoteBrowserAccess, children, focusTarget, advancedOpenSignal,
}: {
  page: RuntimeConfigPage; settings: SettingsPayload; state: RuntimeConfigController; client?: NanobotClient;
  sandboxSupported?: boolean; focusTarget?: SettingsFocusTarget; advancedOpenSignal?: number;
  onRestart?: () => void; isRestarting: boolean; remoteBrowserAccess: boolean; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const tr = (key: string) => t(`settings.runtimeConfig.${key}`);
  if (!settings.runtime_config) return <div className="settings-stack">
    <p className="settings-editor text-[13px] leading-5 text-muted-foreground">{tr("unavailable")}</p>{children}
  </div>;
  const groups = RUNTIME_CONFIG_GROUPS.filter(g => g.page === page);
  const restartPending = RUNTIME_CONFIG_FIELDS.some(f =>
    (groups.some(g => g.id === f.group) || (page === "advanced" && f.group === SANDBOX_LAUNCHER_GROUP))
    && settings.restart_required_reasons.includes(f.path),
  );
  return <div className="settings-stack">
    {restartPending && onRestart ? <RestartRequiredNotice message={t("settings.status.savedRestartApply")}
      onRestart={onRestart} isRestarting={isRestarting} /> : null}
    {groups.map(group => {
      const sandbox = group.id === "shell" && sandboxSupported && settings.advanced.exec_sandbox_status && client;
      if (group.enabledBy && state.value(group.enabledBy) === false && !sandbox) return null;
      if (group.id === "chat") return <div key={group.id}>{children}</div>;
      const fields = RUNTIME_CONFIG_FIELDS.filter(f => f.group === group.id && (!sandbox || f.path !== "tools.exec.sandbox"));
      const saving = state.saving === group.id;
      const visibleFields = fields.filter(state.visible);
      const dirty = visibleFields.some(state.dirty);
      const disabled = saving || isRestarting;
      const title = tr(`groups.${group.id}.title`);
      const errorId = `runtime-error-${group.id}`;
      const save = () => void state.save(group.id);
      const invalidField = visibleFields.find(f => state.invalidField === f.path);
      const inlineError = invalidField && invalidField.path !== "network.proxy"
        && !["idle-compaction", "boolean", "toggle", "list"].includes(invalidField.kind);
      const error = sandbox && state.invalidField === "tools.exec.sandbox" ? undefined : state.errors[group.id];
      const section = <section key={group.id} aria-label={title}>
        {!sandbox ? <SettingsSectionTitle>
          {group.id === "proxy" ? <SettingsHint description={tr("fields.network_proxy.help")}>{title}</SettingsHint> : title}
        </SettingsSectionTitle> : null}
        <form noValidate onSubmit={e => { e.preventDefault(); save(); }} onBlur={e => {
          if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return;
          if (fields.some(f => f.kind === "idle-compaction" && state.dirty(f))) save();
        }}>
          <fieldset disabled={isRestarting} aria-busy={saving || undefined} className="min-w-0">
            <legend className="sr-only">{title}</legend>
            <button type="submit" hidden />
            <SettingsGroup>
              {visibleFields.map(field => {
                const id = `runtime-${field.path}`;
                const current = state.value(field.path);
                const val = String(current);
                const invalid = field === invalidField;
                const feedback = invalid && error ? { id: errorId, message: error } : undefined;
                const onChange = (next: Draft) => state.change(field, next);
                if (field.kind === "idle-compaction") return <IdleCompactionControl key={field.path} id={id} value={val}
                    savedMinutes={Number(settings.runtime_config?.[field.path])} disabled={disabled}
                    errorId={invalid ? errorId : undefined} onChange={onChange} onCommit={next => state.commit(field, next)} />;
                const key = field.path.replaceAll(".", "_");
                const text = tr(`fields.${key}.label`);
                const help = tr(`fields.${key}.help`);
                const locked = isRestarting || (field.path === "tools.webui_allow_remote_package_install" && remoteBrowserAccess);
                const description = <span id={`${id}-help`} className="sr-only">{help}</span>;
                const common = {
                  id, disabled: locked || saving, "aria-label": text, "aria-invalid": invalid || undefined,
                  "aria-describedby": `${id}-help${invalid ? ` ${errorId}` : ""}`,
                };
                if (field.path === "network.proxy") return <div key={field.path} data-settings-highlight-host="" className="px-4 py-4 sm:px-5">
                    {description}
                    <SharedProxyEditor value={val} addressProps={common} disabled={locked || state.saving !== null} onChange={onChange} />
                  </div>;
                const control = field.kind === "boolean" || field.kind === "toggle" ? <ToggleButton {...common} checked={current === (field.kind === "toggle" ? field.options?.[1] : true)} label={text}
                    onChange={next => onChange(field.kind === "toggle" ? field.options![next ? 1 : 0] : next)} /> : field.kind === "list" ? <SettingsTextEditor id={id} title={text} description={help} value={val}
                    disabled={locked || state.saving !== null} onSave={next => state.saveList(field, next)} /> : <div className="w-full">
                    {field.path === "agents.defaults.timezone" ? <TimezonePicker {...common} value={val} onChange={onChange} />
                      : field.kind === "duration" ? <ShellRuntimeControl value={val} maximum={settings.advanced.exec_max_runtime_limit}
                        controlProps={common} error={feedback} onChange={onChange} onReject={msg => state.reject(field, msg)} />
                      : field.kind === "select" ? <ProviderPicker triggerProps={common} value={val || "__none__"} emptyLabel={tr("none")}
                        providers={(field.options ?? []).map(o => ({ name: o || "__none__", label: !o ? tr("none") : o === "auto" ? tr("auto") : o }))}
                        onChange={next => onChange(next === "__none__" ? "" : next)} />
                      : <Input {...common} disabled={locked || (saving && field.manual)} type={field.kind === "number" ? "number" : "text"}
                        min={field.min} max={field.max} step={1} value={val} autoComplete="off"
                        className="h-9 rounded-full text-[13px] aria-[invalid=true]:border-destructive" onChange={e => onChange(e.target.value)} />}
                    {field.kind !== "duration" && feedback ? <p id={feedback.id} role="alert" className="mt-1.5 break-words text-[12px] leading-4 text-destructive">{feedback.message}</p> : null}
                  </div>;
                return <SettingsRow key={field.path} title={text} description={help}>{description}{control}</SettingsRow>;
              })}
              <RestartSettingsFooter autoSave={!fields.some(f => f.manual && state.dirty(f))}
                dirty={dirty} saving={saving} error={!!error} disabled={disabled} pendingRestart={false}
                message={state.saved[group.id] && !dirty ? tr("saved") : undefined} onSave={save}
                onReset={() => state.discard(group.id)} isRestarting={isRestarting} />
            </SettingsGroup>
          </fieldset>
          {error && !inlineError ? <p id={errorId} role="alert" className="mt-2 break-words px-1 text-[12px] text-destructive">{error}</p> : null}
        </form>
      </section>;
      return sandbox ? <SandboxSettings key={group.id} settings={settings} state={state} focusTarget={focusTarget}
        advancedOpenSignal={advancedOpenSignal} client={client!} isRestarting={isRestarting}>{section}</SandboxSettings> : section;
    })}
  </div>;
}
