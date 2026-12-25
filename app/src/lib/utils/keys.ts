const APPLE = /mac|iphone|ipad/iu.test(navigator.platform)

const SYMBOLS: Record<string, string> = APPLE
  ? { mod: '⌘', shift: '⇧', alt: '⌥', enter: '↵' }
  : { mod: 'Ctrl', shift: 'Shift', alt: 'Alt', enter: 'Enter' }

/**
 * A shortcut the way this system writes it. Give it as `mod+shift+O`.
 */
export function keyLabel(shortcut: string): string {
  return shortcut
    .split('+')
    .map((key) => SYMBOLS[key] ?? key)
    .join(APPLE ? '' : '+')
}

/**
 * The key belongs to an input method that is putting a word together.
 */
export function isComposing(event: KeyboardEvent): boolean {
  // Safari ends the composition before its Enter, and leaves this code.
  // oxlint-disable-next-line typescript/no-deprecated
  return event.isComposing || event.keyCode === 229
}

function sameKey(event: KeyboardEvent, key: string): boolean {
  // The digit row types other characters with Shift.
  return (
    event.key.toLowerCase() === key.toLowerCase() ||
    event.code === `Digit${key}` ||
    event.code === `Key${key.toUpperCase()}`
  )
}

export function pressed(event: KeyboardEvent, shortcut: string): boolean {
  const keys = shortcut.split('+')
  const held = {
    mod: APPLE ? event.metaKey : event.ctrlKey,
    shift: event.shiftKey,
    alt: event.altKey,
  }
  return (
    Object.entries(held).every(
      ([name, on]) => on === keys.includes(name),
    ) && sameKey(event, keys.at(-1) ?? '')
  )
}
