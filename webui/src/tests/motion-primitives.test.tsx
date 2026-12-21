import { render, screen } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { afterEach, describe, expect, it } from "vitest";
import { Clipboard } from "@/icons";

import {
  AnimatedPresencePanel,
  AnimatedPresenceValue,
  BlurMorph,
  MorphCopyIcon,
  RollingNumber,
  SegmentedHighlight,
  ShakeBox,
  SlideSwap,
} from "@/components/ui/motion-primitives";

const originalSkip = MotionGlobalConfig.skipAnimations;

afterEach(() => {
  MotionGlobalConfig.skipAnimations = originalSkip;
});

describe("motion-primitives", () => {
  it("renders BlurMorph across text, icon, and block modes in both animated and reduced paths", () => {
    for (const skip of [true, false]) {
      MotionGlobalConfig.skipAnimations = skip;
      const { rerender, unmount } = render(
        <BlurMorph contentKey="a" variant="text">Alpha</BlurMorph>,
      );
      expect(screen.getByText("Alpha")).toBeInTheDocument();
      rerender(<BlurMorph contentKey="b" variant="block">Beta</BlurMorph>);
      expect(screen.getByText("Beta")).toBeInTheDocument();
      rerender(<BlurMorph contentKey="c" variant="icon">Icon</BlurMorph>);
      expect(screen.getByText("Icon")).toBeInTheDocument();
      unmount();
    }
  });

  it("swaps idle and check icons cleanly in MorphCopyIcon", () => {
    const { container, rerender } = render(<MorphCopyIcon copied={false} icon={Clipboard} />);
    expect(container.querySelector('[data-icon="clipboard"]')).not.toBeNull();
    rerender(<MorphCopyIcon copied={true} icon={Clipboard} />);
    expect(container.querySelector('[data-icon="check"]')).not.toBeNull();
  });

  it("preserves exact single-copy textContent in RollingNumber across numeric and formatted updates", () => {
    for (const skip of [true, false]) {
      MotionGlobalConfig.skipAnimations = skip;
      const { container, rerender, unmount } = render(<RollingNumber value={42} />);
      expect(container.firstElementChild?.textContent).toBe("42");

      rerender(<RollingNumber value={105} />);
      if (skip) expect(container.firstElementChild?.textContent).toBe("105");

      rerender(<RollingNumber value={9} />);
      if (skip) expect(container.firstElementChild?.textContent).toBe("9");

      rerender(<RollingNumber value="1.4M" numericValue={1_400_000} />);
      if (skip) expect(container.firstElementChild?.textContent).toBe("1.4M");

      rerender(<RollingNumber value="-" />);
      if (skip) expect(container.firstElementChild?.textContent).toBe("-");
      unmount();
    }
  });

  it("mounts and unmounts AnimatedPresencePanel cleanly", () => {
    for (const skip of [true, false]) {
      MotionGlobalConfig.skipAnimations = skip;
      const { rerender, unmount } = render(
        <AnimatedPresencePanel open={false}>Hidden body</AnimatedPresencePanel>,
      );
      expect(screen.queryByText("Hidden body")).toBeNull();
      rerender(<AnimatedPresencePanel open={true}>Visible body</AnimatedPresencePanel>);
      if (skip) expect(screen.getByText("Visible body")).toBeVisible();
      else expect(screen.getByText("Visible body")).toBeInTheDocument();
      rerender(<AnimatedPresencePanel open={false}>Visible body</AnimatedPresencePanel>);
      if (skip) expect(screen.queryByText("Visible body")).toBeNull();
      unmount();
    }
  });

  it("renders AnimatedPresenceValue symmetrically across animated and reduced paths", () => {
    for (const skip of [true, false]) {
      MotionGlobalConfig.skipAnimations = skip;
      const { rerender, unmount } = render(
        <AnimatedPresenceValue value={null}>
          {(item: string) => <span>{item}</span>}
        </AnimatedPresenceValue>,
      );
      expect(screen.queryByText("Queued prompt")).toBeNull();
      rerender(
        <AnimatedPresenceValue value="Queued prompt">
          {(item) => <span>{item}</span>}
        </AnimatedPresenceValue>,
      );
      if (skip) expect(screen.getByText("Queued prompt")).toBeVisible();
      else expect(screen.getByText("Queued prompt")).toBeInTheDocument();
      rerender(
        <AnimatedPresenceValue value={null}>
          {(item: string) => <span>{item}</span>}
        </AnimatedPresenceValue>,
      );
      if (skip) expect(screen.queryByText("Queued prompt")).toBeNull();
      unmount();
    }
  });

  it("renders ShakeBox, SegmentedHighlight, and SlideSwap in animated and skipped modes", () => {
    for (const skip of [true, false]) {
      MotionGlobalConfig.skipAnimations = skip;
      const { container, rerender, unmount } = render(
        <div>
          <ShakeBox trigger={0}><span>Field</span></ShakeBox>
          <SegmentedHighlight layoutId="test-pill" className="pill" />
          <SlideSwap contentKey="step-1" direction={1}><span>Step 1</span></SlideSwap>
        </div>,
      );
      expect(screen.getByText("Field")).toBeVisible();
      expect(container.querySelector(".pill")).toHaveAttribute("aria-hidden", "true");
      expect(screen.getByText("Step 1")).toBeVisible();
      rerender(
        <div>
          <ShakeBox trigger={1}><span>Field</span></ShakeBox>
          <SegmentedHighlight layoutId="test-pill" className="pill" />
          <SlideSwap contentKey="step-2" direction={-1}><span>Step 2</span></SlideSwap>
        </div>,
      );
      if (skip) expect(screen.getByText("Step 2")).toBeVisible();
      else expect(screen.getByText("Step 2")).toBeInTheDocument();
      unmount();
    }
  });
});
