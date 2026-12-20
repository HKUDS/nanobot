const CALLBACK_HOSTS = new Set(["localhost", "127.0.0.1"])
const CALLBACK_PATH = "/auth/callback"
const CALLBACK_PORT = "1455"

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1"
  } catch {
    return false
  }
}

export function openExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
  } catch {
    return false
  }
  const cmd = process.platform === "win32"
    ? ["rundll32.exe", "url.dll,FileProtocolHandler", rawUrl]
    : process.platform === "darwin"
      ? ["open", rawUrl]
      : ["xdg-open", rawUrl]
  try {
    Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    return true
  } catch {
    return false
  }
}

/**
 * Listen for an OAuth loopback callback on the terminal machine when the
 * gateway itself is running remotely or does not own port 1455.
 */
export function listenForSetupCallback(
  authorizationUrl: string,
  complete: (callbackUrl: string) => void,
): (() => void) | null {
  let redirect: URL
  let expectedState: string | null
  try {
    const auth = new URL(authorizationUrl)
    const rawRedirect = auth.searchParams.get("redirect_uri")
    expectedState = auth.searchParams.get("state")
    if (!rawRedirect || !expectedState) return null
    redirect = new URL(rawRedirect)
  } catch {
    return null
  }
  if (
    redirect.protocol !== "http:"
    || !CALLBACK_HOSTS.has(redirect.hostname)
    || redirect.port !== CALLBACK_PORT
    || redirect.pathname !== CALLBACK_PATH
  ) {
    return null
  }
  let forwarded = false
  let server: ReturnType<typeof Bun.serve>
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(CALLBACK_PORT),
      fetch(request) {
        const url = new URL(request.url)
        if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) {
          return new Response("Not found", { status: 404 })
        }
        const headers = {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        }
        if (url.searchParams.get("state") !== expectedState) {
          return new Response("Sign-in state did not match. Return to nanobot and restart sign-in.", {
            status: 400,
            headers,
          })
        }
        if (!url.searchParams.get("code") && !url.searchParams.get("error")) {
          return new Response("Missing authorization response.", { status: 400, headers })
        }
        if (!forwarded) {
          forwarded = true
          complete(url.toString())
        }
        return new Response("Sign-in received. You can close this tab and return to nanobot.", {
          status: 200,
          headers,
        })
      },
    })
  } catch {
    return null
  }
  return () => {
    try {
      server.stop(true)
    } catch {
      // Already stopped.
    }
  }
}
