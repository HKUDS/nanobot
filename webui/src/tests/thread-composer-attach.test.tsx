import {
  act,
  cleanup,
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

const encodeImage = vi.fn<(file: File, options?: { maxBytes?: number }) => Promise<EncodeResponse>>();

vi.mock("@/lib/imageEncode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/imageEncode")>();
  return {
    ...actual,
    encodeImage: (file: File, options?: { maxBytes?: number }) => encodeImage(file, options),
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
  if (!(globalThis.URL as unknown as { createObjectURL?: unknown }).createObjectURL) {
    (globalThis.URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL =
      () => `blob:mock/${++id}`;
  }
  if (!(globalThis.URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL) {
    (globalThis.URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL =
      () => {};
  }
});

function resetAttachTest() {
  cleanup();
  encodeImage.mockReset();
}

describe("ThreadComposer — attachments", () => {
  it("blocks image sends when image input is off, opens preset, and pauses already queued images", async () => {
    for (const isStreaming of [false, true]) {
      resetAttachTest();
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

      expect(screen.getByRole("alert"), `streaming=${isStreaming}`).toHaveTextContent("Image input is off for this preset");
      expect(onSend, `streaming=${isStreaming}`).not.toHaveBeenCalled();
      expect(textarea, `streaming=${isStreaming}`).toHaveValue("Please describe this");
      expect(screen.getByTestId("composer-chip"), `streaming=${isStreaming}`).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "View preset" }));
      expect(onInspectImagePreset, `streaming=${isStreaming}`).toHaveBeenCalledOnce();

      rerender(renderComposer(false));
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onSend, `streaming=${isStreaming}`).toHaveBeenCalledWith("Please describe this", [expect.objectContaining({
        preview: expect.objectContaining({ name: file.name, kind: "image" }),
      })], undefined);
    }

    resetAttachTest();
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

  it("previews picked images and files, removes chosen chips, sends PDFs when images are blocked, and normalizes CSV MIME", async () => {
    const user = userEvent.setup();
    const file = pngFile("a.png", 100);
    encodeImage.mockResolvedValueOnce({ ...resolveReady(file), normalized: true, bytes: 50 });
    const onImgSend = vi.fn();
    render(<ThreadComposer onSend={onImgSend} />);
    const imgInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(imgInput, { target: { files: [file] } }); });
    expect(screen.getByRole("img", { name: "a.png" })).toHaveAttribute("src", expect.stringContaining("blob:"));
    await user.hover(screen.getByRole("button", { name: "a.png" }));
    const details = await screen.findByRole("tooltip");
    expect(details).toHaveTextContent("a.png");
    expect(details).toHaveTextContent("100 B → 50 B (auto)");
    expect(screen.getByRole("button", { name: "Remove attachment" })).toHaveAccessibleDescription("a.png");
    const imgTextarea = screen.getByLabelText(/message input/i);
    fireEvent.change(imgTextarea, { target: { value: "hi" } });
    fireEvent.keyDown(imgTextarea, { key: "Enter" });
    expect(onImgSend).toHaveBeenCalledTimes(1);
    const [imgContent, images] = onImgSend.mock.calls[0];
    expect(imgContent).toBe("hi");
    expect(images).toHaveLength(1);
    expect(images[0].media.data_url).toContain("data:image/png;base64,");
    expect(images[0].media.name).toBe("a.png");

    resetAttachTest();
    const first = new File(['{"theme":"light"}'], "render-config.json", { type: "application/json" });
    const second = new File(['{"theme":"dark"}'], "another-config.json", { type: "application/json" });
    const onJsonSend = vi.fn();
    render(<ThreadComposer onSend={onJsonSend} />);
    const jsonTextarea = screen.getByLabelText(/message input/i);
    const jsonInput = jsonTextarea.closest("form")!.querySelector('input[type="file"]')!;
    await act(async () => fireEvent.change(jsonInput, { target: { files: [first, second] } }));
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
    fireEvent.keyDown(jsonTextarea, { key: "Enter" });
    expect(onJsonSend.mock.calls[0][1].map((attachment: { media: { name: string } }) => attachment.media.name)).toEqual([first.name]);

    resetAttachTest();
    const onPdfSend = vi.fn();
    render(<ThreadComposer onSend={onPdfSend} imageInputBlocked />);
    const pdfInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(pdfInput, { target: { files: [pdfFile()] } }); });
    await waitFor(() => expect(screen.getByTestId("composer-chip")).toHaveTextContent("pdf"));
    const pdfTextarea = screen.getByLabelText(/message input/i);
    fireEvent.change(pdfTextarea, { target: { value: "summarize" } });
    fireEvent.keyDown(pdfTextarea, { key: "Enter" });
    expect(encodeImage).not.toHaveBeenCalled();
    const [pdfContent, pdfAttachments] = onPdfSend.mock.calls[0];
    expect(pdfContent).toBe("summarize");
    expect(pdfAttachments).toHaveLength(1);
    expect(pdfAttachments[0].media.data_url).toContain("data:application/pdf;base64,");
    expect(pdfAttachments[0].media.name).toBe("report.pdf");
    expect(pdfAttachments[0].preview.kind).toBe("file");

    for (const browserMime of ["application/vnd.ms-excel", "image/png"]) {
      resetAttachTest();
      const csv = csvFile("report.csv", browserMime);
      const onCsvSend = vi.fn();
      render(<ThreadComposer onSend={onCsvSend} />);
      const csvInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => { fireEvent.change(csvInput, { target: { files: [csv] } }); });
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "report.csv" }), browserMime).toHaveAccessibleDescription(expect.stringContaining("B")),
      );
      const csvTextarea = screen.getByLabelText(/message input/i);
      fireEvent.change(csvTextarea, { target: { value: "summarize" } });
      fireEvent.keyDown(csvTextarea, { key: "Enter" });
      const [, attachments] = onCsvSend.mock.calls[0];
      expect(attachments[0].media.data_url, browserMime).toMatch(/^data:text\/csv;base64,/);
      expect(encodeImage, browserMime).not.toHaveBeenCalled();
    }
  });

  it("enforces empty-file, per-file, total-attachment, frame-exemption, and text-byte ingress limits", async () => {
    const emptyFile = new File([], "empty.csv", { type: "application/vnd.ms-excel" });
    const onEmptySend = vi.fn();
    render(<ThreadComposer onSend={onEmptySend} />, { wrapper: ToastProvider });
    const emptyInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(emptyInput, { target: { files: [emptyFile] } }); });
    const emptyAlert = screen.getByRole("alert");
    expect(emptyAlert.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(emptyAlert).toHaveTextContent("Empty files cannot be attached");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(encodeImage).not.toHaveBeenCalled();
    expect(onEmptySend).not.toHaveBeenCalled();

    resetAttachTest();
    render(<ThreadComposer onSend={vi.fn()} />, { wrapper: ToastProvider });
    const bigInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(bigInput, { target: { files: [pdfFile("oversized.pdf", 6 * 1024 * 1024 + 1)] } }); });
    expect(screen.getByRole("alert")).toHaveTextContent("File is too large");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();

    resetAttachTest();
    render(<ThreadComposer onSend={vi.fn()} ingressLimits={ingressLimits({ maxFrameBytes: 1024 * 1024 })} />);
    const frameInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(frameInput, { target: { files: [pdfFile("first.pdf", 400 * 1024), pdfFile("second.pdf", 400 * 1024)] } });
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "first.pdf" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "second.pdf" })).toBeInTheDocument();

    resetAttachTest();
    render(<ThreadComposer onSend={vi.fn()} ingressLimits={ingressLimits({ maxTotalBytes: 700 * 1024 })} />, { wrapper: ToastProvider });
    const totalInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(totalInput, { target: { files: [pdfFile("first.pdf", 400 * 1024), pdfFile("second.pdf", 400 * 1024)] } });
    });
    expect(screen.getByRole("alert")).toHaveTextContent("The attachments exceed the total size limit");
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(1);

    resetAttachTest();
    const onTextSend = vi.fn();
    render(<ThreadComposer onSend={onTextSend} ingressLimits={ingressLimits({ maxTextBytes: 4 })} />, { wrapper: ToastProvider });
    const textarea = screen.getByLabelText(/message input/i);
    fireEvent.change(textarea, { target: { value: "你好" } });
    const byteAlert = screen.getByRole("alert");
    expect(byteAlert).toHaveTextContent("6 / 4 B, shorten text or attach as a file");
    expect(byteAlert.closest("[data-toast-tone]")).toBeNull();
    expect(textarea).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send message" })).toHaveAccessibleDescription("Message exceeds 4 B limit");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(onTextSend).not.toHaveBeenCalled();
  });

  it("accepts pasted/dropped documents, blocks send while encoding, and surfaces encoding errors inline", async () => {
    const pasted = pdfFile("pasted.pdf");
    const dropped = pdfFile("dropped.pdf");
    render(<ThreadComposer onSend={vi.fn()} />);
    const textarea = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    const form = textarea.closest("form")!;
    await act(async () => {
      fireEvent.paste(textarea, {
        clipboardData: {
          files: [pasted],
          items: [{ kind: "file", type: pasted.type, getAsFile: () => pasted }],
          types: ["Files"],
          getData: () => "",
        },
      });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "pasted.pdf" })).toBeInTheDocument());
    const firstReference = textarea.value;
    expect(firstReference).toMatch(/#1$/);
    await act(async () => {
      fireEvent.drop(form, {
        dataTransfer: { files: [dropped], items: [], types: ["Files"], dropEffect: "copy" },
      });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "dropped.pdf" })).toBeInTheDocument());
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(2);
    expect(textarea).toHaveValue(firstReference);
    expect(encodeImage).not.toHaveBeenCalled();

    resetAttachTest();
    const slowFile = pngFile("slow.png");
    let resolveEncode: (r: EncodeResponse) => void = () => {};
    encodeImage.mockReturnValueOnce(new Promise((r) => { resolveEncode = r; }));
    const onSlowSend = vi.fn();
    render(<ThreadComposer onSend={onSlowSend} />);
    const slowInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(slowInput, { target: { files: [slowFile] } }); });
    expect(screen.getByRole("img", { name: "slow.png" })).toBeInTheDocument();
    expect(screen.getByLabelText("Encoding")).toBeInTheDocument();
    const slowTextarea = screen.getByLabelText(/message input/i);
    fireEvent.change(slowTextarea, { target: { value: "hello" } });
    fireEvent.keyDown(slowTextarea, { key: "Enter" });
    expect(onSlowSend).not.toHaveBeenCalled();
    await act(async () => { resolveEncode(resolveReady(slowFile)); await Promise.resolve(); });
    fireEvent.keyDown(slowTextarea, { key: "Enter" });
    expect(onSlowSend).toHaveBeenCalledTimes(1);

    resetAttachTest();
    const badFile = pngFile("bad.png");
    encodeImage.mockResolvedValueOnce({ id: "stub", ok: false, reason: "decode_failed" } as EncodeResponse);
    const onBadSend = vi.fn();
    render(<ThreadComposer onSend={onBadSend} />);
    const badInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(badInput, { target: { files: [badFile] } }); });
    await waitFor(() => { expect(screen.getByTestId("composer-chip").textContent ?? "").toMatch(/decode|image/i); });
    const badTextarea = screen.getByLabelText(/message input/i);
    fireEvent.change(badTextarea, { target: { value: "hi" } });
    fireEvent.keyDown(badTextarea, { key: "Enter" });
    expect(onBadSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment" }));
    fireEvent.keyDown(badTextarea, { key: "Enter" });
    expect(onBadSend).toHaveBeenCalledWith("hi", undefined, undefined);
  });

  it("shows an inline 64 KB byte counter near the limit, alerts over limit, and recovers live when trimmed", () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} />, { wrapper: ToastProvider });
    const textarea = screen.getByLabelText(/message input/i);
    const sendButton = () => screen.getByRole("button", { name: "Send message" });

    fireEvent.change(textarea, { target: { value: "a".repeat(50_000) } });
    expect(screen.queryByTestId("composer-byte-counter")).not.toBeInTheDocument();
    expect(textarea).not.toHaveAttribute("aria-invalid");
    expect(sendButton()).toBeEnabled();

    fireEvent.change(textarea, { target: { value: "a".repeat(55_500) } });
    const nearCounter = screen.getByTestId("composer-byte-counter");
    expect(nearCounter).toHaveTextContent("54.2 / 64 KB");
    expect(nearCounter).not.toHaveAttribute("role", "alert");
    expect(textarea).toHaveAttribute("aria-describedby", nearCounter.id);
    expect(textarea).not.toHaveAttribute("aria-invalid");
    expect(sendButton()).toBeEnabled();

    fireEvent.change(textarea, { target: { value: "a".repeat(65_536) } });
    expect(screen.getByTestId("composer-byte-counter")).toHaveTextContent("64.0 / 64 KB");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(sendButton()).toBeEnabled();

    fireEvent.change(textarea, { target: { value: "a".repeat(65_537) } });
    const edgeAlert = screen.getByRole("alert");
    expect(edgeAlert).toHaveTextContent("64.1 / 64 KB, shorten text or attach as a file");
    expect(edgeAlert.closest("[data-toast-tone]")).toBeNull();
    expect(textarea).toHaveAttribute("aria-invalid", "true");
    expect(textarea).toHaveAttribute("aria-describedby", edgeAlert.id);
    expect(sendButton()).toBeDisabled();
    expect(sendButton()).toHaveAccessibleDescription("Message exceeds 64 KB limit");

    fireEvent.change(textarea, { target: { value: "a".repeat(80_282) } });
    expect(screen.getByRole("alert")).toHaveTextContent("78.4 / 64 KB, shorten text or attach as a file");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    fireEvent.change(textarea, { target: { value: "你".repeat(21_846) } });
    expect(screen.getByRole("alert")).toHaveTextContent("64.1 / 64 KB, shorten text or attach as a file");
    expect(sendButton()).toBeDisabled();

    fireEvent.change(textarea, { target: { value: "a".repeat(55_500) } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-byte-counter")).toHaveTextContent("54.2 / 64 KB");
    expect(textarea).not.toHaveAttribute("aria-invalid");
    expect(sendButton()).toBeEnabled();

    fireEvent.change(textarea, { target: { value: "trimmed draft" } });
    expect(screen.queryByTestId("composer-byte-counter")).not.toBeInTheDocument();
    expect(textarea).not.toHaveAttribute("aria-describedby");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("trimmed draft", undefined, undefined);
  });

  it("explains disabled Send states for encoding attachments, failed attachments, and oversized messages on hover and focus", async () => {
    const user = userEvent.setup();
    const slowFile = pngFile("slow.png");
    let resolveEncode: (r: EncodeResponse) => void = () => {};
    encodeImage.mockReturnValueOnce(new Promise((r) => { resolveEncode = r; }));
    render(<ThreadComposer onSend={vi.fn()} />);
    const fileInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(fileInput, { target: { files: [slowFile] } }); });

    const encodingSend = screen.getByRole("button", { name: "Send message" });
    expect(encodingSend).toBeDisabled();
    expect(encodingSend).toHaveAccessibleDescription("Processing attachments...");
    const encodingTrigger = screen.getByTestId("composer-send-disabled-trigger");
    expect(encodingTrigger).toHaveAttribute("tabindex", "0");
    expect(encodingTrigger).toHaveAccessibleDescription("Processing attachments...");
    fireEvent.focus(encodingTrigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Processing attachments...");
    fireEvent.blur(encodingTrigger);
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());

    await act(async () => { resolveEncode(resolveReady(slowFile)); await Promise.resolve(); });
    expect(screen.queryByTestId("composer-send-disabled-trigger")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();

    resetAttachTest();
    const badFile = pngFile("bad.png");
    encodeImage.mockResolvedValueOnce({ id: "stub", ok: false, reason: "decode_failed" } as EncodeResponse);
    render(<ThreadComposer onSend={vi.fn()} />);
    const badInput = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => { fireEvent.change(badInput, { target: { files: [badFile] } }); });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send message" })).toHaveAccessibleDescription("Remove failed attachment before sending"),
    );

    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    const failedTrigger = screen.getByTestId("composer-send-disabled-trigger");
    await user.hover(failedTrigger);
    expect(await screen.findByRole("tooltip", {}, { timeout: 2500 })).toHaveTextContent("Remove failed attachment before sending");
    await user.keyboard("{Escape}");

    resetAttachTest();
    render(<ThreadComposer onSend={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/message input/i), { target: { value: "a".repeat(65_537) } });
    const overLimitSend = screen.getByRole("button", { name: "Send message" });
    expect(overLimitSend).toBeDisabled();
    expect(overLimitSend).toHaveAccessibleDescription("Message exceeds 64 KB limit");
    const overLimitTrigger = screen.getByTestId("composer-send-disabled-trigger");
    fireEvent.focus(overLimitTrigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Message exceeds 64 KB limit");
    fireEvent.blur(overLimitTrigger);
  });
});


