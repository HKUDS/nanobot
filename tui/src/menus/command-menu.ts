import { type BoxRenderable, type CliRenderer } from "@opentui/core"

import { commandLabel } from "../../../packages/client-events/command-result"
import type { SlashCommand, SlashCommandLifecycle } from "../client"
import { terminalLocale } from "../platform/locale"
import { commandPaletteCopy } from "./command-palette-copy"
import { localCommandLabels } from "./local-command-copy"
import { PickerMenu, type PickerMenuTheme } from "./picker-menu"

export type CommandMenuTheme = PickerMenuTheme

type TuiCommandAction =
  | "help"
  | "edit"
  | "access"
  | "config"
  | "sessions"
  | "new-chat"
  | "context"
  | "usage"
  | "diff"
  | "diagrams"
  | "branch"
  | "detach"
  | "exit"

export interface TuiCommand {
  command: string
  title: string
  description: string
  action: TuiCommandAction
}

type CommandChoice =
  | { source: "gateway"; command: SlashCommand }
  | { source: "tui"; command: TuiCommand }

export type ResolvedSlashCommandLifecycle = Exclude<SlashCommandLifecycle, "agent_turn_with_args">

function descriptor(choice: CommandChoice): SlashCommand | TuiCommand {
  return choice.command
}

function commandMatchRank(choice: CommandChoice, query: string, locale: string): number {
  const name = descriptor(choice).command.slice(1).toLocaleLowerCase()
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  if (name.includes(query)) return 2
  const [title] = choiceLabels(choice, locale)
  return [title, choice.command.title].some((text) => text.toLocaleLowerCase().includes(query)) ? 3 : 4
}

function choiceLabels(choice: CommandChoice, locale: string): readonly [string, string] {
  return choice.source === "tui"
    ? localCommandLabels(choice.command, locale)
    : [commandLabel(choice.command.command, "title", locale) ?? choice.command.title,
        commandLabel(choice.command.command, "description", locale) ?? choice.command.description]
}

export function resolveSlashCommandLifecycle(
  input: string,
  command: SlashCommand,
): ResolvedSlashCommandLifecycle | null {
  const name = input.split(/\s+/u, 1)[0] || ""
  if (name.toLocaleLowerCase() !== command.command.toLocaleLowerCase()) return null
  const args = input.slice(name.length).trim()
  if (args && !command.acceptsArgs) return null
  if (command.lifecycle === "agent_turn_with_args") {
    return args ? "agent_turn" : "side_channel"
  }
  return command.lifecycle
}

export class CommandMenu {
  readonly root: BoxRenderable
  private readonly picker: PickerMenu<CommandChoice>
  private readonly locale = terminalLocale()
  private commands: CommandChoice[] = []
  private query = ""
  private dismissed = false

  constructor(
    renderer: CliRenderer,
    theme: CommandMenuTheme,
    onSelect?: (completion: string) => void,
  ) {
    const copy = commandPaletteCopy(this.locale)
    this.picker = new PickerMenu(renderer, theme, {
      id: "nanobot-tui-command-menu",
      emptyText: copy.empty,
      pageText: copy.page,
      searchText: (choice) => {
        const command = descriptor(choice)
        return `${command.command} ${choiceLabels(choice, this.locale).join(" ")} ${command.title}`
      },
      render: (choice) => {
        const command = descriptor(choice)
        const argHint = "argHint" in command ? command.argHint : ""
        const hint = argHint ? ` ${argHint}` : ""
        const [title, description] = choiceLabels(choice, this.locale)
        const detail = (description || title).replace(/\s+/gu, " ")
        return `${command.command}${hint}  ${detail}`
      },
      onSelect: (choice) => {
        const completion = this.completeChoice(choice)
        onSelect?.(completion)
      },
    })
    this.root = this.picker.root
  }

  get visible(): boolean {
    return this.picker.visible
  }

  setCommands(commands: SlashCommand[], local: TuiCommand[] = []): void {
    const gatewayNames = new Set(commands.map((command) => command.command.toLocaleLowerCase()))
    this.commands = [
      ...commands.map((command): CommandChoice => ({ source: "gateway", command })),
      ...local
        .filter((command) => !gatewayNames.has(command.command.toLocaleLowerCase()))
        .map((command): CommandChoice => ({ source: "tui", command })),
    ].sort((left, right) => descriptor(left).command.localeCompare(descriptor(right).command))
    this.update(this.query)
  }

  resolve(input: string): CommandChoice | null {
    const name = input.trim().split(/\s+/u, 1)[0]?.toLocaleLowerCase()
    if (!name) return null
    return this.commands.find((choice) => {
      const command = descriptor(choice)
      if (command.command.toLocaleLowerCase() !== name) return false
      if (choice.source === "tui") return input.trim().length === command.command.length
      return resolveSlashCommandLifecycle(input.trim(), choice.command) !== null
    }) || null
  }

  update(input: string, limit = 6): void {
    const changed = input !== this.query
    this.query = input
    if (changed) this.dismissed = false
    const token = /^\/[^\s]*$/u.test(input) ? input.toLocaleLowerCase() : ""
    if (!token) {
      this.hide()
      return
    }
    if (this.dismissed) return
    const query = token.slice(1)
    if (changed || !this.picker.visible) {
      const commands = [...this.commands].sort((left, right) => (
        commandMatchRank(left, query, this.locale) - commandMatchRank(right, query, this.locale)
      ))
      this.picker.show(commands, query, limit)
    } else this.picker.update(query, limit)
  }

  move(direction: -1 | 1): boolean {
    return this.picker.move(direction)
  }

  completion(input: string): string | null {
    if (!this.visible) return null
    const choice = this.picker.current()
    if (!choice) return null
    const command = descriptor(choice)
    if (input.trim() === command.command) return null
    const acceptsArgs = choice.source === "gateway" && choice.command.acceptsArgs
    return `${command.command}${acceptsArgs ? " " : ""}`
  }

  complete(): string | null {
    if (!this.visible) return null
    const choice = this.picker.current()
    if (!choice) return null
    return this.completeChoice(choice)
  }

  private completeChoice(choice: CommandChoice): string {
    const command = descriptor(choice)
    const acceptsArgs = choice.source === "gateway" && choice.command.acceptsArgs
    const completion = `${command.command}${acceptsArgs ? " " : ""}`
    this.hide(completion)
    return completion
  }

  hide(query?: string): void {
    if (query !== undefined) this.query = query
    this.dismissed = true
    this.picker.hide()
  }

  setTheme(theme: CommandMenuTheme): void {
    this.picker.setTheme(theme)
  }
}
