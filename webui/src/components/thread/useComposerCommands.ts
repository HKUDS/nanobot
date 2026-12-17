import { useCallback, useEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";

import { commandLabel } from "../../../../packages/client-events/command-result";
import { requestSkillsRefresh } from "@/lib/skill-events";
import type { GoalStateWsPayload, SlashCommand, SkillSummary } from "@/lib/types";
import { skillSourceBucket, type SkillPaletteItem, type SlashPaletteCommand } from "./ComposerPalette";
import type { ComposerPaletteSearch } from "./useComposerPalette";

const SLASH_RECENTS_STORAGE_KEY = "nanobot.webui.slashCommandRecents";
const SLASH_RECENTS_LIMIT = 5;

function skillMatchRank(skill: SkillSummary, query: string): number | null {
  if (!query) return 0;
  const name = skill.name.toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (skill.description.toLowerCase().includes(query)) return 3;
  return null;
}

function skillSourceOrder(source: string): number {
  const bucket = skillSourceBucket(source);
  if (bucket === "workspace") return 0;
  if (bucket === "builtin") return 1;
  return 2;
}

function slashCommandMatchRank(
  command: SlashCommand,
  title: string,
  description: string,
  query: string,
): number | null {
  if (!query) return 0;
  const name = command.command.replace(/^\//, "").toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (title.toLowerCase().includes(query) || command.title.toLowerCase().includes(query)) return 3;
  const haystack = [command.command, command.description, command.argHint ?? "", description]
    .join(" ")
    .toLowerCase();
  return haystack.includes(query) ? 4 : null;
}

function readSlashRecents(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SLASH_RECENTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").slice(0, SLASH_RECENTS_LIMIT)
      : [];
  } catch {
    return [];
  }
}

function storeSlashRecents(commands: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      SLASH_RECENTS_STORAGE_KEY,
      JSON.stringify(commands.slice(0, SLASH_RECENTS_LIMIT)),
    );
  } catch {
    // localStorage may be unavailable in private contexts; command insertion still works.
  }
}

interface CommandContext {
  slashCommands: SlashCommand[];
  skills: SkillSummary[];
  isStreaming: boolean;
  onStop?: () => void;
  modelLabel: string | null;
  goalState?: GoalStateWsPayload;
  locale: string;
  t: TFunction;
}

