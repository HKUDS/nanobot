import { createHash } from "node:crypto"

const encode = (text: string) => Buffer.from(text).toString("base64")

/** The launcher owns the pane and supplies only its local CLI selectors. */
export function programResume(
  environment: Record<string, string | undefined>,
  output: { isTTY?: boolean; write(frame: string): void } | null,
): (chatId: string | null) => void {
  const token = environment.OSC7577_TOKEN
  delete environment.OSC7577_TOKEN // Keep it out of renderer workers and child commands.
  if (!token || !output?.isTTY || !environment.NANOBOT_TUI_RESUME_ARGS) return () => {}
  const args: unknown = JSON.parse(environment.NANOBOT_TUI_RESUME_ARGS)
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) return () => {}
  const cwd = process.cwd()
  const pid = process.ppid
  let recorded = false
  return chatId => {
    const head = `pid=${pid}:time=${Math.floor(Date.now() / 1000)}:`
    const frame = (fields: string) => {
      const body = head + fields
      const mac = createHash("sha256").update(`${body}:${token}`).digest("hex")
      return `\x1b]7577;${body}:mac=${mac}\x1b\\`
    }
    if (chatId) {
      const argv = ["nanobot", ...args, "--session", `websocket:${chatId}`]
      if (![cwd, ...argv].some(value => /[\u0000-\u001f\u007f-\u009f]/u.test(value))) {
        const report = frame(`argv=${argv.map(encode).join(",")}:cwd=${encode(cwd)}`)
        if (report.length <= 2048) {
          output.write(report)
          recorded = true
          return
        }
      }
    }
    if (recorded) output.write(frame("clear=1"))
    recorded = false
  }
}
