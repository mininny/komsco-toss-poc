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

/**
 * 나란히 보기(/stage)의 iframe 안에서 실행 중인가.
 *
 * 임베드된 앱은 '앱 선택으로' 같은 자기 자신을 벗어나는 조작을 감춘다 — 눌러 봐야
 * iframe 안에서만 이동해 프레임 안에 랜딩이 뜨는 이상한 상태가 된다.
 */
export const embedded = (): boolean =>
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('embed');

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

// ─── 데모 게이트 · 감사자 인증 ──────────────────────────────────────
//
// 페르소나 세션과는 다른 층이다.
//
//   게이트 토큰   데모 자체를 여는 열쇠. 모든 요청에 x-chak-gate로 붙는다.
//                 역할과 무관하므로 역할별로 나누지 않는다(한 사람 = 한 계정).
//   감사자 토큰   운영자 콘솔의 감사 로그만 여는 열쇠. /admin/audit* 에만 붙이고
//                 1시간이면 만료된다. 다른 요청에 실어 보낼 이유가 없다.
//
// 서버가 401로 되돌리면 해당 토큰을 지우고 이벤트를 쏜다. 화면(App.tsx·Admin.tsx)은
// 그 이벤트만 듣고 잠금 화면으로 돌아간다 — 만료를 화면마다 따로 다루지 않는다.

const GATE_TOKEN_KEY = 'chak.gate.token';
const GATE_USER_KEY = 'chak.gate.user';
const AUDIT_TOKEN_KEY = 'chak.audit.token';

export const GATE_EXPIRED_EVENT = 'chak:gate-expired';
export const AUDIT_EXPIRED_EVENT = 'chak:audit-expired';

export const getGateToken = () => localStorage.getItem(GATE_TOKEN_KEY);
export const getGateUser = () => localStorage.getItem(GATE_USER_KEY);
export const getAuditToken = () => localStorage.getItem(AUDIT_TOKEN_KEY);
export const hasAudit = () => !!getAuditToken();

export function clearAudit() {
  localStorage.removeItem(AUDIT_TOKEN_KEY);
}

/** 데모에서 완전히 나간다 — 게이트·감사자·역할 세션을 모두 버린다 */
export function signOutDemo() {
  localStorage.removeItem(GATE_TOKEN_KEY);
  localStorage.removeItem(GATE_USER_KEY);
  clearAudit();
  for (const r of ['user', 'merchant', 'admin'] as Role[]) {
    localStorage.removeItem(tokenKey(r));
    localStorage.removeItem(actorKey(r));
  }
}

const isAuditPath = (path: string) => path.startsWith('/admin/audit');

/** api()와 SSE(hooks.ts)가 같은 헤더를 쓰도록 한 곳에서 만든다 */
export function authHeaders(path: string): Record<string, string> {
  const token = getToken();
  const gate = getGateToken();
  const audit = getAuditToken();
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(gate ? { 'x-chak-gate': gate } : {}),
    ...(audit && isAuditPath(path) ? { 'x-chak-audit': audit } : {}),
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
      ...authHeaders(path),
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
    } else if (e.code === 'AUDIT_LOCKED') {
      clearAudit();
      window.dispatchEvent(new Event(AUDIT_EXPIRED_EVENT));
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

/**
 * 목록 조회 — 본문은 배열, 전체 건수는 x-total-count 헤더에서 읽는다.
 *
 * 페이지네이션에는 전체 건수가 필요하지만 그렇다고 본문을 객체로 감싸면, 아직
 * 옛 번들을 들고 있는 브라우저가 배열을 기대하다 터진다(실제로 그렇게 콘솔이
 * 빈 화면이 됐다). 목록의 모양은 그대로 두고 부가 정보만 헤더로 받는다.
 */
export async function apiList<T = any>(path: string): Promise<{ items: T[]; total: number }> {
  const { data, res } = await request<T[]>(path);
  const items = Array.isArray(data) ? data : [];
  const header = res.headers.get('x-total-count');
  return { items, total: header === null ? items.length : Number(header) };
}

// ─── 게이트 API ─────────────────────────────────────────────────────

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
 * 데모 로그인. 가입 함수는 없다 — 계정은 운영자가 CLI로만 만든다
 * (apps/api/src/scripts/users.ts). 서버에도 가입 경로가 없으므로 여기만 지운
 * 것이 아니라 실제로 닫혀 있다.
 */
export async function signInDemoAccount(username: string, password: string): Promise<string> {
  return keepGate(
    await api<GateResponse>('/auth/signin', { method: 'POST', body: { username, password } }),
  );
}

/**
 * 저장된 게이트 토큰이 아직 유효한지 확인한다.
 *
 * 만료·서명 불일치(JWT_SECRET 교체)면 서버가 401을 주고, api()가 토큰을 지운다.
 * 네트워크 오류와 만료를 구분해야 하므로 예외 코드를 보고 판단한다 — 백엔드가
 * 잠시 죽었다고 로그인 화면으로 튕기면 시연 중에 곤란하다.
 */
export async function verifyGate(): Promise<string | null> {
  if (!getGateToken()) return null;
  try {
    const r = await api<{ username: string }>('/auth/session');
    localStorage.setItem(GATE_USER_KEY, r.username);
    return r.username;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'AUTH_REQUIRED') return null;
    return getGateUser(); // 백엔드 장애 — 토큰은 그대로 두고 화면을 열어 둔다
  }
}

/** 감사자 인증 — .env에 고정된 계정으로만 열린다 (apps/api/src/lib/gate.ts) */
export async function unlockAudit(username: string, password: string): Promise<string> {
  const r = await api<{ token: string; auditor: string }>('/auth/audit', {
    method: 'POST',
    body: { username, password },
  });
  localStorage.setItem(AUDIT_TOKEN_KEY, r.token);
  return r.auditor;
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
      createdAt: me.createdAt,
      explorer: me.explorer,
    };
  } catch {
    clearAuth();
    return null;
  }
}