describe("local attachment paths and video ingress", () => {
  const local = { path: "C:\\project\\my clip.mp4", name: "my clip.mp4", size: 12,
    mime: "video/mp4", kind: "video" as const, url: "/api/media/sig/local" };

  it("tracks namesake inline paste sites across order, removal, and caret movement during async inspection", async () => {
    const onOrderSend = vi.fn();
    const inspectChart = async (path: string) => ({
      path, name: "chart.png", kind: "image" as const, mime: "image/png", size: 12, url: "",
    });
    render(<ThreadComposer onSend={onOrderSend} onInspectAttachment={inspectChart} />);
    const orderInput = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.change(orderInput, { target: { value: "Edit ; keep ." } });
    for (const [offset, path] of [[12, "./before/chart.png"], [5, "./after/chart.png"]] as const) {
      orderInput.setSelectionRange(offset, offset);
      await act(async () => { fireEvent.paste(orderInput, { clipboardData: { items: [], getData: () => path } }); });
    }
    expect(orderInput).toHaveValue("Edit chart.png; keep chart.png.");
    fireEvent.keyDown(orderInput, { key: "Enter" });
    expect(onOrderSend.mock.calls[0][0]).toBe("Edit [Image #2: chart.png]; keep [Image #1: chart.png].");
    expect(onOrderSend.mock.calls[0][1].map((item: { media: { path: string } }) => item.media.path))
      .toEqual(["./before/chart.png", "./after/chart.png"]);

    resetAttachTest();
    const onRemoveSend = vi.fn();
    render(<ThreadComposer onSend={onRemoveSend} onInspectAttachment={async (path) => ({
      path, name: "report.csv", kind: "file", mime: "text/csv", url: "", size: 12,
    })} />);
    const removeInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(removeInput, { target: { value: "Literal report.csv; old: ; new: ." } });
    for (const [before, path] of [["; new:", "./old/report.csv"], [".", "./new/report.csv"]]) {
      const offset = removeInput.value.lastIndexOf(before);
      removeInput.setSelectionRange(offset, offset);
      await act(async () => { fireEvent.paste(removeInput, { clipboardData: { items: [], getData: () => path } }); });
    }
    fireEvent.click(within(screen.getAllByTestId("composer-chip")[0]).getByRole("button", { name: "Remove attachment" }));
    fireEvent.keyDown(removeInput, { key: "Enter" });
    expect(onRemoveSend.mock.calls[0][0]).toBe("Literal report.csv; old: ; new: [File #1: report.csv].");
    expect(onRemoveSend.mock.calls[0][1][0].media.path).toBe("./new/report.csv");

    resetAttachTest();
    const onCaretSend = vi.fn();
    let finish!: () => void;
    render(<ThreadComposer onSend={onCaretSend} onInspectAttachment={async path => {
      if (path.includes("edit/")) await new Promise<void>(resolve => { finish = resolve; });
      return { path, name: "chart.png", kind: "image", mime: "image/png", url: "", size: 12 };
    }} />);
    const caretInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(caretInput, { target: { value: "Keep ; edit ." } });
    for (const [offset, path] of [[5, "./keep/chart.png"], [21, "./edit/chart.png"]] as const) {
      caretInput.setSelectionRange(offset, offset);
      await act(async () => { fireEvent.paste(caretInput, { clipboardData: { items: [], getData: () => path } }); });
    }
    caretInput.setSelectionRange(0, 0);
    await act(async () => finish());
    expect(caretInput.selectionStart).toBe(0);
    fireEvent.keyDown(caretInput, { key: "Enter" });
    expect(onCaretSend.mock.calls[0][0]).toBe("Keep [Image #1: chart.png]; edit [Image #2: chart.png].");
  });

  it("preserves literal paths for bang commands and across undo of pending pastes or removed chips", async () => {
    const bangInspect = vi.fn().mockResolvedValue(local);
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={bangInspect} />);
    const bangInput = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.change(bangInput, { target: { value: "!cat " } });
    bangInput.setSelectionRange(5, 5);
    const bangEvent = createEvent.paste(bangInput, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent(bangInput, bangEvent);
    expect(bangEvent.defaultPrevented).toBe(false);
    expect(bangInspect).not.toHaveBeenCalled();

    resetAttachTest();
    let finishUndo!: (file: typeof local) => void;
    const onUndoSend = vi.fn();
    render(<ThreadComposer onSend={onUndoSend} onInspectAttachment={() => new Promise(resolve => { finishUndo = resolve; })} />);
    const undoInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(undoInput, { target: { value: local.path + " stays literal" } });
    undoInput.setSelectionRange(0, 0);
    fireEvent.paste(undoInput, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent.keyDown(undoInput, { key: "z", ctrlKey: true });
    await act(async () => finishUndo(local));
    fireEvent.keyDown(undoInput, { key: "Enter" });
    expect(onUndoSend).toHaveBeenCalledWith(local.path + " stays literal", undefined, undefined);

    resetAttachTest();
    let completeBang!: (attachment: typeof local) => void;
    const onBangSend = vi.fn();
    render(<ThreadComposer onSend={onBangSend} onInspectAttachment={() => new Promise((resolve) => { completeBang = resolve; })} />);
    const convertInput = screen.getByLabelText(/message input/i);
    fireEvent.paste(convertInput, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent.change(convertInput, { target: { value: `!${local.path}` } });
    await act(async () => completeBang(local));
    expect(convertInput).toHaveValue(`!${local.path}`);
    fireEvent.keyDown(convertInput, { key: "Enter" });
    expect(onBangSend).toHaveBeenCalledWith(`!${local.path}`, undefined, { sideChannel: true, userShell: true });

    resetAttachTest();
    const onReviveSend = vi.fn();
    render(<ThreadComposer onSend={onReviveSend} onInspectAttachment={async () => local} />);
    const reviveInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    const paste = async () => act(async () => { fireEvent.paste(reviveInput, { clipboardData: { items: [], getData: () => local.path } }); });
    fireEvent.change(reviveInput, { target: { value: "First: , second: ." } });
    reviveInput.setSelectionRange(7, 7);
    await paste();
    fireEvent.click(within(screen.getByTestId("composer-chip")).getByRole("button", { name: "Remove attachment" }));
    fireEvent.keyDown(reviveInput, { key: "z", ctrlKey: true });
    expect(reviveInput).toHaveValue("First: my clip.mp4, second: .");
    reviveInput.setSelectionRange(reviveInput.value.length - 1, reviveInput.value.length - 1);
    await paste();
    fireEvent.keyDown(reviveInput, { key: "Enter" });
    expect(onReviveSend.mock.calls[0][0]).toBe("First: my clip.mp4, second: [Video #1: my clip.mp4].");
  });

  it("handles borrowed video refs, concurrent text edits, toolbar focus, IME composition, and workspace scope changes", async () => {
    const inspectLarge = vi.fn().mockResolvedValue({ ...local, size: 64 * 1024 * 1024 + 1 });
    const onLargeSend = vi.fn();
    render(<ThreadComposer onSend={onLargeSend} onInspectAttachment={inspectLarge} />);
    const largeInput = screen.getByLabelText(/message input/i);
    fireEvent.change(largeInput, { target: { value: "keep this " } });
    (largeInput as HTMLTextAreaElement).setSelectionRange(10, 10);
    fireEvent.paste(largeInput, { clipboardData: { items: [], getData: () => '"C:\\project\\my clip.mp4"' } });
    await waitFor(() => expect(screen.getByRole("button", { name: "my clip.mp4" })).toBeInTheDocument());
    expect(largeInput).toHaveValue("keep this my clip.mp4");
    expect(inspectLarge).toHaveBeenCalledWith(local.path);
    fireEvent.keyDown(largeInput, { key: "Enter" });
    expect(onLargeSend.mock.calls[0][1][0].media).toEqual({ path: local.path, name: local.name });

    for (const edit of ["append", "prepend"] as const) {
      resetAttachTest();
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
      expect(input, edit).toHaveValue(typed.replace(local.path, local.name));
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend.mock.calls[0][0], edit).toBe(typed.replace(local.path, "[Video #1: my clip.mp4]"));
      expect(onSend.mock.calls[0][1][0].media, edit).toEqual({ path: local.path, name: local.name });
    }

    for (const edit of ["edit", "remove"] as const) {
      resetAttachTest();
      let complete!: (attachment: typeof local) => void;
      render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={() => new Promise((resolve) => { complete = resolve; })} />);
      const input = screen.getByLabelText(/message input/i);
      fireEvent.paste(input, { clipboardData: { items: [], getData: () => local.path } });
      const typed = edit === "edit" ? local.path.replace("clip", "other") : "keep my new text";
      fireEvent.change(input, { target: { value: typed } });
      await act(async () => complete(local));
      expect(screen.queryByTestId("composer-chip"), edit).not.toBeInTheDocument();
      expect(input, edit).toHaveValue(typed);
      expect(screen.getByRole("button", { name: /send message/i }), edit).toBeEnabled();
    }

    resetAttachTest();
    let completeFocus!: (attachment: typeof local) => void;
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={() => new Promise((resolve) => { completeFocus = resolve; })} />);
    const focusInput = screen.getByLabelText(/message input/i);
    await waitFor(() => expect(focusInput).toHaveFocus());
    fireEvent.paste(focusInput, { clipboardData: { items: [], getData: () => local.path } });
    const attach = screen.getByRole("button", { name: /attach/i });
    attach.focus();
    expect(attach).toHaveFocus();
    await act(async () => completeFocus(local));
    await screen.findByTestId("composer-chip");
    expect(attach).toHaveFocus();

    resetAttachTest();
    let completeIme!: (attachment: typeof local) => void;
    render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={() => new Promise((resolve) => { completeIme = resolve; })} />);
    const imeInput = screen.getByLabelText(/message input/i);
    fireEvent.paste(imeInput, { clipboardData: { items: [], getData: () => local.path } });
    fireEvent.compositionStart(imeInput);
    fireEvent.change(imeInput, { target: { value: `${local.path}你` } });
    await act(async () => completeIme(local));
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    fireEvent.compositionEnd(imeInput);
    await screen.findByTestId("composer-chip");
    expect(imeInput).toHaveValue("my clip.mp4你");

    resetAttachTest();
    let completeScope!: (attachment: typeof local) => void;
    const inspectScope = () => new Promise<typeof local>((resolve) => { completeScope = resolve; });
    const scopeView = render(<ThreadComposer onSend={vi.fn()} onInspectAttachment={inspectScope} workspaceScope={{ project_path: "C:\\project", access_mode: "full" }} />);
    const scopeInput = screen.getByLabelText(/message input/i);
    fireEvent.paste(scopeInput, { clipboardData: { items: [], getData: () => local.path } });
    scopeView.rerender(<ThreadComposer onSend={vi.fn()} onInspectAttachment={inspectScope} workspaceScope={{ project_path: "C:\\project", access_mode: "restricted" }} />);
    await act(async () => completeScope(local));
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    expect(scopeInput).toHaveValue(local.path);
    expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled();
  });

  it("binds pasted screenshots by identity through undo, draft remount and removal", async () => {
    const store = new ComposerDraftStore();
    const onSend = vi.fn();
    encodeImage.mockImplementation(async file => resolveReady(file));
    const composer = <ThreadComposer draftKey="shots" draftStore={store} onSend={onSend} />;
    const view = render(composer);
    const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "改成，保留。" } });
    for (const offset of [5, 2]) {
      input.setSelectionRange(offset, offset);
      const clipboardData = { items: [{ kind: "file", getAsFile: () => pngFile("image.png") }] };
      await act(async () => { fireEvent.paste(input, { clipboardData }); });
    }
    expect(input.value).toMatch(/改成.*#2，保留.*#1。/);
    fireEvent.keyDown(input, { key: "z", ctrlKey: true });
    expect(input.value).toMatch(/改成，保留.*#1。/);
    fireEvent.keyDown(input, { key: "z", ctrlKey: true, shiftKey: true });
    view.unmount();
    render(composer);
    const restored = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    expect(restored.value).toMatch(/改成.*#2，保留.*#1。/);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove attachment" })[0]);
    expect(restored.value).toMatch(/改成.*#1，保留。/);
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    fireEvent.keyDown(restored, { key: "Enter" });
    expect(onSend.mock.calls[0][0]).toBe("改成[Image #1]，保留。");
    expect(onSend.mock.calls[0][1]).toHaveLength(1);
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

  it("handles inspection errors, workspace 403 toast, quotas, upload budgets, and browser video ingress", async () => {
    for (const [status, message] of [
      [400, "Unsupported attachment MIME"],
      [404, "file not found"],
      [null, "gateway request timed out"],
    ] as const) {
      resetAttachTest();
      let reject!: (error: Error) => void;
      const inspect = vi.fn(() => new Promise<typeof local>((_, fail) => { reject = fail; }));
      const onSend = vi.fn();
      const path = "C:\\project\\example.py";
      render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
      const input = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "Read OLD, please" } });
      input.setSelectionRange(5, 8);
      fireEvent.paste(input, { clipboardData: { items: [], getData: () => path } });
      expect(inspect, String(status)).toHaveBeenCalledWith(path);
      expect(input, String(status)).toHaveValue(`Read ${path}, please`);
      fireEvent.change(input, { target: { value: `Read ${path}, please quickly` } });
      await act(async () => reject(Object.assign(new Error(message), { status })));
      await waitFor(() => expect(screen.getByRole("button", { name: /send message/i }), String(status)).toBeEnabled());
      expect(input, String(status)).toHaveValue(`Read ${path}, please quickly`);
      expect(screen.queryByRole("alert"), String(status)).not.toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend, String(status)).toHaveBeenCalledWith(`Read ${path}, please quickly`, undefined, undefined);
      for (const text of ["some pasted text", "look at ./missing.mp4 please", "https://host/clip.mp4", "const path = './clip.mp4'", "line one\n./clip.mp4"]) {
        fireEvent.paste(input, {
          clipboardData: {
            files: [],
            items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
            types: ["text/plain"],
            getData: () => text,
          },
        });
      }
      expect(inspect, String(status)).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("composer-chip"), String(status)).not.toBeInTheDocument();
      expect(encodeImage, String(status)).not.toHaveBeenCalled();
    }

    resetAttachTest();
    const inspect403 = vi.fn().mockRejectedValue(Object.assign(new Error("file is outside the current workspace"), { status: 403 }));
    const onSend403 = vi.fn();
    render(<ThreadComposer onSend={onSend403} onInspectAttachment={inspect403} />, { wrapper: ToastProvider });
    const input403 = screen.getByLabelText(/message input/i) as HTMLTextAreaElement;
    fireEvent.paste(input403, { clipboardData: { items: [], getData: () => "/etc/hosts" } });
    expect(inspect403).toHaveBeenCalledWith("/etc/hosts");
    expect(input403).toHaveValue("/etc/hosts");
    expect(await screen.findByRole("status")).toHaveTextContent("Path is outside the current workspace; kept as plain text.");
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
    fireEvent.keyDown(input403, { key: "Enter" });
    expect(onSend403).toHaveBeenCalledWith("/etc/hosts", undefined, undefined);

    resetAttachTest();
    const second = { ...local, path: "C:\\project\\second.mp4", name: "second.mp4" };
    const inspectQuota = vi.fn().mockResolvedValueOnce(local).mockResolvedValueOnce(second);
    const onQuotaSend = vi.fn();
    render(<ThreadComposer onSend={onQuotaSend} onInspectAttachment={inspectQuota} />);
    const quotaInput = screen.getByLabelText(/message input/i);
    fireEvent.paste(quotaInput, { clipboardData: { items: [], getData: () => local.path } });
    await screen.findByRole("button", { name: local.name });
    fireEvent.paste(quotaInput, { clipboardData: { items: [], getData: () => second.path } });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    expect(quotaInput).toHaveValue(local.name + second.path);
    expect(screen.getAllByTestId("composer-chip")).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.keyDown(quotaInput, { key: "Enter" });
    expect(onQuotaSend.mock.calls[0][0]).toBe("[Video #1: my clip.mp4]" + second.path);
    expect(onQuotaSend.mock.calls[0][1][0].media).toEqual({ path: local.path, name: local.name });

    resetAttachTest();
    const onBudgetSend = vi.fn();
    const doc = { ...local, path: "C:\\project\\large.pdf", name: "large.pdf", mime: "application/pdf", kind: "file" as const, size: 64 * 1024 * 1024 + 1 };
    render(<ThreadComposer onSend={onBudgetSend} onInspectAttachment={vi.fn().mockResolvedValue(doc)} ingressLimits={ingressLimits({ maxFileBytes: 8, maxTotalBytes: 8 })} />);
    const budgetInput = screen.getByLabelText(/message input/i);
    fireEvent.paste(budgetInput, { clipboardData: { items: [], getData: () => doc.path } });
    await screen.findByRole("button", { name: doc.name });
    fireEvent.change(budgetInput.closest("form")!.querySelector('input[type="file"]')!, { target: { files: [pdfFile("upload.pdf", 8)] } });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    fireEvent.keyDown(budgetInput, { key: "Enter" });
    expect(onBudgetSend).toHaveBeenCalledWith("[File #1: large.pdf]", [
      expect.objectContaining({ media: { path: doc.path, name: doc.name } }),
      expect.objectContaining({ media: expect.objectContaining({ name: "upload.pdf", data_url: expect.any(String) }) }),
    ], undefined);

    resetAttachTest();
    const onRejectVideo = vi.fn();
    render(<ThreadComposer onSend={onRejectVideo} />, { wrapper: ToastProvider });
    const rejectVideoInput = screen.getByLabelText(/message input/i);
    fireEvent.change(rejectVideoInput, { target: { value: "keep this text" } });
    const largeVideo = new File([new Uint8Array(21 * 1024 * 1024)], "large.mp4", { type: "video/mp4" });
    fireEvent.change(rejectVideoInput.closest("form")!.querySelector('input[type="file"]')!, { target: { files: [largeVideo] } });
    expect(screen.getByRole("alert")).toHaveTextContent("21.0 MiB");
    expect(screen.getByRole("alert")).toHaveTextContent("20.0 MiB");
    expect(rejectVideoInput).toHaveValue("keep this text");
    expect(onRejectVideo).not.toHaveBeenCalled();

    resetAttachTest();
    const onMovSend = vi.fn();
    render(<ThreadComposer onSend={onMovSend} ingressLimits={ingressLimits({ maxFileBytes: 3 })} />);
    const movInput = screen.getByLabelText(/message input/i);
    fireEvent.change(movInput.closest("form")!.querySelector('input[type="file"]')!, {
      target: { files: [new File(["movie"], "clip.mov", { type: "" })] },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled());
    fireEvent.keyDown(movInput, { key: "Enter" });
    expect(onMovSend.mock.calls[0][1][0].media).toEqual({ data_url: `data:video/quicktime;base64,${btoa("movie")}`, name: "clip.mov" });
  });

  it("prevents navigation on unsupported drops, reports batch filenames, honors disabled drag, falls back on image extensions, and forwards maxBytes", async () => {
    render(<ThreadComposer onSend={vi.fn()} />, { wrapper: ToastProvider });
    const form = screen.getByLabelText(/message input/i).closest("form")!;

    const exe = new File(["mz"], "setup.exe", { type: "application/x-msdownload" });
    const zip = new File(["pk"], "archive.zip", { type: "application/zip" });
    const unsupportedDrop = createEvent.drop(form, {
      dataTransfer: { files: [exe, zip], items: [], types: ["Files"] },
    });
    await act(async () => { fireEvent(form, unsupportedDrop); });
    expect(unsupportedDrop.defaultPrevented).toBe(true);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Unsupported file type");
    expect(alert).toHaveTextContent("setup.exe");
    expect(alert).toHaveTextContent("+1");

    resetAttachTest();
    render(<ThreadComposer onSend={vi.fn()} />, { wrapper: ToastProvider });
    const mixedForm = screen.getByLabelText(/message input/i).closest("form")!;
    const goodPdf = pdfFile("notes.pdf");
    const badFile = new File(["bin"], "payload.bin", { type: "application/octet-stream" });
    await act(async () => {
      fireEvent.drop(mixedForm, {
        dataTransfer: { files: [goodPdf, badFile], items: [], types: ["Files"] },
      });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "notes.pdf" })).toBeInTheDocument());
    expect(screen.getByRole("alert")).toHaveTextContent("payload.bin");

    resetAttachTest();
    render(<ThreadComposer onSend={vi.fn()} disabled />, { wrapper: ToastProvider });
    const disabledForm = screen.getByLabelText(/message input/i).closest("form")!;
    const disabledDragOver = createEvent.dragOver(disabledForm, {
      dataTransfer: { types: ["Files"], dropEffect: "copy" },
    });
    fireEvent(disabledForm, disabledDragOver);
    expect(disabledDragOver.defaultPrevented).toBe(true);
    expect(disabledForm.querySelector(".thread-composer-surface")).not.toHaveClass("ring-2");
    const disabledDrop = createEvent.drop(disabledForm, {
      dataTransfer: { files: [pdfFile("ignored.pdf")], items: [], types: ["Files"] },
    });
    await act(async () => { fireEvent(disabledForm, disabledDrop); });
    expect(disabledDrop.defaultPrevented).toBe(true);
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();

    resetAttachTest();
    const customMaxBytes = 2 * 1024 * 1024;
    const extImage = new File([new Uint8Array(12)], "photo.webp", { type: "application/octet-stream" });
    encodeImage.mockResolvedValueOnce(resolveReady(extImage));
    render(
      <ThreadComposer onSend={vi.fn()} ingressLimits={ingressLimits({ maxFileBytes: customMaxBytes })} />,
    );
    const input = screen.getByLabelText(/message input/i).closest("form")!.querySelector('input[type="file"]')!;
    await act(async () => { fireEvent.change(input, { target: { files: [extImage] } }); });
    await waitFor(() => expect(encodeImage).toHaveBeenCalledWith(extImage, { maxBytes: customMaxBytes }));
  });

  it("keeps Send enabled and cancels in-flight path inspection when sending dot-containing pasted tokens like Node.js", async () => {
    let resolveInspect!: (value: typeof local) => void;
    const inspect = vi.fn(() => new Promise<typeof local>((resolve) => { resolveInspect = resolve; }));
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} onInspectAttachment={inspect} />);
    const input = screen.getByLabelText(/message input/i);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => "Node.js" } });
    expect(inspect).toHaveBeenCalledWith("Node.js");
    expect(input).toHaveValue("Node.js");
    expect(screen.getByTestId("composer-path-inspecting")).toBeInTheDocument();
    const sendButton = screen.getByRole("button", { name: /send message/i });
    expect(sendButton).toBeEnabled();

    fireEvent.click(sendButton);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("Node.js", undefined, undefined);
    expect(screen.queryByTestId("composer-path-inspecting")).not.toBeInTheDocument();

    await act(async () => { resolveInspect(local); });
    expect(screen.queryByTestId("composer-chip")).not.toBeInTheDocument();
  });
});
