import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Single-origin setup.
 *
 * The frontend always calls `/api` on its own origin (packages/ui/src/api.ts) and
 * the dev server proxies that to the backend, so phones and tablets need no
 * per-device configuration.
 *
 * `--host` exposes it on the LAN, so a phone on the same Wi-Fi can open it
 * directly. The camera (getUserMedia) needs a secure context, though, so a real
 * scan demo has to go through the HTTPS tunnel (pnpm demo:tunnel).
 */
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: process.env.API_TARGET ?? 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
        // SSE responses must not be buffered.
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            if (proxyRes.headers['content-type']?.includes('text/event-stream')) {
              proxyRes.headers['cache-control'] = 'no-cache, no-transform';
            }
          });
        },
      },
    },
  },
});
