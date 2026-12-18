import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ToggleButton } from "@/components/ui/toggle-button";
import { SettingsGroup, SettingsRow, SettingsSectionTitle, RestartRequiredNotice, RestartSettingsFooter } from "@/components/settings/shared/SettingsControls";
import { ProviderPicker } from "@/components/settings/shared/ModelControls";
import { TimezonePicker } from "@/components/settings/shared/TimezonePicker";
import { SettingsTextEditor } from "@/components/settings/shared/SettingsTextEditor";
import { SharedProxyEditor } from "@/components/settings/shared/SharedProxyEditor";
import { SettingsHint } from "@/components/settings/shared/SettingsHint";
import { ShellRuntimeControl } from "@/components/settings/system/ShellRuntimeControl";
import { IdleCompactionControl } from "@/components/settings/system/IdleCompactionControl";
import { SandboxSettings } from "@/components/settings/system/SandboxSettings";
import { Input } from "@/components/ui/input";
import { RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_GROUPS, SANDBOX_LAUNCHER_GROUP, type RuntimeConfigField, type RuntimeConfigPage } from "@/components/settings/system/runtime-config-fields";
import { updateRuntimeConfigSettings } from "@/lib/api";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { RuntimeConfigValue, SettingsPayload } from "@/lib/types";
import type { ApplySettingsPayload, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";

type Draft = string | boolean;

function displayValue(value: RuntimeConfigValue | undefined): Draft {
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.join("\n");
  return value == null ? "" : String(value);
}

function sectionForGroup(groupId: string): SettingsSectionKey {
  const page = RUNTIME_CONFIG_GROUPS.find((group) => group.id === groupId)?.page;
  return page === "runtime" || groupId === "observability" ? "runtime"
    : page === "advanced" || groupId === SANDBOX_LAUNCHER_GROUP ? "advanced" : "capabilities";
}

export function useRuntimeConfigSettings(
  settings: SettingsPayload | null,
  client: NanobotClient,
  applyPayload: ApplySettingsPayload,
) {
  const { t, i18n } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [invalidField, setInvalidField] = useState<string | null>(null);
  const [invalidFocusSeq, setInvalidFocusSeq] = useState(0);
  const focusInvalidRef = useRef(false);
  const [saved, setSaved] = useState<Record<string, boolean>>({});
  const live = useRef({ settings, drafts, errors });
  live.current = { settings, drafts, errors };
  const delay = useRef(600);
  const timer = useRef<number | null>(null);
  const queue = useRef<{ tail: Promise<boolean>; inFlight: string[] }>({ tail: Promise.resolve(true), inFlight: [] });
  const latest = useRef<{
    save: (group: string, edits?: Record<string, Draft>, options?: { focusOnError?: boolean }) => Promise<boolean>;
    flushAuto: (options?: { section?: SettingsSectionKey; skipErrored?: boolean; focusOnError?: boolean }) => Promise<boolean>;
    pending: string[];
  }>({ save: async () => true, flushAuto: async () => true, pending: [] });
  useEffect(() => {
    if (invalidField && saving === null && focusInvalidRef.current) {
      focusInvalidRef.current = false;
      document.getElementById(`runtime-${invalidField}`)?.focus();
    }
  }, [invalidField, invalidFocusSeq, saving]);
  const setInvalidFieldState = (path: string | null, focus = false) => {
    focusInvalidRef.current = Boolean(path && focus);
    setInvalidField(path);
    if (path && focus) setInvalidFocusSeq((seq) => seq + 1);
  };
  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };
  const setGroupError = (group: string, message: string) => {
    live.current.errors = { ...live.current.errors, [group]: message };
    setErrors((prev) => ({ ...prev, [group]: message }));
  };
  const value = (path: string): Draft => live.current.drafts[path] ?? displayValue(live.current.settings?.runtime_config?.[path]);
  const visible = (field: RuntimeConfigField) => !field.when || (Array.isArray(field.when.value)
    ? field.when.value.includes(String(value(field.when.path)))
    : value(field.when.path) === field.when.value);
  const dirty = (field: RuntimeConfigField) =>
    live.current.drafts[field.path] !== undefined
    && live.current.drafts[field.path] !== displayValue(live.current.settings?.runtime_config?.[field.path]);
  const discard = (group: string, submitted?: Record<string, Draft>) => {
    const strip = (prev: Record<string, Draft>) => Object.fromEntries(Object.entries(prev).filter(([path, draft]) =>
      submitted ? draft !== submitted[path]
        : !RUNTIME_CONFIG_FIELDS.some((field) => field.group === group && field.path === path),
    ));
    live.current.drafts = strip(live.current.drafts);
    setDrafts(strip);
    setGroupError(group, "");
    setInvalidFieldState(null);
  };
  const change = (field: RuntimeConfigField, next: Draft) => {
    delay.current = ["boolean", "toggle", "select", "preset"].includes(field.kind) ? 0 : 600;
    live.current.drafts = { ...live.current.drafts, [field.path]: next };
    setDrafts((prev) => ({ ...prev, [field.path]: next }));
    setSaved((prev) => ({ ...prev, [field.group]: false }));
    setGroupError(field.group, "");
    setInvalidFieldState(null);
  };
  const reject = (field: RuntimeConfigField, message: string, focus = true) => {
    setSaved((prev) => ({ ...prev, [field.group]: false }));
    setGroupError(field.group, message);
    setInvalidFieldState(field.path, focus);
  };
  const runSave = async (
    group: string,
    edits: Record<string, Draft> = {},
    { focusOnError = true }: { focusOnError?: boolean } = {},
  ): Promise<boolean> => {
    const current = live.current.settings;
    if (!current?.runtime_config) return true;
    const editedValue = (field: RuntimeConfigField) => edits[field.path] ?? value(field.path);
    const changed = RUNTIME_CONFIG_FIELDS.filter((field) => field.group === group && visible(field)
      && editedValue(field) !== displayValue(current.runtime_config?.[field.path]));
    if (!changed.length) return true;
    const values: Record<string, RuntimeConfigValue> = {};
    const submitted: Record<string, Draft> = {};
    for (const field of changed) {
      const raw = editedValue(field);
      submitted[field.path] = raw;
      if (field.kind === "idle-compaction") {
        if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) {
          reject(field, t("settings.runtimeConfig.idleCompaction.numberError"), focusOnError);
          return false;
        }
        values[field.path] = Number(raw);
      } else if (field.kind === "number" || field.kind === "duration") {
        const maximum = field.kind === "duration" ? current.advanced.exec_max_runtime_limit : field.max;
        const parsed = Number(raw);
        if (String(raw).trim() === "" || !Number.isFinite(parsed)
          || !Number.isInteger(parsed)
          || (field.min !== undefined && parsed < field.min)
          || (maximum !== undefined && parsed > maximum)) {
          const message = field.min !== undefined && maximum !== undefined
            ? t("settings.runtimeConfig.numberRangeError", {
                min: field.min.toLocaleString(i18n.language),
                max: maximum.toLocaleString(i18n.language),
              })
            : field.min !== undefined
              ? t("settings.runtimeConfig.numberMinError", {
                  min: field.min.toLocaleString(i18n.language),
                })
              : t("settings.runtimeConfig.numberError");
          setGroupError(group, message);
          setInvalidFieldState(field.path, focusOnError);
          return false;
        }
        values[field.path] = parsed;
      } else if (field.kind === "list") {
        values[field.path] = String(raw).split("\n").map((line) => line.trim()).filter(Boolean);
      } else if (field.kind === "nullable" || field.kind === "preset") {
        values[field.path] = String(raw).trim() || null;
      } else {
        values[field.path] = raw;
      }
    }
    setSaving(group);
    setGroupError(group, "");
    try {
      const payload = await updateRuntimeConfigSettings(client, values);
      if (Object.keys(values).some(path => path.startsWith("tools.cli_apps.") || path === "network.proxy")) {
        invalidateToolsCatalog(client);
      }
      live.current.settings = payload;
      applyPayload(payload, { preserveAgentForm: true, preserveCapabilityForms: true });
      discard(group, submitted);
      setSaved((prev) => ({ ...prev, [group]: true }));
      return true;
    } catch (error) {
      const message = (error as Error).message;
      const sandboxReason = message.match(/sandbox_launcher_([a-z_]+)/)?.[1];
      setGroupError(group, sandboxReason
        ? t(`settings.sandbox.reasons.${sandboxReason}`, { defaultValue: t("settings.sandbox.saveError") }) : message);
      const failedPath = sandboxReason
        ? "tools.exec.sandbox_launcher"
        : changed.find((field) => message.startsWith(field.path))?.path
          ?? (changed.length === 1 ? changed[0].path : null);
      setInvalidFieldState(failedPath, focusOnError);
      return false;
    } finally {
      setSaving(null);
    }
  };
  const save = (
    group: string,
    edits: Record<string, Draft> = {},
    options?: { focusOnError?: boolean },
  ): Promise<boolean> => {
    const run = () => runSave(group, edits, options);
    const next = queue.current.tail.then(run, run);
    queue.current.inFlight.push(group);
    queue.current.tail = next;
    void next.finally(() => {
      const index = queue.current.inFlight.indexOf(group);
      if (index !== -1) queue.current.inFlight.splice(index, 1);
    });
    return next;
  };
  const manualDirtyGroups = () => [...new Set(
    RUNTIME_CONFIG_FIELDS.filter((field) => field.manual && visible(field) && dirty(field)).map((field) => field.group),
  )];
  const autoPendingGroups = (section?: SettingsSectionKey, skipErrored = false) => {
    const manualGroups = new Set(manualDirtyGroups());
    return [...new Set(RUNTIME_CONFIG_FIELDS.filter((field) =>
      (!section || sectionForGroup(field.group) === section) && visible(field) && dirty(field)
      && (!skipErrored || !live.current.errors[field.group]) && !manualGroups.has(field.group),
    ).map((field) => field.group))];
  };
  const saveGroups = async (
    groups: () => string[],
    options?: { focusOnError?: boolean },
  ): Promise<string | null> => {
    if (queue.current.inFlight.length > 0 && !(await queue.current.tail)) return "";
    // A field can change again while its previous value is being saved.
    while (live.current.settings?.runtime_config) {
      const [group] = groups();
      if (!group) break;
      if (!(await save(group, {}, options))) return group;
    }
    return null;
  };
  const flushAuto = async ({
    section,
    skipErrored = false,
    focusOnError = true,
  }: { section?: SettingsSectionKey; skipErrored?: boolean; focusOnError?: boolean } = {}) => {
    clearTimer();
    return (await saveGroups(() => autoPendingGroups(section, skipErrored), { focusOnError })) === null;
  };
  const editOwner = (section: SettingsSectionKey) => ({
    needsCompletion: () => queue.current.inFlight.some((group) => sectionForGroup(group) === section)
      || autoPendingGroups(section).length > 0,
    commit: () => flushAuto({ section }),
  });
  const hasManualDrafts = () => manualDirtyGroups().length > 0;
  const discardManual = () => { for (const group of manualDirtyGroups()) discard(group); };
  const saveManual = async () => {
    const failed = await saveGroups(manualDirtyGroups);
    return failed === null ? { ok: true } : { ok: false, failedSection: failed ? sectionForGroup(failed) : undefined };
  };
  latest.current = { save, flushAuto, pending: autoPendingGroups(undefined, true) };
  useEffect(() => {
    if (saving || latest.current.pending.length === 0) return;
    const id = window.setTimeout(() => {
      timer.current = null;
      const group = latest.current.pending[0];
      if (group) void latest.current.save(group, {}, { focusOnError: false });
    }, delay.current);
    timer.current = id;
    return clearTimer;
  }, [drafts, saving]);
  useEffect(() => () => { void latest.current.flushAuto({ skipErrored: true, focusOnError: false }); }, []);
  const saveList = async (field: RuntimeConfigField, next: string) => {
    const payload = await updateRuntimeConfigSettings(client, {
      [field.path]: next.split("\n").map((line) => line.trim()).filter(Boolean),
    });
    live.current.settings = payload;
    applyPayload(payload, { preserveAgentForm: true, preserveCapabilityForms: true });
    setSaved((prev) => ({ ...prev, [field.group]: true }));
  };
  const commit = (field: RuntimeConfigField, next: Draft) => {
    if (next === value(field.path) && !dirty(field)) return;
    change(field, next);
    void save(field.group, { [field.path]: next });
  };
  const saveProxy = async (next: string) => {
    setSaving("proxy");
    try {
      const payload = await updateRuntimeConfigSettings(client, { "network.proxy": next.trim() || null });
      invalidateToolsCatalog(client);
      live.current.settings = payload;
      applyPayload(payload, { preserveAgentForm: true, preserveCapabilityForms: true });
      discard("proxy");
      setSaved((prev) => ({ ...prev, proxy: true }));
    } finally {
      setSaving(null);
    }
  };
  return {
    value, visible, dirty, discard, change, commit, reject, save, saveList, saveProxy,
    editOwner, hasManualDrafts, discardManual, saveManual,
    saving, errors, invalidField, saved,
  };
}

