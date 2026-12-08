import { defineConfig } from 'vite'
import { repoConfig } from './scripts/repo.mjs'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'
import pkg from './package.json' with { type: 'json' }

// The mini-app UI: one self-contained index.html (Layla loads it from a file or a URL).
export default defineConfig({
  // Update locations come from the repository being built, not from the source code.
  define: { __HERMES_REPO__: JSON.stringify(repoConfig()) },
  base: './',
  publicDir: false,
  plugins: [
    react(),
    viteSingleFile(),
    { name: 'hermes-version', transformIndexHtml: (html) => html.replace('%HERMES_VERSION%', pkg.version) },
  ],
  build: { outDir: 'dist/app', emptyOutDir: true, target: 'es2020' },
})
