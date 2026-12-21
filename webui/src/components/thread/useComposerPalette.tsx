import { useEffect, useLayoutEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { AnimatePresence } from "motion/react";

import { useMotionAllowed } from "@/components/ui/motion-primitives";

import {
  CliAppMentionPalette,
  SkillPalette,
  SlashCommandPalette,
  type MentionCandidate,
  type SkillPaletteItem,
  type SlashPaletteCommand,
  type SlashPaletteLayout,
  type SlashPalettePlacement,
} from "./ComposerPalette";

const SLASH_PALETTE_GAP_PX = 8;
const SLASH_PALETTE_MAX_HEIGHT_PX = 288;
const SLASH_PALETTE_MIN_HEIGHT_PX = 144;

function visualViewportBounds(): { top: number; bottom: number; height: number } {
  const viewport = window.visualViewport;
  if (!viewport) {
    return { top: 0, bottom: window.innerHeight, height: window.innerHeight };
  }
  const top = Math.max(0, viewport.offsetTop);
  const height = Math.max(0, viewport.height);
  return { top, bottom: top + height, height };
}

function getVisibleBounds(el: HTMLElement): { top: number; bottom: number } {
  // The fitted root already accounts for WebKit's keyboard pan, but fitting stops during pinch zoom.
  const fittedRoot = window.visualViewport?.scale === 1
    ? el.closest("#root.visual-viewport")
    : null;
  const viewport = fittedRoot?.getBoundingClientRect() ?? visualViewportBounds();
  let top = viewport.top;
  let bottom = viewport.bottom;
  let parent = el.parentElement;

  while (parent) {
    const style = window.getComputedStyle(parent);
    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
      const rect = parent.getBoundingClientRect();
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
    }
    parent = parent.parentElement;
  }

  return { top, bottom };
}

export interface ComposerPaletteSearch {
  value: string;
  cursorPosition: number;
  interactionDisabled: boolean;
  isUserShell: boolean;
}

interface CommandMenu {
  slashQuery: string | null;
  skillQuery: { text: string } | null;
  filteredSkills: SkillPaletteItem[];
  filteredSlashCommands: SlashPaletteCommand[];
  chooseSkill: (skill: SkillPaletteItem) => void;
  chooseSlashCommand: (command: SlashPaletteCommand) => void;
  setSlashMenuDismissed: (dismissed: boolean) => void;
}

interface MentionMenu {
  cliAppMention: { query: string } | null;
  filteredMentionCandidates: MentionCandidate[];
  chooseMentionCandidate: (candidate: MentionCandidate) => void;
  setCliAppMenuDismissed: (dismissed: boolean) => void;
}

