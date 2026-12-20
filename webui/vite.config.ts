import { defineConfig, loadEnv, transformWithEsbuild, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SETTINGS_SECTION_KEYS } from "./src/components/settings/contracts";
import { readStartupLayout, StartupSkeleton } from "./src/components/StartupSkeleton";
import { componentGallery } from "./src/dev/gallery/inventory-plugin";
import { findCssFocusModalityViolations } from "./scripts/check-focus-modality.mjs";

function startupSkeleton(): Plugin {
  return {
    name: "nanobot-startup-skeleton",
    transformIndexHtml: {
      order: "post",
      async handler(html) {
        if (!html.includes("<!--startup-shell-->")) return html;
        const rawCss = [
          "content-column.css", "settings/shared/catalog-layout.css", "startup-skeleton.css",
          "conversation-placeholders.css", "startup-conversation.css", "startup-management.css",
        ].map(file => readFileSync(path.resolve(__dirname, "src/components", file), "utf8")).join("\n");
        const css = (await transformWithEsbuild(rawCss, "startup-skeleton.css", {
          loader: "css",
          minify: true,
        })).code.trim();
        const initialize = `var shell = document.querySelector('.startup-shell'); var layout = (${readStartupLayout.toString()})(${JSON.stringify(SETTINGS_SECTION_KEYS)});
          shell.dataset.startupSurface = layout.surface; shell.dataset.startupSection = layout.section;
          shell.dataset.existingChat = String(layout.existingChat); shell.dataset.calendarWeeks = String(layout.calendarWeeks);`;
        return html.replace("<!--startup-style-->", `<style>${css}</style>`)
          .replace("<!--startup-shell-->", renderToStaticMarkup(createElement(StartupSkeleton)))
          .replace("<!--startup-script-->", `<script>${initialize}</script>`)
          .replace(/<link rel="stylesheet"/g, '<link rel="preload" as="style" data-app-stylesheet');
      },
    },
  };
}

const GZIP_MIN_BYTES = 4 * 1024;
const GZIP_ASSET_PATTERN = /\.(?:css|html|js|json|mjs|svg)$/i;
const LAZY_FEATURE_CHUNK_PREFIXES = [
  "markdown-vendor-", "markdown-diagrams-", "MermaidBlock-", "HighlightedCode-",
  "code-highlighter-", "PierreFileDiff-", "katex-",
  "motion-features-", "PairingCodePopup-", "HostSwitcherView-", "HostCompatibilityDialog-",
  "UpdateFlowDialog-", "AuthForm-", "SettingsView-",
  "ThreadConversationViewport-", "PreviewPane-", "FilePreviewPanel-",
  "ContextInspector-", "SubagentTasks-", "SubagentTaskDock-",
];

const ENTRY_FORBIDDEN_MODULE_PATTERNS = [
  /\/framer-motion\/dist\/es\/motion\/features\/(?:drag|layout|dom-max)\//,
  /\/motion-dom\/dist\/es\/projection\/node\/create-projection-node\.mjs$/,
  /\/nanobot\/channels\/[^/]+\/webui\/index\.tsx?$/,
  /\/src\/channel-plugins\/registry\.ts$/,
  /\/src\/components\/pairing\/PairingCodePopup\.tsx$/,
  /\/src\/components\/remote\/(?:HostSwitcherView|HostCompatibilityDialog)\.tsx$/,
  /\/src\/providers\/UpdateFlowDialog\.tsx$/,
  /\/src\/components\/shell\/AuthForm\.tsx$/,
  /\/src\/components\/thread\/(?:ThreadConversationViewport|ThreadViewport|ThreadMessages|ContextInspector|SubagentTasks|SubagentTaskDock)\.tsx$/,
  /\/src\/components\/(?:PreviewPane|FilePreviewPanel)\.tsx$/,
];

