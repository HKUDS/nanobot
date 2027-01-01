import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

import { STATIC_INVENTORY_FILE, normalizeGalleryBasePath } from "./src/dev/gallery/inventory";
import { componentInventory } from "./src/dev/gallery/inventory-plugin";
import {
  channelLocaleBundles,
  commandPaletteLocaleBundles,
  guardFocusModalityCss,
  specializePierreDiffWorker,
  webuiManualChunk,
} from "./vite.config";

const GALLERY_OUT_DIR = path.resolve(__dirname, "dist/gallery");
const MAIN_APP_ONLY_PUBLIC_FILES = ["sw.js", "manifest.json", "notification.wav"];

function staticComponentGalleryInventory(repoRoot: string): Plugin {
  return {
    name: "nanobot-static-gallery-inventory",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: STATIC_INVENTORY_FILE,
        source: JSON.stringify(componentInventory(repoRoot)),
      });
    },
  };
}

function rewritePublicBrandBase(base: string): Plugin {
  return {
    name: "nanobot-gallery-public-brand-base",
    apply: "build",
    transform(code, id) {
      if (base === "/") return null;
      if (id.startsWith("\0") || id.includes("/node_modules/") || id.includes("\\node_modules\\")) {
        return null;
      }
      const cleanId = id.split(/[?#]/, 1)[0] ?? id;
      if (!/\.[cm]?[jt]sx?$/.test(cleanId) || !code.includes("/brand/")) return null;
      const rewritten = code.replace(/(["'`])\/brand\//g, `$1${base}brand/`);
      return rewritten === code ? null : { code: rewritten, map: null };
    },
  };
}

function finalizeGalleryStaticSite(): Plugin {
  return {
    name: "nanobot-finalize-gallery-static-site",
    apply: "build",
    writeBundle(options) {
      const outDir = options.dir ?? GALLERY_OUT_DIR;
      const galleryHtml = path.join(outDir, "gallery.html");
      const indexHtml = path.join(outDir, "index.html");
      if (existsSync(galleryHtml)) {
        copyFileSync(galleryHtml, indexHtml);
      }
      writeFileSync(path.join(outDir, ".nojekyll"), "", "utf8");
      const deployedSha = (process.env.GALLERY_DEPLOY_SHA ?? "").trim();
      if (deployedSha.length > 0) {
        writeFileSync(path.join(outDir, "deployed-sha.txt"), `${deployedSha}\n`, "utf8");
      }
      for (const fileName of MAIN_APP_ONLY_PUBLIC_FILES) {
        rmSync(path.join(outDir, fileName), { force: true });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const repoRoot = path.resolve(__dirname, "..");
  const base = normalizeGalleryBasePath(env.VITE_GALLERY_BASE || process.env.VITE_GALLERY_BASE);

  return {
    base,
    plugins: [
      react(),
      channelLocaleBundles(repoRoot),
      commandPaletteLocaleBundles(repoRoot),
      staticComponentGalleryInventory(repoRoot),
      rewritePublicBrandBase(base),
      guardFocusModalityCss(),
      finalizeGalleryStaticSite(),
    ],
    resolve: {
      alias: [
        { find: "@", replacement: path.resolve(__dirname, "./src") },
        { find: /^motion\/react$/, replacement: "framer-motion" },
      ],
      dedupe: ["react", "react-dom", "react-i18next", "qrcode"],
    },
    worker: { format: "es", plugins: () => [specializePierreDiffWorker()] },
    build: {
      outDir: GALLERY_OUT_DIR,
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: {
          gallery: path.resolve(__dirname, "gallery.html"),
        },
        output: {
          manualChunks: webuiManualChunk,
        },
      },
    },
    server: {
      fs: {
        allow: [repoRoot],
      },
    },
    preview: {
      host: "127.0.0.1",
      port: 4179,
      strictPort: true,
    },
  };
});
