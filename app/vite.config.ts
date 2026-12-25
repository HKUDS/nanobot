import { paraglideVitePlugin } from '@inlang/paraglide-js'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

import adapter from '@sveltejs/adapter-static'
import type { Adapter } from '@sveltejs/kit'
import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

const apiTarget = process.env.NANOBOT_API_URL ?? 'http://127.0.0.1:8765'

/**
 * Set only where /preview is built to stand on a page of its own, without a
 * gateway: the path it is served at, such as /nanobot, or nothing.
 */
const { GALLERY_BASE: galleryBase } = process.env
const isGallery = galleryBase !== undefined
const outDir = isGallery ? 'dist' : '../nanobot/web/dist'

function basePath(path = ''): '' | `/${string}` {
  const name = path.replaceAll(/^\/+|\/+$/g, '')
  return name ? `/${name}` : ''
}

const COMPRESSED = /\.(?:css|html|js|json|svg)$/u
/**
 * Smaller ones do not get to the browser any sooner.
 */
const WORTH_BYTES = 4096

/**
 * Puts a smaller copy next to each file, for the gateway to send. The
 * adapter can do so itself, but many at once, which crashes the Bun that
 * packages are built with.
 */
function withCopies(base: Adapter): Adapter {
  return {
    ...base,
    adapt: async (builder) => {
      await base.adapt(builder)
      const names = readdirSync(outDir, {
        encoding: 'utf8',
        recursive: true,
      })
      for (const name of names.filter((each) => COMPRESSED.test(each))) {
        const file = path.join(outDir, name)
        const bytes = readFileSync(file)
        if (bytes.length >= WORTH_BYTES) {
          writeFileSync(`${file}.gz`, gzipSync(bytes, { level: 9 }))
        }
      }
    },
  }
}

const site = adapter({
  pages: outDir,
  assets: outDir,
  fallback: 'index.html',
})

export default defineConfig({
  plugins: [
    paraglideVitePlugin({
      project: './project.inlang',
    }),
    sveltekit({
      compilerOptions: {
        // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
        runes: ({ filename }) =>
          filename.split(/[/\\]/).includes('node_modules')
            ? undefined
            : true,
      },
      adapter: isGallery ? site : withCopies(site),
      paths: { base: basePath(galleryBase) },
      ...(isGallery && { serviceWorker: { register: false } }),
    }),
  ],
  server: {
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
      },
      '/auth': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/webui': {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
})
