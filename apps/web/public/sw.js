/**
 * 서비스 워커 — 앱 셸 캐싱.
 *
 * 원칙: **금융 데이터는 절대 캐시하지 않는다.** /api 응답을 캐시하면 잔액이나
 * 결제 상태가 과거 값으로 보일 수 있고, 그건 시연에서 가장 치명적인 사고다.
 * 캐시 대상은 셸(HTML/JS/CSS/아이콘)뿐이고 나머지는 전부 네트워크로 나간다.
 *
 * 전략
 *   navigate      network-first → 실패 시 캐시된 셸 (오프라인에서도 앱이 열린다)
 *   정적 자산      stale-while-revalidate (Vite 해시 파일명이라 사실상 즉시 응답)
 *   /api·그 외     캐시하지 않음
 */
const VERSION = 'chak-v1';
const SHELL = '/index.html';
const PRECACHE = [SHELL, '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(VERSION)
      // 아이콘 하나가 없다고 설치 전체를 실패시키지 않는다
      .then((c) => Promise.allSettled(PRECACHE.map((u) => c.add(u))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isApi(url) {
  return url.pathname === '/api' || url.pathname.startsWith('/api/');
}

function isStaticAsset(url) {
  return (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest'
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // SSE(text/event-stream)와 API는 서비스 워커가 건드리지 않는다
  if (isApi(url) || request.headers.get('accept')?.includes('text/event-stream')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() => caches.match(SHELL).then((r) => r ?? Response.error())),
    );
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith(
      caches.open(VERSION).then(async (cache) => {
        const hit = await cache.match(request);
        const net = fetch(request)
          .then((res) => {
            if (res.ok) cache.put(request, res.clone());
            return res;
          })
          .catch(() => hit);
        return hit ?? net;
      }),
    );
  }
});
