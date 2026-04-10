import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Monorepo: server-gui lives 1 level below root; shared/ is a sibling
      '../../../../shared': resolve(__dirname, '../shared'),
      '../../../shared':    resolve(__dirname, '../shared'),
      '../../shared':       resolve(__dirname, '../shared'),
    },
  },
  // Tauri dev server — must match tauri.conf.json devUrl
  server: {
    port: 1420,
    strictPort: true,
  },
  // Produce relative paths so Tauri can load the dist/ folder directly
  base: './',
  build: {
    target: ['es2021', 'chrome105', 'safari15'],
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})