export function useComposerCommands(
  { value, cursorPosition, interactionDisabled, isUserShell }: ComposerPaletteSearch,
  slashMenuDismissed: boolean,
  { slashCommands, skills, isStreaming, onStop, modelLabel, goalState, locale, t }: CommandContext,
) {
  const [recentSlashCommands, setRecentSlashCommands] = useState<string[]>(() => readSlashRecents());

  const slashQuery = useMemo(() => {
    if (interactionDisabled || slashMenuDismissed || !value.startsWith("/")) return null;
    const commandToken = value.slice(1);
    if (/\s/.test(commandToken)) return null;
    return commandToken.toLowerCase();
  }, [interactionDisabled, slashMenuDismissed, value]);

  const skillQuery = useMemo(() => {
    if (interactionDisabled || isUserShell || slashMenuDismissed) return null;
    const caret = Math.min(Math.max(cursorPosition, 0), value.length);
    const beforeCaret = value.slice(0, caret);
    const match = /\$([A-Za-z0-9_-]*)$/i.exec(beforeCaret);
    if (!match) return null;
    return {
      end: caret,
      start: match.index,
      text: match[1].toLowerCase(),
    };
  }, [cursorPosition, interactionDisabled, isUserShell, slashMenuDismissed, value]);

  const skillMenuActive = skillQuery !== null;
  useEffect(() => {
    // Also refresh an empty menu: skills may have been installed by the agent.
    if (skillMenuActive) requestSkillsRefresh();
  }, [skillMenuActive]);

  const visibleSlashCommands = useMemo(() => {
    if (!(isStreaming && onStop)) return slashCommands;
    const stopCommand = slashCommands.find((command) => command.command === "/stop");
    if (!stopCommand) return slashCommands;
    return [
      stopCommand,
      ...slashCommands.filter((command) => command.command !== "/stop"),
    ];
  }, [isStreaming, onStop, slashCommands]);

  const filteredSkills = useMemo<SkillPaletteItem[]>(() => {
    if (skillQuery === null) return [];
    const query = skillQuery.text;
    return skills
      .filter((skill) => skill.enabled !== false && skill.available)
      .flatMap((skill) => {
        const matchRank = skillMatchRank(skill, query);
        return matchRank === null
          ? []
          : [{
              command: `$${skill.name}`,
              matchRank,
              skill,
            }];
      })
      .sort((a, b) => {
        if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
        if (query !== "") return 0;
        const aRecent = recentSlashCommands.indexOf(a.command);
        const bRecent = recentSlashCommands.indexOf(b.command);
        if (aRecent !== -1 || bRecent !== -1) {
          if (aRecent === -1) return 1;
          if (bRecent === -1) return -1;
          return aRecent - bRecent;
        }
        return skillSourceOrder(a.skill.source) - skillSourceOrder(b.skill.source);
      })
      .map(({ command, skill }) => ({
        name: skill.name,
        command,
        description: skill.description || skill.name,
        source: skill.source,
        recent: recentSlashCommands.includes(command),
      }));
  }, [recentSlashCommands, skills, skillQuery]);

  const filteredSlashCommands = useMemo<SlashPaletteCommand[]>(() => {
    if (skillQuery !== null || slashQuery === null) return [];
    return visibleSlashCommands
      .flatMap((command) => {
        if (
          slashQuery === ""
          && (
            command.command === "/restart"
            || (command.command === "/stop" && !(isStreaming && onStop))
          )
        ) {
          return [];
        }
        const title = commandLabel(command.command, "title", locale) ?? command.title;
        const description = commandLabel(command.command, "description", locale) ?? command.description;
        const matchRank = slashCommandMatchRank(command, title, description, slashQuery);
        if (matchRank === null) return [];
        let detail = description;
        let badge: string | undefined;
        if (command.command === "/model" && modelLabel) {
          detail = modelLabel;
          badge = t("thread.composer.slash.badges.current");
        } else if (command.command === "/goal") {
          detail = goalState?.active
            ? t("thread.composer.slash.details.goalActive")
            : t("thread.composer.slash.details.goalReady");
        } else if (command.command === "/stop" && isStreaming) {
          detail = t("thread.composer.slash.details.stopRunning");
        }
        return [{
          matchRank,
          item: {
            ...command,
            title,
            description,
            detail,
            badge,
            recent: recentSlashCommands.includes(command.command),
          },
        }];
      })
      .sort((a, b) => {
        if (isStreaming) {
          if (a.item.command === "/stop") return -1;
          if (b.item.command === "/stop") return 1;
        }
        if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
        if (slashQuery !== "") return 0;
        const aRecent = recentSlashCommands.indexOf(a.item.command);
        const bRecent = recentSlashCommands.indexOf(b.item.command);
        if (aRecent !== -1 || bRecent !== -1) {
          if (aRecent === -1) return 1;
          if (bRecent === -1) return -1;
          return aRecent - bRecent;
        }
        return 0;
      })
      .map(({ item }) => item);
  }, [goalState?.active, isStreaming, locale, modelLabel, onStop, recentSlashCommands, skillQuery, slashQuery, t, visibleSlashCommands]);

  const recordSlashRecent = useCallback((command: string) => {
    const nextRecents = [
      command,
      ...recentSlashCommands.filter((item) => item !== command),
    ].slice(0, SLASH_RECENTS_LIMIT);
    setRecentSlashCommands(nextRecents);
    storeSlashRecents(nextRecents);
  }, [recentSlashCommands]);

  return { slashQuery, skillQuery, filteredSkills, filteredSlashCommands, recordSlashRecent };
}
