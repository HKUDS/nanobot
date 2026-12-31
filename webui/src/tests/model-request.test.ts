import { describe, expect, it, beforeAll, afterEach, vi } from "vitest";
import { parseWebuiThreadPayload } from "@/lib/api";
import { composerContextSnapshots } from "@/lib/context-graph";
import { composerUsageSnapshots } from "@/lib/model-request";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { ThreadTranscript } from "@/lib/thread-transcript";
import type { ThreadProjectionEvent, NanobotFeatureInfo, FilePreviewPayload } from "@/lib/types";
import i18n, { loadLocaleResources } from "@/i18n";
import { resolveModelRequestFailureCopy } from "@/lib/model-request-failure";
import { browserSafeFaviconUrls, faviconUrls, isGenericRepositoryLogoUrl, logoFallbackUrls, providerBrand, providerLogoSurface } from "@/lib/provider-brand";
import { COMBINED_PROVIDER_DISPLAY_RANK, DEFERRED_MODEL_LIST_PROVIDERS, DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH, PROVIDER_DISPLAY_RANK, PROVIDER_SEARCH_ALIASES, applyProviderRequestOption, hasHostedSearchTool, isHostedSearchTool, isProviderRequestOptionEnabled, normalizeProviderSearchText, providerDisplayRank, providerRequestOptions, providerSearchAlias, suggestedPresetName } from "../../../packages/client-events/provider-catalog";
import { channelUiPresentation } from "@/channel-plugins/registry";
import { channelFieldInputType } from "@/channel-plugins/catalog";
import { channelIsRunning, channelSetup, channelStatusLabel } from "@/components/settings/channels/ChannelIdentity";
import { normalizeUsageModel } from "@/lib/usage-model";
import { usageFormats } from "@/lib/usage-number";
import { codeLanguageFromPath, normalizeCodeLanguage } from "@/lib/code-language";
import { IMAGE_GAP, layoutImageRows } from "@/lib/image-gallery-layout";
import { createFilePreviewResource } from "@/lib/file-preview-resource";

