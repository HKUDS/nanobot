import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent, RefObject } from "react";

import { composerCompositionSegments, composerMentionText, editComposerMentionText, mentionTextOffset, type CapabilityMentionSegment } from "@/lib/composer-mention-text";
import { replaceRange, type AnchoredDraft, type AttachmentAnchor } from "@/lib/inline-attachments";

type Selection = { start: number; end: number };
type Snapshot = AnchoredDraft & Selection;
export type ComposerInputEdit = AnchoredDraft & { cursor: number };
const HISTORY_LIMIT = 100;

export function useComposerMentionInput({ segments, anchors, inputRef, onEdit, resetKey }: {
  segments: CapabilityMentionSegment[];
  anchors: AttachmentAnchor[];
  inputRef: RefObject<HTMLTextAreaElement>;
  onEdit: (edit: ComposerInputEdit, fromHistory?: boolean) => void;
  resetKey?: string | null;
}) {
  const text = useMemo(() => composerMentionText(segments), [segments]);
  const previous = useRef({ text, anchors, resetKey });
  const pendingSelection = useRef<Selection & { preserveFocus?: boolean }>();
  const beforeSelection = useRef<Selection & { raw: Selection }>();
  const lastSelection = useRef({ start: 0, end: 0 });
  const history = useRef<{ undo: Snapshot[]; redo: Snapshot[] }>({ undo: [], redo: [] });
  const lastEdit = useRef({ type: "", at: 0, cursor: -1 });
  const [compositionValue, setCompositionValue] = useState<string | null>(null);
  const composition = useRef<{
    text: typeof text;
    segments: CapabilityMentionSegment[];
    selection?: Selection;
    lazy: boolean;
  }>();

  const rawSelection = useCallback(() => {
    const el = inputRef.current;
    const { text } = previous.current;
    const start = el?.selectionStart ?? text.display.length;
    const end = el?.selectionEnd ?? start;
    lastSelection.current = {
      start: mentionTextOffset(text, start, "toRaw", start === end ? "nearest" : "start"),
      end: mentionTextOffset(text, end, "toRaw", start === end ? "nearest" : "end"),
    };
    return lastSelection.current;
  }, [inputRef]);

  const captureSelection = useCallback(() => {
    const el = inputRef.current;
    if (el) beforeSelection.current = { start: el.selectionStart, end: el.selectionEnd, raw: rawSelection() };
  }, [inputRef, rawSelection]);

  const remember = useCallback((selection: Selection) => {
    const { text, anchors } = previous.current;
    const { undo } = history.current;
    undo.push({ value: text.raw, anchors, ...selection });
    if (undo.length > HISTORY_LIMIT) undo.shift();
    history.current.redo = [];
  }, []);

  useLayoutEffect(() => {
    if (previous.current.resetKey !== resetKey) {
      history.current = { undo: [], redo: [] };
      pendingSelection.current = undefined;
      composition.current = undefined;
      setCompositionValue(null);
      lastEdit.current.type = "";
    }
    if (text.raw !== previous.current.text.raw && !pendingSelection.current) {
      if (text.raw) remember(lastSelection.current);
      else history.current = { undo: [], redo: [] };
      lastEdit.current.type = "";
    }
    previous.current = { text, anchors, resetKey };
    if (composition.current || !pendingSelection.current) return;
    const { start, end, preserveFocus } = pendingSelection.current;
    const el = inputRef.current;
    if (!preserveFocus) el?.focus();
    el?.setSelectionRange(
      mentionTextOffset(text, start, "toDisplay", "start"),
      mentionTextOffset(text, end, "toDisplay", "end"),
    );
    lastSelection.current = { start, end };
    pendingSelection.current = undefined;
  });

  const apply = useCallback((edit: ComposerInputEdit, type = "", selection = rawSelection(), preserveFocus = false) => {
    const { value, cursor } = edit;
    const changed = value !== previous.current.text.raw;
    if (changed || edit.anchors !== previous.current.anchors) {
      const now = Date.now();
      const last = lastEdit.current;
      const coalesce = type && type === last.type && now - last.at < 750
        && selection.start === selection.end && selection.start === last.cursor;
      if (!coalesce) remember(selection);
      else history.current.redo = [];
      lastEdit.current = { type, at: now, cursor };
    }
    pendingSelection.current = changed ? { start: cursor, end: cursor, preserveFocus } : undefined;
    onEdit(edit);
  }, [onEdit, rawSelection, remember]);

  const replace = useCallback((edit: ComposerInputEdit, { preserveFocus = false } = {}) => {
    apply(edit, "", undefined, preserveFocus);
  }, [apply]);

  function commit(el: HTMLTextAreaElement | null, type?: string) {
    const start = composition.current;
    composition.current = undefined;
    setCompositionValue(null);
    if (!el) return;
    const { text, anchors } = previous.current;
    const selection = start ? start.selection : beforeSelection.current;
    const edited = editComposerMentionText(start?.text ?? text, el.value, el.selectionStart, selection, anchors);
    apply(edited, type, start ? undefined : beforeSelection.current?.raw);
    beforeSelection.current = undefined;
  }

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const { isComposing, inputType } = event.nativeEvent as InputEvent;
    // Some IMEs send composing input without compositionstart, then a final plain input.
    if (!isComposing && (!composition.current || composition.current.lazy)) return commit(event.target, inputType);
    composition.current ??= { text: previous.current.text, segments, selection: beforeSelection.current, lazy: true };
    setCompositionValue(event.target.value);
  };

  const undo = useCallback((redo: boolean) => {
    const from = redo ? history.current.redo : history.current.undo;
    const to = redo ? history.current.undo : history.current.redo;
    const snapshot = from.pop();
    if (!snapshot) return;
    const { text, anchors } = previous.current;
    to.push({ value: text.raw, anchors, ...rawSelection() });
    pendingSelection.current = snapshot;
    lastEdit.current.type = "";
    onEdit({ value: snapshot.value, anchors: snapshot.anchors, cursor: snapshot.start }, true);
  }, [onEdit, rawSelection]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const beforeInput = (event: InputEvent) => {
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
        event.preventDefault();
        undo(event.inputType === "historyRedo");
      } else captureSelection();
    };
    el.addEventListener("beforeinput", beforeInput);
    return () => el.removeEventListener("beforeinput", beforeInput);
  }, [captureSelection, inputRef, undo]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composition.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && !event.altKey && (key === "z" || key === "y")) {
      event.preventDefault();
      undo(key === "y" || event.shiftKey);
    }
    captureSelection();
  };

  const copy = (event: ClipboardEvent<HTMLTextAreaElement>, cut: boolean) => {
    const selection = rawSelection();
    if (selection.start === selection.end) return;
    const { text, anchors } = previous.current;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text.raw.slice(selection.start, selection.end));
    if (cut) apply(replaceRange({ value: text.raw, anchors }, selection, ""));
  };

  const start = composition.current;
  return {
    value: compositionValue ?? text.display,
    segments: start && compositionValue !== null ? composerCompositionSegments(start.segments, compositionValue, start.selection) : segments,
    isComposing: compositionValue !== null,
    rawSelection,
    rawOffset: (offset: number) => mentionTextOffset(text, offset, "toRaw"),
    displayOffset: (offset: number) => mentionTextOffset(text, offset, "toDisplay"),
    replace,
    onChange,
    onKeyDown,
    onCopy: (event: ClipboardEvent<HTMLTextAreaElement>) => copy(event, false),
    onCut: (event: ClipboardEvent<HTMLTextAreaElement>) => copy(event, true),
    onCompositionStart: () => {
      const el = inputRef.current;
      const selection = el ? { start: el.selectionStart, end: el.selectionEnd } : undefined;
      composition.current = { text: previous.current.text, segments, selection, lazy: false };
      setCompositionValue(el?.value ?? previous.current.text.display);
    },
    onCompositionEnd: () => {
      if (composition.current) commit(inputRef.current);
    },
  };
}
