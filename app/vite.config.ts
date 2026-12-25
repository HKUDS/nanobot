import { paraglideVitePlugin } from '@inlang/paraglide-js'
import adapter from '@sveltejs/adapter-static'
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
      adapter: adapter({
        pages: outDir,
        assets: outDir,
        fallback: 'index.html',
        precompress: !isGallery,
      }),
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
