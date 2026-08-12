export type Role = 'user' | 'merchant' | 'admin';

/**
 * API 주소 결정 순서
 *
 *   1. window.__CHAK__.apiUrl   — 빌드 후에도 바꿀 수 있다 (public/config.js)
 *   2. VITE_API_URL             — 빌드 타임 주입
 *   3. 같은 오리진의 /api        — 기본값
 *
 * 3번이 기본인 이유: 휴대폰에서 열면 localhost는 '휴대폰 자신'을 가리킨다.
 * 같은 오리진 뒤에서 리버스 프록시가 API를 넘겨주면 기기마다 설정할 것이 없다.
 * (개발 서버는 vite.config.ts의 프록시가, 시연은 scripts/serve.mjs가 담당한다.)
 */
declare global {
  interface Window {
    __CHAK__?: { apiUrl?: string; role?: Role };
  }
}

/**
 * 이 오리진이 한 역할에 고정되어 있는지 (scripts/serve.mjs --split).
 *
 * 고정되면 그 오리진은 그 앱 하나만 띄운다 — 역할 선택 화면도, 상단바의 역할
 * 전환도 없다. 시연자가 기기마다 다른 URL을 주고, 운영자 콘솔은 아예 다른
 * 포트(기본 localhost 전용)에 두기 위한 장치다. 값은 빌드가 아니라 서버가
 * /config.js로 주입하므로 같은 빌드를 세 오리진이 공유한다.
 */
export const pinnedRole = (): Role | null =>
  (typeof window !== 'undefined' && window.__CHAK__?.role) || null;

export const API_URL: string =
  (typeof window !== 'undefined' && window.__CHAK__?.apiUrl) ||
  (import.meta as any).env?.VITE_API_URL ||
  '/api';

// ─── 역할별 세션 ────────────────────────────────────────────────────
//
// 3개 앱이 하나의 오리진으로 합쳐졌으므로 토큰 키를 역할별로 나눈다.
// 그래야 한 브라우저에서 사용자·가맹점·운영자로 동시에 로그인한 채
// 탭만 바꿔가며 시연할 수 있다.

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

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

export async function api<T = any>(
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<T> {
  const token = getToken();
  const r = await fetch(`${API_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) {
    const e = data?.error ?? {};
    throw new ApiError(e.code ?? 'INTERNAL', e.message ?? '오류가 발생했습니다', e.detail);
  }
  return data as T;
}

/** 모든 변경 API가 요구하는 멱등성 키 */
export const idem = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export interface Persona {
  id: string;
  slug: string;
  role: Role;
  name: string;
  businessCode: number | null;
  personal: string;
  gov: string;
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

export interface Provisioning {
  status: 'pending' | 'running' | 'completed' | 'failed';
  step: string;
  label: string | null;
  done: number;
  total: number;
  error: string | null;
  steps: { key: string; label: string }[];
}

/**
 * 계정 신규 생성.
 *
 * 서버는 지갑을 만들고 토큰을 먼저 준 뒤(202) 명부 등록·permit을 백그라운드로
 * 진행한다. 토큰은 즉시 저장하되, 화면은 provisioning이 completed가 될 때까지
 * 진행 상황을 보여 줘야 한다 — 준비가 끝나기 전에 충전하면 실패한다.
 */
export async function createPersona(input: {
  role: 'user' | 'merchant';
  name: string;
  businessCode?: number;
}): Promise<{ persona: Persona; provisioning: Provisioning }> {
  const r = await api<{
    token: string;
    actor: { actorId: string };
    persona: Persona;
    provisioning: Provisioning;
  }>('/personas', { method: 'POST', body: input });
  setAuth(r.token, r.actor.actorId);
  return { persona: r.persona, provisioning: r.provisioning };
}

export const provisioningStatus = (actorId: string) =>
  api<Provisioning>(`/personas/${actorId}/provisioning`);

/** 이미 로그인된 세션 복원 — 새로고침·홈화면 실행 시 로그인 화면을 건너뛴다 */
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
      explorer: me.explorer,
    };
  } catch {
    clearAuth();
    return null;
  }
}
