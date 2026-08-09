/**
 * 시연용 단일 오리진 서버 — 의존성 없음.
 *
 *   apps/web/dist  를 정적으로 서빙하고
 *   /api/*         를 백엔드(:3001)로 프록시한다.
 *
 * 프론트와 API가 한 오리진에 있으면 휴대폰에서 기기별 설정이 필요 없고,
 * 앞에 HTTPS 터널 하나만 세우면 카메라 스캔까지 그대로 동작한다.
 *
 *   node scripts/serve.mjs                 # :8080
 *   PORT=9000 API_TARGET=http://... node scripts/serve.mjs
 */
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../apps/web/dist');
const PORT = Number(process.env.PORT ?? 8080);
const API_TARGET = new URL(process.env.API_TARGET ?? 'http://localhost:3001');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

if (!existsSync(ROOT)) {
  console.error(`빌드 산출물이 없습니다: ${ROOT}\n먼저 실행하세요:  pnpm --filter @chak/web build`);
  process.exit(1);
}

function proxy(req, res) {
  const target = req.url.replace(/^\/api/, '') || '/';
  const isHttps = API_TARGET.protocol === 'https:';
  const doRequest = isHttps ? httpsRequest : httpRequest;

  const upstream = doRequest(
    {
      protocol: API_TARGET.protocol,
      hostname: API_TARGET.hostname,
      port: API_TARGET.port || (isHttps ? 443 : 80),
      path: target,
      method: req.method,
      headers: { ...req.headers, host: API_TARGET.host },
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      // SSE가 여기서 버퍼링되면 결제 알림이 뭉쳐서 도착한다
      if (up.headers['content-type']?.includes('text/event-stream')) {
        res.flushHeaders?.();
        up.setEncoding('utf8');
      }
      up.pipe(res);
    },
  );

  upstream.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'UPSTREAM', message: String(e.message) } }));
  });

  req.pipe(upstream);

  // 클라이언트가 먼저 끊었을 때만 업스트림을 정리한다.
  // (req의 'close'는 본문을 다 읽은 시점에도 발생하므로 GET에서 즉시 끊겨 버린다)
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
}

function serveFile(res, filePath, { immutable = false } = {}) {
  const type = MIME[extname(filePath)] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    // 해시가 박힌 자산만 장기 캐시한다. index.html·config.js는 항상 새로 받아야
    // 배포 후 옛 화면이 남지 않는다.
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(filePath).pipe(res);
}

createServer((req, res) => {
  if (req.url.startsWith('/api')) return proxy(req, res);

  // 경로 탈출 방지
  const rel = normalize(decodeURIComponent(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(ROOT, rel);

  if (filePath.startsWith(ROOT) && existsSync(filePath) && statSync(filePath).isFile()) {
    return serveFile(res, filePath, { immutable: rel.startsWith('/assets/') });
  }

  // SPA 폴백 — /user, /merchant, /admin 직접 접속도 index.html로 받는다
  return serveFile(res, join(ROOT, 'index.html'));
}).listen(PORT, '0.0.0.0', () => {
  console.log(`\n  지역사랑상품권 PoC`);
  console.log(`  http://localhost:${PORT}        → /user  /merchant  /admin`);
  console.log(`  /api → ${API_TARGET.origin}\n`);
  console.log(`  휴대폰에서 카메라 스캔까지 시연하려면 HTTPS가 필요합니다:`);
  console.log(`    cloudflared tunnel --url http://localhost:${PORT}\n`);
});
