import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import { AppError } from './errors.ts';

/**
 * 데모 접근 통제 — 문은 하나다.
 *
 * 미리 발급한 아이디·비밀번호로 로그인해야 데모 자체가 열리고, 그 토큰이
 * x-chak-gate 헤더로 모든 API 요청에 붙는다. 감사 로그를 포함해 그 안쪽은
 * 페르소나 역할(lib/auth.ts)로만 나눈다.
 *
 * 게이트 토큰은 페르소나 세션과 같은 비밀키로 서명되므로, 서로를 대신 쓰지
 * 못하도록 kind 클레임을 반드시 검증한다.
 */

const scrypt = promisify(scryptCb) as (
  password: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number },
) => Promise<Buffer>;

// OWASP 권장 하한(N=2^14, r=8, p=1). 로그인 1회당 ~50ms로 데모에 부담이 없다.
const SCRYPT = { N: 16_384, r: 8, p: 1 } as const;
const KEYLEN = 64;

const GATE_TTL = '7d';  // 시연 기간 중 매번 다시 로그인하지 않도록 넉넉히

export const GATE_HEADER = 'x-chak-gate';

// ─── 비밀번호 ───────────────────────────────────────────────────────

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !N || !r || !p || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ─── 토큰 ───────────────────────────────────────────────────────────

export interface GateIdentity {
  userId: string;
  username: string;
}

export function signGateToken(id: GateIdentity): string {
  return jwt.sign({ ...id, kind: 'gate' }, config.app.jwtSecret, { expiresIn: GATE_TTL });
}

export function readGate(req: FastifyRequest): GateIdentity {
  const raw = req.headers[GATE_HEADER];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (!token) throw new AppError('AUTH_REQUIRED', 401);
  try {
    const p = jwt.verify(token, config.app.jwtSecret) as any;
    if (p.kind !== 'gate') throw new Error('wrong token kind');
    return { userId: p.userId, username: p.username };
  } catch {
    throw new AppError('AUTH_REQUIRED', 401);
  }
}

// ─── 시도 제한 ──────────────────────────────────────────────────────
//
// 프로세스 메모리에만 둔다. 재시작하면 풀리지만, 데모 규모에서 자동화된
// 비밀번호 대입을 늦추는 목적에는 충분하다(분산 배포 시에는 Redis로 옮겨야 한다).

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const attempts = new Map<string, { count: number; first: number }>();

export function throttleKey(req: FastifyRequest, username: string): string {
  return `${req.ip}:${username.trim().toLowerCase()}`;
}

export function assertNotThrottled(key: string): void {
  const a = attempts.get(key);
  if (!a) return;
  if (Date.now() - a.first > WINDOW_MS) {
    attempts.delete(key);
    return;
  }
  if (a.count >= MAX_FAILURES) throw new AppError('TOO_MANY_ATTEMPTS', 429);
}

export function recordFailure(key: string): void {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || now - a.first > WINDOW_MS) attempts.set(key, { count: 1, first: now });
  else a.count += 1;
}

export const clearFailures = (key: string): void => void attempts.delete(key);

// ─── 입력 정규화 ────────────────────────────────────────────────────

export const USERNAME_RE = /^[a-zA-Z0-9._-]{3,24}$/;
export const MIN_PASSWORD = 8;

export function normalizeUsername(raw: string): string {
  return raw.trim();
}
