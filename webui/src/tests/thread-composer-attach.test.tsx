import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ToastProvider } from "@/components/ui/toast";
import { ComposerDraftStore } from "@/lib/composer-draft";
import type { EncodeResponse } from "@/lib/imageEncode";
import type { WebUIIngressLimits } from "@/lib/types";

const encodeImage = vi.fn<(file: File) => Promise<EncodeResponse>>();

vi.mock("@/lib/imageEncode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/imageEncode")>();
  return {
    ...actual,
    encodeImage: (file: File) => encodeImage(file),
  };
});

function pngFile(name = "a.png", size = 10) {
  return new File([new Uint8Array(size)], name, { type: "image/png" });
}

function pdfFile(name = "report.pdf", size = 8) {
  return new File([new Uint8Array(size)], name, { type: "application/pdf" });
}

function csvFile(name = "report.csv", type = "application/vnd.ms-excel") {
  return new File(["name,value\nnanobot,1"], name, { type });
}

function resolveReady(file: File): Extract<EncodeResponse, { ok: true }> {
  return {
    id: "stub",
    ok: true,
    dataUrl: `data:image/png;base64,${btoa(file.name)}`,
    bytes: file.size,
    normalized: false,
  };
}

function ingressLimits({
  maxFrameBytes = 36 * 1024 * 1024,
  maxTextBytes = 64 * 1024,
  maxFileBytes = 6 * 1024 * 1024,
  maxTotalBytes = 24 * 1024 * 1024,
}: {
  maxFrameBytes?: number;
  maxTextBytes?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
} = {}): WebUIIngressLimits {
  return {
    transport: {
      max_frame_bytes: maxFrameBytes,
      envelope_reserve_bytes: 64 * 1024,
    },
    message: { max_text_bytes: maxTextBytes },
    attachments: {
      max_count: 4,
      max_file_bytes: maxFileBytes,
      max_total_bytes: maxTotalBytes,
    },
  };
}

