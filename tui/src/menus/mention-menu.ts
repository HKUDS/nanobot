import { type BoxRenderable, type CliRenderer } from "@opentui/core"

import { PickerMenu, type PickerMenuTheme } from "./picker-menu"
import type { AgentProfile, MentionCandidate, MessageOptions } from "../client"

export interface MentionQuery {
  query: string
  start: number
  end: number
}

export function mentionQuery(value: string, cursor: number): MentionQuery | null {
  const cursorAt = Math.min(Math.max(cursor, 0), value.length)
  const prefix = value.slice(0, cursorAt)
  const bracketMatch = /^\s*@(\[[^\s@\]]*)$/u.exec(prefix)
  const match = bracketMatch ?? /(?:^|[\s([{])@([\p{L}\p{N}_-]*)$/u.exec(prefix)
  if (!match) return null
  const valueQuery = match[1] ?? ""
  const start = cursorAt - valueQuery.length - 1
  const remainder = bracketMatch
    ? /^[^\s@\]]*\]?/u.exec(value.slice(cursorAt))?.[0] || ""
    : ""
  return { query: valueQuery.toLocaleLowerCase(), start, end: cursorAt + remainder.length }
}

// Agents are routed by the gateway from the leading text, never via session_mentions.
export function agentMentions(
  agents: Pick<AgentProfile, "name" | "description" | "archived">[],
  candidates: MentionCandidate[],
  bracketed: boolean,
): MentionCandidate[] {
  const reserved = new Set(candidates.map((item) => item.name.toLocaleLowerCase()))
  return agents.filter((agent) => !agent.archived).map(({ name, description }) => ({
    kind: "agent",
    name: bracketed || reserved.has(name.toLocaleLowerCase()) || !/^[\p{L}\p{N}_-]+$/u.test(name)
      ? `[${name}]` : name,
    displayName: name,
    description,
  }))
}

export function insertMention(
  value: string,
  candidate: MentionCandidate,
  query: MentionQuery,
): { value: string; cursor: number } {
  const suffix = value.slice(query.end)
  const tail = /^\s/u.test(suffix) ? "" : " "
  const inserted = `@${candidate.name}${tail}`
  return {
    value: `${value.slice(0, query.start)}${inserted}${suffix}`,
    cursor: query.start + inserted.length,
  }
}

export function mentionOptions(value: string, candidates: MentionCandidate[]): MessageOptions {
  const names = new Set(
    [...value.matchAll(/(?:^|[\s([{])@([\p{L}\p{N}_-]+)/gu)]
      .flatMap((match) => match[1] ? [match[1].toLocaleLowerCase()] : []),
  )
  const selected = candidates.filter((candidate) => names.has(candidate.name.toLocaleLowerCase()))
  return {
    cliApps: selected
      .filter((item) => item.kind === "cli")
      .map((item) => ({ name: item.targetName || item.name })),
    mcpPresets: selected
      .filter((item) => item.kind === "mcp")
      .map((item) => ({ name: item.targetName || item.name })),
    sessionMentions: selected.flatMap((item) => item.session ? [item.session] : []),
  }
}

export class MentionMenu {
  readonly root: BoxRenderable
  private readonly picker: PickerMenu<MentionCandidate>

  constructor(renderer: CliRenderer, theme: PickerMenuTheme) {
    this.picker = new PickerMenu(renderer, theme, {
      id: "nanobot-tui-mention-menu",
      key: (item) => `${item.kind}:${item.name}`,
      searchText: (item) => `${item.name} ${item.displayName} ${item.description}`,
      render: (item) => {
        if (item.kind === "agent") {
          const description = item.description.replace(/\s+/gu, " ").trim()
          return description ? `@${item.name}  agent  ${description}` : `@${item.name}  agent`
        }
        return `${item.displayName}  @${item.name}  ${item.kind}`
      },
      emptyText: "No matching mentions",
    })
    this.root = this.picker.root
  }

  get visible(): boolean { return this.picker.visible }
  show(items: MentionCandidate[], query: string, limit: number): void {
    this.picker.show(items, query, limit)
  }
  update(query: string, limit: number): void { this.picker.update(query, limit) }
  move(direction: -1 | 1): boolean { return this.picker.move(direction) }
  choose(): MentionCandidate | null { return this.picker.current() }
  hide(): void { this.picker.hide() }
  setTheme(theme: PickerMenuTheme): void { this.picker.setTheme(theme) }
}
