import { afterEach, describe, expect, test } from "bun:test"
import { TextRenderable } from "@opentui/core"
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"

import { BranchMenu, branchPoints, type BranchPoint } from "./branch-menu"
import { CommandMenu, resolveSlashCommandLifecycle } from "./command-menu"
import { PickerMenu } from "./picker-menu"
import { insertSkill, SkillMenu, skillQuery } from "./skill-menu"
import type { SkillCandidate, SlashCommand } from "../client"
import { LOCAL_COMMANDS } from "../app/commands"

const commands: SlashCommand[] = [
  {
    command: "/help",
    title: "Help",
    description: "Show available commands",
    argHint: "",
    lifecycle: "side_channel",
    acceptsArgs: false,
  },
  {
    command: "/inspect",
    title: "History",
    description: "Inspect a session",
    argHint: "[n]",
    lifecycle: "side_channel",
    acceptsArgs: true,
  },
  {
    command: "/model",
    title: "Switch model preset",
    description: "Show or switch the active model preset.",
    argHint: "[preset]",
    lifecycle: "side_channel",
    acceptsArgs: true,
  },
]

describe("CommandMenu", () => {
  async function withMenu(
    width: number,
    height: number,
    run: (setup: TestRendererSetup, menu: CommandMenu) => Promise<void> | void,
  ): Promise<void> {
    const setup = await createTestRenderer({ width, height, screenMode: "alternate-screen" })
    try {
      const menu = new CommandMenu(setup.renderer, {
        text: "#FFFFFF",
        muted: "#999999",
        border: "#555555",
      })
      setup.renderer.root.add(menu.root)
      await run(setup, menu)
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    }
  }

  test("discovers, prioritizes, localizes, navigates, and completes gateway and local commands", async () => {
    await withMenu(80, 18, async (setup, menu) => {
      menu.setCommands(commands)
      menu.update("/h")
      await setup.renderOnce()

      const frame = setup.captureCharFrame()
      expect(frame).toContain("› /help")
      expect(frame).toContain("/inspect [n]")
      expect(menu.completion("/h")).toBe("/help")

      expect(menu.move(1)).toBe(true)
      expect(menu.complete()).toBe("/inspect ")
      expect(menu.visible).toBe(false)
    })

    const lang = process.env.LC_ALL
    process.env.LC_ALL = "fr_FR.UTF-8"
    try {
      await withMenu(90, 18, async (setup, menu) => {
        menu.setCommands(commands, LOCAL_COMMANDS)
        menu.update("/aide")
        await setup.renderOnce()
        expect(setup.captureCharFrame()).toContain("Affichez les commandes slash disponibles.")
        expect(menu.complete()).toBe("/help")
        menu.update("/disponibles")
        expect(menu.complete()).toBe("/help")
        menu.update("/fichiers")
        expect(menu.complete()).toBe("/diff")
        menu.update("/", 2)
        await setup.renderOnce()
        expect(setup.captureCharFrame()).toContain("1–2 sur 15 ↓")
        menu.update("/modifier")
        await setup.renderOnce()
        expect(setup.captureCharFrame()).toContain("/edit")
        expect(menu.complete()).toBe("/edit")
        menu.update("/introuvable")
        await setup.renderOnce()
        expect(setup.captureCharFrame()).toContain("Aucun résultat")
        menu.update("/quitter")
        await setup.renderOnce()
        expect(setup.captureCharFrame()).toContain("Fermer l’interface du terminal")
        expect(menu.complete()).toBe("/exit")
      })
    } finally {
      if (lang === undefined) delete process.env.LC_ALL
      else process.env.LC_ALL = lang
    }

    await withMenu(80, 18, async (setup, menu) => {
      menu.setCommands(commands, LOCAL_COMMANDS)
      menu.update("/se")
      await setup.renderOnce()

      const frame = setup.captureCharFrame()
      expect(frame).toContain("› /sessions")
      expect(frame.indexOf("/sessions")).toBeLessThan(frame.indexOf("/model"))
      expect(menu.completion("/se")).toBe("/sessions")

      expect(menu.move(1)).toBe(true)
      menu.update("/se", 1)
      expect(menu.complete()).toBe("/model ")

      menu.update("/preset")
      expect(menu.complete()).toBe("/model ")

      menu.update("/")
      expect(menu.completion("/")).toBe("/access")
    })
  })

  test("selects clicked command, skill, and branch rows via onSelect", async () => {
    {
      const setup = await createTestRenderer({ width: 80, height: 18, screenMode: "alternate-screen" })
      try {
        const picked: string[] = []
        const menu = new CommandMenu(setup.renderer, pickerTheme, (completion) => {
          picked.push(completion)
        })
        setup.renderer.root.add(menu.root)
        menu.setCommands(commands, LOCAL_COMMANDS)
        menu.update("/h")
        await setup.renderOnce()

        const rows = menu.root.getChildren() as TextRenderable[]
        const inspect = rows.find((row) => row.plainText.includes("/inspect"))
        if (!inspect) throw new Error("/inspect row was not rendered")
        await setup.mockMouse.click(inspect.x + 2, inspect.y)
        expect(picked).toEqual(["/inspect "])
        expect(menu.visible).toBe(false)
      } finally {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      }
    }

    {
      const setup = await createTestRenderer({ width: 72, height: 16, screenMode: "alternate-screen" })
      try {
        const picked: SkillCandidate[] = []
        const menu = new SkillMenu(setup.renderer, pickerTheme, (candidate) => {
          picked.push(candidate)
        })
        setup.renderer.root.add(menu.root)
        menu.show(skills, "", 6)
        await setup.renderOnce()

        const rows = menu.root.getChildren() as TextRenderable[]
        const verify = rows.find((row) => row.plainText.includes("$verify"))
        if (!verify) throw new Error("$verify row was not rendered")
        await setup.mockMouse.click(verify.x + 2, verify.y)
        expect(picked).toEqual([skills[1]!])
      } finally {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      }
    }

    {
      const setup = await createTestRenderer({ width: 72, height: 16, screenMode: "alternate-screen" })
      try {
        const picked: BranchPoint[] = []
        const points = branchPoints([
          { role: "user", content: "q1" },
          { role: "assistant", content: "first reply", forkIndex: 1 },
          { role: "user", content: "q2" },
          { role: "assistant", content: "second reply", forkIndex: 2 },
        ])
        const menu = new BranchMenu(setup.renderer, pickerTheme, (point) => {
          picked.push(point)
        })
        setup.renderer.root.add(menu.root)
        menu.open(points, 6)
        await setup.renderOnce()

        const rows = menu.root.getChildren() as TextRenderable[]
        const second = rows.find((row) => row.plainText.includes("second reply"))
        if (!second) throw new Error("branch row was not rendered")
        await setup.mockMouse.click(second.x + 2, second.y)
        expect(picked).toEqual([points[1]!])
      } finally {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      }
    }
  })

  test("hides outside leading command tokens, keeps gateway commands authoritative, and resolves lifecycles", async () => {
    await withMenu(60, 12, (_setup, menu) => {
      menu.setCommands(commands)
      menu.update("explain /help")
      expect(menu.visible).toBe(false)
      menu.update("/inspect 5")
      expect(menu.visible).toBe(false)
    })

    await withMenu(60, 12, (_setup, menu) => {
      menu.setCommands([], LOCAL_COMMANDS)
      expect(menu.resolve("/help")).toMatchObject({
        source: "tui",
        command: { action: "help" },
      })
      expect(menu.resolve("/edit")).toMatchObject({
        source: "tui",
        command: { action: "edit" },
      })
    })

    await withMenu(60, 12, (_setup, menu) => {
      menu.setCommands(commands, LOCAL_COMMANDS)
      expect(menu.resolve("/help")?.source).toBe("gateway")
      expect(menu.resolve("/edit")).toMatchObject({
        source: "tui",
        command: { action: "edit" },
      })
    })

    await withMenu(60, 12, (_setup, menu) => {
      menu.setCommands(commands, [{
        command: "/help",
        title: "Local help",
        description: "Must not replace nanobot help",
        action: "sessions",
      }, {
        command: "/sessions",
        title: "Sessions",
        description: "Switch conversations",
        action: "sessions",
      }])

      expect(menu.resolve("/help")?.source).toBe("gateway")
      expect(menu.resolve("/sessions")).toMatchObject({
        source: "tui",
        command: { action: "sessions" },
      })
    })

    const goal: SlashCommand = {
      command: "/goal",
      title: "Goal",
      description: "Start a long-running goal",
      argHint: "<goal>",
      lifecycle: "agent_turn_with_args",
      acceptsArgs: true,
    }
    expect(resolveSlashCommandLifecycle("/goal", goal)).toBe("side_channel")
    expect(resolveSlashCommandLifecycle("/goal ship it", goal)).toBe("agent_turn")
    expect(resolveSlashCommandLifecycle("/help extra", commands[0]!)).toBeNull()
  })
})

