import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const page = (name: string) => new URL(name, import.meta.url).pathname
export default defineConfig({
  root: new URL('.', import.meta.url).pathname,
  plugins: [react()],
  build: { rollupOptions: { input: [page('index.html'), page('shop.html'), page('network.html')] } },
  server: { proxy: { '/api': 'http://localhost:8080', '/v1': 'http://localhost:8081' } },
})
