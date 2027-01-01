const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

const WINDOWS_COPY_SCRIPT =
  "$ErrorActionPreference = 'Stop'; " +
  "$text = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false)).ReadToEnd(); " +
  "if ($text.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $text }"

const WINDOWS_READ_SCRIPT =
  "$ErrorActionPreference = 'Stop'; " +
  "$text = Get-Clipboard -Raw; " +
  "if ($null -ne $text) { " +
  "$bytes = [System.Text.UTF8Encoding]::new($false).GetBytes([string]$text); " +
  "$out = [Console]::OpenStandardOutput(); " +
  "$out.Write($bytes, 0, $bytes.Length); " +
  "$out.Flush() }"

export interface SystemClipboardResult {
  exitCode: number
  stdout?: Uint8Array
}

export type SystemClipboardRunner = (
  command: readonly string[],
  input?: Uint8Array,
) => Promise<SystemClipboardResult>

export interface SystemClipboardOptions {
  platform?: NodeJS.Platform
  run?: SystemClipboardRunner
}

function copyCommands(platform: NodeJS.Platform): readonly (readonly string[])[] {
  if (platform === "darwin") return [["pbcopy"]]
  if (platform === "win32") {
    return [
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_COPY_SCRIPT],
      ["pwsh", "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_COPY_SCRIPT],
    ]
  }
  return [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]]
}

function readCommands(platform: NodeJS.Platform): readonly (readonly string[])[] {
  if (platform === "darwin") return [["pbpaste"]]
  if (platform === "win32") {
    return [
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_READ_SCRIPT],
      ["pwsh", "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_READ_SCRIPT],
    ]
  }
  return [
    ["wl-paste", "--no-newline", "--type", "text"],
    ["xclip", "-selection", "clipboard", "-o"],
    ["xsel", "--clipboard", "--output"],
  ]
}

async function spawnClipboardCommand(
  command: readonly string[],
  input?: Uint8Array,
): Promise<SystemClipboardResult> {
  if (input !== undefined) {
    const child = Bun.spawn([...command], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    })
    child.stdin.write(input)
    await child.stdin.end()
    return { exitCode: await child.exited }
  }
  const child = Bun.spawn([...command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
  const [stdout, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    child.exited,
  ])
  return { exitCode, stdout }
}

export async function copyWithSystemClipboard(
  text: string,
  options: SystemClipboardOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const run = options.run ?? spawnClipboardCommand
  const input = UTF8_ENCODER.encode(text)
  for (const command of copyCommands(platform)) {
    try {
      const result = await run(command, input)
      if (result.exitCode === 0) return
    } catch {
    }
  }
  throw new Error("no clipboard provider available")
}

export async function readFromSystemClipboard(
  options: SystemClipboardOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform
  const run = options.run ?? spawnClipboardCommand
  for (const command of readCommands(platform)) {
    try {
      const result = await run(command)
      if (result.exitCode === 0) {
        return UTF8_DECODER.decode(result.stdout ?? new Uint8Array()).replace(/\0/gu, "")
      }
    } catch {
    }
  }
  throw new Error("no clipboard provider available")
}
