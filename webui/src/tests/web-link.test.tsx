import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { WebLink } from "@/components/WebLink";

const href = "https://example.com/?q=one#two";

describe("browser-owned web links", () => {
  it("keeps address, anchor attributes, caller styling, and supported link protocols", () => {
    render(<WebLink href={href} className="underline" title="Full title">Example</WebLink>);
    const link = screen.getByRole("link", { name: "Example" });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
    expect(link).toHaveClass("underline");
    expect(link).toHaveAttribute("title", "Full title");
    cleanup();

    for (const value of [
      "http://127.1:4173/page?q=one#two",
      "/api/media/report.pdf",
      "./notes.html",
    ]) {
      render(<WebLink href={value}>Example</WebLink>);
      const externalLink = screen.getByRole("link", { name: "Example" });
      expect(externalLink, value).toHaveAttribute("href", value);
      expect(externalLink, value).toHaveAttribute("target", "_blank");
      expect(externalLink, value).toHaveAttribute("rel", "noreferrer noopener");
      cleanup();
    }

    for (const value of [
      "mailto:test@example.com",
      "tel:+1234567",
      "#section",
    ]) {
      render(<WebLink href={value} target="_blank" rel="noreferrer noopener">Example</WebLink>);
      const inPlaceLink = screen.getByRole("link", { name: "Example" });
      expect(inPlaceLink, value).toHaveAttribute("href", value);
      expect(inPlaceLink, value).not.toHaveAttribute("target");
      expect(inPlaceLink, value).not.toHaveAttribute("rel");
      cleanup();
    }
  });

  it("leaves pointer, keyboard context menus, and modifier clicks to the browser", () => {
    for (const pointerType of ["mouse", "touch"] as const) {
      render(<WebLink href={href}>Example</WebLink>);
      const link = screen.getByRole("link", { name: "Example" });
      fireEvent.pointerDown(link, { pointerType, button: 2 });
      expect(fireEvent.contextMenu(link), pointerType).toBe(true);
      cleanup();
    }

    for (const event of [{ key: "ContextMenu" }, { key: "F10", shiftKey: true }]) {
      render(<WebLink href={href}>Example</WebLink>);
      const link = screen.getByRole("link", { name: "Example" });
      link.focus();
      expect(fireEvent.keyDown(link, event), event.key).toBe(true);
      expect(link, event.key).toHaveFocus();
      cleanup();
    }

    for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      render(<WebLink href={href}>Example</WebLink>);
      expect(fireEvent.click(screen.getByRole("link", { name: "Example" }), modifiers), JSON.stringify(modifiers)).toBe(true);
      cleanup();
    }
  });

  it("keeps unsafe or malformed addresses as plain text", () => {
    for (const value of [
      "javascript:alert(1)",
      "data:text/html,hello",
      "file:///etc/passwd",
      "https://user:password@example.com/",
      "https://example.com/\n",
      "https:\\example.com",
      "https://example.com/" + "x".repeat(8192),
    ]) {
      render(<WebLink href={value}>Example</WebLink>);
      expect(screen.getByText("Example"), value.slice(0, 40)).toBeVisible();
      expect(screen.queryByRole("link"), value.slice(0, 40)).not.toBeInTheDocument();
      cleanup();
    }
  });
});
