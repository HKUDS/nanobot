import type { Document, Rule } from "postcss";
import { describe, expect, it } from "vitest";

import { compiledGlobalCss } from "./compiled-global-css";

describe("touch and hover isolation", () => {
  it("keeps touch targets roomy for coarse pointers", async () => {
    const css = await compiledGlobalCss('class="touch-target h-6 w-6"');
    const targets: Rule[] = [];
    css.walkRules(".touch-target", rule => { targets.push(rule); });
    expect(targets).toHaveLength(1);
    expect(targets[0].parent).toMatchObject({ type: "atrule", name: "media", params: "(pointer: coarse)" });
    for (const prop of ["min-width", "min-height"]) {
      expect(targets[0].nodes).toContainEqual(expect.objectContaining({ prop, value: "2.75rem" }));
    }
  });

  it("gates ordinary and named-group hover CSS without gating keyboard focus", async () => {
    const css = await compiledGlobalCss('class="media-hover:group-hover:opacity-0 media-hover:group-hover/section:opacity-100 focus-visible:outline-none"');
    const hoverSelectors: string[] = [];
    const focusSelectors: string[] = [];
    css.walkRules((rule) => {
      if (!rule.selector.includes("media-hover") && !rule.selector.includes("outline-none:focus-visible")) return;
      if (rule.selector.includes(":hover")) {
        hoverSelectors.push(rule.selector);
        let parent: Rule["parent"] | Document = rule.parent;
        let hoverMedia = false;
        while (parent) {
          if (parent.type === "atrule" && "name" in parent
            && parent.name === "media" && parent.params === "(hover: hover)") {
            hoverMedia = true;
          }
          parent = parent.parent;
        }
        expect(hoverMedia, rule.selector).toBe(true);
      }
      if (rule.selector.includes(":focus-visible")) {
        focusSelectors.push(rule.selector);
        expect(rule.parent?.type).toBe("root");
      }
    });
    expect(hoverSelectors.some((selector) => selector.includes("group:hover"))).toBe(true);
    expect(hoverSelectors.some((selector) => selector.includes("group\\/section:hover"))).toBe(true);
    expect(focusSelectors.length).toBeGreaterThan(0);
  });
});
