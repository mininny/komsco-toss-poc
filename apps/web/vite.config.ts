import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 단일 오리진 구성.
 *
 * 프론트는 항상 같은 오리진의 `/api`를 호출하고(packages/ui/src/api.ts),
 * 그 뒤를 개발 서버 프록시가 백엔드로 넘긴다. 휴대폰·태블릿에서 접속해도
 * 기기별 설정이 필요 없다.
 *
 * `--host`로 LAN에 노출되므로 같은 와이파이의 휴대폰에서 바로 열 수 있다.
 * 다만 카메라(getUserMedia)는 보안 컨텍스트를 요구하므로 실제 스캔 시연은
 * HTTPS 터널(pnpm demo:tunnel)로 접속해야 한다.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: process.env.API_TARGET ?? 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
        // SSE는 응답을 버퍼링하면 안 된다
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