describe("model-request", () => {
  const envelope = { chat_id: "chat", turn_id: "turn" };
  const request = (sequence: number, extra: Partial<Extract<ThreadProjectionEvent, { event: "model_request" }>> = {}): ThreadProjectionEvent => ({
    ...envelope, event: "model_request", run_id: "run", request_id: `request-${sequence}`,
    sequence, turn_seq: sequence, phase: "started", ...extra,
  });
  const usage = (count: number) => ({ prompt_tokens: count * 100, completion_tokens: count * 10,
    context_tokens: 100 + count, request_count: count });
  const rounds = (count: number) => Array.from({ length: count }, (_, index) => ({ prompt_tokens: 100 + index, completion_tokens: 10 }));
  function project(transcript: ThreadTranscript, event: ThreadProjectionEvent, persisted = false) {
    return transcript.project(event, { createId: () => `event-${event.turn_seq}`, now: 1, persisted });
  }

  describe("model request snapshots", () => {
    it("replays file graphs, validates payloads, tracks cumulative usage, and bounds rounds to eight", () => {
      {
        const transcript = new ThreadTranscript();
        const first = { nodes: [{ path: "/a.md", name: "a.md", state: "loaded" as const, tokens: 100 }], edges: [] };
        const second = { nodes: [...first.nodes, { path: "/b.md", name: "b.md", state: "discovered" as const, tokens: 0 }], edges: [{ source: "/a.md", target: "/b.md" }] };
        for (const event of [
          request(1, { request_id: "first", context_graph: first }),
          request(2, { request_id: "first", phase: "completed", context_graph: first, round_usages: rounds(1) }),
          request(3, { request_id: "second", context_graph: second }),
          request(4, { request_id: "second", phase: "completed", context_graph: second, round_usages: rounds(2) }),
        ]) project(transcript, event, true);
        expect(transcript.modelRequests.get("turn")?.contextSnapshots?.map((snapshot) => ({
          graph: snapshot.graph, tokens: snapshot.usage?.prompt_tokens,
        }))).toEqual([{ graph: first, tokens: 100 }, { graph: second, tokens: 101 }]);
      }

      for (const invalid of [{ phase: "unknown" }, { sequence: -1 }, { run_id: null }, { usage: { context_tokens: "123" } }]) {
        expect(() => parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events: [{ ...request(1), ...invalid }] })).toThrow();
      }
      expect(parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events: [] }).events).toEqual([]);

      {
        const transcript = new ThreadTranscript();
        const events: ThreadProjectionEvent[] = [{ ...envelope, event: "user_message", text: "hello", starts_turn: true, turn_seq: 0 }];
        project(transcript, events[0]);
        for (let count = 1; count <= 3; count++) {
          const event = request(count * 2, { phase: "completed", usage: usage(count), round_usages: rounds(count), context_window_tokens: 128000 });
          events.push(event); project(transcript, event);
          expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.usage?.request_count).toBe(count);
          expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.roundUsages).toHaveLength(count);
        }
        const started = request(7);
        events.push(started); project(transcript, started);
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.usage?.context_tokens).toBe(103);
        const answer: ThreadProjectionEvent = { ...envelope, event: "delta", text: "answer", turn_seq: 8 };
        events.push(answer); project(transcript, answer);
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests)).toHaveLength(1);
        const end: ThreadProjectionEvent = { ...envelope, event: "turn_end", turn_seq: 9, usage: usage(3), round_usages: rounds(3) };
        events.push(end); project(transcript, end);
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).flatMap((entry) => entry.roundUsages ?? [])).toHaveLength(3);
        const replay = new ThreadTranscript();
        events.forEach((event) => project(replay, event, true));
        expect(composerUsageSnapshots(replay.messages, replay.modelRequests).at(-1)?.usage).toEqual(usage(3));
        project(transcript, request(10, { usage: usage(99) }));
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.usage).toEqual(usage(3));
      }

      {
        const replay = new ThreadTranscript();
        project(replay, request(1, { phase: "completed", usage: usage(10), round_usages: rounds(10) }), true);
        project(replay, request(2), true);
        const snapshot = composerUsageSnapshots(replay.messages, replay.modelRequests).at(-1)!;
        expect(snapshot.roundUsages).toHaveLength(8);
        expect(snapshot.roundUsages?.[0].prompt_tokens).toBe(102);
      }
    });

    it("handles compaction invalidation for live, replayed, turn-end, legacy, and missing-usage completions", () => {
      for (const persisted of [false, true]) {
        {
          const transcript = new ThreadTranscript();
          const send = (event: ThreadProjectionEvent) => project(transcript, event, persisted);
          const latest = () => composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)!;
          send(request(1, { phase: "completed", usage: usage(1), round_usages: rounds(1) }));
          expect(projectWebuiThreadMessages(transcript.messages), `persisted=${persisted}`).toEqual([]);
          send({ ...envelope, event: "context_compaction", compaction_id: "compact", phase: "started", turn_seq: 2 });
          expect(latest().compacted, `persisted=${persisted}`).toBe(false);
          send({ ...envelope, event: "context_compaction", compaction_id: "compact", phase: "succeeded", turn_seq: 3 });
          expect(latest().compacted, `persisted=${persisted}`).toBe(true);
          expect(latest().roundUsages, `persisted=${persisted}`).toBeUndefined();
          send(request(4, { usage: usage(1), round_usages: rounds(1) }));
          expect(latest().compacted, `persisted=${persisted}`).toBe(true);
          expect(latest().roundUsages, `persisted=${persisted}`).toBeUndefined();
          expect(projectWebuiThreadMessages(transcript.messages).map((row) => row.kind)).toEqual(["compaction"]);
          const smaller = { ...usage(2), context_tokens: 50 };
          send(request(5, { request_id: "request-4", phase: "completed", usage: smaller, round_usages: rounds(2) }));
          expect(latest().compacted, `persisted=${persisted}`).toBe(false);
          expect(latest().usage?.context_tokens, `persisted=${persisted}`).toBe(50);
          send({ ...envelope, event: "turn_end", turn_seq: 6, usage: smaller, round_usages: rounds(2) });
          expect(latest().compacted, `persisted=${persisted}`).toBe(false);
          expect(latest().usage?.context_tokens, `persisted=${persisted}`).toBe(50);
          expect(latest().roundUsages, `persisted=${persisted}`).toEqual(rounds(2));
          expect(projectWebuiThreadMessages(transcript.messages).map((row) => row.kind)).toEqual(["compaction"]);
        }

        {
          const transcript = new ThreadTranscript();
          for (const event of [
            request(1, { phase: "completed", usage: usage(1), round_usages: rounds(1) }),
            { ...envelope, event: "context_compaction", compaction_id: "compact", phase: "started", turn_seq: 2 },
            { ...envelope, event: "context_compaction", compaction_id: "compact", phase: "succeeded", turn_seq: 3 },
            { ...envelope, event: "turn_end", turn_seq: 4, usage: usage(1), round_usages: rounds(1) },
          ] as ThreadProjectionEvent[]) project(transcript, event, persisted);
          const snapshot = composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)!;
          expect(snapshot.compacted, `turn_end persisted=${persisted}`).toBe(true);
          expect(snapshot.roundUsages, `turn_end persisted=${persisted}`).toBeUndefined();
        }

        {
          const transcript = new ThreadTranscript();
          project(transcript, request(1, { phase: "completed", usage: usage(1), round_usages: rounds(1) }), persisted);
          project(transcript, { ...envelope, event: "context_compaction", compaction_id: "compact", phase: "succeeded", turn_seq: 2 }, persisted);
          project(transcript, request(3, { usage: usage(1), round_usages: rounds(1) }), persisted);
          project(transcript, request(4, { phase: "completed", usage: usage(1), round_usages: rounds(1) }), persisted);
          expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.compacted, `missing-usage persisted=${persisted}`).toBe(true);
          project(transcript, request(5, { phase: "failed", usage: usage(2), round_usages: rounds(2) }), persisted);
          expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.compacted, `failed persisted=${persisted}`).toBe(false);
        }
      }

      {
        const transcript = new ThreadTranscript();
        project(transcript, { ...envelope, event: "delta", text: "answer", turn_seq: 1 });
        project(transcript, { ...envelope, event: "turn_end", usage: usage(1), round_usages: rounds(1), turn_seq: 2 });
        project(transcript, { ...envelope, turn_id: "compact-turn", event: "context_compaction", compaction_id: "compact", phase: "succeeded", turn_seq: 1 });
        const snapshots = composerUsageSnapshots(transcript.messages, transcript.modelRequests);
        expect(snapshots.at(-1)?.compacted).toBe(true);
        expect(snapshots.flatMap((row) => row.roundUsages ?? [])).toEqual(rounds(1));
      }
    });

    it("reconciles checkpoints, reconnects, proactive usage, and missed history without losing newer live usage", () => {
      {
        const transcript = new ThreadTranscript();
        project(transcript, request(2, { usage: usage(2) }));
        project(transcript, request(1, { usage: usage(1) }));
        project(transcript, request(2, { usage: usage(99) }));
        project(transcript, request(1, { run_id: "new-run", turn_seq: 3, usage: usage(3) }));
        const restored = new ThreadTranscript([], transcript.save());
        project(restored, request(4, { usage: usage(99) }));
        expect(composerUsageSnapshots(restored.messages, restored.modelRequests).at(-1)?.usage).toEqual(usage(3));
        expect(projectWebuiThreadMessages(restored.messages)).toEqual([]);
      }

      {
        const transcript = new ThreadTranscript();
        const initial = request(1, { phase: "completed", usage: usage(1), round_usages: rounds(1) });
        project(transcript, initial);
        const read = transcript.begin("latest");
        project(transcript, request(2, { phase: "completed", usage: usage(2), round_usages: rounds(2) }));
        expect(transcript.accept({ schemaVersion: 3, projection: "events", events: [initial] }, read)).toBe(true);
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)?.usage).toEqual(usage(2));
        const fresh = new ThreadTranscript();
        expect(fresh.accept(parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events: [initial, request(2)] }), fresh.begin("initial"))).toBe(true);
        expect(composerUsageSnapshots(fresh.messages, fresh.modelRequests).at(-1)?.roundUsages).toHaveLength(1);
      }

      {
        const transcript = new ThreadTranscript();
        const events: ThreadProjectionEvent[] = [
          { ...envelope, turn_id: "old", event: "message", text: "Old answer", turn_seq: 1, created_at_ms: 1000 },
          { ...envelope, turn_id: "old", event: "turn_end", turn_seq: 2, usage: usage(1), round_usages: rounds(1) },
        ];
        const body = { schemaVersion: 3 as const, projection: "events" as const, events, completed_turn_ids: ["old"] };
        expect(transcript.accept(body, transcript.begin("initial"))).toBe(true);
        const read = transcript.begin("latest");
        project(transcript, request(1, { phase: "completed", created_at_ms: 2000, usage: usage(2), round_usages: rounds(2) }));
        expect(transcript.accept(body, read)).toBe(true);
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).map((row) => row.usage)).toEqual([usage(1), usage(2)]);
        project(transcript, { ...envelope, event: "turn_end", turn_seq: 2, usage: usage(2), round_usages: rounds(2) });
        const restored = new ThreadTranscript([], transcript.save());
        expect(composerUsageSnapshots(restored.messages, restored.modelRequests).at(-1)?.usage).toEqual(usage(2));
        expect(restored.accept({ schemaVersion: 3, projection: "events", events: [] }, restored.begin("latest"))).toBe(true);
        expect(composerUsageSnapshots(restored.messages, restored.modelRequests)).toEqual([]);
      }

      {
        const transcript = new ThreadTranscript();
        const user: ThreadProjectionEvent = { ...envelope, event: "user_message", text: "question", starts_turn: true, turn_seq: 0 };
        const initial = request(1);
        project(transcript, user);
        project(transcript, initial);
        const read = transcript.begin("latest");
        const latest = request(3, { turn_seq: 5, phase: "completed", usage: usage(2), round_usages: rounds(2), context_window_tokens: 128000 });
        project(transcript, latest);
        const events: ThreadProjectionEvent[] = [user, initial,
          request(2, { phase: "completed", usage: usage(1), round_usages: rounds(1) }),
          { ...envelope, event: "stream_end", turn_seq: 3, stream_id: "missed-answer", text: "missed answer", resuming: true },
          { ...envelope, event: "message", turn_seq: 4, kind: "tool_hint", text: "", tool_events: [{
            version: 1, name: "read_file", call_id: "missed-tool", phase: "end",
            arguments: { path: "example.txt" }, result: "missed tool result",
          }] },
        ];
        expect(transcript.accept({ schemaVersion: 3, projection: "events", events,
          active_turn_id: "turn", completed_turn_ids: [], has_pending_tool_calls: true }, read)).toBe(true);
        expect(transcript.messages.map((row) => row.content)).toContain("missed answer");
        expect(transcript.messages.flatMap((row) => row.toolEvents ?? [])).toMatchObject([
          { call_id: "missed-tool", phase: "end", result: "missed tool result" },
        ]);
        expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)).toMatchObject({
          usage: usage(2), roundUsages: rounds(2), contextWindowTokens: 128000,
        });
        const restored = new ThreadTranscript([], transcript.save());
        const final: ThreadProjectionEvent = { ...envelope, event: "turn_end", turn_seq: 6,
          usage: usage(3), round_usages: rounds(3), context_window_tokens: 64000 };
        project(restored, final);
        expect(composerUsageSnapshots(restored.messages, restored.modelRequests).at(-1)).toMatchObject({
          usage: usage(3), roundUsages: rounds(3), contextWindowTokens: 64000,
        });
        const reloaded = new ThreadTranscript();
        expect(reloaded.accept({ schemaVersion: 3, projection: "events", events: [...events, latest, final],
          completed_turn_ids: ["turn"] }, reloaded.begin("initial"))).toBe(true);
        expect(composerUsageSnapshots(reloaded.messages, reloaded.modelRequests).at(-1)?.usage).toEqual(usage(3));
        expect(reloaded.messages.map((row) => row.content)).toContain("missed answer");
      }
    });

    it("resets context graph history at compaction and avoids borrowing previous usage for unmeasured phases", () => {
      for (const persisted of [false, true]) {
        {
          const transcript = new ThreadTranscript();
          const oldGraph = { nodes: [{ path: "/read.md", name: "read.md", state: "loaded" as const, tokens: 300 }], edges: [] };
          const systemGraph = { nodes: [{ path: "/SOUL.md", name: "SOUL.md", state: "loaded" as const, tokens: 40 }], edges: [] };
          project(transcript, request(1, { context_graph: oldGraph, phase: "completed", usage: usage(1) }), persisted);
          const event = parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events: [{ ...envelope, event: "context_compaction", compaction_id: "boundary",
            phase: "succeeded", turn_seq: 2, context_snapshot: { graph: systemGraph, estimated_tokens: 1200, context_window_tokens: 10000 } }] }).events[0];
          expect(event).not.toBeNull();
          if (!event) throw new Error("Compaction snapshot rejected");
          project(transcript, event, persisted);
          expect(composerContextSnapshots(transcript.messages, transcript.modelRequests), `snapshot persisted=${persisted}`).toEqual([
            { id: "compaction-boundary", graph: systemGraph, estimatedTokens: 1200, contextWindowTokens: 10000 },
          ]);
          expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1), `usage persisted=${persisted}`).toMatchObject({
            compacted: true, estimatedContextTokens: 1200, contextWindowTokens: 10000,
          });
          const reloadedRequests = new Map(transcript.modelRequests);
          reloadedRequests.set("older-turn", {
            ...transcript.modelRequests.get("turn")!, createdAt: 0,
            contextSnapshots: [{ id: "older-request", graph: oldGraph, turnSeq: 1 }],
          });
          expect(composerContextSnapshots(transcript.messages, reloadedRequests).map((s) => s.id))
            .toEqual(["compaction-boundary"]);
          project(transcript, request(3, { context_graph: systemGraph, phase: "completed", usage: { context_tokens: 1300, request_count: 2 } }), persisted);
          expect(composerContextSnapshots(transcript.messages, transcript.modelRequests).map((s) => s.id)).toEqual(["compaction-boundary", "request-3"]);
          expect(composerUsageSnapshots(transcript.messages, transcript.modelRequests).at(-1)).toMatchObject({ compacted: false, usage: { context_tokens: 1300 } });
        }

        {
          const transcript = new ThreadTranscript();
          const oldGraph = { nodes: [{ path: "/before.py", name: "before.py", state: "loaded" as const, tokens: 50 }], edges: [] };
          const systemGraph = { nodes: [{ path: "/SOUL.md", name: "SOUL.md", state: "loaded" as const, tokens: 40 }], edges: [] };
          project(transcript, request(1, { request_id: "active", context_graph: oldGraph }), persisted);
          const event = parseWebuiThreadPayload({ schemaVersion: 3, projection: "events", events: [{ ...envelope,
            event: "context_compaction", compaction_id: "boundary", phase: "succeeded", turn_seq: 2, context_graph: systemGraph,
          }] }).events[0];
          project(transcript, event, persisted);
          expect(composerContextSnapshots(transcript.messages, transcript.modelRequests), `active graph persisted=${persisted}`).toEqual([
            { id: "compaction-boundary", graph: systemGraph },
          ]);
          project(transcript, request(3, { request_id: "active", phase: "completed", context_graph: systemGraph }), persisted);
          expect(composerContextSnapshots(transcript.messages, transcript.modelRequests).map((snapshot) => snapshot.graph))
            .toEqual([systemGraph, systemGraph]);
        }
      }

      for (const phase of ["failed", "cancelled", "completed"] as const) {
        const transcript = new ThreadTranscript();
        const graph = { nodes: [{ path: "/a.md", name: "a.md", state: "loaded" as const, tokens: 20 }], edges: [] };
        project(transcript, request(1, { phase: "completed", context_graph: graph, request_usage: usage(1), round_usages: rounds(1) }));
        project(transcript, request(2, { phase, context_graph: graph, request_usage: null, round_usages: rounds(1) }));
        const frames = composerContextSnapshots(transcript.messages, transcript.modelRequests);
        expect(frames[0].usage, phase).toEqual(usage(1));
        expect(frames[1].usage, phase).toBeUndefined();
      }
    });
  });
});