test("branch points preserve absolute user indices from paginated history", () => {
  expect(branchPoints([
    { role: "user", content: "question" },
    { role: "assistant", content: "  first\nreply  ", forkIndex: 11 },
    { role: "activity", content: "read_file" },
    { role: "assistant", content: "second", forkIndex: 12 },
  ])).toEqual([
    { beforeUserIndex: 11, preview: "first reply" },
    { beforeUserIndex: 12, preview: "second" },
  ])
})

interface Choice {
  id: string
  label: string
}

const pickerTheme = {
  text: "#FFFFFF",
  muted: "#999999",
  border: "#555555",
}

function choices(...ids: string[]): Choice[] {
  return ids.map((id) => ({ id, label: `Choice ${id}` }))
}

describe("PickerMenu", () => {
  test("navigates overflow windows and preserves filtered or replaced selections", async () => {
    {
      const setup = await createTestRenderer({ width: 60, height: 14, screenMode: "alternate-screen" })
      try {
        let picked = ""
        const menu = new PickerMenu<Choice>(setup.renderer, pickerTheme, {
          id: "test-picker",
          key: (choice) => choice.id,
          searchText: (choice) => choice.label,
          render: (choice) => choice.label,
          onSelect: (choice) => { picked = choice.id },
        })
        setup.renderer.root.add(menu.root)
        menu.show(choices("0", "1", "2", "3", "4"), "", 3)
        await setup.renderOnce()

        expect(menu.root.getChildren().filter((child) => child.id !== "test-picker-overflow")).toHaveLength(3)
        expect(setup.captureCharFrame()).toContain("1–3 of 5 ↓")
        expect(setup.captureCharFrame()).not.toContain("Choice 3")

        menu.move(1)
        menu.move(1)
        menu.move(1)
        await setup.flush()
        expect(menu.current()?.id).toBe("3")
        expect(setup.captureCharFrame()).toContain("2–4 of 5 ↑↓")
        expect(setup.captureCharFrame()).toContain("› Choice 3")
        expect(setup.captureCharFrame()).not.toContain("Choice 0")

        menu.move(1)
        menu.move(1)
        expect(menu.current()?.id).toBe("0")
        menu.move(-1)
        await setup.flush()
        expect(menu.current()?.id).toBe("4")
        expect(setup.captureCharFrame()).toContain("3–5 of 5 ↑")

        const firstVisible = menu.root.getChildren()[0] as TextRenderable | undefined
        if (!firstVisible) throw new Error("picker row was not rendered")
        await setup.mockMouse.click(firstVisible.x + 2, firstVisible.y)
        expect(picked).toBe("2")
        expect(menu.current()?.id).toBe("2")
      } finally {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      }
    }

    {
      const setup = await createTestRenderer({ width: 60, height: 14, screenMode: "alternate-screen" })
      try {
        const menu = new PickerMenu<Choice>(setup.renderer, pickerTheme, {
          id: "test-picker",
          key: (choice) => choice.id,
          searchText: (choice) => choice.id,
          render: (choice) => choice.label,
        })
        setup.renderer.root.add(menu.root)
        menu.show(choices("a", "b", "c", "d", "e"), "", 2)
        menu.move(1)
        menu.move(1)
        menu.move(1)
        expect(menu.current()?.id).toBe("d")

        menu.replace(choices("e", "d", "a"))
        await setup.renderOnce()
        expect(menu.current()?.id).toBe("d")
        expect(setup.captureCharFrame()).toContain("› Choice d")
        expect(setup.captureCharFrame()).toContain("2–3 of 3 ↑")

        menu.update("e", 2)
        await setup.flush()
        expect(menu.current()?.id).toBe("e")
        expect(setup.captureCharFrame()).toContain("› Choice e")
        expect(menu.root.getChildren()).toHaveLength(1)
      } finally {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      }
    }
  })
})

