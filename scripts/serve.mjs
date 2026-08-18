/**
 * 시연용 정적 서버 — 의존성 없음.
 *
 *   apps/web/dist  를 정적으로 서빙하고
 *   /api/*         를 백엔드로 프록시한다.
 *
 * 프론트와 API가 한 오리진에 있으면 휴대폰에서 기기별 설정이 필요 없고,
 * 앞에 HTTPS 터널 하나만 세우면 카메라 스캔까지 그대로 동작한다.
 *
 * 두 가지 모드가 있다.
 *
 *   통합   node scripts/serve.mjs            :8080 하나에서 /user /merchant /admin /stage
 *   분리   node scripts/serve.mjs --split    역할마다 오리진을 따로 연다
 *
 * 분리 모드에서는 같은 빌드를 세 서버가 공유하되, 각 서버가 /config.js로
 * `window.__CHAK__.role`을 주입해 앱을 한 역할에 고정한다. 그래서 재빌드 없이
 * 기기마다 다른 URL을 줄 수 있고, 운영자 콘솔은 기본적으로 localhost에만
 * 바인딩되어 터널을 열어도 밖에서 닿지 않는다.
 *
 *   PORT=9000 API_TARGET=http://... node scripts/serve.mjs
 *   ADMIN_HOST=0.0.0.0 node scripts/serve.mjs --split   # 콘솔도 외부 공개
 */
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../apps/web/dist');
const API_TARGET = new URL(process.env.API_TARGET ?? 'http://localhost:3001');
const SPLIT = process.argv.includes('--split');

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

/** 역할별 오리진 구성 — 콘솔은 기본이 localhost 전용이다 */
const ROLES = {
  user: { port: 8081, host: '0.0.0.0', path: '/user', label: '사용자 앱', name: '지역사랑상품권' },
  merchant: { port: 8082, host: '0.0.0.0', path: '/merchant', label: '가맹점 앱', name: '지역사랑상품권 가맹점' },
  admin: {
    port: 8083,
    host: process.env.ADMIN_HOST ?? '127.0.0.1',
    path: '/admin',
    label: '운영자 콘솔',
    name: '지역사랑상품권 운영자',
  },
};

if (!existsSync(ROOT)) {
  console.error(`빌드 산출물이 없습니다: ${ROOT}\n먼저 실행하십시오:  pnpm demo:build`);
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

function serveText(res, body, type) {
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
  res.end(body);
}

/**
 * 역할 고정 오리진용 매니페스트.
 *
 * 홈 화면에 추가했을 때 기기마다 다른 이름·시작 경로를 갖게 한다 — 사용자용
 * 휴대폰과 가맹점용 휴대폰에 같은 아이콘이 두 개 뜨는 것을 막는다.
 */
function manifestFor(role) {
  const base = JSON.parse(readFileSync(join(ROOT, 'manifest.webmanifest'), 'utf8'));
  const r = ROLES[role];
  return JSON.stringify(
    { ...base, name: r.name, short_name: r.label, id: r.path, start_url: r.path, scope: '/', shortcuts: undefined },
    null,
    2,
  );
}

function createApp(role) {
  return createServer((req, res) => {
    if (req.url.startsWith('/api')) return proxy(req, res);

    const rel = normalize(decodeURIComponent(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, '');

    if (role) {
      // 이 오리진이 담당하지 않는 역할 경로로 들어오면 제자리로 돌려보낸다.
      // (콘솔 오리진을 모르는 사람이 /admin을 눌러도 사용자 앱만 보인다)
      const other = Object.values(ROLES).find((r) => r.path !== ROLES[role].path && rel.startsWith(r.path));
      if (other || rel === '/') {
        res.writeHead(302, { location: ROLES[role].path });
        return res.end();
      }
      // 빌드된 config.js 대신 역할을 주입한 것을 내려보낸다
      if (rel === '/config.js') {
        const apiUrl = process.env.API_URL ? `apiUrl:${JSON.stringify(process.env.API_URL)},` : '';
        return serveText(
          res,
          `window.__CHAK__={${apiUrl}role:${JSON.stringify(role)}};\n`,
          MIME['.js'],
        );
      }
      if (rel === '/manifest.webmanifest') {
        return serveText(res, manifestFor(role), MIME['.webmanifest']);
      }
    }

    const filePath = join(ROOT, rel);
    if (filePath.startsWith(ROOT) && existsSync(filePath) && statSync(filePath).isFile()) {
      return serveFile(res, filePath, { immutable: rel.startsWith('/assets/') });
    }

    // SPA 폴백 — /user, /merchant, /admin, /stage 직접 접속도 index.html로 받는다
    return serveFile(res, join(ROOT, 'index.html'));
  });
}

if (!SPLIT) {
  const port = Number(process.env.PORT ?? 8080);
  createApp(null).listen(port, '0.0.0.0', () => {
    console.log(`\n  지역사랑상품권 PoC`);
    console.log(`  http://localhost:${port}        → /user  /merchant  /admin  /stage`);
    console.log(`  /api → ${API_TARGET.origin}\n`);
    console.log(`  휴대폰에서 카메라 스캔까지 시연하려면 HTTPS가 필요합니다:`);
    console.log(`    cloudflared tunnel --url http://localhost:${port}\n`);
  });
} else {
  console.log(`\n  지역사랑상품권 PoC — 역할별 오리진 분리`);
  for (const [role, r] of Object.entries(ROLES)) {
    const port = Number(process.env[`PORT_${role.toUpperCase()}`] ?? r.port);
    createApp(role).listen(port, r.host, () => {
      const scope = r.host === '127.0.0.1' ? '이 컴퓨터에서만' : 'LAN 공개';
      console.log(`  ${r.label.padEnd(8)} http://${r.host}:${port}${r.path}   (${scope})`);
    });
  }
  console.log(`\n  /api → ${API_TARGET.origin}`);
  console.log(`  각 오리진은 그 역할 하나만 띄웁니다 — 역할 전환·역할 선택 화면 없음.`);
  console.log(`  휴대폰 시연은 오리진마다 터널을 따로 엽니다:`);
  console.log(`    cloudflared tunnel --url http://localhost:8081   # 사용자`);
  console.log(`    cloudflared tunnel --url http://localhost:8082   # 가맹점`);
  console.log(`  운영자 콘솔은 기본적으로 외부에 열리지 않습니다 (ADMIN_HOST=0.0.0.0으로 해제)\n`);
}
