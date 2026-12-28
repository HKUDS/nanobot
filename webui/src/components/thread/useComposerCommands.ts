import { useEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";

import { commandPaletteLabel } from "@/i18n/command-palette";
import { isCapabilityMentionStart } from "@/lib/composer-mention-text";
import { requestSkillsRefresh } from "@/lib/skill-events";
import type { GoalStateWsPayload, SlashCommand, SkillSummary } from "@/lib/types";
import { skillSourceBucket, type SkillPaletteItem, type SlashPaletteCommand } from "./ComposerPalette";

const SLASH_RECENTS_STORAGE_KEY = "nanobot.webui.slashCommandRecents";
const SLASH_RECENTS_LIMIT = 5;

function readSlashRecents(): string[] {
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

export type DismissedPalette = "command" | "mention" | "both" | null;

export function useComposerSearch(
  value: string, cursor: number, disabled: boolean, shell: boolean,
  dismissed: DismissedPalette, onMentionSearch?: () => void,
) {
  const commands = !disabled && dismissed !== "command" && dismissed !== "both";
  const mentions = !disabled && dismissed !== "mention" && dismissed !== "both";
  const slashQuery = commands && /^\/\S*$/.test(value) ? value.slice(1).toLowerCase() : null;
  const slashArgMatch = !disabled && !shell ? /^\s*(\/\S+)\s/.exec(value) : null;
  const slashArgCommand = slashArgMatch ? slashArgMatch[1].toLowerCase() : null;
  const end = Math.min(Math.max(cursor, 0), value.length);
  const token = useMemo(() => {
    if (shell || (!commands && !mentions)) return null;
    const match = /(?:\$[A-Za-z0-9_-]*|@[\p{L}\p{N}_-]*)$/u.exec(value.slice(0, end));
    if (!match) return null;
    const range = { start: match.index, end, query: match[0].slice(1).toLowerCase() };
    if (match[0][0] === "@") return mentions && isCapabilityMentionStart(value, match.index) ? { mention: range } : null;
    return commands ? { skill: range } : null;
  }, [commands, mentions, value, end, shell]);
  const skillActive = !!token?.skill;
  const mentionActive = !!token?.mention;
  useEffect(() => { if (skillActive) requestSkillsRefresh(); }, [skillActive]);
  useEffect(() => { if (mentionActive) onMentionSearch?.(); }, [mentionActive, onMentionSearch]);
  return { slashQuery, slashArgCommand, skillQuery: token?.skill, mention: token?.mention };
}

function nameRank(name: string, query: string) {
  if (!query || name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return null;
}

// A nonempty query uses stable relevance order. Only the idle menu promotes recents.
function ranked<T extends { command: string }>(
  query: string, recents: string[], matches: { item: T; rank: number; source?: number }[],
) {
  const order = (item: T, source = 0) => {
    const index = recents.indexOf(item.command);
    return index === -1 ? recents.length + source : index;
  };
  return matches.sort((a, b) => a.rank - b.rank || (query ? 0 : order(a.item, a.source) - order(b.item, b.source)))
    .map(({ item }) => ({ ...item, recent: recents.includes(item.command) }));
}

export interface CommandContext {
  slashCommands: SlashCommand[];
  skills: SkillSummary[];
  isStreaming: boolean;
  onStop?: () => void;
  modelLabel?: string | null;
  goalState?: GoalStateWsPayload;
  locale: string;
  t: TFunction;
}

export function useComposerCommands(
  { slashQuery, slashArgCommand, skillQuery }: ReturnType<typeof useComposerSearch>,
  { slashCommands, skills, isStreaming, onStop, modelLabel, goalState, locale, t }: CommandContext,
) {
  const [recents, setRecents] = useState(readSlashRecents);
  function recordSlashRecent(command: string) {
    const next = [command, ...recents.filter(item => item !== command)].slice(0, SLASH_RECENTS_LIMIT);
    setRecents(next);
    try {
      window.localStorage.setItem(SLASH_RECENTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Private browsing may disable storage. Command insertion still works.
    }
  }

  const describeSlashCommand = useMemo(() => (command: SlashCommand) => {
    const key = command.command;
    const title = commandPaletteLabel(key, "title", locale) ?? command.title;
    const description = commandPaletteLabel(key, "description", locale) ?? command.description;
    let detail = description;
    let badge: string | undefined;
    if (key === "/model" && modelLabel) {
      detail = modelLabel;
      badge = t("thread.composer.slash.badges.current");
    } else if (key === "/goal") {
      detail = t(goalState?.active ? "thread.composer.slash.details.goalActive" : "thread.composer.slash.details.goalReady");
    } else if (key === "/stop" && isStreaming) {
      detail = t("thread.composer.slash.details.stopRunning");
    }
    return { ...command, title, description, detail, badge };
  }, [goalState?.active, isStreaming, locale, modelLabel, t]);

  const filteredSkills = useMemo<SkillPaletteItem[]>(() => {
    if (!skillQuery) return [];
    const { query } = skillQuery;
    return ranked(query, recents, skills.flatMap(skill => {
      if (skill.enabled === false || !skill.available) return [];
      const { name, description, source } = skill;
      const rank = nameRank(name.toLowerCase(), query) ?? (description.toLowerCase().includes(query) ? 3 : null);
      if (rank === null) return [];
      return [{
        item: { name, description: description || name, source, command: `$${name}` },
        rank,
        source: ["workspace", "builtin", "other"].indexOf(skillSourceBucket(source)),
      }];
    }));
  }, [recents, skills, skillQuery]);

  const filteredSlashCommands = useMemo<SlashPaletteCommand[]>(() => {
    if (skillQuery || slashQuery === null) return [];
    const stop = isStreaming && onStop ? slashCommands.find(item => item.command === "/stop") : undefined;
    return ranked(slashQuery, recents, slashCommands.flatMap(command => {
      const key = command.command;
      if (key === "/stop" && stop && command !== stop) return [];
      if (!slashQuery && (key === "/restart" || (key === "/stop" && !stop))) return [];
      const described = describeSlashCommand(command);
      const rank = nameRank(key.replace(/^\//, "").toLowerCase(), slashQuery)
        ?? ([described.title, command.title].some(text => text.toLowerCase().includes(slashQuery)) ? 3 : null)
        ?? ([key, command.description, command.argHint, described.description].join(" ").toLowerCase().includes(slashQuery) ? 4 : null);
      if (rank === null) return [];
      return [{ item: described, rank: isStreaming && key === "/stop" ? -1 : rank }];
    }));
  }, [describeSlashCommand, isStreaming, onStop, recents, skillQuery, slashQuery, slashCommands]);

  const activeSlashArgHint = useMemo<SlashPaletteCommand | null>(() => {
    if (!slashArgCommand) return null;
    const match = slashCommands.find(item => item.command === slashArgCommand && item.acceptsArgs && Boolean(item.argHint?.trim()));
    if (!match) return null;
    return { ...describeSlashCommand(match), recent: recents.includes(match.command) };
  }, [describeSlashCommand, recents, slashArgCommand, slashCommands]);

  return { slashQuery, skillQuery, filteredSkills, filteredSlashCommands, activeSlashArgHint, recordSlashRecent };
}
