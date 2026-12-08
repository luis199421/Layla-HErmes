import { defineConfig } from 'vite'
import { repoConfig } from './scripts/repo.mjs'

// The background task core, as a plain script for Layla's QuickJS runtime (no modules).
// scripts/package.mjs wraps it with the self-updating loader to make task.js.
export default defineConfig({
  // Update locations come from the repository being built, not from the source code.
  define: { __HERMES_REPO__: JSON.stringify(repoConfig()) },
  publicDir: false,
  build: {
    outDir: 'dist/task',
    emptyOutDir: true,
    target: 'es2020',
    minify: true,
    lib: {
      entry: 'src/task/core.ts',
      formats: ['iife'],
      name: 'HermesTaskCore',
      fileName: () => 'task-core.js',
    },
  },
})