export function useComposerPalette(
  formRef: RefObject<HTMLFormElement>,
  isHero: boolean,
  paletteId: string,
  commands: CommandMenu,
  mentions: MentionMenu,
) {
  const {
    slashQuery, skillQuery, filteredSkills, filteredSlashCommands,
    chooseSkill, chooseSlashCommand, setSlashMenuDismissed,
  } = commands;
  const { cliAppMention, filteredMentionCandidates, chooseMentionCandidate, setCliAppMenuDismissed } = mentions;
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [selectedCliAppIndex, setSelectedCliAppIndex] = useState(0);
  const showSkillMenu = filteredSkills.length > 0;
  const showSlashMenu = !showSkillMenu && filteredSlashCommands.length > 0;
  const showCliAppMenu = filteredMentionCandidates.length > 0;
  const [slashPaletteLayout, setSlashPaletteLayout] = useState<SlashPaletteLayout>({
    placement: "above",
    maxHeight: SLASH_PALETTE_MAX_HEIGHT_PX,
  });

  const activeCommandCount = showSkillMenu ? filteredSkills.length : filteredSlashCommands.length;
  const activeCommandIndex = activeCommandCount > 0
    ? Math.min(Math.max(selectedCommandIndex, 0), activeCommandCount - 1)
    : 0;
  const activeCliAppIndex = filteredMentionCandidates.length > 0
    ? Math.min(Math.max(selectedCliAppIndex, 0), filteredMentionCandidates.length - 1)
    : 0;
  const activePaletteCount = showCliAppMenu
    ? filteredMentionCandidates.length
    : activeCommandCount;
  const showAnyPalette = activePaletteCount > 0;
  const activePaletteOptionIndex = showCliAppMenu ? activeCliAppIndex : activeCommandIndex;

  useEffect(() => {
    setSelectedCommandIndex(0);
  }, [skillQuery?.text, slashQuery]);

  useEffect(() => {
    setSelectedCliAppIndex(0);
  }, [cliAppMention?.query]);

  useEffect(() => {
    if (selectedCommandIndex >= activeCommandCount) {
      setSelectedCommandIndex(0);
    }
  }, [activeCommandCount, selectedCommandIndex]);

  useEffect(() => {
    if (selectedCliAppIndex >= filteredMentionCandidates.length) {
      setSelectedCliAppIndex(0);
    }
  }, [filteredMentionCandidates.length, selectedCliAppIndex]);

  useEffect(() => {
    if (!showAnyPalette) return;

    const dismissOnPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && formRef.current?.contains(target)) return;
      setSlashMenuDismissed(true);
      setCliAppMenuDismissed(true);
    };

    document.addEventListener("pointerdown", dismissOnPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOnPointerDown, true);
    };
  }, [showAnyPalette]);

  useLayoutEffect(() => {
    if (!showAnyPalette) return;

    const updateLayout = () => {
      const form = formRef.current;
      if (!form) return;
      const rect = form.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const bounds = getVisibleBounds(form);
      const spaceAbove = Math.max(0, rect.top - bounds.top - SLASH_PALETTE_GAP_PX);
      const spaceBelow = Math.max(0, bounds.bottom - rect.bottom - SLASH_PALETTE_GAP_PX);
      const beside = rect.width >= 640
        && !!form.closest("#root.short-visual-viewport");
      const placement: SlashPalettePlacement =
        beside ? "beside" : spaceAbove >= SLASH_PALETTE_MIN_HEIGHT_PX || spaceAbove >= spaceBelow
          ? "above"
          : "below";
      const available = beside
        ? Math.max(0, bounds.bottom - bounds.top)
        : placement === "above" ? spaceAbove : spaceBelow;
      const maxHeight = Math.min(SLASH_PALETTE_MAX_HEIGHT_PX, available);

      setSlashPaletteLayout((current) =>
        current.placement === placement && current.maxHeight === maxHeight
          ? current
          : { placement, maxHeight },
      );
    };

    updateLayout();
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", updateLayout);
    viewport?.addEventListener("scroll", updateLayout);
    window.addEventListener("resize", updateLayout);
    document.addEventListener("scroll", updateLayout, true);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateLayout);
    if (formRef.current) observer?.observe(formRef.current);
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener("resize", updateLayout);
      viewport?.removeEventListener("scroll", updateLayout);
      window.removeEventListener("resize", updateLayout);
      document.removeEventListener("scroll", updateLayout, true);
    };
  }, [filteredMentionCandidates.length, filteredSkills.length, filteredSlashCommands.length, showAnyPalette]);

  const onPaletteKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!showAnyPalette) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const setIndex = showCliAppMenu ? setSelectedCliAppIndex : setSelectedCommandIndex;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setIndex((idx) => {
        const clamped = Math.min(Math.max(idx, 0), activePaletteCount - 1);
        return (clamped + delta + activePaletteCount) % activePaletteCount;
      });
      return true;
    }
    if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (showCliAppMenu) {
        const candidate = filteredMentionCandidates[activeCliAppIndex];
        if (candidate) chooseMentionCandidate(candidate);
      } else if (showSkillMenu) {
        const skill = filteredSkills[activeCommandIndex];
        if (skill) chooseSkill(skill);
      } else {
        const command = filteredSlashCommands[activeCommandIndex];
        if (command) chooseSlashCommand(command);
      }
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (showCliAppMenu) setCliAppMenuDismissed(true);
      else setSlashMenuDismissed(true);
      return true;
    }
    return false;
  };

  const motionAllowed = useMotionAllowed();
  const paletteBeside = showAnyPalette && slashPaletteLayout.placement === "beside";

  const activeCommandPalette = !showCliAppMenu && showSkillMenu ? (
    <SkillPalette
      key="skill-palette"
      listboxId={paletteId}
      skills={filteredSkills}
      query={skillQuery?.text ?? ""}
      selectedIndex={activeCommandIndex}
      layout={slashPaletteLayout}
      isHero={isHero}
      onHover={setSelectedCommandIndex}
      onChoose={chooseSkill}
    />
  ) : !showCliAppMenu && showSlashMenu ? (
    <SlashCommandPalette
      key="slash-palette"
      listboxId={paletteId}
      commands={filteredSlashCommands}
      query={slashQuery ?? ""}
      selectedIndex={activeCommandIndex}
      layout={slashPaletteLayout}
      isHero={isHero}
      onHover={setSelectedCommandIndex}
      onChoose={chooseSlashCommand}
    />
  ) : null;
  const activeMentionPalette = showCliAppMenu ? (
    <CliAppMentionPalette
      key="mention-palette"
      listboxId={paletteId}
      candidates={filteredMentionCandidates}
      query={cliAppMention?.query ?? ""}
      selectedIndex={activeCliAppIndex}
      layout={slashPaletteLayout}
      isHero={isHero}
      onHover={setSelectedCliAppIndex}
      onChoose={chooseMentionCandidate}
    />
  ) : null;

  const commandPalette = motionAllowed
    ? <AnimatePresence initial={false}>{activeCommandPalette}</AnimatePresence>
    : activeCommandPalette;
  const mentionPalette = motionAllowed
    ? <AnimatePresence initial={false}>{activeMentionPalette}</AnimatePresence>
    : activeMentionPalette;

  return {
    commandPalette, mentionPalette, onPaletteKeyDown, paletteBeside, slashPaletteLayout,
    showAnyPalette, activePaletteOptionIndex,
  };
}
