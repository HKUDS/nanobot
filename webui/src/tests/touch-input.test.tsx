import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { compiledGlobalCss } from "./compiled-global-css";

describe("touch form typography", () => {
  it("keeps the touch baseline and desktop text roles on compact shared fields", () => {
    render(<>
      <Input aria-label="Name" />
      <Input aria-label="Address" className="text-[13px]" />
      <Textarea aria-label="Pairing code" className="font-mono text-xs" />
    </>);
    for (const field of screen.getAllByRole("textbox")) {
      expect(field).toHaveClass("touch-text-input");
    }
    expect(screen.getByLabelText("Name")).toHaveClass("text-ui-body");
    expect(screen.getByLabelText("Address")).toHaveClass("text-[13px]");
    expect(screen.getByLabelText("Pairing code")).toHaveClass("text-xs", "font-mono");
  });

  it("emits the baseline after compact utilities, only for opted-in touch fields", async () => {
    const css = await compiledGlobalCss('class="touch-text-input text-xs text-sm text-ui-body text-[13px] text-[19px]"');
    let baseline = -1;
    let index = 0;
    const compact: number[] = [];
    css.walkRules((rule) => {
      index++;
      if ([".text-xs", ".text-sm", ".text-ui-body", ".text-\\[13px\\]"].includes(rule.selector)) compact.push(index);
      if (rule.selector !== ".touch-text-input") return;
      baseline = index;
      expect(rule.parent).toMatchObject({ type: "atrule", name: "media", params: "(pointer: coarse)" });
      expect(rule.nodes).toContainEqual(expect.objectContaining({ prop: "font-size", value: "max(16px, 1rem)" }));
    });
    expect(compact).toHaveLength(4);
    expect(baseline).toBeGreaterThan(Math.max(...compact));
  });

  it("emits coarse-pointer touch target expansions, keyboard-gated glass-field focus rings, and custom-background accessibility overrides", async () => {
    const css = await compiledGlobalCss('class="touch-target-hit icon-action glass-field segmented-control text-muted-foreground/60"');
    const selectors: string[] = [];
    let hasReducedTransparencyCustomBg = false;
    let hasWebkitBackdrop = false;
    let hasPointerGlassFieldRing = false;
    let hasKeyboardGatedGlassFieldRing = false;

    css.walkRules((rule) => {
      selectors.push(rule.selector);
      if (rule.selector === ".glass-field:focus-visible") {
        const hasShadow = rule.nodes.some((node) => node.type === "decl" && node.prop === "box-shadow");
        if (hasShadow) hasPointerGlassFieldRing = true;
      }
      if (rule.selector === ':where(:root:not([data-focus-modality="pointer"])) .glass-field:focus-visible') {
        const hasShadow = rule.nodes.some((node) => node.type === "decl" && node.prop === "box-shadow");
        if (hasShadow) hasKeyboardGatedGlassFieldRing = true;
      }
      if (
        rule.parent?.type === "atrule"
        && rule.parent.name === "media"
        && rule.parent.params.includes("prefers-reduced-transparency: reduce")
        && rule.selector.includes("html[data-custom-background]")
      ) {
        hasReducedTransparencyCustomBg = true;
      }
      if (rule.selector.includes("html[data-custom-background]")) {
        if (rule.nodes.some((node) => node.type === "decl" && node.prop === "-webkit-backdrop-filter")) {
          hasWebkitBackdrop = true;
        }
      }
    });

    expect(selectors.some((s) => s.includes(".touch-target-hit::before"))).toBe(true);
    expect(selectors.some((s) => s.includes(".icon-action:not(.thread-composer-round-action)::before"))).toBe(true);
    expect(selectors.some((s) => s.includes('[role="tab"]::before'))).toBe(true);
    expect(selectors.some((s) => s.includes(".settings-control > button.settings-hover::before"))).toBe(true);
    expect(selectors.some((s) => s.includes(".segmented-control > button::before"))).toBe(true);
    expect(hasPointerGlassFieldRing).toBe(false);
    expect(hasKeyboardGatedGlassFieldRing).toBe(true);
    expect(hasReducedTransparencyCustomBg).toBe(true);
    expect(hasWebkitBackdrop).toBe(true);
  });
});
