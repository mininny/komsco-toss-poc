/**
 * Static demo server — no dependencies.
 *
 *   serves   apps/web/dist  statically
 *   proxies  /api/*         to the backend
 *
 * One origin for the frontend and the API means phones need no per-device setup,
 * and a single HTTPS tunnel in front makes camera scanning work as-is.
 *
 * Two modes:
 *
 *   combined   node scripts/serve.mjs            /user /merchant /admin /stage on :8080
 *   split      node scripts/serve.mjs --split    one origin per role
 *
 * In split mode three servers share one build, and each injects
 * `window.__CHAK__.role` through /config.js to pin the app to a single role. That
 * gives every device its own URL without rebuilding, and the operator console binds
 * to localhost by default so opening a tunnel does not expose it.
 *
 *   PORT=9000 API_TARGET=http://... node scripts/serve.mjs
 *   ADMIN_HOST=0.0.0.0 node scripts/serve.mjs --split   # expose the console too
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

/** Per-role origins — the console is localhost-only by default. */
const ROLES = {
  user: { port: 8081, host: '0.0.0.0', path: '/user', label: '사용자 앱', name: '지역사랑상품권' },
  merchant: {
    port: 8082,
    host: '0.0.0.0',
    path: '/merchant',
    label: '가맹점 앱',
    name: '지역사랑상품권 가맹점',
  },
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
      // Buffering SSE here makes payment notifications arrive in clumps.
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

  // Tear the upstream down only when the client disconnected first.
  // (req's 'close' also fires once the body is fully read, which would cut GETs off
  // immediately.)
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
}

function serveFile(res, filePath, { immutable = false } = {}) {
  const type = MIME[extname(filePath)] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    // Only hashed assets get a long cache. index.html and config.js must always be
    // refetched so a deploy does not leave the old UI behind.
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(filePath).pipe(res);
}

function serveText(res, body, type) {
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
  res.end(body);
}

/**
 * Manifest for a role-pinned origin.
 *
 * Gives each device its own name and start path once added to the home screen, so a
 * user's phone and a merchant's phone do not end up with identical icons.
 */
function manifestFor(role) {
  const base = JSON.parse(readFileSync(join(ROOT, 'manifest.webmanifest'), 'utf8'));
  const r = ROLES[role];
  return JSON.stringify(
    {
      ...base,
      name: r.name,
      short_name: r.label,
      id: r.path,
      start_url: r.path,
      scope: '/',
      shortcuts: undefined,
    },
    null,
    2,
  );
}

function createApp(role) {
  return createServer((req, res) => {
    if (req.url.startsWith('/api')) return proxy(req, res);

    const rel = normalize(decodeURIComponent(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, '');

    if (role) {
      // Requests for a role this origin does not serve go back to its own path.
      // (Someone who does not know the console origin sees only the user app when
      // they hit /admin.)
      const other = Object.values(ROLES).find(
        (r) => r.path !== ROLES[role].path && rel.startsWith(r.path),
      );
      if (other || rel === '/') {
        res.writeHead(302, { location: ROLES[role].path });
        return res.end();
      }
      // Serve a role-injected config.js instead of the built one.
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

    // SPA fallback — direct hits on /user, /merchant, /admin, /stage get index.html.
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
