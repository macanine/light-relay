import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { syncLobeIcons } from './scripts/sync-lobe-icons.mjs';

// The Rust gateway serves the built SPA from its own binary and the admin API under /admin/v1.
// In development Vite serves the SPA and forwards the API to a locally running gateway.
const gateway = process.env.LIGHT_RELAY_URL ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [
    {
      name: 'sync-lobe-icons',
      enforce: 'pre',
      configResolved() {
        syncLobeIcons({ quiet: true });
      },
    },
    tailwindcss(),
    react(),
  ],
  base: '/',
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './src') },
      // The openui renderer mounts its own inspector overlay in development; it draws nothing here.
      { find: '@openuidev/devtools', replacement: path.resolve(__dirname, './src/agent/openui/inspectorOff.tsx') },
    ],
  },
  server: {
    port: 3000,
    proxy: {
      '/admin/v1': { target: gateway, changeOrigin: false },
    },
  },
  build: {
    chunkSizeWarningLimit: 1200,
  },
});
