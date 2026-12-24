import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export const alias = { '@': fileURLToPath(new URL('./src/renderer/src', import.meta.url)) }

export default defineConfig({
  root: 'src/renderer',
  plugins: [react(), tailwindcss()],
  resolve: { alias },
  clearScreen: false,
  server: { host: 'localhost', port: 5183, strictPort: true },
  build: { outDir: '../../dist', emptyOutDir: true, target: 'safari16.4', reportCompressedSize: false }
})
