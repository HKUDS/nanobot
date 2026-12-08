import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { channelUiPresentation, registeredChannelUiContributions } from "@/channel-plugins/registry";
import { ChannelLogo } from "@/components/settings/channels/ChannelIdentity";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import type { NanobotFeatureInfo } from "@/lib/types";

function feature(name: string): NanobotFeatureInfo {
  return {
    name,
    display_name: channelUiPresentation(name)?.displayName ?? name,
    type: "channel",
    enabled: false,
    installed: true,
    ready: true,
    status: "not_enabled",
    install_supported: false,
    requires_restart: false,
  };
}

function expectFootprint(icon: Element, size = "h-8 w-8") {
  expect(icon).toHaveClass(size, "shrink-0", "overflow-hidden", "rounded-[9px]");
  expect(icon).toHaveAttribute("aria-hidden", "true");
  expect(icon.className.split(/\s+/).some((value) => value.startsWith("border"))).toBe(false);
}

describe("channel logos", () => {
  beforeEach(__clearLogoFallbackCacheForTests);
  afterEach(cleanup);

  function resetScenario() {
    cleanup();
    __clearLogoFallbackCacheForTests();
  }

  it("loads bundled marks in stable tiles and shows initials without images when no bundled mark exists", () => {
    const channelsWithBrandMarks = registeredChannelUiContributions()
      .filter(({ contribution }) => contribution.presentation.logoUrl)
      .map(({ channel }) => channel);

    for (const channel of channelsWithBrandMarks) {
      resetScenario();
      const { container } = render(<ChannelLogo feature={feature(channel)} showBrandLogos />);
      const icon = container.firstElementChild!;
      const image = icon.querySelector("img")!;
      const fallback = icon.querySelector("span")!;
      const presentation = channelUiPresentation(channel)!;
      const tileSize = channel === "signal" ? "size-[56px]" : "h-8 w-8";

      expectFootprint(icon, tileSize);
      expect(icon).toHaveClass("bg-muted");
      expect(fallback).toHaveClass("opacity-100");
      expect(presentation.logoUrl, `bundled mark ${channel}`).toMatch(/^\/brand\//);
      expect(image).toHaveAttribute("src", presentation.logoUrl);
      expect(image).toHaveAttribute("alt", "");
      expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
      expect(image).toHaveClass("object-contain", "opacity-0");

      fireEvent.load(image);

      expectFootprint(icon, tileSize);
      expect(fallback).toHaveClass("opacity-0");
      expect(image).toHaveClass("opacity-100");
      for (const className of ["invert", "grayscale", "object-cover"]) {
        expect(image).not.toHaveClass(className);
      }
      expect(icon).toHaveClass("bg-white");
      expect(image).toHaveClass(channel === "signal" ? "size-[28px]" : "h-6 w-6");
    }

    for (const channel of ["dingtalk", "feishu", "lark", "mochat", "msteams", "napcat", "slack", "wecom"]) {
      resetScenario();
      const { container } = render(<ChannelLogo feature={feature(channel)} showBrandLogos />);
      const icon = container.firstElementChild!;
      expectFootprint(icon);
      expect(icon, `initials ${channel}`).toHaveTextContent(channelUiPresentation(channel)!.initials!);
      expect(icon.querySelector("img")).toBeNull();
    }
  });

  it("falls back cleanly when a bundled SVG fails and respects the brand logo toggle for cached images", () => {
    const qq = render(<ChannelLogo feature={feature("qq")} showBrandLogos />);
    const qqIcon = qq.container.firstElementChild!;
    const qqImage = qqIcon.querySelector("img")!;
    expect(qqImage).toHaveAttribute("src", "/brand/channels/qq.svg");
    fireEvent.error(qqImage);
    expect(qq.container.firstElementChild).toBe(qqIcon);
    expectFootprint(qqIcon);
    expect(qqIcon).toHaveClass("bg-muted");
    expect(qqIcon.querySelector("span")).toHaveClass("opacity-100");
    expect(qqIcon).toHaveTextContent("QQ");
    expect(qqIcon.querySelector("img")).toBeNull();

    resetScenario();

    const { container, rerender } = render(<ChannelLogo feature={feature("linear")} showBrandLogos />);
    const icon = container.firstElementChild!;
    fireEvent.load(icon.querySelector("img")!);

    rerender(<ChannelLogo feature={feature("linear")} showBrandLogos={false} />);
    expectFootprint(icon);
    expect(icon.querySelector("img")).toBeNull();
    expect(icon).toHaveClass("bg-muted");
    expect(icon.querySelector("span")).toHaveClass("opacity-100");

    rerender(<ChannelLogo feature={feature("linear")} showBrandLogos />);
    expect(icon.querySelector("img")).toHaveClass("opacity-100");
    expect(icon).toHaveClass("bg-white");
  });

  it("renders the generic Email envelope, local nanobot mark, and unknown channel initials", () => {
    const email = render(<ChannelLogo feature={feature("email")} showBrandLogos />);
    expectFootprint(email.container.firstElementChild!);
    expect(email.container.querySelector('svg[data-icon="mail"]')).not.toBeNull();
    expect(email.container.querySelector("img")).toBeNull();
    expect(channelUiPresentation("email")?.logoUrl).toBeUndefined();

    resetScenario();

    const { container, rerender } = render(<ChannelLogo feature={feature("websocket")} showBrandLogos />);
    expectFootprint(container.firstElementChild!);
    expect(container.querySelector("img")).toHaveAttribute("src", "/brand/nanobot_mark.svg");

    rerender(<ChannelLogo feature={feature("custom-channel")} showBrandLogos />);
    expectFootprint(container.firstElementChild!);
    expect(container.firstElementChild).toHaveTextContent("CU");
    expect(container.querySelector("img")).toBeNull();
  });
});
