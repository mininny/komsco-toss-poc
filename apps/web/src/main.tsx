import { createRoot } from 'react-dom/client';
import '@chak/ui/styles.css';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(<App />);

// 서비스 워커는 보안 컨텍스트에서만 등록된다. 개발 중 LAN(http) 접속에서는
// 조용히 건너뛴다 — 앱 동작에는 영향이 없고 설치·오프라인만 빠진다.
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* 등록 실패는 치명적이지 않다 */
    });
  });
}
