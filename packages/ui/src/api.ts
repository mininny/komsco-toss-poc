export type Role = 'user' | 'merchant' | 'admin';

/**
 * API base URL resolution order
 *
 *   1. window.__CHAK__.apiUrl   — changeable after build (public/config.js)
 *   2. VITE_API_URL             — injected at build time
 *   3. same-origin /api         — default
 *
 * 3 is the default because on a phone `localhost` means the phone itself.
 * A same-origin reverse proxy means nothing to configure per device.
 * (dev: vite.config.ts proxy; demo: scripts/serve.mjs.)
 */
declare global {
  interface Window {
    __CHAK__?: { apiUrl?: string; role?: Role };
  }
}

/**
 * Whether this origin is pinned to one role (scripts/serve.mjs --split).
 *
 * A pinned origin serves only that app — no role picker, no role switch in the
 * top bar. It lets each device get its own URL and keeps the admin console on a
 * separate (localhost-only by default) port. The value is injected by the server
 * via /config.js, not baked in, so all three origins share one build.
 */
export const pinnedRole = (): Role | null =>
  (typeof window !== 'undefined' && window.__CHAK__?.role) || null;

/**
 * Whether we are running inside a side-by-side (/stage) iframe.
 *
 * Embedded apps hide controls that navigate away from themselves — they would
 * only move the iframe, leaving the landing page rendered inside the frame.
 */
export const embedded = (): boolean =>
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('embed');

export const API_URL: string =
  (typeof window !== 'undefined' && window.__CHAK__?.apiUrl) ||
  (import.meta as any).env?.VITE_API_URL ||
  '/api';

// ─── Per-role sessions ──────────────────────────────────────────────
//
// The three apps share one origin, so token keys are split per role. That lets
// one browser stay logged in as user, merchant and admin at once, demoing by
// switching tabs.

let activeRole: Role = 'user';

export function setActiveRole(r: Role) {
  activeRole = r;
}

const tokenKey = (r: Role) => `chak.token.${r}`;
const actorKey = (r: Role) => `chak.actorId.${r}`;

export function setAuth(t: string, id: string) {
  localStorage.setItem(tokenKey(activeRole), t);
  localStorage.setItem(actorKey(activeRole), id);
}

export function clearAuth() {
  localStorage.removeItem(tokenKey(activeRole));
  localStorage.removeItem(actorKey(activeRole));
}

export const getToken = () => localStorage.getItem(tokenKey(activeRole));
export const getActorId = () => localStorage.getItem(actorKey(activeRole));

// ─── Demo gate ──────────────────────────────────────────────────────
//
// A layer above persona sessions. The gate token unlocks the demo itself and
// rides on every request as x-chak-gate. It is role-independent, so it is not
// split per role (one person = one account).
//
// On a 401 the token is dropped and an event fires; App.tsx listens for that one
// event and returns to the login screen, so no screen handles expiry itself.

const GATE_TOKEN_KEY = 'chak.gate.token';
const GATE_USER_KEY = 'chak.gate.user';

export const GATE_EXPIRED_EVENT = 'chak:gate-expired';

export const getGateToken = () => localStorage.getItem(GATE_TOKEN_KEY);
export const getGateUser = () => localStorage.getItem(GATE_USER_KEY);

/** Leave the demo entirely — drops the gate and every role session */
export function signOutDemo() {
  localStorage.removeItem(GATE_TOKEN_KEY);
  localStorage.removeItem(GATE_USER_KEY);
  for (const r of ['user', 'merchant', 'admin'] as Role[]) {
    localStorage.removeItem(tokenKey(r));
    localStorage.removeItem(actorKey(r));
  }
}

/** One place, so api() and SSE (hooks.ts) send identical headers */
export function authHeaders(): Record<string, string> {
  const token = getToken();
  const gate = getGateToken();
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(gate ? { 'x-chak-gate': gate } : {}),
  };
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<{ data: T; res: Response }> {
  const r = await fetch(`${API_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...authHeaders(),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) {
    const e = data?.error ?? {};
    if (e.code === 'AUTH_REQUIRED') {
      signOutDemo();
      window.dispatchEvent(new Event(GATE_EXPIRED_EVENT));
    }
    throw new ApiError(e.code ?? 'INTERNAL', e.message ?? '오류가 발생했습니다', e.detail);
  }
  return { data: data as T, res: r };
}

export async function api<T = any>(
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<T> {
  return (await request<T>(path, opts)).data;
}

// ─── Gate API ───────────────────────────────────────────────────────

interface GateResponse {
  token: string;
  user: { username: string };
}

function keepGate(r: GateResponse): string {
  localStorage.setItem(GATE_TOKEN_KEY, r.token);
  localStorage.setItem(GATE_USER_KEY, r.user.username);
  return r.user.username;
}

/**
 * Demo sign-in. There is no sign-up function — accounts are created only via CLI
 * (apps/api/src/scripts/users.ts). The server has no sign-up route either, so
 * this is genuinely closed, not just hidden here.
 */
export async function signInDemoAccount(username: string, password: string): Promise<string> {
  return keepGate(
    await api<GateResponse>('/auth/signin', { method: 'POST', body: { username, password } }),
  );
}

/**
 * Check whether the stored gate token is still valid.
 *
 * On expiry or signature mismatch (rotated JWT_SECRET) the server returns 401 and
 * api() clears the token. The error code distinguishes that from a network
 * failure — bouncing to login because the backend blipped ruins a demo.
 */
export async function verifyGate(): Promise<string | null> {
  if (!getGateToken()) return null;
  try {
    const r = await api<{ username: string }>('/auth/session');
    localStorage.setItem(GATE_USER_KEY, r.username);
    return r.username;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'AUTH_REQUIRED') return null;
    return getGateUser(); // backend down — keep the token and stay unlocked
  }
}

/** Idempotency key required by every mutating API */
export const idem = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export interface Persona {
  id: string;
  slug: string;
  role: Role;
  name: string;
  businessCode: number | null;
  personal: string;
  gov: string;
  createdAt?: string;
  explorer?: { personal: string | null; gov: string | null };
}

export const listPersonas = () => api<Persona[]>('/personas');

export async function login(personaId: string) {
  const r = await api<{
    token: string;
    actor: { actorId: string; role: string; displayName: string };
  }>('/auth/login', { method: 'POST', body: { personaId } });
  setAuth(r.token, r.actor.actorId);
  return r.actor;
}

/** Restore an existing session — skips login on reload or home-screen launch */
export async function restoreSession(): Promise<Persona | null> {
  if (!getToken()) return null;
  try {
    const me = await api<any>('/me');
    return {
      id: me.id,
      slug: me.slug,
      role: me.role,
      name: me.displayName,
      businessCode: me.businessCode ?? null,
      personal: me.personal,
      gov: me.gov,
      createdAt: me.createdAt,
      explorer: me.explorer,
    };
  } catch {
    clearAuth();
    return null;
  }
}
