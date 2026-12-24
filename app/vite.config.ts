import { paraglideVitePlugin } from '@inlang/paraglide-js'
import adapter from '@sveltejs/adapter-static'
import { sveltekit } from '@sveltejs/kit/vite'
import { defineConfig } from 'vite'

const apiTarget = process.env.NANOBOT_API_URL ?? 'http://127.0.0.1:8765'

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
        pages: '../nanobot/web/dist',
        assets: '../nanobot/web/dist',
        fallback: 'index.html',
        precompress: true,
      }),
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
