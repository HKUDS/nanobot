import { expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { macOSFonts } from "./macos-fonts"

test("macOS font lookup resolves faces and reports unavailable URLs or failed lookups as diagram errors", () => {
  const regular = { path: "/System/Library/Fonts/STHeiti Light.ttc", postscriptName: "STHeitiSC-Light" }
  const bold = { path: "/System/Library/Fonts/STHeiti Medium.ttc", postscriptName: "STHeitiSC-Medium" }
  const lookup = spyOn(childProcess, "execFileSync").mockReturnValue(JSON.stringify([regular, bold]))
  try {
    expect(macOSFonts()).toEqual({ regular, bold, mono: regular })
  } finally { lookup.mockRestore() }

  const missingPath = spyOn(childProcess, "execFileSync").mockReturnValue(JSON.stringify([
    { postscriptName: "STHeitiSC-Light" }, { postscriptName: "STHeitiSC-Medium" },
  ]))
  try {
    expect(macOSFonts).toThrow("check Heiti SC in macOS Font Book")
  } finally { missingPath.mockRestore() }

  const failed = spyOn(childProcess, "execFileSync").mockImplementation(() => { throw new Error("lookup timed out") })
  try {
    expect(macOSFonts).toThrow("check Heiti SC in macOS Font Book")
  } finally { failed.mockRestore() }
})