describe("model-request-failure", () => {
  describe("model request failure copy", () => {
    it("maps every sanitized provider error category to a specific cause", () => {
      const titles = ["authentication", "billing", "connection", "timeout", "rate_limit", "server", "unknown"].map(
        (errorKind) => resolveModelRequestFailureCopy({ errorKind }, i18n.t).title,
      );

      expect(titles).toEqual([
        "Model provider authorization failed",
        "Model provider quota is unavailable",
        "Model connection failed",
        "Model provider request timed out",
        "Model provider rate limit reached",
        "Model provider service error",
        "Model provider request failed",
      ]);
    });

    it("reports the final attempt and a concrete recovery action", () => {
      expect(resolveModelRequestFailureCopy(
        { errorKind: "connection", attempts: 4 },
        i18n.t,
      ).body).toBe(
        "Stopped after 4 attempts. Try again later or choose another model.",
      );
    });

    it("provides billing recovery without claiming a retry occurred", () => {
      expect(resolveModelRequestFailureCopy(
        { errorKind: "billing" },
        i18n.t,
      ).body).toBe(
        "Add credit or check billing for the provider account, then try again.",
      );
    });

    it("does not claim retries stopped without an attempt count", () => {
      const body = resolveModelRequestFailureCopy({ errorKind: "unknown" }, i18n.t).body;

      expect(body).toBe(
        "Try again later or choose another model.",
      );
    });
  });
});

