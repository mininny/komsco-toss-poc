/**
 * PWA 아이콘 생성 — 의존성 없이 순수 Node로 PNG를 인코딩한다.
 *
 * 홈 화면 아이콘은 시연 품질에 직접 영향을 준다(고객이 처음 보는 화면이다).
 * 래스터라이저를 끌어오는 대신 ₩ 마크를 선분·사각형 거리 함수로 그리고
 * 4×4 슈퍼샘플링으로 안티에일리어싱한다.
 *
 *   node scripts/gen-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '../apps/web/public/icons');

// ─── PNG 인코딩 ──────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** @param {Uint8Array} rgba RGBA 픽셀 (size*size*4) */
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // 10,11,12 = compression/filter/interlace = 0

  // 각 스캔라인 앞에 필터 바이트(0 = None)를 붙인다
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const src = y * size * 4;
    const dst = y * (size * 4 + 1);
    raw[dst] = 0;
    Buffer.from(rgba.buffer, src, size * 4).copy(raw, dst + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── 거리 함수 (모두 0..1 정규화 좌표) ───────────────────────────────

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 점에서 선분까지의 거리 */
function distSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/**
 * 라운드 사각형 내부이면 true (r = 모서리 반경).
 * 표준 rounded-box SDF: 모서리 밖에서만 원호 거리를 쓰고, 변 쪽에서는
 * 축 거리를 그대로 쓴다.
 */
function inRoundRect(px, py, r) {
  const qx = Math.abs(px - 0.5) - 0.5 + r;
  const qy = Math.abs(py - 0.5) - 0.5 + r;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return inside + outside - r <= 0;
}

/** ₩ 마크 — W 4획 + 가로 2획. scale로 세이프존을 조절한다. */
function inWonMark(px, py, scale, stroke) {
  // 중심 기준으로 축소
  const x = (px - 0.5) / scale + 0.5;
  const y = (py - 0.5) / scale + 0.5;
  if (x < -0.2 || x > 1.2 || y < -0.2 || y > 1.2) return false;

  const w = stroke / scale / 2;
  const pts = [
    [0.16, 0.28],
    [0.33, 0.72],
    [0.5, 0.42],
    [0.67, 0.72],
    [0.84, 0.28],
  ];
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    if (distSegment(x, y, ax, ay, bx, by) <= w) return true;
  }
  // 가로 2획 — 사이 간격이 좁으면 한 획처럼 뭉쳐 보이므로 충분히 띄운다
  for (const barY of [0.45, 0.6]) {
    if (x >= 0.13 && x <= 0.87 && Math.abs(y - barY) <= w * 0.5) return true;
  }
  return false;
}

// ─── 렌더링 ──────────────────────────────────────────────────────────

// 상품권 카드(.cur-card)와 같은 그라디언트 — 홈 화면 아이콘과 앱 안이 같은 파랑이어야 한다
const BRAND_TOP = [0x2e, 0x8b, 0xee];
const BRAND_BOTTOM = [0x14, 0x57, 0xbe];
const SS = 4; // 슈퍼샘플링 배수

/**
 * @param {number} size 출력 픽셀
 * @param {'rounded'|'square'} shape  maskable/apple 아이콘은 full-bleed square
 * @param {number} glyphScale 마크 크기 (maskable은 세이프존 때문에 작게)
 */
function render(size, shape, glyphScale) {
  const px = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgHits = 0;
      let fgHits = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x + (sx + 0.5) / SS) / size;
          const v = (y + (sy + 0.5) / SS) / size;
          const inBg = shape === 'square' ? true : inRoundRect(u, v, 0.22);
          if (!inBg) continue;
          bgHits++;
          if (inWonMark(u, v, glyphScale, 0.085)) fgHits++;
        }
      }

      const total = SS * SS;
      const alpha = bgHits / total;
      const i = (y * size + x) * 4;
      if (alpha === 0) continue;

      // 세로 그라디언트 배경
      const t = y / (size - 1);
      const bg = [
        Math.round(BRAND_TOP[0] + (BRAND_BOTTOM[0] - BRAND_TOP[0]) * t),
        Math.round(BRAND_TOP[1] + (BRAND_BOTTOM[1] - BRAND_TOP[1]) * t),
        Math.round(BRAND_TOP[2] + (BRAND_BOTTOM[2] - BRAND_TOP[2]) * t),
      ];
      // 마크(흰색)를 배경 위에 합성
      const f = fgHits / total / (alpha || 1);
      px[i] = Math.round(bg[0] + (255 - bg[0]) * f);
      px[i + 1] = Math.round(bg[1] + (255 - bg[1]) * f);
      px[i + 2] = Math.round(bg[2] + (255 - bg[2]) * f);
      px[i + 3] = Math.round(alpha * 255);
    }
  }

  return encodePng(size, px);
}

// ─── 출력 ────────────────────────────────────────────────────────────

mkdirSync(OUT, { recursive: true });

const targets = [
  ['icon-192.png', 192, 'rounded', 0.72],
  ['icon-512.png', 512, 'rounded', 0.72],
  // maskable: 플랫폼이 임의 모양으로 잘라내므로 full-bleed + 중앙 80% 세이프존
  ['icon-maskable-512.png', 512, 'square', 0.56],
  // iOS는 자체적으로 모서리를 둥글게 처리한다
  ['apple-touch-icon.png', 180, 'square', 0.68],
  ['favicon-32.png', 32, 'rounded', 0.8],
];

for (const [name, size, shape, scale] of targets) {
  const buf = render(size, shape, scale);
  writeFileSync(join(OUT, name), buf);
  console.log(`  ${name.padEnd(26)} ${String(size).padStart(3)}px  ${(buf.length / 1024).toFixed(1)} kB`);
}
console.log(`\n아이콘 ${targets.length}개 생성 → apps/web/public/icons/`);
