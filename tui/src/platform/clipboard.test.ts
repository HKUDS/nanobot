import { describe, expect, test } from "bun:test"

import {
  copyWithSystemClipboard,
  readFromSystemClipboard,
  type SystemClipboardRunner,
} from "./clipboard"

const UNICODE_SAMPLE = "中文测试 日本語 한국어 🚀🧪👨‍👩‍👧‍👦 ∑∫√π≤≥≠∞∈ℝ `ticks` $var \"quotes\"\nline2"

describe("system clipboard", () => {
  test("copies and reads CJK, emoji, and math Unicode via PowerShell UTF-8 streams on Windows without clip.exe", async () => {
    const copyCalls: Array<{ command: readonly string[]; input?: Uint8Array }> = []
    const winCopyRunner: SystemClipboardRunner = async (command, input) => {
      copyCalls.push({ command, input })
      return { exitCode: 0 }
    }
    await copyWithSystemClipboard(UNICODE_SAMPLE, { platform: "win32", run: winCopyRunner })

    expect(copyCalls).toHaveLength(1)
    expect(copyCalls[0]!.command[0]).toBe("powershell.exe")
    expect(copyCalls[0]!.command).toContain("-STA")
    expect(copyCalls[0]!.command.join(" ")).toContain("UTF8Encoding")
    expect(copyCalls[0]!.command.join(" ")).toContain("Set-Clipboard")
    expect(copyCalls[0]!.command.join(" ")).not.toContain("clip.exe")
    expect(new TextDecoder().decode(copyCalls[0]!.input)).toBe(UNICODE_SAMPLE)

    const fallbackCommands: string[] = []
    await copyWithSystemClipboard("", {
      platform: "win32",
      run: async (command) => {
        fallbackCommands.push(command[0]!)
        return { exitCode: command[0] === "pwsh" ? 0 : 1 }
      },
    })
    expect(fallbackCommands).toEqual(["powershell.exe", "pwsh"])

    const readCalls: Array<readonly string[]> = []
    const decoded = await readFromSystemClipboard({
      platform: "win32",
      run: async (command) => {
        readCalls.push(command)
        return {
          exitCode: 0,
          stdout: new TextEncoder().encode(`${UNICODE_SAMPLE}\0`),
        }
      },
    })
    expect(decoded).toBe(UNICODE_SAMPLE)
    expect(readCalls).toHaveLength(1)
    expect(readCalls[0]![0]).toBe("powershell.exe")
    expect(readCalls[0]!).toContain("-STA")
    expect(readCalls[0]!.join(" ")).toContain("Get-Clipboard -Raw")
    expect(readCalls[0]!.join(" ")).toContain("UTF8Encoding")

    if (process.platform === "win32") {
      const child = Bun.spawn([
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        "$text = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false)).ReadToEnd(); $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes([string]$text); $out = [Console]::OpenStandardOutput(); $out.Write($bytes, 0, $bytes.Length); $out.Flush()",
      ], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
      child.stdin.write(new TextEncoder().encode(UNICODE_SAMPLE))
      await child.stdin.end()
      const [stdout, exitCode] = await Promise.all([
        new Response(child.stdout).arrayBuffer().then((buffer) => new Uint8Array(buffer)),
        child.exited,
      ])
      expect(exitCode).toBe(0)
      expect(new TextDecoder().decode(stdout)).toBe(UNICODE_SAMPLE)
    }
  })

  test("preserves macOS pbcopy/pbpaste and Linux wl-copy/xclip/xsel provider fallback chains", async () => {
    const darwinCopy: Array<readonly string[]> = []
    await copyWithSystemClipboard(UNICODE_SAMPLE, {
      platform: "darwin",
      run: async (command, input) => {
        darwinCopy.push(command)
        expect(new TextDecoder().decode(input)).toBe(UNICODE_SAMPLE)
        return { exitCode: 0 }
      },
    })
    expect(darwinCopy).toEqual([["pbcopy"]])

    const darwinRead: Array<readonly string[]> = []
    expect(await readFromSystemClipboard({
      platform: "darwin",
      run: async (command) => {
        darwinRead.push(command)
        return { exitCode: 0, stdout: new TextEncoder().encode(UNICODE_SAMPLE) }
      },
    })).toBe(UNICODE_SAMPLE)
    expect(darwinRead).toEqual([["pbpaste"]])

    const linuxCopy: Array<readonly string[]> = []
    await copyWithSystemClipboard(UNICODE_SAMPLE, {
      platform: "linux",
      run: async (command) => {
        linuxCopy.push(command)
        return { exitCode: command[0] === "xsel" ? 0 : 1 }
      },
    })
    expect(linuxCopy).toEqual([
      ["wl-copy"],
      ["xclip", "-selection", "clipboard"],
      ["xsel", "--clipboard", "--input"],
    ])

    const linuxRead: Array<readonly string[]> = []
    expect(await readFromSystemClipboard({
      platform: "linux",
      run: async (command) => {
        linuxRead.push(command)
        return command[0] === "xclip"
          ? { exitCode: 0, stdout: new TextEncoder().encode(UNICODE_SAMPLE) }
          : { exitCode: 1 }
      },
    })).toBe(UNICODE_SAMPLE)
    expect(linuxRead).toEqual([
      ["wl-paste", "--no-newline", "--type", "text"],
      ["xclip", "-selection", "clipboard", "-o"],
    ])

    await expect(copyWithSystemClipboard("x", {
      platform: "linux",
      run: async () => ({ exitCode: 1 }),
    })).rejects.toThrow("no clipboard provider available")
    await expect(readFromSystemClipboard({
      platform: "linux",
      run: async () => ({ exitCode: 1 }),
    })).rejects.toThrow("no clipboard provider available")
  })
})
