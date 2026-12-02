import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'

// The mini-app UI: one self-contained index.html (Layla loads it from a file or a URL).
export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [react(), viteSingleFile()],
  build: { outDir: 'dist/app', emptyOutDir: true, target: 'es2020' },
})
