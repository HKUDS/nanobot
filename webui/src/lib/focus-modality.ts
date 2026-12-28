const navigationKeys = new Set([
  "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
]);
const nonTextInputs = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);
const modifierKeys = new Set([
  "Shift", "Control", "Meta", "Alt", "AltGraph",
  "CapsLock", "NumLock", "ScrollLock", "OS", "Super", "Hyper", "Fn", "FnLock",
]);
const clipboardEditKeys = new Set(["a", "c", "v", "x", "y", "z"]);

function isTextEntry(target: EventTarget | null) {
  return target instanceof HTMLElement && (target instanceof HTMLTextAreaElement || target.isContentEditable
    || (target instanceof HTMLInputElement && !nonTextInputs.has(target.type.toLowerCase())));
}

function isModifiedShortcut({ key, target, shiftKey, ctrlKey, metaKey, altKey }: KeyboardEvent) {
  if (!(ctrlKey || metaKey || altKey) || modifierKeys.has(key)) return false;
  const lower = key.toLowerCase();
  if (!altKey && (ctrlKey || metaKey) && !shiftKey && clipboardEditKeys.has(lower)) return false;
  if (isTextEntry(target) && (
    (!altKey && (ctrlKey || metaKey) && shiftKey && lower === "z")
    || ((navigationKeys.has(key) && key !== "Tab") || key === "Backspace" || key === "Delete")
  )) return false;
  return true;
}

function isKeyboardFocusKey(event: KeyboardEvent, activation: boolean) {
  const { key, target, isComposing, ctrlKey, metaKey, altKey } = event;
  if (isComposing) return false;
  if (ctrlKey || metaKey || altKey) return activation && isModifiedShortcut(event);
  if (key === "Tab") return true;
  if (key === "Escape") return activation;
  if (key === "Enter") return activation && (target instanceof HTMLInputElement || !isTextEntry(target));
  return (navigationKeys.has(key) || (activation && key === " ")) && !isTextEntry(target);
}

export function isFocusNavigationKey(event: KeyboardEvent): boolean {
  return isKeyboardFocusKey(event, false);
}

const installedDocuments = new WeakMap<Document, ReturnType<typeof listen>>();

export function hasKeyboardFocusIntent(doc: Document): boolean {
  return doc.documentElement.dataset.focusModality === "keyboard";
}

export function hasTouchFocusIntent(doc: Document): boolean {
  return installedDocuments.get(doc)?.lastPointerWasTouch === true && !hasKeyboardFocusIntent(doc);
}

export function markKeyboardFocus(doc: Document): void {
  doc.documentElement.dataset.focusModality = "keyboard";
}

function listen(doc: Document) {
  const { dataset } = doc.documentElement;
  const previous = dataset.focusModality;
  if (!previous) dataset.focusModality = "pointer";
  const pointers = ["pointerdown", "mousedown", "touchstart"];
  const setPointer = (event: Event) => {
    dataset.focusModality = "pointer";
    // A tap can dispatch a compatibility mousedown before focus is restored.
    if (event.type === "touchstart") entry.lastPointerWasTouch = true;
    else if ("pointerType" in event) entry.lastPointerWasTouch = event.pointerType === "touch";
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (isKeyboardFocusKey(event, true)) markKeyboardFocus(doc);
  };
  const entry = {
    count: 0,
    lastPointerWasTouch: false,
    teardown() {
      for (const type of pointers) doc.removeEventListener(type, setPointer, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      if (previous === undefined) delete dataset.focusModality;
      else dataset.focusModality = previous;
    },
  };
  for (const type of pointers) doc.addEventListener(type, setPointer, { capture: true, passive: true });
  doc.addEventListener("keydown", onKeyDown, true);
  return entry;
}

export function installFocusModality(doc: Document = document): () => void {
  const entry = installedDocuments.get(doc) ?? listen(doc);
  installedDocuments.set(doc, entry);
  entry.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--entry.count === 0) {
      entry.teardown();
      installedDocuments.delete(doc);
    }
  };
}
