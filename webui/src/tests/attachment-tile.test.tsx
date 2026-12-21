import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { AttachmentTile } from "@/components/AttachmentTile";
import { MessageBubble } from "@/components/MessageBubble";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { toMediaAttachment } from "@/lib/media";

beforeAll(preloadMarkdownText);

describe("video attachments", () => {
  it("reserves the signed display ratio before metadata and keeps the native player", () => {
    const url = "/api/media/sig/movie#nb-size=360x640";
    const { container, rerender } = render(<AttachmentTile attachment={{ kind: "video", url }} />);
    const player = container.querySelector("video")!;
    expect(player.style.aspectRatio).toBe("360 / 640");
    expect(player).toHaveAttribute("src", url);
    expect(player).toHaveAttribute("controls");
    expect(player).toHaveAttribute("preload", "metadata");
    rerender(<AttachmentTile inline variant="compact" attachment={{ kind: "video", url: "/api/media/sig/legacy" }} />);
    expect(container.querySelector("video")).toHaveClass("aspect-video", "object-contain");
  });
});

describe("attachment download cards", () => {
  it("keeps a download-only card in an unrelated WebView2 host", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("chrome", { webview: { postMessage } });
    try {
      render(<AttachmentTile attachment={{ kind: "file", name: "report.pdf", url: "/api/media/signed/report", document: "ticket" }} />);
      await userEvent.setup().click(screen.getByRole("button", { name: "report.pdf" }));
      expect(postMessage).not.toHaveBeenCalled();
      expect(screen.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("download", "report.pdf");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["WebKit", "WebView2"])("hands a local ticket to %s while keeping Save As separate", async (engine) => {
    const postMessage = vi.fn().mockResolvedValue(true);
    if (engine === "WebKit") {
      vi.stubGlobal("webkit", { messageHandlers: { nanobotDocument: { postMessage } } });
    } else {
      vi.stubGlobal("chrome", { webview: { postMessage } });
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Edge nanobot-documents/1");
    }
    try {
      const user = userEvent.setup();
      const file = { kind: "file" as const, name: "花城 广州.pptx", url: "/api/media/signed/deck", document: "ticket" };
      const { rerender } = render(<AttachmentTile attachment={toMediaAttachment(file)} />);
      await user.click(screen.getByRole("button", { name: file.name }));
      expect(postMessage).toHaveBeenCalledWith(engine === "WebKit" ? "ticket" : { nanobotDocument: "ticket" });
      const save = screen.getByRole("link", { name: "Download 花城 广州.pptx" });
      expect(save).toHaveAttribute("download", file.name);
      await user.pointer({ target: save, keys: "[MouseRight]" });
      expect(postMessage).toHaveBeenCalledTimes(2);
      rerender(<AttachmentTile attachment={{ ...file, url: "/api/media/local/remote" }} />);
      await user.click(screen.getByRole("button", { name: file.name }));
      expect(postMessage).toHaveBeenCalledTimes(2);
      rerender(<AttachmentTile attachment={{ ...file, document: undefined }} />);
      await user.click(screen.getByRole("button", { name: file.name }));
      expect(postMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("keeps named download actions distinct and shows the file extension", () => {
    render(<>
      <AttachmentTile attachment={{ kind: "file", name: "猫咪图鉴完整包.ZiP", url: "/api/media/signed/archive" }} />
      <AttachmentTile attachment={{ kind: "file", name: "source.tar.gz", url: "/api/media/signed/source" }} />
    </>);

    const archive = screen.getByRole("link", { name: "Download 猫咪图鉴完整包.ZiP" });
    expect(archive).toHaveAttribute("download", "猫咪图鉴完整包.ZiP");
    expect(archive).toHaveAttribute("href", "/api/media/signed/archive");
    expect(archive).toHaveAttribute("title", "猫咪图鉴完整包.ZiP");
    expect(archive.closest("[data-file-attachment]")).toHaveTextContent("zip");
    expect(archive.querySelector('[data-icon="download"]')).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("link", { name: "Download source.tar.gz" }).closest("[data-file-attachment]")).toHaveTextContent("tar.gz");
  });

  it("changes a pending file to a download only after its URL arrives", () => {
    const attachment = { kind: "file" as const, name: "report.pdf" };
    const { rerender } = render(<AttachmentTile attachment={attachment} pending />);
    expect(screen.getByText("Sending")).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    rerender(<AttachmentTile attachment={{ ...attachment, url: "/api/media/signed/report" }} />);
    expect(screen.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("href", "/api/media/signed/report");
    expect(screen.getByText("pdf")).toBeVisible();

    rerender(<AttachmentTile attachment={attachment} />);
    expect(screen.getByText("Attachment unavailable")).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("keeps unnamed and extensionless attachments identifiable", () => {
    render(<>
      <AttachmentTile attachment={{ kind: "file", url: "/api/media/signed/archive.zip?signature=example#payload.txt" }} />
      <AttachmentTile attachment={{ kind: "file", name: "LICENSE", url: "/api/media/signed/license" }} />
    </>);
    const unnamed = screen.getByRole("link", { name: "Download File attachment" });
    expect(unnamed).toHaveAttribute("download", "File attachment");
    expect(unnamed.closest("[data-file-attachment]")).toHaveTextContent("zip");
    expect(screen.getByRole("link", { name: "Download LICENSE" }).closest("[data-file-attachment]")).toHaveTextContent("File attachment");
  });
});

describe("delivered file type cards", () => {
  it.each(["user", "assistant"] as const)("keeps %s file information and named downloads separate", async (role) => {
    const user = userEvent.setup();
    const { container } = render(<MessageBubble message={{ id: `files-${role}`, role, content: "Files ready", createdAt: 1,
      media: [
        { kind: "file", name: "render-config.json", url: "/api/media/signed/first" },
        { kind: "file", name: "another-config.json", url: "/api/media/signed/second" },
      ] }} />);
    const cards = container.querySelectorAll("[data-file-attachment]");
    expect(Array.from(cards).map((card) => card.textContent)).toEqual([
      "render-config.jsonjson",
      "another-config.jsonjson",
    ]);
    const first = within(cards[0] as HTMLElement);
    const download = first.getByRole("link", { name: "Download render-config.json" });
    expect(download).toHaveAttribute("href", "/api/media/signed/first");
    expect(download).toHaveAttribute("download", "render-config.json");
    await user.click(first.getByRole("button", { name: "render-config.json" }));
    expect(await screen.findByRole("dialog", { name: "render-config.json" })).toHaveTextContent("render-config.json");
    await user.keyboard("{Escape}");
    expect(first.getByRole("button", { name: "render-config.json" })).toHaveFocus();
    expect(within(cards[1] as HTMLElement).getByRole("link", { name: "Download another-config.json" })).toHaveAttribute("href", "/api/media/signed/second");
  });

  it("distinguishes multiple PDF documents by real filename in compact horizontal cards while keeping video fallback square", () => {
    const { container } = render(<>
      <AttachmentTile attachment={{ kind: "file", name: "PRD_Spec.pdf", url: "/api/media/signed/prd" }} />
      <AttachmentTile attachment={{ kind: "file", name: "Budget_2026.pdf", url: "/api/media/signed/budget" }} />
      <AttachmentTile attachment={{ kind: "video", name: "demo.mp4" }} />
    </>);

    const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-file-attachment]"));
    expect(cards).toHaveLength(3);
    expect(cards[0]).toHaveClass("w-44");
    expect(cards[0]).toHaveTextContent("PRD_Spec.pdf");
    expect(cards[0]).toHaveTextContent("pdf");
    expect(cards[1]).toHaveClass("w-44");
    expect(cards[1]).toHaveTextContent("Budget_2026.pdf");
    expect(cards[2]).toHaveClass("w-24");
  });

  it("keeps a file link inside its paragraph instead of extracting it into an attachment card", async () => {
    const { container } = render(<MessageBubble message={{ id: "inline-file", role: "assistant", createdAt: 1,
      content: "Before [notes.txt](https://example.com/notes.txt) after.",
      media: [{ kind: "file", name: "report.pdf", url: "/api/media/signed/report" }] }} />);
    const link = await screen.findByRole("link", { name: "notes.txt" });
    expect(link.closest("p")).toHaveTextContent("Before notes.txt after.");
    expect(link).toHaveAttribute("href", "https://example.com/notes.txt");
    expect(container.querySelectorAll("[data-file-attachment]")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Download report.pdf" })).toHaveAttribute("download", "report.pdf");
  });
});
