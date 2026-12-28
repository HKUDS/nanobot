import { useEffect, useId, useLayoutEffect, useState, type KeyboardEvent, type RefObject } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { DismissedPalette, useComposerCommands, useComposerSearch } from "./useComposerCommands";
import { watchComposerSize } from "./useComposerSizing";
import {
  CliAppMentionPalette, SkillPalette, SlashCommandPalette, type MentionCandidate,
  type SkillPaletteItem, type SlashPaletteCommand, type SlashPaletteLayout,
} from "./ComposerPalette";

const SLASH_PALETTE_GAP_PX = 8;
const SLASH_PALETTE_MAX_HEIGHT_PX = 288;
const SLASH_PALETTE_MIN_HEIGHT_PX = 144;

function getVisibleBounds(el: HTMLElement) {
  // The fitted root accounts for WebKit's keyboard pan, but fitting stops during pinch zoom.
  const viewport = window.visualViewport;
  const root = viewport?.scale === 1 ? el.closest("#root.visual-viewport")?.getBoundingClientRect() : null;
  let top = root?.top ?? Math.max(0, viewport?.offsetTop ?? 0);
  let bottom = root?.bottom ?? top + Math.max(0, viewport?.height ?? window.innerHeight);
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll|hidden|clip)/.test(window.getComputedStyle(parent).overflowY)) {
      const rect = parent.getBoundingClientRect();
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
    }
  }
  return { top, bottom };
}

function useSelection(count: number, query?: string, slash?: string | null) {
  const [index, setIndex] = useState(0);
  useEffect(() => setIndex(0), [query, slash]);
  useEffect(() => {
    if (index >= count) setIndex(0);
  }, [count, index]);
  const clamp = (value: number) => Math.max(0, Math.min(value, count - 1));
  return {
    selectedIndex: clamp(index),
    onHover: setIndex,
    move: (delta: number) => setIndex(current => (clamp(current) + delta + count) % count),
  };
}

export function useComposerPalette(
  formRef: RefObject<HTMLFormElement>, isHero: boolean,
  { filteredSkills: skills, filteredSlashCommands: commands, slashQuery, skillQuery }: ReturnType<typeof useComposerCommands>,
  mention: ReturnType<typeof useComposerSearch>["mention"], candidates: MentionCandidate[],
  setDismissed: Dispatch<SetStateAction<DismissedPalette>>,
  chooseCommand: (item: SkillPaletteItem | SlashPaletteCommand) => void,
  insertMention: (name: string, range: { start: number; end: number }) => void,
) {
  const listboxId = useId();
  const commandSelection = useSelection(skills.length || commands.length, skillQuery?.query, slashQuery);
  const mentionSelection = useSelection(candidates.length, mention?.query);
  const active = candidates.length ? mentionSelection : commandSelection;
  const open = !!(candidates.length || skills.length || commands.length);
  const [layout, setLayout] = useState<SlashPaletteLayout>({ placement: "above", maxHeight: SLASH_PALETTE_MAX_HEIGHT_PX });

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && formRef.current?.contains(event.target)) return;
      setDismissed("both");
    };
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || next === event.target) return;
      if (document.getElementById(listboxId)?.contains(next)) return;
      setDismissed("both");
    };
    const form = formRef.current;
    document.addEventListener("pointerdown", dismiss, true);
    form?.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      form?.removeEventListener("focusout", onFocusOut);
    };
  }, [open, formRef, listboxId, setDismissed]);

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const form = formRef.current;
      if (!form) return;
      const rect = form.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const bounds = getVisibleBounds(form);
      const above = Math.max(0, rect.top - bounds.top - SLASH_PALETTE_GAP_PX);
      const below = Math.max(0, bounds.bottom - rect.bottom - SLASH_PALETTE_GAP_PX);
      const beside = rect.width >= 640 && !!form.closest("#root.short-visual-viewport");
      const placement = beside ? "beside" : above >= SLASH_PALETTE_MIN_HEIGHT_PX || above >= below ? "above" : "below";
      const available = beside ? Math.max(0, bounds.bottom - bounds.top) : placement === "above" ? above : below;
      const maxHeight = Math.min(SLASH_PALETTE_MAX_HEIGHT_PX, available);
      setLayout(current => current.placement === placement && current.maxHeight === maxHeight ? current : { placement, maxHeight });
    };
    const stop = watchComposerSize(update, formRef.current);
    const onDocumentScroll = ({ target }: Event) => {
      if (target instanceof Node && formRef.current && !target.contains(formRef.current)) return;
      update();
    };
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    document.addEventListener("scroll", onDocumentScroll, true);
    return () => {
      stop();
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      document.removeEventListener("scroll", onDocumentScroll, true);
    };
  }, [candidates.length, skills.length, commands.length, formRef, open]);

  function chooseMention(candidate: MentionCandidate) {
    if (mention) insertMention(candidate.name, mention);
  }
  const { selectedIndex, onHover } = active;
  const common = { listboxId, selectedIndex, onHover, layout, isHero };
  const menu = candidates.length ? (
    <CliAppMentionPalette {...common} candidates={candidates} query={mention?.query ?? ""} onChoose={chooseMention} />
  ) : skills.length ? (
    <SkillPalette {...common} skills={skills} query={skillQuery?.query ?? ""} onChoose={chooseCommand} />
  ) : commands.length ? (
    <SlashCommandPalette {...common} commands={commands} query={slashQuery ?? ""} onChoose={chooseCommand} />
  ) : null;

  function onPaletteKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active.move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Tab") {
      if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) {
        setDismissed(current => current ? "both" : candidates.length ? "mention" : "command");
        return false;
      }
      const chosenCommand = !candidates.length && !skills.length ? commands[selectedIndex] : undefined;
      if (chosenCommand && slashQuery === chosenCommand.command.slice(1).toLowerCase() && !chosenCommand.argHint) {
        setDismissed(current => current ? "both" : "command");
        return false;
      }
      e.preventDefault();
      if (candidates.length) chooseMention(candidates[selectedIndex]);
      else chooseCommand(skills[selectedIndex] ?? commands[selectedIndex]);
    } else if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (candidates.length) chooseMention(candidates[selectedIndex]);
      else chooseCommand(skills[selectedIndex] ?? commands[selectedIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setDismissed(current => current ? "both" : candidates.length ? "mention" : "command");
    } else return false;
    return true;
  }

  return {
    menu, onPaletteKeyDown, paletteBeside: open && layout.placement === "beside", maxHeight: layout.maxHeight,
    aria: {
      "aria-haspopup": "listbox", "aria-autocomplete": "list", "aria-expanded": open,
      "aria-controls": open ? listboxId : undefined,
      "aria-activedescendant": open ? `${listboxId}-option-${selectedIndex}` : undefined,
    } as const,
  };
}
