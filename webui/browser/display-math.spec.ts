import { expect, test, type Page } from "@playwright/test";

async function expectFittedFormula(page: Page) {
  const frame = page.locator(".math-fit");
  await expect(frame).toHaveCount(1);
  await expect.poll(async () => frame.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const content = element.querySelector<HTMLElement>(".math-fit-content")!.getBoundingClientRect();
    const tag = element.querySelector<HTMLElement>(".katex-html > .tag")!.getBoundingClientRect();
    const scale = Number(element.dataset.mathScale);
    const overflowing = element.dataset.mathOverflow === "true";
    if (!(box.height > 0 && scale >= 0.72 && scale <= 1)) return false;
    if (overflowing) {
      return element.scrollWidth > element.clientWidth
        && Math.abs(content.left - box.left) <= 2
        && content.height <= box.height + 1
        && tag.right <= box.left + element.scrollWidth + 2;
    }
    return content.width <= box.width + 1
      && Math.abs(content.height - box.height) <= 1
      && Math.abs((content.left + content.right) - (box.left + box.right)) <= 2
      && tag.left >= box.left - 1 && tag.right <= box.right + 1;
  })).toBe(true);
}

test("fits tagged streaming math and preserves dollar references across widths and motion settings", async ({ context }) => {
  for (const width of [1280, 390]) {
    for (const reducedMotion of ["no-preference", "reduce"] as const) {
      const page = await context.newPage();
      try {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ reducedMotion });
        await page.goto("/browser/fixture.html?case=display-math");
        await page.evaluate(() => document.fonts.ready);
        await expectFittedFormula(page);
        await page.getByRole("button", { name: "Advance stream" }).click();
        await expectFittedFormula(page);
        await expect.poll(() => page.locator(".math-fit").getAttribute("data-math-scale").then(Number)).toBeLessThan(1);
        await page.getByRole("button", { name: "Advance stream" }).click();
        await expect(page.locator(".katex-html > .tag")).toHaveText("(1000000)");
        await expectFittedFormula(page);
        await page.getByRole("button", { name: "Complete", exact: true }).click();
        await expectFittedFormula(page);
        await page.setViewportSize({ width: width === 390 ? 1280 : 390, height: 844 });
        await expectFittedFormula(page);
        await page.locator(".math-fit-content").evaluate((element) => { element.style.fontSize = "24px"; });
        await expectFittedFormula(page);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  }

  for (const width of [1280, 390]) {
    const page = await context.newPage();
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/browser/fixture.html?case=markdown-dollar-refs");
      const reply = page.getByRole("region", { name: "Reported assistant reply" });
      const formulas = page.getByRole("region", { name: "Inline formulas" });
      const precedence = page.getByRole("region", { name: "Code and math precedence" });
      async function expectPrecedence() {
        await expect(precedence.locator("strong")).toHaveText(["$ref", "$ref"]);
        await expect(precedence.locator("code")).toHaveText(["$defs / definitions", "$defs", "$th", "code"]);
        await expect(precedence.locator("annotation")).toHaveText(["f(`x')"]);
        await expect(precedence.locator(".katex-error")).toHaveCount(0);
      }
      await expectPrecedence();
      await expect(formulas.locator("annotation")).toHaveText(["n", "\\text{`value`}"]);
      await expect(formulas.locator(".katex-error")).toHaveCount(0);
      for (let step = 0; step < 5; step++) {
        await expect(reply.locator("strong").filter({ hasText: "已经有一份完整的 $ref 解析器" })).toHaveCount(1);
        await expect(reply.locator(".katex")).toHaveCount(0);
        if (step < 4) await page.getByRole("button", { name: "Advance stream" }).click();
      }
      await expect(reply.locator("code").filter({ hasText: "_resolve_local_schema_ref" })).toHaveCount(1);
      await expect(reply.locator("code").filter({ hasText: "$defs" }).first()).toHaveText("$defs");
      await expect(reply).toContainText("用一个词总结这个 PR");
      await page.getByRole("button", { name: "Complete" }).click();
      await expect(reply.locator("[data-assistant-selectable=true]")).toHaveCount(1);
      await expect(reply.locator("strong").filter({ hasText: "已经有一份完整的 $ref 解析器" })).toHaveCount(1);
      await expect(reply.locator(".katex")).toHaveCount(0);
      await expectPrecedence();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
});
