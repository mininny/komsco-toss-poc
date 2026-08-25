import jwt from 'jsonwebtoken';
import type { FastifyRequest } from 'fastify';
import type { Address, ActorRole } from '@chak/shared';
import { q1 } from '../db/index.ts';
import { config } from '../config.ts';
import { forbidden, notFound } from './errors.ts';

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
  /** Account creation date — the account management screen shows it as wallet registration time. */
  createdAt: string;
}

export function signToken(s: Session): string {
  // kind exists because gate tokens (lib/gate.ts) are signed with the same secret.
  // Without it, a gate token in the Authorization header passes as a session.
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

/**
 * Read authorization for single-record lookups.
 *
 * Several routes leaked other people's payments, charges and refunds to anyone who
 * knew the id: the demo gate only decides who may open the demo, it never separates
 * accounts, so records of everyone past the same gate were visible.
 *
 * Admins pass because seeing everything is their role in the console; everyone else
 * reads only records they are a party to. A missing id and someone else's id both
 * return 404, so responses cannot be probed for existence.
 */
export function assertParty(s: Session, ...partyIds: (string | null | undefined)[]): void {
  if (s.role === 'admin') return;
  if (!partyIds.some((id) => id && id === s.actorId)) throw notFound();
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
