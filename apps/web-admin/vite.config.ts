import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// apps/web(통합 PWA)로 대체된 레거시 앱. API 주소 기본값이 같은 오리진의 /api로
// 바뀌었으므로 여기서도 동일하게 프록시한다.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: process.env.API_TARGET ?? 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
    },
  },
});
