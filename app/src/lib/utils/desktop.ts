import type { Attachment } from 'svelte/attachments'

/**
 * What a desktop window around the app lets it do. In a browser there is
 * none of it.
 */
interface DesktopWindow {
  chrome?: {
    webview?: {
      postMessage: (message: { nanobotDocument: string }) => void
    }
  }
  webkit?: {
    messageHandlers?: {
      nanobotDocument?: {
        postMessage: (ticket: string) => Promise<boolean>
      }
      nanobotTitlebarDrag?: {
        postMessage: (message: null) => void
      }
    }
  }
}

function hasToken(token: string): boolean {
  return navigator.userAgent
    .split(' ')
    .some((part) => part.startsWith(token))
}

/**
 * Whether a desktop window holds the app, and signs it in itself.
 */
export function inDesktopWindow(): boolean {
  return window.top === window && hasToken('nanobot-window/')
}

type Opener = (ticket: string) => Promise<boolean>

function webviewOpener({ chrome }: DesktopWindow): Opener | undefined {
  const webview = chrome?.webview
  if (!webview || !hasToken('nanobot-documents/1')) return undefined
  return async (ticket) => {
    webview.postMessage({ nanobotDocument: ticket })
    return true
  }
}

/**
 * Opens a file with the program it belongs to, by the ticket the gateway
 * gave for it.
 */
export function documentOpener(): Opener | undefined {
  if (window.top !== window) return undefined
  const desktop = window as DesktopWindow
  const handler = desktop.webkit?.messageHandlers?.nanobotDocument
  return handler
    ? (ticket) => handler.postMessage(ticket)
    : webviewOpener(desktop)
}

function isEmpty(target: EventTarget | null): boolean {
  return (
    target instanceof Element && !target.closest('a, button, input, [role]')
  )
}

/**
 * The window has no title bar of its own, so an empty place in ours moves
 * it. It is told when a press begins, and does the rest.
 */
export const dragsWindow: Attachment<HTMLElement> = (bar) => {
  const { webkit } = window as DesktopWindow
  const handler = webkit?.messageHandlers?.nanobotTitlebarDrag
  if (!handler) return undefined

  function press(event: MouseEvent) {
    const { target, button, isTrusted } = event
    if (button !== 0 || !isTrusted || !isEmpty(target)) return
    event.preventDefault()
    handler?.postMessage(null)
  }

  bar.addEventListener('mousedown', press)
  return () => {
    bar.removeEventListener('mousedown', press)
  }
}