const THREAD_SHELL_FORBIDDEN_MODULE_PATTERNS = [
  /\/src\/components\/thread\/(?:ThreadConversationViewport|ThreadViewport|ThreadMessages|ContextInspector|SubagentTasks|SubagentTaskDock)\.tsx$/,
  /\/src\/components\/thread\/activity\/TrajectoryTimeline\.tsx$/,
  /\/src\/components\/(?:PreviewPane|FilePreviewPanel)\.tsx$/,
];

const FORBIDDEN_MONOLITHIC_COMMAND_LOCALE = /\/nanobot\/command\/locales\/[^/]+\.json$/;

export function entryLazyFeatureImports(imports: string[]): string[] {
  return imports.filter((fileName) =>
    LAZY_FEATURE_CHUNK_PREFIXES.some((prefix) => path.basename(fileName).startsWith(prefix)),
  );
}

export function entryForbiddenModules(moduleIds: string[]): string[] {
  return moduleIds.filter((id) => {
    const normalized = id.replaceAll("\\", "/");
    return ENTRY_FORBIDDEN_MODULE_PATTERNS.some((pattern) => pattern.test(normalized));
  });
}

export function threadShellForbiddenModules(moduleIds: string[]): string[] {
  return moduleIds.filter((id) => {
    const normalized = id.replaceAll("\\", "/");
    return THREAD_SHELL_FORBIDDEN_MODULE_PATTERNS.some((pattern) => pattern.test(normalized));
  });
}

function collectTransitiveModuleIds(
  startFileName: string,
  bundle: Record<string, { type: string; imports?: string[]; moduleIds?: string[] }>,
): string[] {
  const visited = new Set<string>();
  const pending = [startFileName];
  const modules: string[] = [];
  for (const fileName of pending) {
    if (visited.has(fileName)) continue;
    visited.add(fileName);
    const chunk = bundle[fileName];
    if (chunk?.type !== "chunk") continue;
    if (chunk.moduleIds) modules.push(...chunk.moduleIds);
    if (chunk.imports) pending.push(...chunk.imports);
  }
  return modules;
}

function guardWebuiChunkBoundaries(): Plugin {
  return {
    name: "nanobot-guard-webui-chunk-boundaries",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const rawCommandLocales = output.moduleIds.filter((id) =>
          FORBIDDEN_MONOLITHIC_COMMAND_LOCALE.test(id.replaceAll("\\", "/")),
        );
        if (rawCommandLocales.length > 0) {
          this.error(`${output.fileName} statically bundles monolithic command locale JSON: ${rawCommandLocales.join(", ")}`);
        }
        if (output.isEntry) {
          const unexpected = entryLazyFeatureImports(output.imports);
          if (unexpected.length > 0) {
            this.error(`WebUI entry chunk statically imports lazy features: ${unexpected.join(", ")}`);
          }
          const forbidden = entryForbiddenModules(collectTransitiveModuleIds(output.fileName, bundle));
          if (forbidden.length > 0) {
            this.error(`WebUI entry chunk statically bundles lazy modules: ${forbidden.join(", ")}`);
          }
        }
        if (output.facadeModuleId?.replaceAll("\\", "/").endsWith("/src/components/thread/ThreadShell.tsx")) {
          const forbidden = threadShellForbiddenModules(collectTransitiveModuleIds(output.fileName, bundle));
          if (forbidden.length > 0) {
            this.error(`ThreadShell statically bundles lazy thread-only modules: ${forbidden.join(", ")}`);
          }
        }
        if (!output.moduleIds.some((id) => /\/(?:PierreFileDiff\.tsx|code-highlighter-grammars\.ts)$/.test(id.replaceAll("\\", "/")))) continue;
        const visited = new Set<string>();
        const pending = [output.fileName];
        for (const fileName of pending) {
          if (visited.has(fileName)) continue;
          visited.add(fileName);
          if (path.basename(fileName).startsWith("markdown-vendor-")) {
            this.error(`${output.fileName} statically loads the Markdown parser via ${fileName}`);
          }
          const dependency = bundle[fileName];
          if (dependency?.type === "chunk") pending.push(...dependency.imports);
        }
      }
    },
  };
}