export type RuntimeConfigController = ReturnType<typeof useRuntimeConfigSettings>;

export function RuntimeConfigSettings({
  page, settings, state, client, sandboxSupported = false, onRestart, isRestarting, remoteBrowserAccess, children, focusTarget, advancedOpenSignal,
}: {
  page: RuntimeConfigPage;
  settings: SettingsPayload;
  state: RuntimeConfigController;
  client?: NanobotClient;
  sandboxSupported?: boolean;
  focusTarget?: SettingsFocusTarget;
  advancedOpenSignal?: number;
  onRestart?: () => void;
  isRestarting: boolean;
  remoteBrowserAccess: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const tr = (key: string) => t(`settings.runtimeConfig.${key}`);
  if (!settings.runtime_config) return <div className="settings-stack">
    <p className="settings-editor text-[13px] leading-5 text-muted-foreground">{tr("unavailable")}</p>
    {children}
  </div>;
  const groups = RUNTIME_CONFIG_GROUPS.filter((group) => group.page === page);
  const restartPending = RUNTIME_CONFIG_FIELDS.some((field) =>
    (groups.some((group) => group.id === field.group)
      || (page === "advanced" && field.group === SANDBOX_LAUNCHER_GROUP))
    && settings.restart_required_reasons.includes(field.path));
  return (
    <div className="settings-stack">
      {restartPending && onRestart ? <RestartRequiredNotice message={t("settings.status.savedRestartApply")}
        onRestart={onRestart} isRestarting={isRestarting} /> : null}
      {groups.map((group) => {
        const sandbox = group.id === "shell" && sandboxSupported && settings.advanced.exec_sandbox_status && client;
        if (group.enabledBy && state.value(group.enabledBy) === false && !sandbox) return null;
        if (group.id === "chat") return <div key={group.id}>{children}</div>;
        const fields = RUNTIME_CONFIG_FIELDS.filter((field) => field.group === group.id
          && (!sandbox || field.path !== "tools.exec.sandbox"));
        const saving = state.saving === group.id;
        const dirty = fields.filter(state.visible).some(state.dirty);
        const title = tr(`groups.${group.id}.title`);
        const errorId = `runtime-error-${group.id}`;
        const visibleFields = fields.filter(state.visible);
        const fieldHasInlineError = (field: RuntimeConfigField) =>
          field.path !== "network.proxy"
          && field.kind !== "idle-compaction"
          && field.kind !== "boolean"
          && field.kind !== "toggle"
          && field.kind !== "list";
        const inlineError = Boolean(
          state.errors[group.id]
          && visibleFields.some((field) => state.invalidField === field.path && fieldHasInlineError(field)),
        );
        const sandboxOwnsError = Boolean(sandbox && state.invalidField === "tools.exec.sandbox");
        const section = (
          <section key={group.id} aria-label={title}>
            {!sandbox ? <SettingsSectionTitle>{group.id === "proxy"
              ? <SettingsHint description={tr("fields.network_proxy.help")}>{title}</SettingsHint>
              : title}</SettingsSectionTitle> : null}
            <form noValidate onSubmit={(event) => { event.preventDefault(); void state.save(group.id); }}
              onBlur={(event) => {
                if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
                if (fields.some((field) => field.kind === "idle-compaction" && state.dirty(field))) {
                  void state.save(group.id);
                }
              }}>
              <fieldset disabled={isRestarting} aria-busy={saving || undefined} className="min-w-0">
                <legend className="sr-only">{title}</legend>
                <button type="submit" hidden />
                <SettingsGroup>
                  {fields.filter(state.visible).map((field) => {
                    const id = `runtime-${field.path}`;
                    const current = state.value(field.path);
                    if (field.kind === "idle-compaction") return (
                      <IdleCompactionControl key={field.path} id={id} value={String(current)}
                        savedMinutes={Number(settings.runtime_config?.[field.path])}
                        disabled={saving || isRestarting}
                        errorId={state.invalidField === field.path ? errorId : undefined}
                        onChange={(next) => state.change(field, next)}
                        onCommit={(next) => state.commit(field, next)} />
                    );
                    const key = field.path.replaceAll(".", "_");
                    const text = tr(`fields.${key}.label`);
                    const help = tr(`fields.${key}.help`);
                    const locked = isRestarting || (field.path === "tools.webui_allow_remote_package_install" && remoteBrowserAccess);
                    const common = {
                      id, disabled: locked || saving, "aria-label": text, "aria-describedby": `${id}-help${state.invalidField === field.path ? ` ${errorId}` : ""}`,
                      "aria-invalid": state.invalidField === field.path || undefined,
                    };
                    const options = field.kind === "preset"
                      ? ["", ...new Set(["default", ...settings.model_presets.map((preset) => preset.name)])]
                      : [...field.options ?? []];
                    // Keep a configured preset visible if it is no longer available.
                    if (field.kind === "preset" && current && !options.includes(String(current))) options.push(String(current));
                    if (field.path === "network.proxy") return (
                      <div key={field.path} data-settings-highlight-host="" className="px-4 py-4 sm:px-5">
                        <span id={`${id}-help`} className="sr-only">{help}</span>
                        <SharedProxyEditor value={String(current)} addressProps={common}
                          disabled={locked || state.saving !== null}
                          onChange={(next) => state.change(field, next)} />
                      </div>
                    );
                    return (
                      <SettingsRow key={field.path} title={text} description={help}>
                        <span id={`${id}-help`} className="sr-only">{help}</span>
                        {field.kind === "boolean" || field.kind === "toggle" ? (
                          <ToggleButton {...common} checked={field.kind === "toggle" ? current === field.options?.[1] : current === true} label={text}
                            onChange={(next) => state.change(field, field.kind === "toggle" ? field.options![next ? 1 : 0] : next)} />
                        ) : field.kind === "list" ? (
                          <SettingsTextEditor id={id} title={text} description={help} value={String(current)}
                            disabled={locked || state.saving !== null}
                            onSave={(next) => state.saveList(field, next)} />
                        ) : (
                          <div className="w-full">
                            {field.path === "agents.defaults.timezone" ? (
                              <TimezonePicker {...common} value={String(current)} onChange={(next) => state.change(field, next)} />
                            ) : field.kind === "duration" ? (
                              <ShellRuntimeControl value={String(current)} maximum={settings.advanced.exec_max_runtime_limit}
                                controlProps={common}
                                onChange={(next) => state.change(field, next)}
                                error={state.invalidField === field.path && state.errors[group.id]
                                  ? { id: errorId, message: state.errors[group.id] } : undefined}
                                onReject={(message) => state.reject(field, message)} />
                            ) : field.kind === "select" || field.kind === "preset" ? (
                              <ProviderPicker triggerProps={common}
                                value={String(current) || "__none__"} emptyLabel={tr("none")}
                                providers={options.map((option) => ({ name: option || "__none__", label:
                                  !option ? tr(field.kind === "preset" ? "activeModel" : "none")
                                    : ["auto", "manual", "standard", "persistent"].includes(option) ? tr(option) : option,
                                }))}
                                onChange={(next) => state.change(field, next === "__none__" ? "" : next)} />
                            ) : (
                              <Input {...common} disabled={locked || (saving && field.manual)} type={field.kind === "number" ? "number" : "text"}
                                min={field.min} max={field.max} step={1}
                                value={String(current)} className="h-9 rounded-full text-[13px] aria-[invalid=true]:border-destructive" autoComplete="off"
                                onChange={(event) => state.change(field, event.target.value)} />
                            )}
                            {field.kind !== "duration" && state.invalidField === field.path && state.errors[group.id] ? (
                              <p id={errorId} role="alert" className="mt-1.5 break-words text-[12px] leading-4 text-destructive">
                                {state.errors[group.id]}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </SettingsRow>
                    );
                  })}
                  <RestartSettingsFooter autoSave={!fields.some((field) => field.manual && state.dirty(field))} dirty={dirty} saving={saving}
                    error={Boolean(state.errors[group.id] && !sandboxOwnsError)}
                    disabled={saving || isRestarting}
                    pendingRestart={false}
                    message={state.saved[group.id] && !dirty ? tr("saved") : undefined}
                    onSave={() => void state.save(group.id)} onReset={() => state.discard(group.id)}
                    onRestart={onRestart} isRestarting={isRestarting} />
                </SettingsGroup>
              </fieldset>
              {state.errors[group.id] && !inlineError && !sandboxOwnsError ? <p id={errorId} role="alert" className="mt-2 break-words px-1 text-[12px] text-destructive">{state.errors[group.id]}</p> : null}
            </form>
          </section>
        );
        return sandbox ? <SandboxSettings key={group.id} settings={settings} state={state}
          focusTarget={focusTarget} advancedOpenSignal={advancedOpenSignal}
          client={client!} isRestarting={isRestarting}>{section}</SandboxSettings> : section;
      })}
    </div>
  );
}
