import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { rollup } from "rollup";

import webuiConfig, {
  entryForbiddenModules,
  entryLazyFeatureImports,
  guardFocusModalityCss,
  gzipWebuiAssets,
  threadShellForbiddenModules,
  webuiManualChunk,
} from "../../vite.config";

describe("vite config", () => {
  it("pre-bundles overlay and diagram worker deps and guards entry lazy feature imports", () => {
    const config = webuiConfig({ command: "serve", mode: "test" });
    expect(config.optimizeDeps?.include).toContain("@radix-ui/react-dialog");
    expect(config.optimizeDeps?.exclude ?? []).not.toContain("@radix-ui/react-dialog");
    expect(config.optimizeDeps?.include).toEqual(expect.arrayContaining([
      "pele/lazy", "saxes", "css-tree/parser", "css-tree/walker", "css-tree/generator",
    ]));

    expect(entryLazyFeatureImports(["assets/react-vendor-abc.js"])).toEqual([]);
    expect(entryLazyFeatureImports([
      "assets/markdown-vendor-abc.js",
      "assets/HighlightedCode-def.js",
      "assets/code-highlighter-ghi.js",
      "assets/PierreFileDiff-jkl.js",
      "assets/katex-mno.js",
      "assets/MermaidBlock-pqr.js",
      "assets/motion-features-stu.js",
      "assets/PairingCodePopup-vwx.js",
      "assets/HostSwitcherView-yz0.js",
      "assets/ThreadConversationViewport-123.js",
      "assets/UpdateFlowDialog-456.js",
    ])).toEqual([
      "assets/markdown-vendor-abc.js",
      "assets/HighlightedCode-def.js",
      "assets/code-highlighter-ghi.js",
      "assets/PierreFileDiff-jkl.js",
      "assets/katex-mno.js",
      "assets/MermaidBlock-pqr.js",
      "assets/motion-features-stu.js",
      "assets/PairingCodePopup-vwx.js",
      "assets/HostSwitcherView-yz0.js",
      "assets/ThreadConversationViewport-123.js",
      "assets/UpdateFlowDialog-456.js",
    ]);

    expect(entryForbiddenModules([
      "/repo/webui/src/App.tsx",
      "/repo/webui/src/channel-plugins/metadata.ts",
      "/repo/webui/src/channel-plugins/registry.ts",
      "/repo/nanobot/channels/telegram/webui/index.tsx",
      "/repo/webui/node_modules/motion-dom/dist/es/projection/node/create-projection-node.mjs",
      "/repo/webui/src/components/pairing/PairingCodePopup.tsx",
      "/repo/webui/src/providers/UpdateFlowDialog.tsx",
    ])).toEqual([
      "/repo/webui/src/channel-plugins/registry.ts",
      "/repo/nanobot/channels/telegram/webui/index.tsx",
      "/repo/webui/node_modules/motion-dom/dist/es/projection/node/create-projection-node.mjs",
      "/repo/webui/src/components/pairing/PairingCodePopup.tsx",
      "/repo/webui/src/providers/UpdateFlowDialog.tsx",
    ]);

    expect(threadShellForbiddenModules([
      "/repo/webui/src/components/thread/ThreadShell.tsx",
      "/repo/webui/src/components/thread/WelcomeThreadViewport.tsx",
      "/repo/webui/src/components/thread/ThreadConversationViewport.tsx",
      "/repo/webui/src/components/thread/activity/TrajectoryTimeline.tsx",
      "/repo/webui/src/components/PreviewPane.tsx",
      "/repo/webui/src/components/thread/ContextInspector.tsx",
    ])).toEqual([
      "/repo/webui/src/components/thread/ThreadConversationViewport.tsx",
      "/repo/webui/src/components/thread/activity/TrajectoryTimeline.tsx",
      "/repo/webui/src/components/PreviewPane.tsx",
      "/repo/webui/src/components/thread/ContextInspector.tsx",
    ]);
  });

  it("compresses finalized files after Rollup writes the bundle", async () => {
    const plugin = gzipWebuiAssets();
    const outputDir = mkdtempSync(path.join(tmpdir(), "nanobot-vite-gzip-"));
    const assetPath = path.join(outputDir, "assets", "index-final.js");
    const finalized = Buffer.from(
      "const __vite__mapDeps = ['assets/lazy-feature.js'];\n".repeat(200),
    );
    const build = await rollup({
      input: "virtual-entry",
      plugins: [
        {
          name: "fixture-entry",
          resolveId: (id) => id === "virtual-entry" ? id : null,
          load: (id) => id === "virtual-entry" ? 'console.log("stale in-memory bytes");' : null,
        },
        {
          name: "finalize-on-disk",
          writeBundle: {
            sequential: true,
            handler() { writeFileSync(assetPath, finalized); },
          },
        },
        plugin,
      ],
    });
    try {
      await build.write({ dir: outputDir, format: "es", entryFileNames: "assets/index-final.js" });
      expect(gunzipSync(readFileSync(`${assetPath}.gz`))).toEqual(finalized);
    } finally {
      await build.close();
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("assigns manual chunks for locales, core React, markdown vendors, and lazy renderers", () => {
    expect(webuiManualChunk("/repo/webui/src/i18n/locales/en/common.json")).toBe("locale-en");
    expect(webuiManualChunk("/repo/nanobot/channels/slack/webui/locales/en.json")).toBe("locale-en");
    expect(webuiManualChunk("/repo/nanobot/channels/slack/webui/locales/zh-CN.json")).toBe("locale-zh-CN");
    expect(webuiManualChunk("\0virtual:nanobot-channel-locales/en")).toBe("locale-en");
    expect(webuiManualChunk("\0virtual:nanobot-channel-locales/zh-CN")).toBe("locale-zh-CN");
    expect(webuiManualChunk("\0virtual:nanobot-command-palette/en")).toBe("locale-en");
    expect(webuiManualChunk("\0virtual:nanobot-command-palette/ru")).toBe("locale-ru");
    expect(webuiManualChunk("/repo/node_modules/rehype-katex/index.js")).toBe("markdown-math");
    expect(webuiManualChunk("/repo/webui/src/lib/markdown-math.ts")).toBe("markdown-math");
    expect(webuiManualChunk("/repo/node_modules/micromark-extension-math/lib/html.js")).toBe("markdown-math");
    expect(webuiManualChunk("/repo/webui/src/lib/clipboard.ts")).toBe("clipboard");

    expect(webuiManualChunk("/repo/node_modules/react/index.js")).toBe("react-vendor");
    expect(webuiManualChunk("/repo/node_modules/react-dom/client.js")).toBe("react-vendor");
    expect(webuiManualChunk("/repo/node_modules/scheduler/index.js")).toBe("react-vendor");
    expect(webuiManualChunk("/repo/node_modules/clsx/dist/clsx.mjs")).toBe("react-vendor");
    expect(webuiManualChunk("\0vite/preload-helper.js")).toBe("react-vendor");

    expect(webuiManualChunk("/repo/node_modules/hast-util-to-jsx-runtime/lib/index.js")).toBe("markdown-vendor");
    expect(webuiManualChunk("/repo/webui/src/components/markdown-diagrams/context.tsx")).toBeUndefined();
    expect(webuiManualChunk("/repo/node_modules/streamdown/dist/index.js")).toBe("markdown-vendor");
    expect(webuiManualChunk("/repo/node_modules/remend/dist/index.js")).toBe("markdown-vendor");

    expect(webuiManualChunk("/repo/node_modules/streamdown/dist/mermaid-ABC.js")).toBe("markdown-diagrams");
    expect(webuiManualChunk("/repo/node_modules/streamdown/dist/highlighted-body-ABC.js")).toBe("markdown-code");
    expect(webuiManualChunk("/repo/node_modules/@shikijs/langs/dist/ini.mjs")).toBeUndefined();
  });

  it("blocks production builds whose emitted CSS contains ungated pointer focus rings", async () => {
    const runBuild = async (css: string) => {
      const build = await rollup({
        input: "virtual-entry",
        plugins: [
          {
            name: "fixture-css-bundle",
            resolveId: (id) => id === "virtual-entry" ? id : null,
            load: (id) => id === "virtual-entry" ? "export const ok = true;" : null,
            generateBundle() {
              this.emitFile({ type: "asset", fileName: "assets/index.css", source: css });
            },
          },
          guardFocusModalityCss(),
        ],
      });
      try {
        await build.generate({ format: "es" });
      } finally {
        await build.close();
      }
    };

    await expect(runBuild(
      ":where(:root:not([data-focus-modality=pointer])) .row:focus-visible { box-shadow: inset 0 0 0 2px black; }\n"
      + "@media (forced-colors: active) { .row:focus-within { outline: 2px solid Highlight; } }",
    )).resolves.toBeUndefined();

    await expect(runBuild(
      ".session-search-input:focus-within { box-shadow: inset 0 0 0 2px black; }",
    )).rejects.toThrow("Ungated pointer focus ring(s) detected in compiled CSS");
  });
});
