import { describe, expect, test } from "bun:test"

import { renderLatexAsUnicode } from "./latex"

describe("terminal LaTeX rendering", () => {
  test("renders inline, display, aligned, symbol, script, root, fraction, and accent formulas", () => {
    expect(renderLatexAsUnicode([
      "实际公式是：",
      "",
      "\\[",
      "\\text{缓存率}=\\frac{\\text{cached input tokens}}{\\text{total input tokens}}",
      "\\]",
      "",
      "缓存命中：\\(66{,}000 \\times 94\\% \\approx 62{,}040\\) tokens",
    ].join("\n"))).toBe([
      "实际公式是：",
      "",
      "缓存率 = cached input tokens / total input tokens",
      "",
      "缓存命中：66,000 × 94% ≈ 62,040 tokens",
    ].join("\n"))

    expect(renderLatexAsUnicode(
      "$\\hat{f}(\\xi)=\\sum_{n=0}^{\\infty} \\frac{x^n}{n!}$ and \\(x_1=\\sqrt[3]{\\alpha+\\beta}\\)",
    )).toBe("f̂(ξ) = ∑ₙ₌₀^(∞) xⁿ / n! and x₁ = ³√(α+β)")

    expect(renderLatexAsUnicode("\\(\\frac{a-b}{c} + \\frac{a}{b \\times c}\\)"))
      .toBe("(a-b) / c + a / (b × c)")

    expect(renderLatexAsUnicode("$$\\begin{aligned}a&=b+c\\\\d&\\le e\\end{aligned}$$"))
      .toBe("a = b+c\nd ≤ e")
  })

  test("protects currency, inline/fenced code, block quotes, lists, links, autolinks, and HTML", () => {
    expect(renderLatexAsUnicode([
      "Costs are $24 today or $10-20 later; variables $x$ and $2^n$ are math.",
      "Shipping costs $5+$10 and paths use $HOME/$USER.",
      "Mixed currency and variables like $5+$x$ remain literal.",
      "Commands and groups stay literal: $5+$\\alpha$, $5+${x}$, and $5+$(x)$.",
      "Matrix $A$ maps $V$ to $W$.",
    ].join("\n"))).toBe([
      "Costs are $24 today or $10-20 later; variables x and 2ⁿ are math.",
      "Shipping costs $5+$10 and paths use $HOME/$USER.",
      "Mixed currency and variables like $5+$x$ remain literal.",
      "Commands and groups stay literal: $5+$\\alpha$, $5+${x}$, and $5+$(x)$.",
      "Matrix A maps V to W.",
    ].join("\n"))

    expect(renderLatexAsUnicode([
      "Inline `\\(x^2\\)` stays literal, but \\(y^2\\) renders.",
      "",
      "```tex",
      "\\[\\frac{a}{b}\\]",
      "```",
    ].join("\n"))).toBe([
      "Inline `\\(x^2\\)` stays literal, but y² renders.",
      "",
      "```tex",
      "\\[\\frac{a}{b}\\]",
      "```",
    ].join("\n"))
    expect(renderLatexAsUnicode("`$x$``")).toBe("`x``")

    const fencedNested = [
      "> ~~~tex",
      "> $x^2$",
      "> ~~~",
      "",
      "- ```tex",
      "  \\(y_1\\)",
      "  ```",
      "",
      "1. item",
      "",
      "    ~~~tex",
      "    $z^2$",
      "    ~~~",
    ].join("\n")
    expect(renderLatexAsUnicode(fencedNested)).toBe(fencedNested)

    expect(renderLatexAsUnicode([
      "[formula $x$](https://example.test/$x$/\\(raw\\))",
      "<https://example.test/$y$>",
      "bare https://example.test/$z$ remains intact",
      "<span title=\"$raw$\">HTML</span>",
      "if a < $x$ > b",
    ].join("\n"))).toBe([
      "[formula x](https://example.test/$x$/\\(raw\\))",
      "<https://example.test/$y$>",
      "bare https://example.test/$z$ remains intact",
      "<span title=\"$raw$\">HTML</span>",
      "if a < x > b",
    ].join("\n"))
  })

  test("preserves unmatched, adversarial, unsupported, malformed, and deeply nested inputs safely", () => {
    expect(renderLatexAsUnicode("Working on \\(x^2")).toBe("Working on \\(x^2")
    expect(renderLatexAsUnicode("Working $$x$")).toBe("Working $$x$")
    expect(renderLatexAsUnicode("An escaped \\$5 stays literal.")).toBe("An escaped \\$5 stays literal.")

    const openers = "\\(".repeat(20_000)
    const backslashes = "\\".repeat(20_000)
    const backticks = `text ${"`".repeat(20_000)} then $x$`
    const descendingBackticks = "text " + Array.from(
      { length: 500 },
      (_, index) => "`".repeat(500 - index),
    ).join("x") + " $x$"
    const linkDestinations = `${"](".repeat(20_000)} then $x$`

    expect(renderLatexAsUnicode(openers)).toBe(openers)
    expect(renderLatexAsUnicode(backslashes)).toBe(backslashes)
    expect(renderLatexAsUnicode(backticks)).toBe(backticks.replace("$x$", "x"))
    expect(renderLatexAsUnicode(descendingBackticks))
      .toBe(descendingBackticks.replace("$x$", "x"))
    expect(renderLatexAsUnicode(linkDestinations)).toBe(linkDestinations.replace("$x$", "x"))

    const deep = `{`.repeat(100) + "x" + `}`.repeat(100)
    expect(renderLatexAsUnicode([
      "$\\color{red}{x}$",
      "$\\frac{a}$",
      `\\(${deep}\\)`,
      "\\(\\displaystyle x^2\\)",
    ].join(" "))).toBe([
      "$\\color{red}{x}$",
      "$\\frac{a}$",
      `\\(${deep}\\)`,
      "x²",
    ].join(" "))
  })

  test("handles indented code fences after newlines, inline $PATH, URLs/autolinks with $, and large mixed payloads", () => {
    const indentedFences = [
      "Before $a^2$ and $PATH.",
      "   ```tex",
      "   $x^2$",
      "       ```",
      "   $still_fenced$",
      "   ```",
      "Middle \\(b_1\\).",
      "  ~~~sh",
      "  echo $HOME/$USER $c^2$",
      "  ~~~",
      "After $d^3$.",
    ].join("\n")
    expect(renderLatexAsUnicode(indentedFences)).toBe([
      "Before a² and $PATH.",
      "   ```tex",
      "   $x^2$",
      "       ```",
      "   $still_fenced$",
      "   ```",
      "Middle b₁.",
      "  ~~~sh",
      "  echo $HOME/$USER $c^2$",
      "  ~~~",
      "After d³.",
    ].join("\n"))

    const shellOnly = "Check $PATH and $HOME/$USER before running deploy scripts.\nNo math here."
    expect(renderLatexAsUnicode(shellOnly)).toBe(shellOnly)

    expect(renderLatexAsUnicode([
      "[$x^2$](https://example.test/$y$/\\(raw\\))",
      "](https://example.test/$a$)",
      "]()](https://example.test/$b$)",
      "foo\\](bar $c^2$) vs foo\\\\](bar $d^2$)",
      "bare http://example.test/$e$ https://example.test/$f$ mailto:dev@example.test?sub=$g$ then $h^2$",
      "<https://example.test/$i$> <dev@example.test> <div title=\"$j$\">if a < $k^2$ > b</div>",
      "\\\\(x\\\\) and \\\\\\(x^2\\) and \\\\$m^2$",
    ].join("\n"))).toBe([
      "[x²](https://example.test/$y$/\\(raw\\))",
      "](https://example.test/$a$)",
      "]()](https://example.test/$b$)",
      "foo\\](bar c²) vs foo\\\\](bar $d^2$)",
      "bare http://example.test/$e$ https://example.test/$f$ mailto:dev@example.test?sub=$g$ then h²",
      "<https://example.test/$i$> <dev@example.test> <div title=\"$j$\">if a < k² > b</div>",
      "\\\\(x\\\\) and \\\\x² and \\\\m²",
    ].join("\n"))

    const sections: string[] = ["First check $PATH and environment variables before starting.\n\n"]
    const expectedSections: string[] = ["First check $PATH and environment variables before starting.\n\n"]
    for (let index = 0; index < 30; index += 1) {
      const prose = `Section ${index + 1}: Inspect worker configuration and review `
        + `[docs ${index + 1}](https://docs.example.test/w/${index + 1}?home=$HOME) or `
        + `https://status.example.test/w/${index + 1}?node=$NODE_ID before deployment. `
        + "Plain text spans without LaTeX delimiters should stream quickly.\n\n"
      const fence = [
        "   ```sh",
        `   export PATH="$HOME/.local/bin:$PATH"`,
        `   echo "worker=${index + 1} cost=$25 raw=$x^2$"`,
        "   ```",
        "",
      ].join("\n")
      sections.push(`${prose}${fence}\nFormula: $\\alpha_${index % 10} + x^2$ and \\(\\beta \\le 1\\).\n\n`)
      const subDigit = ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉"][index % 10] ?? ""
      expectedSections.push(`${prose}${fence}\nFormula: α${subDigit} + x² and β ≤ 1.\n\n`)
    }
    const largePayload = sections.join("")
    expect(largePayload.length).toBeGreaterThan(10_000)
    expect(renderLatexAsUnicode(largePayload)).toBe(expectedSections.join(""))
  })
})