const PIERRE_WORKER_MODULES = "/node_modules/@pierre/diffs/dist/worker/";

function specializePierreDiffWorker(): Plugin {
  return {
    name: "nanobot-specialize-pierre-diff-worker",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes(PIERRE_WORKER_MODULES) || !code.includes("__DIFFS_WORKER__")) return;
      // Pierre's pool resolves grammars and themes on the main thread and sends them to the worker.
      return transformWithEsbuild(code, id, {
        loader: "js",
        define: { __DIFFS_WORKER__: "true" },
        minifySyntax: true,
      });
    },
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
      if (!chunks.some((chunk) => chunk.isEntry && chunk.facadeModuleId?.includes(PIERRE_WORKER_MODULES))) return;
      if (chunks.some((chunk) => chunk.moduleIds.some((id) => /\/node_modules\/@shikijs\/(?:langs|themes)\//.test(id)))) {
        this.error("Pierre diff Worker bundles Shiki grammars or themes that should come from the main thread");
      }
    },
  };
}

export function guardFocusModalityCss(): Plugin {
  return {
    name: "nanobot-guard-focus-modality-css",
    apply: "build",
    generateBundle(_options, bundle) {
      const violations: string[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type !== "asset" || !output.fileName.endsWith(".css")) continue;
        const css = typeof output.source === "string"
          ? output.source
          : Buffer.from(output.source).toString("utf8");
        for (const violation of findCssFocusModalityViolations(css, output.fileName)) {
          violations.push(
            `${violation.file}:${violation.line}: ${violation.reason} (${violation.selector})`,
          );
        }
      }
      if (violations.length > 0) {
        this.error(
          `Ungated pointer focus ring(s) detected in compiled CSS:\n${violations.join("\n")}`,
        );
      }
    },
  };
}

export function writeCompressedWebuiAssets(outputDir: string, fileNames: string[]): void {
  for (const fileName of fileNames) {
    if (!GZIP_ASSET_PATTERN.test(fileName)) continue;
    const outputPath = path.resolve(outputDir, fileName);
    const bytes = readFileSync(outputPath);
    if (bytes.byteLength < GZIP_MIN_BYTES) continue;
    const compressed = gzipSync(bytes, { level: 9 });
    if (compressed.byteLength >= bytes.byteLength) continue;
    writeFileSync(`${outputPath}.gz`, compressed);
  }
}

export function gzipWebuiAssets(): Plugin {
  return {
    name: "nanobot-gzip-webui-assets",
    apply: "build",
    writeBundle(options, bundle) {
      const outputDir = options.dir ?? (options.file ? path.dirname(options.file) : undefined);
      if (!outputDir) {
        throw new Error("WebUI gzip build requires a Rollup output directory");
      }
      writeCompressedWebuiAssets(outputDir, Object.keys(bundle));
    },
  };
}

const HTML_SERIALIZER_PACKAGES = [
  "hast-util-to-html", "hast-util-whitespace", "property-information", "html-void-elements",
  "comma-separated-tokens", "space-separated-tokens", "stringify-entities", "ccount",
  "character-entities-html4", "character-entities-legacy", "zwitch",
];

const CHANNEL_LOCALE_MANIFEST_ID = "virtual:nanobot-channel-locale-manifest";
const RESOLVED_CHANNEL_LOCALE_MANIFEST_ID = `\0${CHANNEL_LOCALE_MANIFEST_ID}`;
const CHANNEL_LOCALE_BUNDLE_PREFIX = "virtual:nanobot-channel-locales/";
const RESOLVED_CHANNEL_LOCALE_BUNDLE_PREFIX = `\0${CHANNEL_LOCALE_BUNDLE_PREFIX}`;

