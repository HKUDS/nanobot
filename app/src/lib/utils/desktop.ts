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
    }
  }
}

type Opener = (ticket: string) => Promise<boolean>

function webviewOpener({ chrome }: DesktopWindow): Opener | undefined {
  const webview = chrome?.webview
  const known = navigator.userAgent.split(' ')
  if (!webview || !known.includes('nanobot-documents/1')) return undefined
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
