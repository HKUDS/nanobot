import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestDiagram, type DiagramPalette, type DiagramRequest, type DiagramState } from "@/components/markdown-diagrams/runtime";
import type { DiagramInput, DiagramReply } from "@/components/markdown-diagrams/types";

class RenderWorker {
  static instances: RenderWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() { RenderWorker.instances.push(this); }
  reply(data: DiagramReply) { this.onmessage?.({ data } as MessageEvent); }
}
class DecodedImage {
  static instances: DecodedImage[] = [];
  src = "";
  decoding = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  removeAttribute = vi.fn();
  decode = vi.fn(() => Promise.resolve());
  constructor() { DecodedImage.instances.push(this); }
}
const input: DiagramInput = { source: "flowchart LR\nA --> B", width: 500, fonts: { sans: "sans-serif", mono: "monospace", size: 16 } };
const result: DiagramReply = { kind: "image", template: { content: '<path d="M0 0L20 20"/>', style: "fill:black", width: 100, height: 50, label: "Example" } };
let requests: DiagramRequest[];
function start(source = input.source) {
  const controller = new AbortController();
  const states: DiagramState[] = [];
  const request = requestDiagram({ ...input, source }, controller.signal, (state) => states.push(state));
  requests.push(request);
  request.setDemand("visible");
  return { request, states, controller };
}

function resetScenario() {
  requests.forEach((request) => request.dispose());
  requests = [];
  RenderWorker.instances = [];
  DecodedImage.instances = [];
  vi.clearAllTimers();
  vi.mocked(URL.createObjectURL).mockClear();
  vi.mocked(URL.revokeObjectURL).mockClear();
}