const COMMAND_PALETTE_MANIFEST_ID = "virtual:nanobot-command-palette-manifest";
const RESOLVED_COMMAND_PALETTE_MANIFEST_ID = `\0${COMMAND_PALETTE_MANIFEST_ID}`;
const COMMAND_PALETTE_BUNDLE_PREFIX = "virtual:nanobot-command-palette/";
const RESOLVED_COMMAND_PALETTE_BUNDLE_PREFIX = `\0${COMMAND_PALETTE_BUNDLE_PREFIX}`;

function scanChannelLocaleFiles(repoRoot: string): {
  channels: string[];
  locales: string[];
  filesByChannel: Map<string, Map<string, string>>;
} {
  const channelsRoot = path.resolve(repoRoot, "nanobot/channels");
  const filesByChannel = new Map<string, Map<string, string>>();
  const locales = new Set<string>();
  for (const entry of readdirSync(channelsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const localesDir = path.join(channelsRoot, entry.name, "webui", "locales");
    if (!existsSync(localesDir)) continue;
    const byLocale = new Map<string, string>();
    for (const file of readdirSync(localesDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const locale = file.name.slice(0, -".json".length);
      byLocale.set(locale, path.join(localesDir, file.name).replaceAll("\\", "/"));
      locales.add(locale);
    }
    if (byLocale.size > 0) filesByChannel.set(entry.name, byLocale);
  }
  return {
    channels: [...filesByChannel.keys()].sort(),
    locales: [...locales].sort(),
    filesByChannel,
  };
}

/**
 * Collapses the 18x12 channel locale JSON glob into 12 per-locale virtual bundles
 * so the entry chunk carries 12 tiny dynamic loaders instead of 216 glob stubs.
 */
function channelLocaleBundles(repoRoot: string): Plugin {
  return {
    name: "nanobot-channel-locale-bundles",
    resolveId(id) {
      if (id === CHANNEL_LOCALE_MANIFEST_ID) return RESOLVED_CHANNEL_LOCALE_MANIFEST_ID;
      if (id.startsWith(CHANNEL_LOCALE_BUNDLE_PREFIX)) return `\0${id}`;
      return null;
    },
    load(id) {
      if (id === RESOLVED_CHANNEL_LOCALE_MANIFEST_ID) {
        const { channels, locales } = scanChannelLocaleFiles(repoRoot);
        const loaders = locales
          .map((locale) => `  ${JSON.stringify(locale)}: () => import(${JSON.stringify(`${CHANNEL_LOCALE_BUNDLE_PREFIX}${locale}`)}),`)
          .join("\n");
        return `export const channels = ${JSON.stringify(channels)};\nexport const localeLoaders = {\n${loaders}\n};\n`;
      }
      if (id.startsWith(RESOLVED_CHANNEL_LOCALE_BUNDLE_PREFIX)) {
        const locale = id.slice(RESOLVED_CHANNEL_LOCALE_BUNDLE_PREFIX.length);
        const { channels, filesByChannel } = scanChannelLocaleFiles(repoRoot);
        const imports: string[] = [];
        const entries: string[] = [];
        channels.forEach((channel, index) => {
          const byLocale = filesByChannel.get(channel)!;
          const filePath = byLocale.get(locale) ?? byLocale.get("en");
          if (!filePath) return;
          imports.push(`import c${index} from ${JSON.stringify(filePath)};`);
          entries.push(`  ${JSON.stringify(channel)}: c${index},`);
        });
        return `${imports.join("\n")}\nexport default {\n${entries.join("\n")}\n};\n`;
      }
      return null;
    },
  };
}

/**
 * Slices `nanobot/command/locales/palette.json` by locale at build time so the
 * WebUI downloads only the active locale's ~1 KiB palette labels inside its
 * `locale-<lang>` chunk instead of bundling all 12 locales of all 4 command JSON files.
 */
function commandPaletteLocaleBundles(repoRoot: string): Plugin {
  const palettePath = path.resolve(repoRoot, "nanobot/command/locales/palette.json");
  const readPalette = (): Record<string, Record<string, string>> =>
    JSON.parse(readFileSync(palettePath, "utf8")) as Record<string, Record<string, string>>;

  return {
    name: "nanobot-command-palette-locale-bundles",
    resolveId(id) {
      if (id === COMMAND_PALETTE_MANIFEST_ID) return RESOLVED_COMMAND_PALETTE_MANIFEST_ID;
      if (id.startsWith(COMMAND_PALETTE_BUNDLE_PREFIX)) return `\0${id}`;
      return null;
    },
    load(id) {
      if (id === RESOLVED_COMMAND_PALETTE_MANIFEST_ID) {
        this.addWatchFile(palettePath);
        const palette = readPalette();
        const locales = new Set<string>();
        for (const entry of Object.values(palette)) {
          for (const locale of Object.keys(entry)) locales.add(locale);
        }
        const loaders = [...locales]
          .sort()
          .map((locale) => `  ${JSON.stringify(locale)}: () => import(${JSON.stringify(`${COMMAND_PALETTE_BUNDLE_PREFIX}${locale}`)}),`)
          .join("\n");
        return `export const paletteLocaleLoaders = {\n${loaders}\n};\n`;
      }
      if (id.startsWith(RESOLVED_COMMAND_PALETTE_BUNDLE_PREFIX)) {
        this.addWatchFile(palettePath);
        const locale = id.slice(RESOLVED_COMMAND_PALETTE_BUNDLE_PREFIX.length);
        const palette = readPalette();
        const sliced: Record<string, string> = {};
        for (const [key, entry] of Object.entries(palette)) {
          const text = Object.hasOwn(entry, locale) ? entry[locale] : entry.en;
          if (typeof text === "string") sliced[key] = text;
        }
        return `export default ${JSON.stringify(sliced)};\n`;
      }
      return null;
    },
  };
}

export function webuiManualChunk(id: string): string | undefined {
  const virtualChannelLocale = /^\0virtual:nanobot-channel-locales\/([^/]+)$/.exec(id)?.[1];
  if (virtualChannelLocale) return `locale-${virtualChannelLocale}`;
  const virtualCommandPaletteLocale = /^\0virtual:nanobot-command-palette\/([^/]+)$/.exec(id)?.[1];
  if (virtualCommandPaletteLocale) return `locale-${virtualCommandPaletteLocale}`;
  const locale = /\/webui\/locales\/([^/]+)\.json$/.exec(id)?.[1]
    ?? /\/src\/i18n\/locales\/([^/]+)\/common\.json$/.exec(id)?.[1];
  if (locale) return `locale-${locale}`;
  // Clipboard actions are shared with lazy Markdown and must not pull it into the shell.
  if (id.endsWith("/src/lib/clipboard.ts")) return "clipboard";
  if (id.endsWith("/src/lib/markdown-math.ts")
    || id.includes("node_modules/rehype-katex/")
    // The micromark barrel also exports an HTML renderer that imports KaTeX.
    || (id.includes("node_modules/micromark-extension-math/") && id.endsWith("/html.js"))) {
    return "markdown-math";
  }
  if (
    id.includes("node_modules/react/")
    || id.includes("node_modules/react-dom/")
    || id.includes("node_modules/scheduler/")
    || id.includes("node_modules/clsx/")
    || id.includes("vite/preload-helper")
  ) {
    return "react-vendor";
  }
  // Streamdown retains a lazy viewer shell, not the native Mermaid engine.
  if (id.includes("node_modules/streamdown/dist/mermaid-")) return "markdown-diagrams";
  if (id.includes("node_modules/streamdown/dist/highlighted-body-")) return "markdown-code";
  // Keep the serializer and its dependencies together so syntax highlighting never loads the Markdown parser.
  if (HTML_SERIALIZER_PACKAGES.some((name) => id.includes(`/node_modules/${name}/`))) return "html-serializer";
  if (
    id.includes("node_modules/streamdown")
    || id.includes("node_modules/remend")
    || id.includes("node_modules/remark-")
    || id.includes("node_modules/rehype-")
    || id.includes("node_modules/unified")
    || id.includes("node_modules/mdast-")
    || id.includes("node_modules/hast-")
    || id.includes("node_modules/micromark")
    || id.includes("node_modules/unist-")
  ) {
    return "markdown-vendor";
  }
  if (id.includes("node_modules/katex")) {
    return "katex";
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const target = env.NANOBOT_API_URL ?? "http://127.0.0.1:8765";
  const hmrPath = "/__nanobot_vite_hmr";

  return {
    plugins: [
      react(),
      startupSkeleton(),
      channelLocaleBundles(path.resolve(__dirname, "..")),
      commandPaletteLocaleBundles(path.resolve(__dirname, "..")),
      componentGallery(path.resolve(__dirname, "..")),
      guardWebuiChunkBoundaries(),
      guardFocusModalityCss(),
      gzipWebuiAssets(),
    ],
    resolve: {
      alias: [
        { find: "@", replacement: path.resolve(__dirname, "./src") },
        // motion@14.4.0's dist/es/react.mjs evaluates `const motion = fm.motion` at module
        // top level, defeating Rollup tree-shaking of `domMax` even when only `m` / `LazyMotion`
        // are imported. `framer-motion` (motion's direct implementation) uses pure ESM re-exports.
        { find: /^motion\/react$/, replacement: "framer-motion" },
      ],
      // Channel-owned UI lives beside the Python package, outside webui/.
      // Resolve its shared frontend dependencies from this app's root.
      dedupe: ["react", "react-dom", "react-i18next", "qrcode"],
    },
    optimizeDeps: {
      // Pre-bundle Dialog up front, including lazy settings/sheets. Excluding
      // it splits its layer/focus state from optimized Popover and DropdownMenu,
      // so nested overlays can dismiss the wrong layer in development.
      include: [
        "@radix-ui/react-dialog",
        "@pierre/diffs", "@pierre/diffs/worker", "@pierre/highlights",
        "shiki/core", "shiki/langs", "shiki/engine/javascript",
        // Vite's HTML scan does not follow the lazy Worker entry. Discovering
        // these imports on first render would reload the page and lose UI state.
        "pele/lazy", "saxes", "css-tree/parser", "css-tree/walker", "css-tree/generator",
      ],
    },
    worker: { format: "es", plugins: () => [specializePierreDiffWorker()] },
    build: {
      outDir: path.resolve(__dirname, "../nanobot/web/dist"),
      emptyOutDir: true,
      manifest: "asset-manifest.json",
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks: webuiManualChunk,
        },
      },
    },
    server: {
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      fs: {
        allow: [path.resolve(__dirname, "..")],
      },
      // Keep Vite's HMR socket on a dedicated path. Nanobot's app WebSocket is
      // opened directly from the browser to the gateway, so the dev server
      // should never proxy WebSocket upgrades.
      hmr: {
        host: "127.0.0.1",
        path: hmrPath,
      },
      proxy: {
        "/webui": { target, changeOrigin: true },
        "/api": { target, changeOrigin: true },
        "/auth": { target, changeOrigin: true },
      },
    },
    test: {
      environment: "happy-dom",
      globals: true,
      setupFiles: ["./src/tests/setup.ts"],
      include: [
        "src/**/*.{test,spec}.{ts,tsx}",
        "../nanobot/channels/*/tests/webui/**/*.{test,spec}.{ts,tsx}",
      ],
      coverage: {
        provider: "v8",
        // With external sources, V8 matches absolute paths rather than paths relative to webui.
        allowExternal: true,
        include: ["**/webui/src/**/*.{ts,tsx}", "**/packages/client-core/**/*.ts"],
        exclude: ["**/webui/src/tests/**", "**/webui/src/dev/**", "**/*.d.ts"],
        reporter: ["text", "json-summary"],
        thresholds: {
          statements: 85,
          branches: 80,
          functions: 80,
          lines: 85,
        },
      },
    },
  };
});
