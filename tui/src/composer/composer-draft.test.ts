import { describe, expect, test } from "bun:test"

import { ComposerDraft, MAX_DRAFT_IMAGES } from "./composer-draft"

describe("ComposerDraft", () => {
  test("binds, renumbers, and reconciles local files and mixed attachments without filename marker collisions", () => {
    // Same-named local images in final media order without moving text or punctuation
    {
      const draft = new ComposerDraft()
      const file = { name: "chart.png", size: 6, kind: "image" as const, mime: "image/png", url: "" }
      const before = draft.localFile({ ...file, path: "/before/chart.png" })!.text
      const after = draft.localFile({ ...file, path: "/after/chart.png" }, before)!.text
      const text = `改${after}，保留${before}。只改第 2 张。`
      const sent = draft.project(text)
      expect(sent.content).toBe("改[Image #2: chart.png]，保留[Image #1: chart.png]。只改第 2 张。")
      expect(sent.displayContent).toBe(sent.content)
      expect(sent.media.map(item => item.path)).toEqual(["/before/chart.png", "/after/chart.png"])
      const again = draft.localFile({ ...file, path: "/after/chart.png" }, text)!.text
      const repeated = draft.project(text + again)
      expect(again).toBe(after)
      expect(repeated.content).toBe(text + after)
      expect(repeated.labelConflict).toBeFalse()
      expect(repeated.media).toHaveLength(2)
    }

    // Remaining slots after removing a mixed attachment
    {
      const draft = new ComposerDraft()
      const file = { name: "chart.png", size: 6, kind: "image" as const, mime: "image/png", url: "" }
      const first = draft.localFile({ ...file, path: "/old/chart.png" })!.text
      const clip = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" }, first)!.text
      const last = draft.localFile({ ...file, path: "/new/chart.png" }, first + clip)!.text
      const visible = `${last} / ${first} / ${clip}`
      const edit = draft.reconcileImageEdit(visible, visible.replace(first, ""), visible.indexOf(first))
      expect(edit.value).toBe("[Image #2: chart.png] /  / [Image #1] ")
      expect(edit.cursor).toBe(edit.value.indexOf(" / [Image #1]"))
      const sent = draft.project(edit.value + "Edit #2.")
      expect(sent.content).toBe("[Image #2: chart.png] /  /  Edit #2.")
      expect(sent.media.map(item => item.path ?? item.name)).toEqual(["clipboard-image-2.png", "/new/chart.png"])
    }

    // Deleting the first reference and its separator keeps the adjacent file
    {
      const draft = new ComposerDraft()
      const file = { name: "chart.png", size: 6, kind: "image" as const, mime: "image/png", url: "" }
      const a = draft.localFile({ ...file, path: "/old/chart.png" })!.text
      const b = draft.localFile({ ...file, path: "/new/chart.png" }, a)!.text
      // A delayed inspection can complete at the end after the user moves the caret back to the start.
      const added = draft.reconcileImageEdit(a, a + " " + b, 0)
      expect(added.value).toBe(a + " " + b)
      const edit = draft.reconcileImageEdit(added.value, b, 0)
      expect(edit.value).toBe("[Image #1: chart.png]")
      expect(edit.cursor).toBe(0)
      expect(draft.project(edit.value).media.map(item => item.path)).toEqual(["/new/chart.png"])
    }

    // Marker inside a filename is never treated as a second clipboard image
    {
      const draft = new ComposerDraft()
      const clip = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })!.text.trim()
      const name = "design [Image #1].png"
      const path = "/project/" + name
      const file = draft.localFile({ name, path, size: 6, kind: "image", mime: "image/png", url: "" }, clip)!.text
      const text = file + " vs " + clip
      expect(draft.project(text).labelConflict).toBeFalse()
      expect(draft.project(text).content).toBe(file + " vs ")
      const edit = draft.reconcileImageEdit(text, file + " vs ", file.length + 4)
      expect(edit.value).toBe("[Image #1: design [Image #1].png] vs ")
      expect(draft.project(edit.value).media.map(item => item.path)).toEqual([path])
    }
  })

  test("handles ordinary and compacted pastes and prunes removed placeholders", () => {
    // Ordinary paste stays editable text
    {
      const draft = new ComposerDraft()
      const insertion = draft.paste("first\r\nsecond")
      expect(insertion).toEqual({ text: "first\nsecond", compacted: false, description: "" })
      expect(draft.project(`before ${insertion.text} after`).content).toBe("before first\nsecond after")
    }

    // Large paste compaction, expansion, and pruning
    {
      const draft = new ComposerDraft()
      const content = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n")
      const first = draft.paste(content)
      const second = draft.paste(content)

      expect(first.text).toBe("[Pasted 12 lines] ")
      expect(second.text).toBe("[Pasted 12 lines #2] ")
      expect(draft.project(`review ${first.text.trim()}`).content).toBe(`review ${content}`)

      draft.prune(second.text)
      expect(draft.project(first.text.trim()).content).toBe(first.text.trim())
      expect(draft.project(second.text.trim()).content).toBe(content)
    }
  })

  test("manages clipboard image placeholders, atomic deletion, cursor snapping, and max capacity", () => {
    // Out-of-band image bytes and pruning
    {
      const draft = new ComposerDraft()
      const first = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      const second = draft.image({ mimeType: "image/jpeg", dataUrl: "data:image/jpeg;base64,BBBB" })

      expect(first?.text).toBe("[Image #1] ")
      expect(second?.text).toBe("[Image #2] ")
      const visible = `compare ${second?.text}${first?.text}`
      const sent = draft.project(visible)
      expect(sent.content).toBe("compare   ")
      expect(sent.displayContent).toBe(visible)
      expect(sent.media).toEqual([
        { data_url: "data:image/jpeg;base64,BBBB", name: "clipboard-image-2.jpg" },
        { data_url: "data:image/png;base64,AAAA", name: "clipboard-image-1.png" },
      ])

      draft.prune(first?.text || "")
      expect(draft.imageCount).toBe(1)
      expect(draft.project(second?.text || "").media).toEqual([])
    }

    // Atomic removal of partially edited placeholder
    {
      const draft = new ComposerDraft()
      const image = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      const previous = `before ${image?.text}after`
      const value = previous.replace("[Image #1]", "Image #1]")

      expect(draft.reconcileImageEdit(previous, value, 7)).toEqual({
        value: "before  after",
        cursor: 7,
        removedImages: ["Image #1"],
      })
      expect(draft.imageCount).toBe(0)
      expect(draft.project(value).media).toEqual([])
    }

    // Removal of edited duplicate occurrence without leaving a fragment
    {
      const draft = new ComposerDraft()
      const image = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      const label = image?.text.trim() || ""
      const previous = `${label} ${label}`

      expect(draft.reconcileImageEdit(previous, previous.slice(1), 0)).toEqual({
        value: ` ${label}`,
        cursor: 0,
        removedImages: [],
      })
      expect(draft.imageCount).toBe(1)
    }

    // Cursor snapping and directional movement across complete image placeholders
    {
      const draft = new ComposerDraft()
      const image = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      const visible = `a ${image?.text}b`

      expect(draft.snapImageCursor(visible, 3, 2)).toBe(12)
      expect(draft.snapImageCursor(visible, 11, 12)).toBe(2)
      expect(draft.snapImageCursor(visible, 2, 0)).toBe(2)
      expect(draft.snapImageCursor(visible, 12, 13)).toBe(12)
      expect(draft.moveImageCursor(visible, 2, 1)).toBe(12)
      expect(draft.moveImageCursor(visible, 12, -1)).toBe(2)
    }

    // Gateway maximum image count limit
    {
      const draft = new ComposerDraft()
      for (let index = 0; index < MAX_DRAFT_IMAGES; index += 1) {
        expect(draft.image({
          mimeType: "image/png",
          dataUrl: `data:image/png;base64,${index}`,
        })).not.toBeNull()
      }

      expect(draft.image({
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,overflow",
      })).toBeNull()
      expect(draft.imageCount).toBe(MAX_DRAFT_IMAGES)
    }
  })

  test("allocates image labels around literal and compacted text and detects post-insertion conflicts", () => {
    // Allocates around literal composer text
    {
      const draft = new ComposerDraft()
      const content = "Explain [Image #1]"
      const insertion = draft.image(
        { mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" },
        content,
      )

      expect(insertion?.text).toBe("[Image #2] ")
      expect(draft.project(`${content} ${insertion?.text}`.trim()).content).toBe(`${content} `)
      const previous = `${content} ${insertion!.text}`
      const local = draft.localFile({ path: "/chart.png", name: "chart.png", size: 6, kind: "image", mime: "image/png", url: "" }, previous)!
      const edit = draft.reconcileImageEdit(previous, previous + local.text, previous.length + local.text.length)
      expect(draft.project(edit.value).labelConflict).toBeFalse()
      expect(draft.project(edit.value).content).toBe("Explain [Image #1]  [Image #2: chart.png]")
    }

    // Detects duplicated label added after insertion
    {
      const draft = new ComposerDraft()
      const image = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      const visible = `${image?.text}Explain [Image #1]`

      expect(draft.project(visible).labelConflict).toBeTrue()
      expect(draft.project(visible).content).toBe(visible)
    }

    // Detects label inside compacted paste added afterward
    {
      const draft = new ComposerDraft()
      const image = draft.image({ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" })
      const content = ["Explain [Image #1]", ...Array.from({ length: 11 }, () => "detail")].join("\n")
      const paste = draft.paste(content)
      const visible = `${image?.text}${paste.text}`

      expect(draft.project(visible).labelConflict).toBeTrue()
      expect(draft.project(visible).content).toContain("Explain [Image #1]")
    }

    // Allocates around hidden compacted paste text
    {
      const draft = new ComposerDraft()
      const content = ["Explain [Image #1]", ...Array.from({ length: 11 }, () => "detail")].join("\n")
      const paste = draft.paste(content)
      const image = draft.image(
        { mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" },
        paste.text,
      )

      expect(image?.text).toBe("[Image #2] ")
      expect(draft.project(`${paste.text}${image?.text}`).content).toContain("Explain [Image #1]")
    }
  })
})