beforeEach(() => {
  requests = [];
  RenderWorker.instances = [];
  DecodedImage.instances = [];
  vi.useFakeTimers();
  vi.stubGlobal("Worker", RenderWorker);
  vi.stubGlobal("Image", DecodedImage);
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:diagram-${DecodedImage.instances.length}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  requests.forEach((request) => request.dispose());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("diagram runtime", () => {
  it("bounds concurrent rendering, prioritizes dialogs, handles timeouts, and retries load failures", () => {
    const jobs = Array.from({ length: 8 }, () => start());
    expect(RenderWorker.instances).toHaveLength(2);
    jobs[7].request.setDemand("dialog");
    jobs[0].controller.abort();
    expect(RenderWorker.instances[0].terminate).toHaveBeenCalledOnce();
    expect(RenderWorker.instances[1].terminate).not.toHaveBeenCalled();
    expect(RenderWorker.instances).toHaveLength(3);
    jobs[7].controller.abort();
    expect(RenderWorker.instances[2].terminate).toHaveBeenCalledOnce();
    resetScenario();

    const timedOut = start();
    const worker = RenderWorker.instances[0];
    const lateReply = worker.onmessage!;
    worker.reply({ kind: "started" });
    vi.advanceTimersByTime(2000);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(timedOut.states.at(-1)).toEqual({ kind: "failed", reason: "deadline" });
    lateReply({ data: result } as MessageEvent);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    resetScenario();

    const loadFailed = start();
    vi.advanceTimersByTime(10_000);
    expect(loadFailed.states.at(-1)).toEqual({ kind: "failed", reason: "load" });
    expect(RenderWorker.instances[0].terminate).toHaveBeenCalledOnce();
    loadFailed.request.setDemand("none");
    loadFailed.request.setDemand("visible");
    expect(loadFailed.states.at(-1)).toEqual({ kind: "failed", reason: "load" });
    expect(RenderWorker.instances).toHaveLength(1);
    loadFailed.request.retry();
    expect(RenderWorker.instances).toHaveLength(2);
  });

  it("decodes before publishing, rebinds themes across visible diagrams, and disposes aborted or offscreen assets", async () => {
    const single = start();
    RenderWorker.instances[0].reply(result);
    expect(single.states.at(-1)?.kind).toBe("rendering");
    expect(RenderWorker.instances[0].terminate).toHaveBeenCalledOnce();
    DecodedImage.instances[0].onload?.();
    await Promise.resolve();
    expect(single.states.at(-1)).toMatchObject({ kind: "ready", image: { width: 100, label: "Example" } });
    single.request.setPalette({ "--pele-fg": "#eeeeee" });
    expect(RenderWorker.instances).toHaveLength(1);
    DecodedImage.instances[1].onload?.();
    await Promise.resolve();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:diagram-0");
    single.controller.abort();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    resetScenario();

    const jobs = Array.from({ length: 12 }, () => start());
    for (let index = 0; index < jobs.length; index++) {
      RenderWorker.instances[index].reply(result);
      expect(DecodedImage.instances).toHaveLength(index + 1);
      DecodedImage.instances[index].onload?.();
      await Promise.resolve();
      expect(jobs[index].states.at(-1)?.kind).toBe("ready");
    }
    const palettes: DiagramPalette[] = [
      { "--pele-bg": "hsl(210 40% 98%)", "--pele-fg": "hsl(222.2 84% 4.9%)", "--pele-accent": "rgb(12 34 56)" },
      { "--pele-fg": "#eee" },
    ];
    for (const palette of palettes) {
      const offset = DecodedImage.instances.length;
      const before = jobs.map(({ states }) => states.at(-1));
      jobs.forEach(({ request }) => request.setPalette(palette));
      expect(DecodedImage.instances).toHaveLength(offset + jobs.length);
      expect(jobs.map(({ states }) => states.at(-1))).toEqual(before);
      for (let index = 0; index < jobs.length; index++) DecodedImage.instances[offset + index].onload?.();
      await Promise.resolve();
      expect(jobs.map(({ states }) => states.at(-1))).toEqual(jobs.map((_, index) => ({
        kind: "ready", image: { url: `blob:diagram-${offset + index}`, width: 100, height: 50, label: "Example" },
      })));
    }
    expect(RenderWorker.instances).toHaveLength(jobs.length);
    jobs.forEach(({ controller }) => controller.abort());
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(36);
    resetScenario();

    const aborted = start();
    RenderWorker.instances[0].reply(result);
    const image = DecodedImage.instances[0];
    let resolve!: () => void;
    image.decode.mockImplementation(() => new Promise<void>((done) => { resolve = done; }));
    image.onload?.();
    aborted.controller.abort();
    resolve();
    await Promise.resolve();
    expect(aborted.states.some((state) => state.kind === "ready")).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    resetScenario();

    const offscreen = start();
    RenderWorker.instances[0].reply(result);
    DecodedImage.instances[0].onload?.();
    await Promise.resolve();
    offscreen.request.setDemand("none");
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    expect(offscreen.states.at(-1)).toEqual({ kind: "waiting" });
    expect(RenderWorker.instances).toHaveLength(1);
    offscreen.request.setDemand("visible");
    expect(RenderWorker.instances).toHaveLength(2);
  });

  it("reserves replacement pixel and byte budgets while a new fence waits for shared capacity", async () => {
    for (const { budget, content, width, height } of [
      { budget: "pixels", content: "<path/>", width: 4000, height: 2000 },
      { budget: "bytes", content: `<path d="M0 0${" L1 1".repeat(190_000)}"/>`, width: 100, height: 50 },
    ]) {
      const jobs = Array.from({ length: 4 }, () => start());
      const large: DiagramReply = { kind: "image", template: { content, style: "fill:black", width, height, label: "Large graph" } };
      for (let index = 0; index < 3; index++) {
        RenderWorker.instances[index].reply(large);
        DecodedImage.instances[index].onload?.();
        await Promise.resolve();
        expect(jobs[index].states.at(-1)?.kind, budget).toBe("ready");
      }
      RenderWorker.instances[3].reply(large);
      expect(jobs[3].states.at(-1), budget).toEqual({ kind: "waiting" });
      expect(DecodedImage.instances, budget).toHaveLength(3);

      jobs.slice(0, 3).forEach(({ request }) => request.setPalette({ "--pele-fg": "#eeeeee" }));
      for (let index = 0; index < 3; index++) {
        expect(DecodedImage.instances, budget).toHaveLength(4 + index);
        expect(URL.revokeObjectURL, budget).not.toHaveBeenCalledWith(`blob:diagram-${index}`);
        DecodedImage.instances[3 + index].onload?.();
        await Promise.resolve();
        await Promise.resolve();
        expect(jobs[index].states.at(-1), budget).toMatchObject({ kind: "ready", image: { url: `blob:diagram-${3 + index}` } });
        expect(URL.revokeObjectURL, budget).toHaveBeenCalledWith(`blob:diagram-${index}`);
      }
      expect(jobs[3].states.at(-1), budget).toEqual({ kind: "waiting" });
      jobs[0].controller.abort();
      await Promise.resolve();
      expect(DecodedImage.instances, budget).toHaveLength(7);
      DecodedImage.instances[6].onload?.();
      await Promise.resolve();
      expect(jobs[3].states.at(-1)?.kind, budget).toBe("ready");
      expect(RenderWorker.instances, budget).toHaveLength(4);
      resetScenario();
    }
  });

  it("retains source-only failure when Worker is unavailable or source exceeds the budget", () => {
    const oversized = start("a".repeat(50_001));
    expect(oversized.states.at(-1)).toEqual({ kind: "failed", reason: "limit" });
    vi.stubGlobal("Worker", undefined);
    const unavailable = start();
    expect(unavailable.states.at(-1)).toEqual({ kind: "failed", reason: "capability" });
    expect(RenderWorker.instances).toHaveLength(0);
  });
});
