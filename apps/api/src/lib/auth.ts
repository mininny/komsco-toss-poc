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
}

export function signToken(s: Session): string {
  return jwt.sign(s, config.app.jwtSecret, { expiresIn: '12h' });
}

export function readSession(req: FastifyRequest): Session {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) throw forbidden();
  try {
    return jwt.verify(h.slice(7), config.app.jwtSecret) as Session;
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
    `SELECT a.id, a.role, a.display_name, a.slug, a.region_code, a.business_code, a.status,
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
  };
}
