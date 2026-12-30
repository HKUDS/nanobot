export const SETTINGS_SECTION_KEYS = [
  "overview", "usage", "about", "appearance", "notifications", "devices", "models", "capabilities", "image", "voice",
  "browser", "channels", "apps", "automations", "memory", "skills", "runtime", "advanced",
] as const;
export type SettingsSectionKey = typeof SETTINGS_SECTION_KEYS[number];
export type AppsSectionKey = "apps" | "skills" | "channels";

export function isAppsSection(section: SettingsSectionKey): section is AppsSectionKey {
  return section === "apps" || section === "skills" || section === "channels";
}

export function isCapabilitySection(section: SettingsSectionKey) {
  return ["capabilities", "image", "voice", "browser", "memory"].includes(section);
}

export function sectionGroup(section: SettingsSectionKey) {
  return isCapabilitySection(section) ? "capabilities" : section;
}

type Editor = { needsCompletion(): boolean; commit(): Promise<boolean>; reset(): void };
type EditGroup = { section: SettingsSectionKey; editors: Editor[]; restore?: () => void };
type Finish = (failed?: SettingsSectionKey) => void;

/** Sidebar changes finish the current group. Exiting commits all groups in parallel, reporting the first failure in page order. */
export function visitEdits(groups: EditGroup[], channel: () => (() => Promise<boolean>) | null) {
  const within = (scope?: SettingsSectionKey) => scope ? groups.filter(group => group.section === scope) : groups;
  return {
    discard(scope?: SettingsSectionKey) {
      for (const group of within(scope)) {
        for (const editor of group.editors) editor.reset();
        group.restore?.();
      }
    },
    complete(finish: Finish, scope?: SettingsSectionKey) {
      const targets = within(scope);
      if (scope === "channels") {
        const complete = channel();
        if (complete) void complete().then(ok => finish(ok ? undefined : scope));
        else finish();
        return;
      }
      // A clean exit must stay synchronous (including actions that need a browser user gesture).
      const pendingChannel = !scope && channel();
      if (!pendingChannel && !targets.some(group => group.editors.some(editor => editor.needsCompletion()))) {
        finish();
        return;
      }
      const commits = targets.map(async ({ editors, section }) => {
        const results = await Promise.all(editors.map(editor => editor.commit()));
        return results.every(Boolean) ? undefined : section;
      });
      void Promise.all(commits).then(async failures => {
        const channelOk = scope !== undefined || await (channel()?.() ?? true);
        finish(failures.find(Boolean) ?? (channelOk ? undefined : "channels"));
      });
    },
  };
}
