import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { assertParty, readSession, requireRole, signToken, type Session } from './auth.ts';
import { readGate, signGateToken } from './gate.ts';
import { AppError } from './errors.ts';

/**
 * Authorization tests. Two guarantees:
 *
 *   1. Single-record lookups never expose someone else's record (assertParty).
 *      Knowing an id used to reveal any payment's amount and both party names.
 *   2. Passing the gate does not make you an operator (the gate token's isAdmin).
 *
 * Exercising whole routes needs a DB and a chain, so that lives in scripts/e2e.ts
 * against a real server.
 */

const session = (over: Partial<Session> = {}): Session => ({
  actorId: 'actor-self',
  role: 'user',
  displayName: '김민수',
  ...over,
});

/** readSession/readGate only look at headers. */
const req = (headers: Record<string, string>) => ({ headers }) as unknown as FastifyRequest;

describe('assertParty', () => {
  it('lets the party through', () => {
    expect(() => assertParty(session(), 'actor-self')).not.toThrow();
  });

  it('lets either side through on a two-party record', () => {
    // Both payer and payee must be able to read the payment as their own
    expect(() => assertParty(session(), 'actor-self', 'merchant-1')).not.toThrow();
    expect(() =>
      assertParty(session({ actorId: 'merchant-1', role: 'merchant' }), 'actor-self', 'merchant-1'),
    ).not.toThrow();
  });

  it('blocks a third party', () => {
    expect(() => assertParty(session({ actorId: 'someone-else' }), 'actor-self')).toThrow(AppError);
  });

  it('gives a third party the same 404 as a missing record', () => {
    // A 403 leaks existence, letting responses alone be probed for other people's records
    try {
      assertParty(session({ actorId: 'someone-else' }), 'actor-self');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).code).toBe('NOT_FOUND');
      expect((e as AppError).httpStatus).toBe(404);
    }
  });

  it('lets an admin see everything', () => {
    expect(() => assertParty(session({ role: 'admin' }), 'someone-else')).not.toThrow();
  });

  it('lets nobody through on an empty party list', () => {
    // An empty party column must not degrade into "nothing to check, so allow"
    expect(() => assertParty(session(), null, undefined)).toThrow(AppError);
  });

  it('does not count an empty string as a party', () => {
    expect(() => assertParty(session({ actorId: '' }), '')).toThrow(AppError);
  });
});

describe('session token', () => {
  it('reads back exactly the session it signed', () => {
    const s = session({ role: 'merchant', displayName: '동네슈퍼' });
    const got = readSession(req({ authorization: `Bearer ${signToken(s)}` }));
    expect(got).toEqual(s);
  });

  it('rejects a request with no Authorization header', () => {
    expect(() => readSession(req({}))).toThrow(AppError);
  });

  it('refuses a gate token used as a session', () => {
    // Both are signed with the same secret, so the kind claim is the only distinction
    const gate = signGateToken({ userId: 'u1', username: 'demo', isAdmin: true });
    expect(() => readSession(req({ authorization: `Bearer ${gate}` }))).toThrow(AppError);
  });

  it('requireRole rejects a mismatched role', () => {
    const token = signToken(session({ role: 'user' }));
    const r = req({ authorization: `Bearer ${token}` });
    expect(() => requireRole(r, 'user')).not.toThrow();
    expect(() => requireRole(r, 'admin')).toThrow(AppError);
    expect(() => requireRole(r, 'merchant', 'user')).not.toThrow();
  });
});

describe('gate token', () => {
  const gateReq = (token: string) => req({ 'x-chak-gate': token });

  it('carries the admin flag', () => {
    const token = signGateToken({ userId: 'u1', username: 'demo', isAdmin: true });
    expect(readGate(gateReq(token))).toEqual({ userId: 'u1', username: 'demo', isAdmin: true });
  });

  it('an account without the flag is not an admin', () => {
    const token = signGateToken({ userId: 'u2', username: 'plain', isAdmin: false });
    expect(readGate(gateReq(token)).isAdmin).toBe(false);
  });

  it('an older token with no isAdmin reads as not an admin', () => {
    // 7-day tokens issued before this field existed may still be alive; reading a
    // missing value as true reopens the hole that was just closed.
    const legacy = signGateToken({ userId: 'u3', username: 'legacy' } as never);
    expect(readGate(gateReq(legacy)).isAdmin).toBe(false);
  });

  it('refuses a session token used as a gate token', () => {
    const s = signToken(session({ role: 'admin' }));
    expect(() => readGate(gateReq(s))).toThrow(AppError);
  });

  it('rejects a missing header with 401', () => {
    try {
      readGate(req({}));
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as AppError).httpStatus).toBe(401);
    }
  });
});
