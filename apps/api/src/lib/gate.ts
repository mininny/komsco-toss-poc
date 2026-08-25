import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import { AppError } from './errors.ts';

/**
 * Demo access control — a single door.
 *
 * Opening the demo requires logging in with a pre-issued username and password; the
 * resulting token rides on every API request in the x-chak-gate header. Past the
 * door, audit logs included, only persona roles (lib/auth.ts) separate anything.
 *
 * Gate tokens are signed with the same secret as persona sessions, so the kind claim
 * must always be verified to stop one standing in for the other.
 */

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  opts: { N: number; r: number; p: number },
) => Promise<Buffer>;

// OWASP recommended floor (N=2^14, r=8, p=1). ~50ms per login — no burden at demo scale.
const SCRYPT = { N: 16_384, r: 8, p: 1 } as const;
const KEYLEN = 64;

const GATE_TTL = '7d'; // Generous enough to avoid re-logins during a demo period

export const GATE_HEADER = 'x-chak-gate';

// ─── Passwords ──────────────────────────────────────────────────────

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
    N: Number(N),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ─── Tokens ─────────────────────────────────────────────────────────

export interface GateIdentity {
  userId: string;
  username: string;
  /** Whether this account may switch to the operator persona (app_users.is_admin) */
  isAdmin: boolean;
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
    // Tokens issued before isAdmin existed lack the field — treat missing as non-admin
    return { userId: p.userId, username: p.username, isAdmin: p.isAdmin === true };
  } catch {
    throw new AppError('AUTH_REQUIRED', 401);
  }
}

// ─── Attempt throttling ─────────────────────────────────────────────
//
// Process memory only. A restart clears it, but that is enough to slow automated
// password guessing at demo scale (a distributed deploy would need Redis).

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

// ─── Input normalization ────────────────────────────────────────────

export const USERNAME_RE = /^[a-zA-Z0-9._-]{3,24}$/;
export const MIN_PASSWORD = 8;

export function normalizeUsername(raw: string): string {
  return raw.trim();
}