const skills: SkillCandidate[] = [
  { name: "simplify", description: "Simplify code" },
  { name: "verify", description: "Verify public behavior" },
]

describe("skill completion", () => {
  let setup: TestRendererSetup | undefined

  afterEach(() => {
    if (setup && !setup.renderer.isDestroyed) setup.renderer.destroy()
    setup = undefined
  })

  test("parses skill token boundaries, inserts completions, and filters/navigates the skill menu", async () => {
    const value = "use $ver before release"
    const query = skillQuery(value, 8)
    expect(query).toEqual({ query: "ver", start: 4, end: 8 })
    expect(insertSkill(value, skills[1]!, query!)).toEqual({
      value: "use $verify before release",
      cursor: 11,
    })

    expect(skillQuery("$", 1)).toEqual({ query: "", start: 0, end: 1 })
    expect(skillQuery("run ($SIM", 9)).toEqual({ query: "sim", start: 5, end: 9 })
    expect(skillQuery("price$ver", 9)).toBeNull()
    expect(skillQuery("文$ver", 5)).toBeNull()
    expect(skillQuery("$verify done", 12)).toBeNull()

    const midToken = skillQuery("use $verify before release", 8)
    expect(midToken).toEqual({ query: "ver", start: 4, end: 11 })
    expect(insertSkill("use $verify before release", skills[1]!, midToken!).value)
      .toBe("use $verify before release")

    setup = await createTestRenderer({ width: 72, height: 16, screenMode: "alternate-screen" })
    const menu = new SkillMenu(setup.renderer, pickerTheme)
    setup.renderer.root.add(menu.root)
    menu.show(skills, "", 6)
    await setup.renderOnce()

    expect(setup.captureCharFrame()).toContain("› $simplify")
    expect(setup.captureCharFrame()).toContain("$verify")
    expect(menu.move(1)).toBe(true)
    expect(menu.choose()).toEqual(skills[1]!)

    menu.update("simp", 6)
    expect(menu.choose()).toEqual(skills[0]!)

    menu.show([
      { name: "alpha", description: "Verify workflow" },
      skills[1]!,
    ], "verify", 6)
    expect(menu.choose()).toEqual(skills[1]!)

    menu.show([skills[0]!], "verify", 6)
    expect(menu.choose()).toBeNull()
  })
})
