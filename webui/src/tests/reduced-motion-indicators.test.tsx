import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import postcss, { type Root } from "postcss";
import { afterEach, describe, expect, it } from "vitest";

import { LoadingRing } from "@/components/ui/loading-ring";
import { StreamingLabelSheen } from "@/components/ui/streaming-label-sheen";
import { compiledGlobalCss } from "./compiled-global-css";

afterEach(cleanup);

function declarations(css: Root, selector: string, mode: "normal" | "reduced" | "forced" = "reduced") {
  const values: Record<string, string> = {};
  css.walkRules(selector, rule => {
    const parent = rule.parent;
    const media = parent?.type === "atrule" && parent.name === "media" ? parent.params : "";
    if (media.includes("prefers-reduced-motion: reduce") !== (mode !== "normal")) return;
    if (media.includes("forced-colors: active") !== (mode === "forced")) return;
    for (const node of rule.nodes) {
      if (node.type === "decl") values[node.prop] = node.value;
    }
  });
  return values;
}

describe("LoadingRing", () => {
  it("renders a default spinning arc with an optional track and custom dasharray", () => {
    const { container, rerender } = render(<LoadingRing className="size-4" />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveClass("size-4");
    expect(container.querySelectorAll("circle")).toHaveLength(2);
    const arc = container.querySelector(".loading-ring-arc");
    expect(arc).not.toBeNull();
    expect(arc).toHaveAttribute("stroke-dasharray", "16 46.8");

    rerender(<LoadingRing track={false} strokeDasharray="12 50.8" strokeWidth="1.5" />);
    expect(container.querySelectorAll("circle")).toHaveLength(1);
    expect(container.querySelector(".loading-ring-arc")).toHaveAttribute("stroke-dasharray", "12 50.8");
  });

  it("replaces the frozen quarter-arc with a symmetric static dashed ring under prefers-reduced-motion", () => {
    const css = postcss.parse(
      readFileSync(resolve(process.cwd(), "src/components/ui/loading-ring.css"), "utf8"),
    );
    const reduced = declarations(css, ".loading-ring-arc");
    expect(declarations(css, ".loading-ring-arc", "normal").animation).toContain("loading-ring-spin");
    expect(reduced.animation).toBe("none");
    expect(reduced["stroke-dasharray"]).toBeDefined();
    expect(reduced["stroke-dashoffset"]).toBeDefined();

    const [dash, gap] = reduced["stroke-dasharray"].trim().split(/\s+/).map(Number);
    expect(dash).toBeGreaterThan(0);
    expect(gap).toBeGreaterThan(0);
    const circumference = 2 * Math.PI * 10;
    const segments = circumference / (dash + gap);
    expect(segments).toBeCloseTo(Math.round(segments), 3);
    expect(Math.round(segments)).toBeGreaterThanOrEqual(4);
    expect(Number(reduced["stroke-dashoffset"])).toBeCloseTo(dash / 2, 3);
  });
});

describe("StreamingLabelSheen", () => {
  it("toggles active sheen classes and data-sheen-text between running and completed states", () => {
    const { rerender } = render(<StreamingLabelSheen active>Running tool</StreamingLabelSheen>);
    const activeLabel = screen.getByText("Running tool");
    expect(activeLabel).toHaveClass("streaming-text-sheen");
    expect(activeLabel).not.toHaveClass("text-muted-foreground");
    expect(activeLabel).toHaveAttribute("data-sheen-text", "Running tool");

    rerender(<StreamingLabelSheen active={false}>Running tool</StreamingLabelSheen>);
    const completedLabel = screen.getByText("Running tool");
    expect(completedLabel).not.toHaveClass("streaming-text-sheen");
    expect(completedLabel).toHaveClass("text-muted-foreground");
    expect(completedLabel).not.toHaveAttribute("data-sheen-text");

    rerender(
      <StreamingLabelSheen active>
        <strong>Custom node</strong>
      </StreamingLabelSheen>,
    );
    const customParent = screen.getByText("Custom node").parentElement;
    expect(customParent).toHaveClass("streaming-text-sheen");
    expect(customParent).not.toHaveAttribute("data-sheen-text");
  });

  it("provides a distinct static active indicator under prefers-reduced-motion", async () => {
    const css = await compiledGlobalCss('class="streaming-text-sheen file-reference-sheen text-muted-foreground"');
    expect(declarations(css, ".streaming-text-sheen").color).toBe("hsl(var(--foreground))");
    expect(declarations(css, ".streaming-text-sheen::before")).toMatchObject({
      content: '""', display: "inline-block", "background-color": "var(--content-link)",
    });
    expect(declarations(css, ".streaming-text-sheen::after")).toMatchObject({ animation: "none", content: "none" });
    expect(declarations(css, ".file-reference-sheen").color).toBe("inherit");
    expect(declarations(css, ".file-reference-sheen::before").content).toBe("none");
    expect(declarations(css, ".streaming-text-sheen::before", "forced")["background-color"]).toBe("Highlight");
  });
});