describe("provider-brand", () => {
  describe("provider brand logos", () => {
    it("bundles primary logos locally and resolves official first-party provider brands and aliases", () => {
      for (const provider of ["deepseek", "anthropic", "openai", "openai_codex", "gemini"]) {
        const brand = providerBrand(provider);
        expect(brand?.logoUrl, provider).toMatch(/^\/src\/assets\/providers\/.*\.svg$/);
        expect(brand?.logoUrl, provider).toBe(brand?.logoUrls[0]);
      }
      expect(providerBrand("deepseek")?.initials).toBe("DS");

      expect(providerBrand("edenai")?.logoUrl).toContain("cdn.prod.website-files.com/");
      expect(providerBrand("opencode")?.logoUrl).toBe("https://opencode.ai/favicon-96x96-v3.png");
      expect(providerBrand("opencode_zen")).toBe(providerBrand("opencode"));
      expect(providerBrand("opencode_go")).toBe(providerBrand("opencode"));
      expect(providerBrand("kimi_coding")?.logoUrl).toBe(
        "https://raw.githubusercontent.com/MoonshotAI/Branding-Guide/main/scenarios/04-k-only/k-only-light.svg",
      );
      expect(providerBrand("kimi_coding")).not.toBe(providerBrand("moonshot"));

      expect(providerBrand("zhipu")?.logoUrls[0]).toBe("https://mintcdn.com/zhipu-32152247/B_E8wI-eiNa1QlPV/logo/dark.svg");
      expect(providerBrand("zhipu")?.logoUrls).toContain("https://z-cdn.chatglm.cn/z-ai/static/logo.svg");
      expect(providerBrand("zhipu")?.logoUrls).toContain("https://www.google.com/s2/favicons?domain=z.ai&sz=64");
      expect(providerBrand("zhipu")?.logoUrls).toContain("https://z.ai/favicon.ico");
      expect(providerBrand("zhipu")?.initials).toBe("Z");

      const longcatLogo = "https://s3plus.meituan.net/aigc-media-resources/longcat/yeqian-logo.svg";
      expect(providerBrand("longcat")?.logoUrl).toBe(longcatLogo);
      expect(providerBrand("longcat")?.logoUrls).toEqual([
        longcatLogo,
        ...browserSafeFaviconUrls("longcat.ai"),
      ]);

      expect(providerBrand("stepfun")?.logoUrls[0]).toBe("https://www.stepfun.com/step_favicon.svg");
      expect(providerBrand("xiaomi_mimo")?.logoUrls[0]).toBe("https://cdn.cnbj1.fds.api.mi-img.com/aife/mimo-blog-fe/doc_build/mimo.ico");
      expect(providerBrand("mimo")).toBe(providerBrand("xiaomi_mimo"));
      expect(providerBrand("xiaomi")).toBe(providerBrand("xiaomi_mimo"));

      expect(providerBrand("github_copilot")?.logoUrl).toBe("https://raw.githubusercontent.com/primer/octicons/main/icons/copilot-24.svg");

      const searxng = providerBrand("searxng")!;
      expect(searxng.logoUrl).toBe(searxng.logoUrls[0]);
      expect(searxng.logoUrls).toEqual([
        "https://raw.githubusercontent.com/searxng/searxng/master/searx/static/themes/simple/img/favicon.svg",
        "https://raw.githubusercontent.com/searxng/searxng/master/searx/static/themes/simple/img/favicon.png",
      ]);

      expect(providerBrand("openrouter")?.logoUrl).toBe("https://openrouter.ai/brand/logos/transparent/glyph/svg/glyph-grape.svg");
      expect(providerBrand("openrouter")?.logoUrls).toContain("https://openrouter.ai/favicon.ico");
      expect(providerBrand("openrouter")?.initials).toBe("OR");

      expect(providerBrand("xai_grok")?.logoUrls).toContain("https://x.ai/favicon.ico");
      expect(providerBrand("xai-grok")?.initials).toBe("xAI");

      for (const [provider, domain, initials] of [
        ["assemblyai", "assemblyai.com", "AA"],
        ["bocha", "bochaai.com", "B"],
        ["keenable", "keenable.ai", "K"],
      ] as const) {
        const brand = providerBrand(provider);
        expect(brand?.logoUrls, provider).toContain(`https://${domain}/favicon.ico`);
        expect(brand?.initials, provider).toBe(initials);
      }
    });

    it("builds ordered favicon fallback chains and identifies generic repository host logos", () => {
      expect(faviconUrls("z.ai")).toEqual([
        "https://z.ai/favicon.ico",
        "https://icons.duckduckgo.com/ip3/z.ai.ico",
        "https://www.google.com/s2/favicons?domain=z.ai&sz=64",
      ]);

      expect(browserSafeFaviconUrls("openai.com")).toEqual([
        "https://favicon.im/openai.com?larger=true",
        "https://www.google.com/s2/favicons?domain=openai.com&sz=64",
        "https://icons.duckduckgo.com/ip3/openai.com.ico",
        "https://openai.com/favicon.ico",
      ]);

      expect(logoFallbackUrls("https://www.google.com/s2/favicons?domain=browserbase.com&sz=64")).toEqual([
        "https://www.google.com/s2/favicons?domain=browserbase.com&sz=64",
        "https://browserbase.com/favicon.ico",
        "https://icons.duckduckgo.com/ip3/browserbase.com.ico",
      ]);

      expect(logoFallbackUrls("https://www.google.com/s2/favicons?domain=github.com/HKUDS/CLI-Anything&sz=64")).toEqual([
        "https://www.google.com/s2/favicons?domain=github.com/HKUDS/CLI-Anything&sz=64",
        "https://github.com/favicon.ico",
        "https://icons.duckduckgo.com/ip3/github.com.ico",
        "https://www.google.com/s2/favicons?domain=github.com%2FHKUDS%2FCLI-Anything&sz=64",
      ]);

      expect(
        isGenericRepositoryLogoUrl(
          "https://www.google.com/s2/favicons?domain=github.com/HKUDS/CLI-Anything&sz=64",
        ),
      ).toBe(true);
      expect(isGenericRepositoryLogoUrl("https://github.com/favicon.ico")).toBe(true);
      expect(isGenericRepositoryLogoUrl("https://raw.githubusercontent.com/org/repo/logo.svg")).toBe(false);
      expect(isGenericRepositoryLogoUrl("https://blender.org/favicon.ico")).toBe(false);
    });

    it("classifies primary brand logo surfaces and falls back to plate on proxy URLs", () => {
      for (const provider of ["openai", "openai_codex", "anthropic", "github_copilot"]) {
        const brand = providerBrand(provider)!;
        expect(providerLogoSurface(brand, brand.logoUrl), provider).toBe("monochrome");
        expect(providerLogoSurface(brand, brand.logoUrls[1]), `${provider} fallback`).toBe("plate");
      }
      for (const provider of ["deepseek", "gemini", "openrouter"]) {
        const brand = providerBrand(provider)!;
        expect(providerLogoSurface(brand, brand.logoUrl), provider).toBe("mark");
        expect(providerLogoSurface(brand, brand.logoUrls[1]), `${provider} fallback`).toBe("plate");
      }
      const moonshot = providerBrand("moonshot")!;
      expect(providerLogoSurface(moonshot, moonshot.logoUrl)).toBe("tile");
      expect(providerLogoSurface(moonshot, moonshot.logoUrls[1])).toBe("plate");

      const kimi = providerBrand("kimi_coding")!;
      expect(providerLogoSurface(kimi, kimi.logoUrl)).toBe("plate");
      expect(providerLogoSurface(null, null)).toBe("plate");
    });
  });
});

