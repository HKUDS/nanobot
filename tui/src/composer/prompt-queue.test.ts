import { describe, expect, test } from "bun:test"

import { PromptQueue } from "./prompt-queue"

const prompt = (content: string) => ({ content, options: {} })

describe("PromptQueue", () => {
  test("supports LIFO editing, FIFO follow-ups, and restoring unsent drafts", () => {
    const editable = new PromptQueue()
    editable.enqueue(prompt("next one"))
    editable.enqueue(prompt("steer now"))
    expect(editable.takeLast()?.content).toBe("steer now")
    expect(editable.snapshot().map(({ content }) => content)).toEqual(["next one"])
    expect(editable.takeFollowUp()?.content).toBe("next one")

    const fifo = new PromptQueue()
    fifo.enqueue(prompt("first"))
    fifo.enqueue(prompt("second"))
    expect(fifo.takeFollowUp()?.content).toBe("first")
    expect(fifo.restore().map(({ content }) => content)).toEqual(["second"])
    expect(fifo.length).toBe(0)
  })
})
