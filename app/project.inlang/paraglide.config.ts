import { defineConfig } from '@inlang/paraglide-js'

export default defineConfig({
  outdir: './src/lib/paraglide',
  strategy: ['localStorage', 'preferredLanguage', 'baseLocale'],
  emitTsDeclarations: true,
  disableAsyncLocalStorage: true,
})
