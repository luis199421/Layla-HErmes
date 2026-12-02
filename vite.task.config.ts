import { defineConfig } from 'vite'

// The background task core, as a plain script for Layla's QuickJS runtime (no modules).
// scripts/package.mjs wraps it with the self-updating loader to make task.js.
export default defineConfig({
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