beforeEach(() => {
  encodeImage.mockReset();
  let id = 0;
  // Tests never read the preview URL contents so a stable blob: stub is fine.
  if (!(globalThis.URL as unknown as { createObjectURL?: unknown }).createObjectURL) {
    (globalThis.URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL =
      () => `blob:mock/${++id}`;
  }
  if (!(globalThis.URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL) {
    (globalThis.URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL =
      () => {};
  }
});

describe("ThreadComposer — attachments", () => {
  it.each([false, true])("keeps a blocked image draft and opens the preset (active turn: %s)", async (isStreaming) => {
    const file = pngFile("screenshot.png");
    encodeImage.mockResolvedValueOnce(resolveReady(file));
    const onSend = vi.fn();
    const onInspectImagePreset = vi.fn();
    const renderComposer = (imageInputBlocked: boolean, active = false) => (
      <ThreadComposer isStreaming={active} {...{ onSend, imageInputBlocked, onInspectImagePreset }} />
    );
    const { rerender } = render(renderComposer(true, isStreaming), { wrapper: ToastProvider });
    const textarea = screen.getByLabelText(/message input/i);
    const input = textarea.closest("form")!.querySelector('input[type="file"]')!;
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    fireEvent.change(textarea, { target: { value: "Please describe this" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(screen.getByRole("alert")).toHaveTextContent("Image input is off for this preset");
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("Please describe this");
    expect(screen.getByTestId("composer-chip")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "View preset" }));
    expect(onInspectImagePreset).toHaveBeenCalledOnce();

    rerender(renderComposer(false));
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Please describe this", [expect.objectContaining({
      preview: expect.objectContaining({ name: file.name, kind: "image" }),
    })], undefined);
  });

  it("pauses an already queued image when the next preset cannot process it", async () => {
    const file = pngFile("queued.png");
    encodeImage.mockResolvedValueOnce(resolveReady(file));
    const onSend = vi.fn();
    const { rerender } = render(<ThreadComposer isStreaming onSend={onSend} />, { wrapper: ToastProvider });
    const textarea = screen.getByLabelText(/message input/i);
    const input = textarea.closest("form")!.querySelector('input[type="file"]')!;
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    fireEvent.change(textarea, { target: { value: "Queued with image" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    const queue = screen.getByRole("group", { name: "Waiting to send" });
    expect(queue).toHaveTextContent("Queued with image");

    rerender(<ThreadComposer imageInputBlocked onSend={onSend} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Image input is off for this preset");
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(within(queue).getByRole("button", { name: "Edit message" }));
    expect(textarea).toHaveValue("Queued with image");
    expect(screen.getByTestId("composer-chip")).toBeVisible();
  });

  it("previews a picked image with size details on hover and includes its data url on send", async () => {
    const user = userEvent.setup();
    const file = pngFile("a.png", 100);
    encodeImage.mockResolvedValueOnce({ ...resolveReady(file), normalized: true, bytes: 50 });
    const onSend = vi.fn();

    render(<ThreadComposer onSend={onSend} />);

    const input = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(screen.getByRole("img", { name: "a.png" })).toHaveAttribute("src", expect.stringContaining("blob:"));
    await user.hover(screen.getByRole("button", { name: "a.png" }));
    const details = await screen.findByRole("tooltip");
    expect(details).toHaveTextContent("a.png");
    expect(details).toHaveTextContent("100 B → 50 B (auto)");
    expect(screen.getByRole("button", { name: "Remove attachment" })).toHaveAccessibleDescription("a.png");

    const textarea = screen.getByLabelText(/message input/i);
    fireEvent.change(textarea, { target: { value: "hi" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledTimes(1);
    const [content, images] = onSend.mock.calls[0];
    expect(content).toBe("hi");
    expect(images).toHaveLength(1);
    expect(images[0].media.data_url).toContain("data:image/png;base64,");
    expect(images[0].media.name).toBe("a.png");
  });

  it("identifies same-type files through focus/tap details and removes only the chosen attachment", async () => {
    const user = userEvent.setup();
    const first = new File(['{"theme":"light"}'], "render-config.json", { type: "application/json" });
    const second = new File(['{"theme":"dark"}'], "another-config.json", { type: "application/json" });
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} />);
    const textarea = screen.getByLabelText(/message input/i);
    const input = textarea.closest("form")!.querySelector('input[type="file"]')!;
    await act(async () => fireEvent.change(input, { target: { files: [first, second] } }));
    const cards = screen.getAllByTestId("composer-chip");
    expect(cards.map((card) => card.textContent)).toEqual([
      `render-config.jsonjson${first.size} B`,
      `another-config.jsonjson${second.size} B`,
    ]);
    expect(cards[0].textContent).not.toContain("·");
    expect(cards[0]).toHaveClass("w-44");
    const firstInfo = within(cards[0]).getByRole("button", { name: first.name });
    act(() => firstInfo.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(first.name);
    expect(screen.getByRole("tooltip")).toHaveTextContent(`${first.size} B`);
    await user.keyboard("{Escape}");
    await user.click(within(cards[1]).getByRole("button", { name: second.name }));
    expect(await screen.findByRole("dialog", { name: second.name })).toHaveTextContent(second.name);
    await user.keyboard("{Escape}");
    await user.click(within(cards[1]).getByRole("button", { name: "Remove attachment" }));
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(1);
    expect(screen.getByRole("button", { name: first.name })).toBeVisible();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend.mock.calls[0][1].map((attachment: { media: { name: string } }) => attachment.media.name)).toEqual([first.name]);
  });

  it("attaches and sends a PDF even when the preset does not accept images", async () => {
    const file = pdfFile();
    const onSend = vi.fn();

    render(<ThreadComposer onSend={onSend} imageInputBlocked />);

    const input = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    await waitFor(() =>
      expect(screen.getByTestId("composer-chip")).toHaveTextContent("pdf"),
    );

    const textarea = screen.getByLabelText(/message input/i);
    fireEvent.change(textarea, { target: { value: "summarize" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(encodeImage).not.toHaveBeenCalled();
    const [content, attachments] = onSend.mock.calls[0];
    expect(content).toBe("summarize");
    expect(attachments).toHaveLength(1);
    expect(attachments[0].media.data_url).toContain("data:application/pdf;base64,");
    expect(attachments[0].media.name).toBe("report.pdf");
    expect(attachments[0].preview.kind).toBe("file");
  });

  it.each(["application/vnd.ms-excel", "image/png"])(
    "normalizes document MIME from the file extension when the browser reports %s",
    async (browserMime) => {
      const file = csvFile("report.csv", browserMime);
      const onSend = vi.fn();

      render(<ThreadComposer onSend={onSend} />);

      const input = screen
        .getByLabelText(/message input/i)
        .closest("form")!
        .querySelector('input[type="file"]') as HTMLInputElement;

      await act(async () => {
        fireEvent.change(input, { target: { files: [file] } });
      });

      await waitFor(() =>
        expect(screen.getByRole("button", { name: "report.csv" })).toHaveAccessibleDescription(expect.stringContaining("B")),
      );

      const textarea = screen.getByLabelText(/message input/i);
      fireEvent.change(textarea, { target: { value: "summarize" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      const [, attachments] = onSend.mock.calls[0];
      expect(attachments[0].media.data_url).toMatch(/^data:text\/csv;base64,/);
      expect(encodeImage).not.toHaveBeenCalled();
    },
  );

  it("rejects empty attachments before sending them to the gateway", async () => {
    const file = new File([], "empty.csv", { type: "application/vnd.ms-excel" });
    const onSend = vi.fn();

    render(<ThreadComposer onSend={onSend} />, { wrapper: ToastProvider });

    const input = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    const alert = screen.getByRole("alert");
    expect(alert.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(alert).toHaveTextContent("Empty files cannot be attached");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(encodeImage).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("rejects an oversized document before adding a chip", async () => {
    const file = pdfFile("oversized.pdf", 6 * 1024 * 1024 + 1);

    render(<ThreadComposer onSend={vi.fn()} />, { wrapper: ToastProvider });

    const input = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });

    expect(screen.getByRole("alert")).toHaveTextContent("File is too large");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
  });

  it("does not count binary attachments against the WebSocket frame limit", async () => {
    const first = pdfFile("first.pdf", 400 * 1024);
    const second = pdfFile("second.pdf", 400 * 1024);

    render(
      <ThreadComposer
        onSend={vi.fn()}
        ingressLimits={ingressLimits({ maxFrameBytes: 1024 * 1024 })}
      />,
    );

    const input = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [first, second] } });
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "first.pdf" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "second.pdf" })).toBeInTheDocument();
  });

  it("enforces the decoded attachment-total policy independently", async () => {
    const first = pdfFile("first.pdf", 400 * 1024);
    const second = pdfFile("second.pdf", 400 * 1024);

    render(
      <ThreadComposer
        onSend={vi.fn()}
        ingressLimits={ingressLimits({ maxTotalBytes: 700 * 1024 })}
      />,
      { wrapper: ToastProvider },
    );

    const input = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(input, { target: { files: [first, second] } });
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "The attachments exceed the total size limit",
    );
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(1);
  });

  it("enforces the text-byte policy without changing attachment limits", () => {
    const onSend = vi.fn();
    render(
      <ThreadComposer
        onSend={onSend}
        ingressLimits={ingressLimits({ maxTextBytes: 4 })}
      />,
      { wrapper: ToastProvider },
    );

    const textarea = screen.getByLabelText(/message input/i);
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Message text is too large (max 4 B)",
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("accepts supported documents from paste and drop", async () => {
    const pasted = pdfFile("pasted.pdf");
    const dropped = pdfFile("dropped.pdf");
    const onSend = vi.fn();

    render(<ThreadComposer onSend={onSend} />);

    const textarea = screen.getByLabelText(/message input/i);
    const form = textarea.closest("form")!;

    await act(async () => {
      fireEvent.paste(textarea, {
        clipboardData: {
          files: [pasted],
          items: [{
            kind: "file",
            type: pasted.type,
            getAsFile: () => pasted,
          }],
          types: ["Files"],
          getData: () => "",
        },
      });
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "pasted.pdf" })).toBeInTheDocument(),
    );

    await act(async () => {
      fireEvent.drop(form, {
        dataTransfer: {
          files: [dropped],
          items: [],
          types: ["Files"],
          dropEffect: "copy",
        },
      });
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "dropped.pdf" })).toBeInTheDocument(),
    );
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(2);
    expect(encodeImage).not.toHaveBeenCalled();
  });

  it("blocks send while an image is still encoding", async () => {
    const file = pngFile("slow.png");
    let resolveEncode: (r: EncodeResponse) => void = () => {};
    encodeImage.mockReturnValueOnce(
      new Promise((r) => {
        resolveEncode = r;
      }),
    );
    const onSend = vi.fn();

    render(<ThreadComposer onSend={onSend} />);

    const fileInput = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });

    expect(screen.getByRole("img", { name: "slow.png" })).toBeInTheDocument();
    expect(screen.getByLabelText("Encoding")).toBeInTheDocument();
    const textarea = screen.getByLabelText(/message input/i);
    fireEvent.change(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => {
      resolveEncode(resolveReady(file));
      await Promise.resolve();
    });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("surfaces an inline error when encoding fails", async () => {
    const file = pngFile("bad.png");
    encodeImage.mockResolvedValueOnce({
      id: "stub",
      ok: false,
      reason: "decode_failed",
    } as EncodeResponse);
    const onSend = vi.fn();

    render(<ThreadComposer onSend={onSend} />);
    const fileInput = screen
      .getByLabelText(/message input/i)
      .closest("form")!
      .querySelector('input[type="file"]') as HTMLInputElement;

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
    });

    await waitFor(() => {
      const chip = screen.getByTestId("composer-chip");
      expect(chip.textContent ?? "").toMatch(/decode|image/i);
    });

    const textarea = screen.getByLabelText(/message input/i);
    fireEvent.change(textarea, { target: { value: "hi" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment" }));
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("hi", undefined, undefined);
  });
});


describe("local attachment paths and video ingress", () => {
  const local = { path: "C:\\project\\my clip.mp4", name: "my clip.mp4", size: 12,
    mime: "video/mp4", kind: "video" as const, url: "/api/media/sig/local" };

  it("binds two same-named files at their paste sites even when the second is inserted first in the sentence", async () => {
    const onSend = vi.fn();
    const inspect = async (path: string) => ({
      path, name: "chart.png", kind: "image" as const, mime: "image/png", size: 12, url: "",
    });
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Edit ; keep ." } });
    for (const [offset, path] of [[12, "./before/chart.png"], [5, "./after/chart.png"]] as const) {
      input.setSelectionRange(offset, offset);
      await act(async () => { fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } }); });
    }
    expect(input).toHaveValue("Edit chart.png; keep chart.png.");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe("Edit [Image #2: chart.png]; keep [Image #1: chart.png].");
    expect(onSend.mock.calls[0][1].map((item: { media: { path: string } }) => item.media.path))
      .toEqual(["./before/chart.png", "./after/chart.png"]);
  });

  it("removing one namesake drops only its own inline reference and keeps a typed filename literal", async () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={async (path) => ({
      path, name: "report.csv", kind: "file", mime: "text/csv", url: "", size: 12,
    })} />);
    const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Literal report.csv; old: ; new: ." } });
    for (const [before, path] of [["; new:", "./old/report.csv"], [".", "./new/report.csv"]]) {
      const offset = input.value.lastIndexOf(before);
      input.setSelectionRange(offset, offset);
      await act(async () => { fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } }); });
    }
    fireEvent.click(within(screen.getAllByTestId("composer-chip")[0]).getByRole("button", { name: "Remove attachment" }));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe("Literal report.csv; old: ; new: [File #1: report.csv].");
    expect(onSend.mock.calls[0][1][0].media.path).toBe("./new/report.csv");
  });

  it("keeps earlier references when the caret moves before a later path inspection finishes", async () => {
    const onSend = vi.fn();
    let finish!: () => void;
    render(<ThreadComposer onSend={onSend} onInspectAttachment={async path => {
      if (path.includes("edit/")) await new Promise<void>(resolve => { finish = resolve; });
      return { path, name: "chart.png", kind: "image", mime: "image/png", url: "", size: 12 };
    }} />);
    const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Keep ; edit ." } });
    for (const [offset, path] of [[5, "./keep/chart.png"], [21, "./edit/chart.png"]] as const) {
      input.setSelectionRange(offset, offset);
      await act(async () => { fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } }); });
    }
    input.setSelectionRange(0, 0);
    await act(async () => finish());
    expect(input.selectionStart).toBe(0);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe("Keep [Image #1: chart.png]; edit [Image #2: chart.png].");
  });

  it("leaves a path pasted into a bang command as Shell text", () => {
    const inspect = vi.fn().mockResolvedValue(local);
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "!cat " } });
    input.setSelectionRange(5, 5);
    const event = createEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent(input, event);
    expect(event.defaultPrevented).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
  });

  it("undoing a pending paste leaves an identical typed path as plain text", async () => {
    let finish!: (file: typeof local) => void;
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={() => new Promise(resolve => { finish = resolve; })} />);
    const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: local.path + " stays literal" } });
    input.setSelectionRange(0, 0);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent.keyDown(input, { key: "z", ctrlKey: true });
    await act(async () => finish(local));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith(local.path + " stays literal", undefined, undefined);
  });

  it("keeps a pending path literal when its draft becomes a bang command", async () => {
    let complete!: (attachment: typeof local) => void;
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={() => new Promise((resolve) => { complete = resolve; })} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent.change(input, { target: { value: `!${local.path}` } });
    await act(async () => complete(local));
    expect(input).toHaveValue(`!${local.path}`);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith(`!${local.path}`, undefined, { sideChannel: true, userShell: true });
  });

  it("undoing chip removal restores plain text, not a reference that can revive on reattachment", async () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={async () => local} />);
    const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    const paste = async () => act(async () => { fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } }); });
    fireEvent.change(input, { target: { value: "First: , second: ." } });
    input.setSelectionRange(7, 7);
    await paste();
    fireEvent.click(within(screen.getByTestId("composer-chip")).getByRole("button", { name: "Remove attachment" }));
    fireEvent.keyDown(input, { key: "z", ctrlKey: true });
    expect(input).toHaveValue("First: my clip.mp4, second: .");
    input.setSelectionRange(input.value.length - 1, input.value.length - 1);
    await paste();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe("First: my clip.mp4, second: [Video #1: my clip.mp4].");
  });

  it("confirms a large pasted video path and sends only the borrowed reference", async () => {
    const inspect = vi.fn().mockResolvedValue({ ...local, size: 64 * 1024 * 1024 + 1 });
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.change(input, { target: { value: "keep this " } });
    (input as HTMLTextAreaElement).setSelectionRange(10, 10);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => '"C:\\project\\my clip.mp4"' } });
    await waitFor(() => expect(screen.getByRole("button", { name: "my clip.mp4" })).toBeInTheDocument());
    expect(input).toHaveValue("keep this my clip.mp4");
    expect(inspect).toHaveBeenCalledWith(local.path);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][1][0].media).toEqual({ path: local.path, name: local.name });
  });

  it.each(["append", "prepend"])("keeps %s text written while the pasted path is being checked", async (edit) => {
    let complete!: (attachment: typeof local) => void;
    const inspect = vi.fn(() => new Promise<typeof local>((resolve) => { complete = resolve; }));
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    const typed = edit === "append" ? `${local.path} describe it` : `请看 ${local.path}`;
    fireEvent.change(input, { target: { value: typed, selectionStart: typed.length } });
    await act(async () => complete(local));
    await screen.findByTestId("composer-chip");
    expect(input).toHaveValue(typed.replace(local.path, local.name));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe(typed.replace(local.path, "[Video #1: my clip.mp4]"));
    expect(onSend.mock.calls[0][1][0].media).toEqual({ path: local.path, name: local.name });
  });

  it.each(["edit", "remove"])("does not attach a path after the user chooses to %s it during inspection", async (edit) => {
    let complete!: (attachment: typeof local) => void;
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={() => new Promise((resolve) => { complete = resolve; })} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    const typed = edit === "edit" ? local.path.replace("clip", "other") : "keep my new text";
    fireEvent.change(input, { target: { value: typed } });
    await act(async () => complete(local));
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(input).toHaveValue(typed);
    expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled();
  });

  it("does not steal toolbar focus when a pending path is confirmed", async () => {
    let complete!: (attachment: typeof local) => void;
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={() => new Promise((resolve) => { complete = resolve; })} />);
    const input = screen.getByLabelText(/message input/i);
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    const attach = screen.getByRole("button", { name: /attach/i });
    attach.focus();
    expect(attach).toHaveFocus();
    await act(async () => complete(local));
    await screen.findByTestId("composer-chip");
    expect(attach).toHaveFocus();
  });

  it("lets an IME composition finish before converting its pasted path", async () => {
    let complete!: (attachment: typeof local) => void;
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={() => new Promise((resolve) => { complete = resolve; })} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: `${local.path}你` } });
    await act(async () => complete(local));
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    fireEvent.compositionEnd(input);
    await screen.findByTestId("composer-chip");
    expect(input).toHaveValue("my clip.mp4你");
  });

  it("ignores an inspection reply after the workspace scope changes", async () => {
    let complete!: (attachment: typeof local) => void;
    const inspect = () => new Promise<typeof local>((resolve) => { complete = resolve; });
    const view = render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={inspect} workspaceScope={{ project_path: "C:\\project", access_mode: "full" }} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    view.rerender(<ThreadComposer onSend={vi.fn()} onInspectAttachment={inspect} workspaceScope={{ project_path: "C:\\project", access_mode: "restricted" }} />);
    await act(async () => complete(local));
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(input).toHaveValue(local.path);
    expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled();
  });

  it("keeps mixed local and uploaded attachment order across draft remounts", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    onTestFinished(() => revoke.mockRestore());
    encodeImage.mockImplementation(async (file) => resolveReady(file));
    const firstLocal = { ...local, path: "C:\\project\\first.png", name: "first.png", kind: "image" as const, mime: "image/png" };
    const lastLocal = { ...firstLocal, path: "C:\\project\\last.png", name: "last.png" };
    const inspect = vi.fn().mockResolvedValueOnce(firstLocal).mockResolvedValueOnce(lastLocal);
    const store = new ComposerDraftStore();
    const onSend = vi.fn();
    const composer = () => <ThreadComposer draftKey="mixed-order" draftStore={store} onSend={onSend} onInspectAttachment={inspect} />;
    const view = render(composer());
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => firstLocal.path } });
    await screen.findByRole("img", { name: firstLocal.name });
    fireEvent.change(input.closest("form")!.querySelector('input[type="file"]')!, { target: { files: [pngFile("middle.png")] } });
    const upload = await screen.findByRole("img", { name: "middle.png" });
    const originalPreview = upload.getAttribute("src");
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => lastLocal.path } });
    await screen.findByRole("img", { name: lastLocal.name });
    fireEvent.change(input, { target: { value: "compare the first, second and third images" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    expect(screen.getAllByRole("img").map((image) => image.getAttribute("alt"))).toEqual([
      "first.png", "middle.png", "last.png",
    ]);
    view.unmount();
    expect(revoke).toHaveBeenCalledWith(originalPreview);
    expect(revoke).not.toHaveBeenCalledWith(firstLocal.url);
    render(composer());
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    fireEvent.keyDown(screen.getByLabelText(/message input/i), { key: "Enter" });
    expect(onSend.mock.calls[0][1].map((item: { media: { name: string } }) => item.media.name)).toEqual([
      "first.png", "middle.png", "last.png",
    ]);
  });

  it.each([
    [400, "Unsupported attachment MIME"],
    [404, "file not found"],
    [null, "gateway request timed out"],
  ] as const)("silently retains pasted text when inspection fails (%s)", async (status, message) => {
    let reject!: (error: Error) => void;
    const inspect = vi.fn(() => new Promise<typeof local>((_, fail) => { reject = fail; }));
    const onSend = vi.fn();
    const path = "C:\\project\\example.py";
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Read OLD, please" } });
    input.setSelectionRange(5, 8);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } });
    expect(inspect).toHaveBeenCalledWith(path);
    expect(input).toHaveValue(`Read ${path}, please`);
    fireEvent.change(input, { target: { value: `Read ${path}, please quickly` } });
    await act(async () => reject(Object.assign(new Error(message), { status })));
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    expect(input).toHaveValue(`Read ${path}, please quickly`);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith(`Read ${path}, please quickly`, undefined, undefined);
    for (const text of ["some pasted text", "look at ./missing.mp4 please", "https://host/clip.mp4", "const path = './clip.mp4'", "line one\n./clip.mp4"]) {
      fireEvent.paste(input, {
        clipboardData: {
          files: [],
          items: [
            {
              kind: "string",
              type: "text/plain",
              getAsFile: () => null,
            },
          ],
          types: ["text/plain"],
          getData: () => text,
        },
      });
    }
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(encodeImage).not.toHaveBeenCalled();
  });

  it("shows a lightweight info toast and retains plain text when a pasted path is outside the workspace (403)", async () => {
    const inspect = vi.fn().mockRejectedValue(Object.assign(new Error("file is outside the current workspace"), { status: 403 }));
    const onSend = vi.fn();
    const path = "/etc/hosts";
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />, { wrapper: ToastProvider });
    const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } });
    expect(inspect).toHaveBeenCalledWith(path);
    expect(input).toHaveValue(path);
    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent("Path is outside the current workspace; kept as plain text.");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith(path, undefined, undefined);
  });

  it("keeps the path as text when the local attachment quota is full", async () => {
    const second = { ...local, path: "C:\\project\\second.mp4", name: "second.mp4" };
    const inspect = vi.fn().mockResolvedValueOnce(local).mockResolvedValueOnce(second);
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
    await screen.findByRole("button", { name: local.name });
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => second.path } });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    expect(input).toHaveValue(local.name + second.path);
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe("[Video #1: my clip.mp4]" + second.path);
    expect(onSend.mock.calls[0][1][0].media).toEqual({ path: local.path, name: local.name });
  });

  it("does not charge large local documents against a picked document's upload budget", async () => {
    const onSend = vi.fn();
    const document = { ...local, path: "C:\\project\\large.pdf", name: "large.pdf", mime: "application/pdf", kind: "file" as const, size: 64 * 1024 * 1024 + 1 };
    render(<ThreadComposer onSend={onSend} onInspectAttachment={vi.fn().mockResolvedValue(document)} ingressLimits={ingressLimits({ maxFileBytes: 8, maxTotalBytes: 8 })} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => document.path } });
    await screen.findByRole("button", { name: document.name });
    const picker = input.closest("form")!.querySelector('input[type="file"]')!;
    fireEvent.change(picker, { target: { files: [pdfFile("upload.pdf", 8)] } });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("[File #1: large.pdf]", [
      expect.objectContaining({ media: { path: document.path, name: document.name } }),
      expect.objectContaining({ media: expect.objectContaining({ name: "upload.pdf", data_url: expect.any(String) }) }),
    ], undefined);
  });

  it("explains the size and limit of a rejected browser video without losing the draft", () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} />, { wrapper: ToastProvider });
    const input = screen.getByLabelText(/message input/i);
    fireEvent.change(input, { target: { value: "keep this text" } });
    const file = new File([new Uint8Array(21 * 1024 * 1024)], "large.mp4", { type: "video/mp4" });
    fireEvent.change(input.closest("form")!.querySelector('input[type="file"]')!, { target: { files: [file] } });
    expect(screen.getByRole("alert")).toHaveTextContent("21.0 MiB");
    expect(screen.getByRole("alert")).toHaveTextContent("20.0 MiB");
    expect(input).toHaveValue("keep this text");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("uploads picked video bytes with the existing independent video size/count allowance", async () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} ingressLimits={ingressLimits({ maxFileBytes: 3 })} />);
    const input = screen.getByLabelText(/message input/i);
    const picker = input.closest("form")!.querySelector('input[type="file"]')!;
    fireEvent.change(picker, { target: { files: [new File(["movie"], "clip.mov", { type: "" })] } });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend.mock.calls[0][1][0].media).toEqual({ data_url: `data:video/quicktime;base64,${btoa("movie")}`, name: "clip.mov" });
  });
});
