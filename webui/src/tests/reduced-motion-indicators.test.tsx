import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import postcss from "postcss";
import { afterEach, describe, expect, it } from "vitest";

import { LoadingRing } from "@/components/ui/loading-ring";
import { StreamingLabelSheen } from "@/components/ui/streaming-label-sheen";
import { compiledGlobalCss } from "./compiled-global-css";

afterEach(() => {
  cleanup();
});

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

    const parsed: {
      normalAnimation: string | null;
      reducedAnimation: string | null;
      reducedDasharray: string | null;
      reducedDashoffset: string | null;
    } = {
      normalAnimation: null,
      reducedAnimation: null,
      reducedDasharray: null,
      reducedDashoffset: null,
    };

    css.walkRules(".loading-ring-arc", (rule) => {
      const inReducedMotion =
        rule.parent?.type === "atrule"
        && rule.parent.name === "media"
        && rule.parent.params.includes("prefers-reduced-motion: reduce");

      for (const node of rule.nodes) {
        if (node.type !== "decl") continue;
        if (inReducedMotion) {
          if (node.prop === "animation") parsed.reducedAnimation = node.value;
          if (node.prop === "stroke-dasharray") parsed.reducedDasharray = node.value;
          if (node.prop === "stroke-dashoffset") parsed.reducedDashoffset = node.value;
        } else if (node.prop === "animation") {
          parsed.normalAnimation = node.value;
        }
      }
    });

    expect(parsed.normalAnimation).toContain("loading-ring-spin");
    expect(parsed.reducedAnimation).toBe("none");
    expect(parsed.reducedDasharray).not.toBeNull();
    expect(parsed.reducedDashoffset).not.toBeNull();

    const [dash, gap] = (parsed.reducedDasharray ?? "").trim().split(/\s+/).map(Number);
    expect(dash).toBeGreaterThan(0);
    expect(gap).toBeGreaterThan(0);
    const circumference = 2 * Math.PI * 10;
    const segments = circumference / (dash + gap);
    expect(segments).toBeCloseTo(Math.round(segments), 3);
    expect(Math.round(segments)).toBeGreaterThanOrEqual(4);
    expect(Number(parsed.reducedDashoffset)).toBeCloseTo(dash / 2, 3);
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

    const parsed: {
      reducedColor: string | null;
      reducedDotContent: string | null;
      reducedDotDisplay: string | null;
      reducedDotBackground: string | null;
      reducedAfterAnimation: string | null;
      reducedAfterContent: string | null;
      fileRefColor: string | null;
      fileRefBeforeContent: string | null;
      forcedColorsDotBg: string | null;
    } = {
      reducedColor: null,
      reducedDotContent: null,
      reducedDotDisplay: null,
      reducedDotBackground: null,
      reducedAfterAnimation: null,
      reducedAfterContent: null,
      fileRefColor: null,
      fileRefBeforeContent: null,
      forcedColorsDotBg: null,
    };

    css.walkRules((rule) => {
      if (rule.parent?.type !== "atrule" || rule.parent.name !== "media") return;
      const params = rule.parent.params;
      if (!params.includes("prefers-reduced-motion: reduce")) return;

      if (params.includes("forced-colors: active")) {
        if (rule.selector === ".streaming-text-sheen::before") {
          for (const node of rule.nodes) {
            if (node.type === "decl" && node.prop === "background-color") parsed.forcedColorsDotBg = node.value;
          }
        }
        return;
      }

      if (rule.selector === ".streaming-text-sheen") {
        for (const node of rule.nodes) {
          if (node.type === "decl" && node.prop === "color") parsed.reducedColor = node.value;
        }
      } else if (rule.selector === ".streaming-text-sheen::before") {
        for (const node of rule.nodes) {
          if (node.type !== "decl") continue;
          if (node.prop === "content") parsed.reducedDotContent = node.value;
          if (node.prop === "display") parsed.reducedDotDisplay = node.value;
          if (node.prop === "background-color") parsed.reducedDotBackground = node.value;
        }
      } else if (rule.selector === ".streaming-text-sheen::after") {
        for (const node of rule.nodes) {
          if (node.type !== "decl") continue;
          if (node.prop === "animation") parsed.reducedAfterAnimation = node.value;
          if (node.prop === "content") parsed.reducedAfterContent = node.value;
        }
      } else if (rule.selector === ".file-reference-sheen") {
        for (const node of rule.nodes) {
          if (node.type === "decl" && node.prop === "color") parsed.fileRefColor = node.value;
        }
      } else if (rule.selector === ".file-reference-sheen::before") {
        for (const node of rule.nodes) {
          if (node.type === "decl" && node.prop === "content") parsed.fileRefBeforeContent = node.value;
        }
      }
    });

    expect(parsed.reducedColor).toBe("hsl(var(--foreground))");
    expect(parsed.reducedDotContent).toBe('""');
    expect(parsed.reducedDotDisplay).toBe("inline-block");
    expect(parsed.reducedDotBackground).toBe("var(--content-link)");
    expect(parsed.reducedAfterAnimation).toBe("none");
    expect(parsed.reducedAfterContent).toBe("none");
    expect(parsed.fileRefColor).toBe("inherit");
    expect(parsed.fileRefBeforeContent).toBe("none");
    expect(parsed.forcedColorsDotBg).toBe("Highlight");
  });
});
