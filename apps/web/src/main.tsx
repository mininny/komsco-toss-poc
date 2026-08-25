import { createRoot } from 'react-dom/client';
import '@chak/ui/styles.css';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(<App />);

// Service workers register only in a secure context. Over LAN http during
// development this is skipped silently — only install and offline are lost.
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* a failed registration is not fatal */
    });
  });
}
