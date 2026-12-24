import { createRequire, syncBuiltinESMExports } from 'node:module'

import { plugin } from 'bun'

/**
 * SvelteKit asks TypeScript 7 to look over the configuration, which reaches
 * for parts of Node that Bun does not have. It builds without TypeScript,
 * so here there is none. `bun run check` is what checks types.
 */
plugin({
  name: 'without-typescript',
  setup({ module }) {
    module('typescript', () => {
      throw new Error('TypeScript does not run in Bun')
    })
  },
})

/**
 * Part of the build happens in workers, which do not load this by
 * themselves.
 */
const threads = createRequire(import.meta.url)('node:worker_threads')
threads.Worker = class extends threads.Worker {
  constructor(file, options) {
    super(file, { ...options, preload: [import.meta.path] })
  }
}
syncBuiltinESMExports()
