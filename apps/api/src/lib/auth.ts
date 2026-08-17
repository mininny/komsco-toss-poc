import jwt from 'jsonwebtoken';
import type { FastifyRequest } from 'fastify';
import type { Address, ActorRole } from '@chak/shared';
import { q1 } from '../db/index.ts';
import { config } from '../config.ts';
import { forbidden } from './errors.ts';

export interface Session {
  actorId: string;
  role: ActorRole;
  displayName: string;
}

export interface ActorWallets {
  id: string;
  role: ActorRole;
  displayName: string;
  slug: string;
  regionCode: number | null;
  businessCode: number | null;
  status: string;
  personal: Address;
  gov: Address;
  /** 계정 등록일 — 계좌관리 화면이 지갑 등록 시점으로 보여 준다 */
  createdAt: string;
}

export function signToken(s: Session): string {
  // kind는 데모 게이트·감사자 토큰(lib/gate.ts)과 같은 비밀키를 쓰기 때문에 붙인다.
  // 이것이 없으면 게이트 토큰을 Authorization 헤더에 넣어 세션인 척할 수 있다.
  return jwt.sign({ ...s, kind: 'session' }, config.app.jwtSecret, { expiresIn: '12h' });
}

export function readSession(req: FastifyRequest): Session {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) throw forbidden();
  try {
    const p = jwt.verify(h.slice(7), config.app.jwtSecret) as Session & { kind?: string };
    if (p.kind !== 'session') throw new Error('wrong token kind');
    return { actorId: p.actorId, role: p.role, displayName: p.displayName };
  } catch {
    throw forbidden();
  }
}

export function requireRole(req: FastifyRequest, ...roles: ActorRole[]): Session {
  const s = readSession(req);
  if (!roles.includes(s.role)) throw forbidden();
  return s;
}

export async function loadActor(actorId: string): Promise<ActorWallets> {
  const r = await q1<any>(
    `SELECT a.id, a.role, a.display_name, a.slug, a.region_code, a.business_code, a.status, a.created_at,
            MAX(CASE WHEN w.kind='personal' THEN w.address END) AS personal,
            MAX(CASE WHEN w.kind='gov'      THEN w.address END) AS gov
     FROM actors a LEFT JOIN wallets w ON w.actor_id = a.id
     WHERE a.id = $1
     GROUP BY a.id`,
    [actorId],
  );
  if (!r) throw forbidden();
  return {
    id: r.id,
    role: r.role,
    displayName: r.display_name,
    slug: r.slug,
    regionCode: r.region_code,
    businessCode: r.business_code,
    status: r.status,
    personal: r.personal,
    gov: r.gov,
    createdAt: r.created_at,
  };
}
