import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ToggleButton } from "@/components/ui/toggle-button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  compactAlert,
} from "@/components/ui/alert-dialog";
import { findBroadAllowPatterns } from "@/application/settings/editors/allow-patterns";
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
import {
  isCommandSandboxDisabled,
  RUNTIME_CONFIG_FIELDS,
  RUNTIME_CONFIG_GROUPS,
  SANDBOX_LAUNCHER_GROUP,
  type RuntimeConfigField,
  type RuntimeConfigPage,
} from "@/components/settings/system/runtime-config-fields";
import { updateRuntimeConfigSettings } from "@/lib/api";
import { invalidateToolsCatalog } from "@/lib/tools-catalog-cache";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { RuntimeConfigValue, SettingsPayload } from "@/lib/types";
import type { ApplySettingsPayload, SettingsFocusTarget, SettingsSectionKey } from "@/components/settings/contracts";

type Draft = string | boolean;
const listValues = (raw: string) => raw.split("\n").map(line => line.trim()).filter(Boolean);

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
    const { drafts, errors } = live.current;
    const next = { drafts, errors: { ...errors, [group]: message }, invalidField };
    live.current = { settings: live.current.settings, ...next };
    focusInvalid.current = focus;
    publish(next);
  }
  const stored = (path: string) => displayValue(live.current.settings?.runtime_config?.[path]);
  // Settings search indexes visible fields, so invalidate its reader only when values change.
  const value = useCallback((path: string): Draft => live.current.drafts[path] ?? stored(path),
    [state.drafts, settings?.runtime_config]);
  const visible = (field: RuntimeConfigField) => !field.when || (Array.isArray(field.when.value)
    ? field.when.value.includes(String(value(field.when.path)))
    : value(field.when.path) === field.when.value);
  const dirty = ({ path }: RuntimeConfigField) =>
    live.current.drafts[path] !== undefined && live.current.drafts[path] !== stored(path);
  const hasManualErrorInGroup = (group: string) => Boolean(
    live.current.errors[group]
    && live.current.invalidField
    && RUNTIME_CONFIG_FIELDS.some(field => field.group === group && field.path === live.current.invalidField && field.manual),
  );
  const discard = (group: string, submitted?: Record<string, Draft>, manualOnly = false) => {
    const next = { ...live.current.drafts };
    for (const { path, group: owner, manual } of RUNTIME_CONFIG_FIELDS) {
      if (owner === group && (!manualOnly || manual) && (!submitted || (path in submitted && next[path] === submitted[path]))) {
        delete next[path];
      }
    }
    live.current.drafts = next;
    if (submitted && hasManualErrorInGroup(group) && !Object.keys(submitted).includes(live.current.invalidField!)) {
      setGroup(group, live.current.errors[group], live.current.invalidField, false);
    } else {
      setGroup(group);
    }
  };
  const change = (field: RuntimeConfigField, next: Draft) => {
    delay.current = ["boolean", "toggle", "select"].includes(field.kind) ? 0 : 600;
    live.current.drafts = { ...live.current.drafts, [field.path]: next };
    setSaved(prev => ({ ...prev, [field.group]: false }));
    if (!field.manual && hasManualErrorInGroup(field.group)) {
      setGroup(field.group, live.current.errors[field.group], live.current.invalidField, false);
    } else {
      setGroup(field.group);
    }
  };
  const reject = (field: RuntimeConfigField, message: string, focus = true) => {
    setSaved((prev) => ({ ...prev, [field.group]: false }));
    setGroup(field.group, message, field.path, focus);
  };
  const submit = async (group: string, values: Record<string, RuntimeConfigValue>) => {
    const payload = await updateRuntimeConfigSettings(client, values);
    if (Object.keys(values).some(path => path.startsWith("tools.cli_apps.") || path === "network.proxy")) {
      invalidateToolsCatalog(client);
    }
    live.current.settings = payload;
    applyPayload(payload);
    setSaved(prev => ({ ...prev, [group]: true }));
  };
  const runSave = async (
    group: string,
    edits: Record<string, Draft> = {},
    { focusOnError = true, scope = "all" }: { focusOnError?: boolean; scope?: "all" | "auto" | "manual" } = {},
  ): Promise<boolean> => {
    const current = live.current.settings;
    if (!current?.runtime_config) return true;
    const values: Record<string, RuntimeConfigValue> = {};
    const submitted: Record<string, Draft> = {};
    for (const field of RUNTIME_CONFIG_FIELDS) {
      if (field.group !== group || !visible(field)) continue;
      if (scope === "auto" && field.manual) continue;
      if (scope === "manual" && !field.manual) continue;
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
        if (!String(raw).trim() || !Number.isInteger(parsed)
          || (min !== undefined && parsed < min) || (max !== undefined && parsed > max)) {
          const bounds = { min: min?.toLocaleString(i18n.language), max: max?.toLocaleString(i18n.language) };
          const message = min === undefined ? t("settings.runtimeConfig.numberError")
            : t(max === undefined ? "settings.runtimeConfig.numberMinError" : "settings.runtimeConfig.numberRangeError", bounds);
          setGroup(group, message, path, focusOnError);
          return false;
        }
        values[path] = parsed;
      } else if (kind === "list") values[path] = listValues(String(raw));
      else if (kind === "nullable") values[path] = String(raw).trim() || null;
      else values[path] = raw;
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
      const failedPath = sandboxReason
        ? "tools.exec.sandbox_launcher"
        : changed.find(path => message.startsWith(path)) ?? (changed.length === 1 ? changed[0] : null);
      const errorText = sandboxReason
        ? t(`settings.sandbox.reasons.${sandboxReason}`, { defaultValue: t("settings.sandbox.saveError") }) : message;
      setGroup(group, errorText, failedPath, focusOnError);
      return false;
    } finally {
      setSaving(null);
    }
  };
  const save = (...args: Parameters<typeof runSave>) => {
    const run = () => runSave(...args);
    queue.inFlight.push(args[0]);
    queue.tail = queue.tail.then(run, run);
    void queue.tail.finally(() => queue.inFlight.shift());
    return queue.tail;
  };
  const manualDirtyGroups = (section?: SettingsSectionKey) => new Set(
    RUNTIME_CONFIG_FIELDS
      .filter(field => field.manual && visible(field) && dirty(field)
        && (!section || sectionForGroup(field.group) === section))
      .map(field => field.group),
  );
  const nextAutoGroup = (section?: SettingsSectionKey, skipErrored = false) => {
    return RUNTIME_CONFIG_FIELDS.find(field => !field.manual && dirty(field) && visible(field)
      && (!skipErrored || !live.current.errors[field.group] || hasManualErrorInGroup(field.group))
      && (!section || sectionForGroup(field.group) === section))?.group;
  };
  const saveGroups = async (
    next: () => string | undefined,
    focusOnError = true,
    scope: "all" | "auto" | "manual" = "all",
  ): Promise<string | null> => {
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
    needsCompletion: () => queue.inFlight.some((group) => sectionForGroup(group) === section)
      || !!nextAutoGroup(section),
    commit: () => flushAuto(section),
    reset() {
      for (const { id } of RUNTIME_CONFIG_GROUPS) if (sectionForGroup(id) === section) discard(id);
      if (section === "runtime") discard("observability");
    },
  });
  const hasManualDrafts = (section?: SettingsSectionKey) => manualDirtyGroups(section).size > 0;
  const discardManual = (section?: SettingsSectionKey) => {
    for (const group of manualDirtyGroups(section)) discard(group, undefined, true);
  };
  const saveManual = async (section?: SettingsSectionKey) => {
    const failed = await saveGroups(() => manualDirtyGroups(section).values().next().value, true, "manual");
    return failed === null ? { ok: true } : { ok: false, failedSection: failed ? sectionForGroup(failed) : undefined };
  };
  const manualDirty = hasManualDrafts();
  const auto = { save, flushAuto, hasManualDrafts, pending: nextAutoGroup(undefined, true) };
  const latest = useRef(auto);
  latest.current = auto;
  useEffect(() => {
    if (saving || !latest.current.pending) return;
    timer.current = window.setTimeout(() => {
      const { pending, save } = latest.current;
      if (pending) void save(pending, {}, { focusOnError: false, scope: "auto" });
    }, delay.current);
    return clearTimer;
  }, [state.drafts, saving]);
  useEffect(() => {
    if (!manualDirty) return;
    function warn(event: BeforeUnloadEvent) {
      if (!latest.current.hasManualDrafts()) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [manualDirty]);
  useEffect(() => () => { void latest.current.flushAuto(undefined, true); }, []);
  const saveList = async (field: RuntimeConfigField, next: string) => {
    try {
      await submit(field.group, { [field.path]: listValues(next) });
    } catch (error) {
      const invalid = error instanceof Error && error.message.match(
        /^tools\.exec\.(?:allow|deny)_patterns: invalid regular expression at line (\d+)$/,
      );
      if (!invalid) throw error;
      // The gateway counts nonempty patterns, the editor counts every line.
      const row = next.split("\n").map((text, index) => ({ line: index + 1, pattern: text.trim() }))
        .filter(item => item.pattern)[Number(invalid[1]) - 1];
      if (!row) throw error;
      throw new Error(t("settings.runtimeConfig.allowPatterns.invalidRegex", row), { cause: error });
    }
  };
  const toggle = (path: string, enabled: boolean) => {
    const field = RUNTIME_CONFIG_FIELDS.find(item => item.path === path);
    if (field) change(field, enabled);
  };
  const commit = (field: RuntimeConfigField, next: Draft) => {
    if (next === value(field.path) && !dirty(field)) return;
    change(field, next);
    void save(field.group, { [field.path]: next }, { scope: field.manual ? "all" : "auto" });
  };
  const saveProxy = async (next: string) => {
    setSaving("proxy");
    try {
      await submit("proxy", { "network.proxy": next.trim() || null });
      discard("proxy");
    } finally {
      setSaving(null);
    }
  };
  return {
    value, visible, dirty, discard, change, commit, reject, save, saveList, saveProxy,
    editOwner, hasManualDrafts, discardManual, saveManual,
    toggle, saving, errors: state.errors, invalidField: state.invalidField, saved,
  };
}

export type RuntimeConfigController = ReturnType<typeof useRuntimeConfigSettings>;

type SecurityConfirmKey = "workspaceRestriction" | "remotePackageInstall" | "unsandboxedShell";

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
  const [pendingConfirm, setPendingConfirm] = useState<{
    key: SecurityConfirmKey;
    field: RuntimeConfigField;
    next: Draft;
  } | null>(null);
  if (!settings.runtime_config) return <div className="settings-stack">
    <p className="settings-editor text-[13px] leading-5 text-muted-foreground">{tr("unavailable")}</p>
    {children}
  </div>;
  const securityConfirmKeyFor = (field: RuntimeConfigField, current: Draft, next: Draft): SecurityConfirmKey | null => {
    if (field.path === "tools.restrict_to_workspace" && current === true && next === false) {
      return "workspaceRestriction";
    }
    if (field.path === "tools.webui_allow_remote_package_install" && current !== true && next === true) {
      return "remotePackageInstall";
    }
    if (
      field.path === "tools.exec.enable"
      && current !== true
      && next === true
      && isCommandSandboxDisabled(settings.runtime_config, state.value("tools.exec.sandbox"), settings.advanced.exec_sandbox)
    ) {
      return "unsandboxedShell";
    }
    return null;
  };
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
        const visibleFields = fields.filter(state.visible);
        const dirty = visibleFields.some(state.dirty);
        const disabled = saving || isRestarting;
        const title = tr(`groups.${group.id}.title`);
        const errorId = `runtime-error-${group.id}`;
        const save = () => void state.save(group.id);
        const invalidField = visibleFields.find(field => state.invalidField === field.path);
        const inlineError = invalidField && invalidField.path !== "network.proxy"
          && !["idle-compaction", "boolean", "toggle", "list"].includes(invalidField.kind);
        const error = sandbox && state.invalidField === "tools.exec.sandbox" ? undefined : state.errors[group.id];
        const section = (
          <section key={group.id} aria-label={title}>
            {!sandbox ? <SettingsSectionTitle>{group.id === "proxy"
              ? <SettingsHint description={tr("fields.network_proxy.help")}>{title}</SettingsHint>
              : title}</SettingsSectionTitle> : null}
            <form noValidate onSubmit={event => { event.preventDefault(); save(); }}
              onBlur={event => {
                if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
                if (fields.some(field => field.kind === "idle-compaction" && state.dirty(field))) save();
              }}>
              <fieldset disabled={isRestarting} aria-busy={saving || undefined} className="min-w-0">
                <legend className="sr-only">{title}</legend>
                <button type="submit" hidden />
                <SettingsGroup>
                  {visibleFields.map((field) => {
                    const id = `runtime-${field.path}`;
                    const current = state.value(field.path);
                    const value = String(current);
                    const invalid = field === invalidField;
                    const feedback = invalid && error ? { id: errorId, message: error } : undefined;
                    const change = (next: Draft) => state.change(field, next);
                    if (field.kind === "idle-compaction") return (
                      <IdleCompactionControl key={field.path} id={id} value={value}
                        savedMinutes={Number(settings.runtime_config?.[field.path])}
                        disabled={disabled} errorId={invalid ? errorId : undefined}
                        onChange={change} onCommit={next => state.commit(field, next)} />
                    );
                    const key = field.path.replaceAll(".", "_");
                    const text = tr(`fields.${key}.label`);
                    const help = tr(`fields.${key}.help`);
                    const locked = isRestarting || (field.path === "tools.webui_allow_remote_package_install" && remoteBrowserAccess);
                    const description = <span id={`${id}-help`} className="sr-only">{help}</span>;
                    const common = {
                      id, disabled: locked || saving, "aria-label": text, "aria-invalid": invalid || undefined,
                      "aria-describedby": `${id}-help${invalid ? ` ${errorId}` : ""}`,
                    };
                    if (field.path === "network.proxy") return (
                      <div key={field.path} data-settings-highlight-host="" className="px-4 py-4 sm:px-5">
                        {description}
                        <SharedProxyEditor value={value} addressProps={common}
                          disabled={locked || state.saving !== null} onChange={change} />
                      </div>
                    );
                    const isAllowPatterns = field.path === "tools.exec.allow_patterns";
                    const inlineNote = isAllowPatterns ? tr("allowPatterns.overrideNote") : undefined;
                    return (
                      <SettingsRow key={field.path} title={text} description={help} note={inlineNote}>
                        {description}
                        {field.kind === "boolean" || field.kind === "toggle" ? (
                          <ToggleButton {...common} checked={current === (field.kind === "toggle" ? field.options?.[1] : true)} label={text}
                            onChange={next => {
                              const resolved = field.kind === "toggle" ? field.options![next ? 1 : 0] : next;
                              const confirmKey = securityConfirmKeyFor(field, current, resolved);
                              if (confirmKey) {
                                setPendingConfirm({ key: confirmKey, field, next: resolved });
                                return;
                              }
                              change(resolved);
                            }} />
                        ) : field.kind === "list" ? (
                          <SettingsTextEditor id={id} title={text} description={help} note={inlineNote} value={value}
                            disabled={locked || state.saving !== null}
                            confirmSave={isAllowPatterns ? (raw, translate) => {
                              const broadPatterns = findBroadAllowPatterns(raw);
                              if (!broadPatterns.length) return null;
                              return {
                                title: translate("settings.runtimeConfig.allowPatterns.broadTitle"),
                                description: translate("settings.runtimeConfig.allowPatterns.broadDescription", {
                                  patterns: broadPatterns.join(", "),
                                }),
                                cancelLabel: translate("settings.runtimeConfig.allowPatterns.broadCancel"),
                                confirmLabel: translate("settings.runtimeConfig.allowPatterns.broadConfirm"),
                              };
                            } : undefined}
                            onSave={(next) => state.saveList(field, next)} />
                        ) : (
                          <div className="w-full">
                            {field.path === "agents.defaults.timezone" ? (
                              <TimezonePicker {...common} value={value} onChange={change} />
                            ) : field.kind === "duration" ? (
                              <ShellRuntimeControl value={value} maximum={settings.advanced.exec_max_runtime_limit}
                                controlProps={common} error={feedback} onChange={change}
                                onReject={message => state.reject(field, message)} />
                            ) : field.kind === "select" ? (
                              <ProviderPicker triggerProps={common}
                                value={value || "__none__"} emptyLabel={tr("none")}
                                providers={(field.options ?? []).map((option) => ({ name: option || "__none__", label:
                                  !option ? tr("none") : option === "auto" ? tr("auto") : option,
                                }))}
                                onChange={next => change(next === "__none__" ? "" : next)} />
                            ) : (
                              <Input {...common} disabled={locked || (saving && field.manual)} type={field.kind === "number" ? "number" : "text"}
                                min={field.min} max={field.max} step={1}
                                value={value} className="h-9 rounded-full text-[13px] aria-[invalid=true]:border-destructive" autoComplete="off"
                                onChange={event => change(event.target.value)} />
                            )}
                            {field.kind !== "duration" && feedback ? (
                              <p id={feedback.id} role="alert" className="mt-1.5 break-words text-[12px] leading-4 text-destructive">
                                {feedback.message}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </SettingsRow>
                    );
                  })}
                  <RestartSettingsFooter autoSave={!fields.some((field) => field.manual && state.dirty(field))} dirty={dirty} saving={saving}
                    error={!!error}
                    disabled={disabled}
                    pendingRestart={false}
                    message={state.saved[group.id] && !dirty ? tr("saved") : undefined}
                    onSave={save} onReset={() => state.discard(group.id)} isRestarting={isRestarting} />
                </SettingsGroup>
              </fieldset>
              {error && !inlineError ? <p id={errorId} role="alert" className="mt-2 break-words px-1 text-[12px] text-destructive">{error}</p> : null}
            </form>
          </section>
        );
        return sandbox ? <SandboxSettings key={group.id} settings={settings} state={state}
          focusTarget={focusTarget} advancedOpenSignal={advancedOpenSignal}
          client={client!} isRestarting={isRestarting}>{section}</SandboxSettings> : section;
      })}
      <AlertDialog open={pendingConfirm !== null} onOpenChange={(open) => { if (!open) setPendingConfirm(null); }}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>
              {pendingConfirm ? t(`settings.securityConfirm.${pendingConfirm.key}.title`) : null}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-ui">
              {pendingConfirm ? t(`settings.securityConfirm.${pendingConfirm.key}.description`) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel}>
              {pendingConfirm ? t(`settings.securityConfirm.${pendingConfirm.key}.cancel`) : null}
            </AlertDialogCancel>
            <AlertDialogAction className={compactAlert.destructive} onClick={() => {
              const target = pendingConfirm;
              setPendingConfirm(null);
              if (target) state.change(target.field, target.next);
            }}>
              {pendingConfirm ? t(`settings.securityConfirm.${pendingConfirm.key}.confirm`) : null}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
