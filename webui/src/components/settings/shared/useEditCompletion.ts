import { useEffect, useRef, useState, type FocusEvent, type FormEvent } from "react";
import { createEditQueue, type SettingsDraft } from "@/application/settings/edit-queue";

function isDraftInput(target: EventTarget) {
  return target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(target.type));
}

export function useEditCompletion(value: unknown, dirty: boolean, onSave: SettingsDraft["onSave"], enabled = true, identity = "") {
  const signature = JSON.stringify(value);
  const draft = { signature, dirty, enabled, onSave, identity };
  const [queue] = useState(() => createEditQueue(draft));
  queue.update(draft);
  const focused = useRef(false);
  const completed = useRef(false);
  const previousIdentity = useRef(identity);
  useEffect(() => {
    if (previousIdentity.current !== identity) {
      previousIdentity.current = identity;
      focused.current = false;
      return;
    }
    if ((!focused.current || completed.current) && queue.needsCompletion()) void queue.save();
    completed.current = false;
  }, [signature, dirty, enabled, identity, queue]);
  useEffect(() => () => { void queue.commit(); }, [queue]);
  const hold = () => {
    focused.current = true;
    completed.current = false;
  };
  const release = () => {
    focused.current = false;
    completed.current = false;
  };
  return {
    identity,
    commit: () => {
      focused.current = false;
      return queue.commit();
    },
    complete: () => { completed.current = true; },
    hold,
    release,
    reset: () => {
      focused.current = false;
      completed.current = false;
      queue.reset();
    },
    onChangeCapture: (event: FormEvent<HTMLElement>) => {
      if (isDraftInput(event.target)) hold();
      else completed.current = true;
    },
    needsCompletion: queue.needsCompletion,
    onFocusCapture: (event: FocusEvent<HTMLElement>) => {
      if (isDraftInput(event.target)) focused.current = true;
    },
    onBlurCapture: (event: FocusEvent<HTMLElement>) => {
      const group = event.target.closest("[data-settings-edit-group]");
      if (!group && !isDraftInput(event.target)) return;
      if (event.relatedTarget instanceof Element &&
        (group?.contains(event.relatedTarget) || event.relatedTarget.closest("[data-settings-reset]"))) return;
      focused.current = false;
      void queue.save();
    },
  };
}

export type EditCompletion = ReturnType<typeof useEditCompletion>;
