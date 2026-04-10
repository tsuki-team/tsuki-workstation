import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '../../../../shared': resolve(__dirname, '../shared'),
      '../../../shared':    resolve(__dirname, '../shared'),
      '../../shared':       resolve(__dirname, '../shared'),
    },
  },
  server: {
    port: 1420,
  },
  build: {
    target: ['es2021', 'chrome105', 'safari15'],
  },
})