describe("provider-catalog", () => {
  describe("shared provider catalog contract", () => {
    it("exposes consistent display ranking with and without OAuth providers", () => {
      expect(providerDisplayRank("openai")).toBe(0);
      expect(providerDisplayRank("openai")).toBeLessThan(providerDisplayRank("anthropic"));
      expect(providerDisplayRank("ollama")).toBeLessThan(providerDisplayRank("vllm"));
      expect(providerDisplayRank("openai_codex", PROVIDER_DISPLAY_RANK)).toBe(Number.MAX_SAFE_INTEGER);
      expect(providerDisplayRank("openai_codex", COMBINED_PROVIDER_DISPLAY_RANK)).toBe(0);
      expect(providerDisplayRank("openai", COMBINED_PROVIDER_DISPLAY_RANK)).toBe(3);
      expect(providerDisplayRank("unknown_provider")).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("normalizes provider search queries and resolves vendor and CJK aliases", () => {
      expect(normalizeProviderSearchText("MiniMax (Anthropic) - v2.1_beta")).toBe("minimaxanthropicv21beta");
      expect(providerSearchAlias("dashscope")).toContain("百炼");
      expect(providerSearchAlias("dashscope")).toContain("千问");
      expect(providerSearchAlias("ovms")).toContain("OpenVINO");
      expect(providerSearchAlias("nonexistent")).toBe("");
      expect(PROVIDER_SEARCH_ALIASES.anthropic).toContain("claude");
    });

    it("defines deferred model catalog providers and minimum search length", () => {
      expect(DEFERRED_MODEL_LIST_QUERY_MIN_LENGTH).toBe(2);
      expect(DEFERRED_MODEL_LIST_PROVIDERS.has("openrouter")).toBe(true);
      expect(DEFERRED_MODEL_LIST_PROVIDERS.has("orcarouter")).toBe(true);
      expect(DEFERRED_MODEL_LIST_PROVIDERS.has("volcengine_coding_plan")).toBe(true);
      expect(DEFERRED_MODEL_LIST_PROVIDERS.has("openai")).toBe(false);
    });

    it("suggests unique, length-bounded preset names and avoids literal default", () => {
      expect(suggestedPresetName("", [])).toBe("");
      expect(suggestedPresetName("   /   ", [])).toBe("");
      expect(suggestedPresetName("default", [])).toBe("model");
      expect(suggestedPresetName("openai/DEFAULT", ["Model"])).toBe("model 2");
      expect(suggestedPresetName("anthropic/claude-sonnet-4-5", [])).toBe("claude-sonnet-4-5");
      expect(
        suggestedPresetName("anthropic/claude-sonnet-4-5", ["Claude-Sonnet-4-5", "claude-sonnet-4-5 2"]),
      ).toBe("claude-sonnet-4-5 3");

      const longModel = `custom/${"a".repeat(60)}`;
      const first = suggestedPresetName(longModel, []);
      expect(first).toHaveLength(48);
      const second = suggestedPresetName(longModel, [first]);
      expect(second).toHaveLength(48);
      expect(second.endsWith(" 2")).toBe(true);
    });

    it("matches hosted search tools including versioned web_search_* entries", () => {
      expect(isHostedSearchTool(null, "web_search")).toBe(false);
      expect(isHostedSearchTool(["web_search"], "web_search")).toBe(false);
      expect(isHostedSearchTool({ type: 123 }, "web_search")).toBe(false);
      expect(isHostedSearchTool({ type: "web_search" }, "web_search")).toBe(true);
      expect(isHostedSearchTool({ type: "web_search_preview" }, "web_search")).toBe(true);
      expect(isHostedSearchTool({ type: "web_search_2026_01" }, "web_search")).toBe(true);
      expect(isHostedSearchTool({ type: "x_search" }, "x_search")).toBe(true);
      expect(isHostedSearchTool({ type: "x_search_preview" }, "x_search")).toBe(false);
      expect(hasHostedSearchTool([{ type: "file_search" }, { type: "web_search_preview" }], "web_search")).toBe(true);
      expect(hasHostedSearchTool("not-an-array", "web_search")).toBe(false);
    });

    it("gates and mutates codex_fast, openai_search, and grok_x_search extra_body payloads identically", () => {
      expect(providerRequestOptions("deepseek", true)).toEqual([]);
      expect(providerRequestOptions("openai", false)).toEqual([]);

      const [codexFast] = providerRequestOptions("openai_codex", false);
      expect(codexFast?.id).toBe("codex_fast");
      expect(isProviderRequestOptionEnabled(codexFast!, null)).toBe(false);
      expect(applyProviderRequestOption(codexFast!, { keep: true }, true)).toEqual({
        extraBody: { keep: true, service_tier: "priority" },
      });
      expect(applyProviderRequestOption(codexFast!, { keep: true, service_tier: "priority" }, false)).toEqual({
        extraBody: { keep: true },
      });
      expect(applyProviderRequestOption(codexFast!, { service_tier: "auto" }, false)).toEqual({
        extraBody: { service_tier: "auto" },
      });

      const [openaiSearch] = providerRequestOptions("openai", true);
      expect(openaiSearch?.id).toBe("openai_search");
      expect(isProviderRequestOptionEnabled(openaiSearch!, {})).toBe(false);
      expect(
        isProviderRequestOptionEnabled(openaiSearch!, { tools: [{ type: "web_search_preview" }] }),
      ).toBe(true);
      expect(applyProviderRequestOption(openaiSearch!, null, true)).toEqual({
        extraBody: { tools: [{ type: "web_search" }] },
        forceResponses: true,
      });
      expect(
        applyProviderRequestOption(
          openaiSearch!,
          {
            metadata: { owner: "legacy" },
            tools: [{ type: "web_search_preview" }, { type: "file_search" }],
          },
          false,
        ),
      ).toEqual({
        extraBody: {
          metadata: { owner: "legacy" },
          tools: [{ type: "file_search" }],
        },
        forceResponses: false,
      });
      expect(applyProviderRequestOption(openaiSearch!, { tools: [{ type: "web_search" }] }, false)).toEqual({
        extraBody: {},
        forceResponses: false,
      });

      const [grokSearch] = providerRequestOptions("xai_grok", false);
      expect(grokSearch?.id).toBe("grok_x_search");
      expect(isProviderRequestOptionEnabled(grokSearch!, null)).toBe(true);
      expect(isProviderRequestOptionEnabled(grokSearch!, {})).toBe(true);
      expect(isProviderRequestOptionEnabled(grokSearch!, { tools: [] })).toBe(false);
      expect(applyProviderRequestOption(grokSearch!, null, false)).toEqual({
        extraBody: { tools: [] },
      });
      expect(applyProviderRequestOption(grokSearch!, { tools: [] }, true)).toEqual({
        extraBody: { tools: [{ type: "x_search" }] },
      });
    });
  });
});

describe("channel-catalog", () => {
  const SLACK_SOCKET_MODE_MANIFEST = channelUiPresentation("slack")?.setup?.actions?.find(
    (action) => action.id === "slack-manifest",
  )?.copyText;

  describe("Slack setup manifest", () => {
    it("subscribes to required Socket Mode events", () => {
      for (const event of ["app_mention", "message.channels", "message.groups", "message.im", "message.mpim"]) {
        expect(SLACK_SOCKET_MODE_MANIFEST, `missing event ${event}`).toContain(`      - ${event}`);
      }
    });

    it("requests required bot OAuth scopes", () => {
      for (const scope of [
        "app_mentions:read",
        "channels:history",
        "channels:read",
        "chat:write",
        "files:read",
        "files:write",
        "groups:history",
        "groups:read",
        "im:history",
        "im:write",
        "mpim:history",
        "reactions:write",
        "users:read",
      ]) {
        expect(SLACK_SOCKET_MODE_MANIFEST, `missing scope ${scope}`).toContain(`      - ${scope}`);
      }
    });
  });
});

describe("channel-identity", () => {
  function feature(overrides: Partial<NanobotFeatureInfo>): NanobotFeatureInfo {
    return {
      name: "plugin-chat",
      display_name: "Plugin Chat",
      type: "channel",
      enabled: false,
      installed: true,
      ready: false,
      status: "not_enabled",
      install_supported: true,
      requires_restart: true,
      ...overrides,
    };
  }

  describe("channelSetup", () => {
    beforeAll(async () => {
      await loadLocaleResources("zh-CN");
    });

    it("offers a localized inherited option without changing ordinary booleans", () => {
      const setup = channelSetup(feature({ setup: { fields: [
        {
          key: "channels.plugin-chat.showCompactionNotices",
          field: "showCompactionNotices",
          kind: "bool",
          choices: [],
          required: false,
          inheritable: true,
        },
        {
          key: "channels.plugin-chat.sendProgress",
          field: "sendProgress",
          kind: "bool",
          choices: [],
          required: false,
        },
      ] } }), "zh-CN");
      expect(setup.fields?.[0]?.options).toEqual([
        { value: "", label: "默认" },
        { value: "true", label: "开启" },
        { value: "false", label: "关闭" },
      ]);
      expect(setup.fields?.[0]?.control).toBeUndefined();
      expect(setup.fields?.[1]?.options?.map((option) => option.value)).toEqual(["true", "false"]);
      expect(setup.fields?.[1]?.control).toBe("switch");
    });

    it("builds editable fields for a plugin-owned backend contract", () => {
      const setup = channelSetup(feature({
        setup: {
          fields: [
            {
              key: "channels.plugin-chat.apiToken",
              field: "apiToken",
              kind: "secret",
              choices: [],
              required: true,
            },
            {
              key: "channels.plugin-chat.region",
              field: "region",
              kind: "enum",
              choices: ["us", "eu"],
              required: false,
            },
          ],
          official_url: "https://plugin.example/setup",
        },
      }));

      expect(setup.officialUrl).toBe("https://plugin.example/setup");
      expect(setup.officialLabel).toBe("Open official setup");
      expect(setup.fields).toEqual([
        expect.objectContaining({
          key: "channels.plugin-chat.apiToken",
          label: "Api Token",
          secret: true,
          optional: false,
        }),
        expect.objectContaining({
          key: "channels.plugin-chat.region",
          options: [
            { value: "us", label: "Us" },
            { value: "eu", label: "Eu" },
          ],
        }),
      ]);
    });

    it("filters catalog-only fields that the backend does not accept", () => {
      const setup = channelSetup(feature({
        name: "discord",
        display_name: "Discord",
        webui: "webui/index.ts",
        setup: {
          fields: [{
            key: "channels.discord.token",
            field: "token",
            kind: "secret",
            choices: [],
            required: true,
          }],
        },
      }));

      expect(setup.fields?.map((field) => field.key)).toEqual(["channels.discord.token"]);
      expect(setup.manualFields).toBeUndefined();
    });

    it("uses backend defaults and choices with catalog presentation labels", () => {
      const setup = channelSetup(feature({
        name: "discord",
        display_name: "Discord",
        webui: "webui/index.ts",
        setup: {
          fields: [{
            key: "channels.discord.groupPolicy",
            field: "groupPolicy",
            kind: "enum",
            choices: ["open"],
            required: false,
            default_value: "open",
          }],
        },
      }));

      expect(setup.fields).toEqual([
        expect.objectContaining({
          key: "channels.discord.groupPolicy",
          label: "Group rules",
          defaultValue: "open",
          options: [{ value: "open", label: "All messages" }],
        }),
      ]);
    });

    it("loads setup copy from the channel-owned locale", () => {
      const setup = channelSetup(feature({
        name: "dingtalk",
        display_name: "DingTalk",
        webui: "webui/index.ts",
      }), "zh-CN");

      expect(setup.docsLabel).toBe("打开钉钉配置指南");
      expect(setup.officialLabel).toBe("打开钉钉开发者后台");
      expect(setup.fields).toContainEqual(expect.objectContaining({
        key: "channels.dingtalk.allowFrom",
        label: "允许用户",
      }));
    });

    it("loads custom setup section labels from the channel-owned locale", () => {
      const setup = channelSetup(feature({
        name: "email",
        display_name: "Email",
        webui: "webui/index.ts",
      }));

      expect(setup.sectionLabels).toEqual({
        receiving: "Receiving mail",
        sending: "Sending mail",
      });
    });

    it("avoids false email/url input types on list and mailbox fields and preserves custom boolean radios", () => {
      expect(channelFieldInputType("postActionMoveMailbox", "string")).toBeUndefined();
      expect(channelFieldInputType("trustedServiceUrlHosts", "list")).toBeUndefined();
      expect(channelFieldInputType("fromAddress", "string")).toBe("email");
      expect(channelFieldInputType("baseUrl", "string")).toBe("url");
      expect(channelFieldInputType("streamingInterval", "float")).toBe("number");

      const emailSetup = channelSetup(feature({
        name: "email",
        display_name: "Email",
        webui: "webui/index.ts",
        setup: {
          fields: [
            { key: "channels.email.consentGranted", field: "consentGranted", kind: "bool", choices: [], required: true },
            { key: "channels.email.verifyDkim", field: "verifyDkim", kind: "bool", choices: [], required: false },
          ],
        },
      }));
      expect(emailSetup.fields?.[0]?.control).toBeUndefined();
      expect(emailSetup.fields?.[1]?.control).toBe("switch");

      const zhPlugin = channelSetup(feature({
        setup: { fields: [], official_url: "https://plugin.example/setup" },
      }), "zh-CN");
      expect(zhPlugin.officialLabel).toBe("打开官方配置");
    });
  });

  describe("channel runtime state", () => {
    const tx = (_key: string, fallback: string) => fallback;

    it("only reports a channel on when the runtime is explicitly running", () => {
      const running = feature({ enabled: true, runtime_status: "running" });
      const unknown = feature({ enabled: true });

      expect(channelIsRunning(running)).toBe(true);
      expect(channelStatusLabel(running, tx)).toBe("On");
      expect(channelIsRunning(unknown)).toBe(false);
      expect(channelStatusLabel(unknown, tx)).toBe("Not running");
    });
  });
});

describe("usage-model", () => {
  describe("usage model names", () => {
    it("strips a prefix that repeats the provider", () => {
      expect(normalizeUsageModel("openai_codex", "openai-codex/gpt-6.1-sol")).toBe("gpt-6.1-sol");
      expect(normalizeUsageModel("openai_codex", "openai/gpt-6-astra")).toBe("gpt-6-astra");
      expect(normalizeUsageModel("custom-ffsa", "custom/model")).toBe("model");
    });

    it("keeps prefixes that belong to the model name", () => {
      expect(normalizeUsageModel("custom-ffsa", "qwen/qwen3.8-27b")).toBe("qwen/qwen3.8-27b");
      expect(normalizeUsageModel("zhipu", "glm-5.3-flash")).toBe("glm-5.3-flash");
      expect(normalizeUsageModel("openai_codex", "gpt-6-astra")).toBe("gpt-6-astra");
      expect(normalizeUsageModel("acme", "/leading-slash")).toBe("/leading-slash");
    });
  });
});

describe("usage-number", () => {
  describe("usage number formats", () => {
    it("switches to locale units once a count reaches five digits", () => {
      const en = usageFormats("en");
      const zh = usageFormats("zh-CN");
      expect(en.display(10_046_620_708)).toBe("10B");
      expect(en.display(69_134)).toBe("69.1K");
      expect(en.display(3039)).toBe("3,039");
      expect(zh.display(10_046_620_708)).toBe("100.5亿");
      expect(zh.display(10_324)).toBe("1万");
      expect(zh.display(3039)).toBe("3,039");
    });

    it("keeps exact digits for titles and accessible labels", () => {
      const en = usageFormats("en");
      expect(en.exact(10_046_620_708)).toBe("10,046,620,708");
      expect(en.exact(0)).toBe("0");
    });

    it("formats chart percentages and dates for display", () => {
      expect(usageFormats("en").percent(0.5)).toBe("50%");
      expect(usageFormats("en").date("2026-10-27")).toBe("Oct 27");
    });
  });
});

describe("code-language", () => {
  describe("code language helpers", () => {
    it.each([
      ["src/App.tsx", "tsx"],
      ["templates/index.html", "markup"],
      ["Dockerfile", "docker"],
      ["Dockerfile.dev", "docker"],
      ["CMakeLists.txt", "cmake"],
      ["scripts/setup.sh:12:4", "bash"],
      ["config/settings.yaml?raw=1", "yaml"],
      ["unknown.customlang", "customlang"],
    ])("infers %s as %s", (path, language) => {
      expect(codeLanguageFromPath(path)).toBe(language);
    });

    it("normalizes aliases used by the file preview API", () => {
      expect(normalizeCodeLanguage("html")).toBe("markup");
      expect(normalizeCodeLanguage("dockerfile")).toBe("docker");
      expect(normalizeCodeLanguage(undefined)).toBe("text");
    });
  });
});

describe("image-gallery-layout", () => {
  const square = { width: 800, height: 800 };

  describe("ordered image layout", () => {
    it("chooses two balanced rows for four square images, rather than a tiny single strip", () => {
      const rows = layoutImageRows([square, square, square, square], 360, 144, 224);
      expect(rows.map((row) => row.widths.length)).toEqual([2, 2]);
      for (const row of rows) {
        expect(row.height).toBe(176);
        expect(row.widths).toEqual([176, 176]);
      }
    });

    it.each([360, 240])("preserves the order and native proportions of mixed images at %ipx", (width) => {
      const images = [
        { width: 1200, height: 800 },
        { width: 600, height: 900 },
        square,
        { width: 1600, height: 900 },
      ];
      const rows = layoutImageRows(images, width, 144, 224);
      let position = 0;
      for (const row of rows) {
        expect(row.start).toBe(position);
        expect(row.height).toBeGreaterThan(0);
        expect(row.height).toBeLessThanOrEqual(224);
        expect(row.widths.reduce((sum, item) => sum + item, IMAGE_GAP * (row.widths.length - 1))).toBeLessThanOrEqual(width + 0.001);
        for (const tileWidth of row.widths) {
          expect(tileWidth / row.height).toBeCloseTo(images[position].width / images[position].height);
          position += 1;
        }
      }
      expect(position).toBe(images.length);
      expect(rows.length).toBeLessThanOrEqual(2);
    });

    it("fits a single portrait without stretching it into a square or exceeding the height limit", () => {
      const [row] = layoutImageRows([{ width: 600, height: 900 }], 360, 144, 320);
      expect(row.height).toBe(320);
      expect(row.widths[0]).toBeCloseTo(320 * 2 / 3);
    });

    it("does not enlarge a small image beyond its original resolution", () => {
      const [row] = layoutImageRows([{ width: 48, height: 32 }], 360, 144, 320);
      expect(row).toEqual({ start: 0, widths: [48], height: 32 });
    });

    it("fits a single screenshot without empty space above or beside it", () => {
      const [tall] = layoutImageRows([{ width: 600, height: 4800 }], 360, 144, 320);
      const [wide] = layoutImageRows([{ width: 1440, height: 220 }], 360, 144, 320);
      expect(tall).toEqual({ start: 0, widths: [40], height: 320 });
      expect(wide).toEqual({ start: 0, widths: [360], height: 55 });
    });

    it("still bounds extreme frame ratios in a multi-image gallery", () => {
      const rows = layoutImageRows([{ width: 600, height: 4800 }, { width: 4800, height: 600 }], 360, 144, 224);
      expect(rows.flatMap(row => row.widths.map(width => width / row.height))).toEqual([0.5, 3]);
    });
  });
});

describe("file-preview-resource", () => {
  const payload: FilePreviewPayload = { path: "notes.txt", display_path: "notes.txt", project_path: "/workspace", size: 3, content: "One", language: "text", truncated: false };

  afterEach(() => vi.useRealTimers());

  describe("session-scoped file previews", () => {
    it("shares hover and click requests, then immediately reuses a recently viewed file", async () => {
      const fetchPreview = vi.fn().mockResolvedValue(payload);
      const resource = createFilePreviewResource(fetchPreview);
      const hover = resource.load("notes.txt");
      expect(resource.load("notes.txt")).toBe(hover);
      await hover;
      expect(resource.peek("notes.txt")).toBe(payload);
      expect(await resource.load("notes.txt")).toBe(payload);
      expect(fetchPreview).toHaveBeenCalledTimes(1);
    });

    it("revalidates older content without losing the snapshot, but does not retain it forever", async () => {
      vi.useFakeTimers();
      const updated = { ...payload, content: "Two" };
      const fetchPreview = vi.fn().mockResolvedValueOnce(payload).mockResolvedValueOnce(updated);
      const resource = createFilePreviewResource(fetchPreview);
      await resource.load("notes.txt");
      vi.advanceTimersByTime(5_001);
      expect(resource.peek("notes.txt")).toBe(payload);
      expect(await resource.load("notes.txt")).toBe(updated);
      expect(fetchPreview).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(60_001);
      expect(resource.peek("notes.txt")).toBeUndefined();
    });

    it("does not hide authorization failures behind cached data and allows a retry", async () => {
      vi.useFakeTimers();
      const fetchPreview = vi.fn().mockResolvedValueOnce(payload).mockRejectedValueOnce(new Error("401")).mockResolvedValueOnce(payload);
      const resource = createFilePreviewResource(fetchPreview);
      await resource.load("notes.txt");
      vi.advanceTimersByTime(5_001);
      await expect(resource.load("notes.txt")).rejects.toThrow("401");
      expect(resource.peek("notes.txt")).toBeUndefined();
      expect(await resource.load("notes.txt")).toBe(payload);
    });

    it("bounds entries and payload bytes; late evicted requests cannot refill the cache", async () => {
      let resolve!: (value: FilePreviewPayload) => void;
      const fetchPreview = vi.fn().mockImplementationOnce(() => new Promise<FilePreviewPayload>(r => { resolve = r; })).mockResolvedValue(payload);
      const resource = createFilePreviewResource(fetchPreview);
      const late = resource.load("old.txt");
      for (let index = 0; index < 4; index++) await resource.load(`${index}.txt`);
      resolve(payload);
      await late;
      expect(resource.peek("old.txt")).toBeUndefined();
      fetchPreview.mockResolvedValueOnce({ ...payload, content: "x".repeat(4 * 1024 * 1024 + 1) });
      await resource.load("huge.txt");
      expect(resource.peek("huge.txt")).toBeUndefined();
    });

    it("never shares data between session resources or writes browser storage", async () => {
      const writes = vi.spyOn(Storage.prototype, "setItem");
      const first = createFilePreviewResource(vi.fn().mockResolvedValue(payload));
      const second = createFilePreviewResource(vi.fn().mockResolvedValue({ ...payload, content: "Second session" }));
      await first.load("notes.txt");
      expect(second.peek("notes.txt")).toBeUndefined();
      expect((await second.load("notes.txt"))).toMatchObject({ content: "Second session" });
      expect(first.peek("notes.txt")).toBe(payload);
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
    });
  });
});
