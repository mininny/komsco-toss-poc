import { describe, expect, it, vi } from 'vitest';

/**
 * SSE writes headers straight to the socket via reply.raw.writeHead, so
 * @fastify/cors never runs. The CORS headers present on every other route were
 * missing on the feeds, and browsers blocked /me/feed outright — no payment
 * notifications, no live log.
 *
 * useSSE swallows the failure and silently reconnects, so the gap never surfaces
 * as an error on screen. Pin the presence of the headers here.
 */
const ALLOWED = 'https://toss-poc-web.vercel.app';
vi.mock('../config.ts', () => ({ config: { app: { corsOrigins: [ALLOWED] } } }));

const { sseCorsHeaders, sseHeaders } = await import('./sseHeaders.ts');

describe('SSE CORS headers', () => {
  it('reflects an allowlisted origin', () => {
    expect(sseCorsHeaders(ALLOWED)).toMatchObject({
      'Access-Control-Allow-Origin': ALLOWED,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
    });
  });

  it('sends nothing for an origin outside the allowlist', () => {
    expect(sseCorsHeaders('https://evil.example.com')).toEqual({});
  });

  it('has nothing to add when there is no origin (curl, server-to-server)', () => {
    expect(sseCorsHeaders(undefined)).toEqual({});
  });

  it('carries CORS alongside the stream headers', () => {
    const headers = sseHeaders(ALLOWED);
    expect(headers['Content-Type']).toBe('text/event-stream');
    expect(headers['Cache-Control']).toBe('no-cache, no-transform');
    // Without disabling proxy buffering, events clump and arrive late
    expect(headers['X-Accel-Buffering']).toBe('no');
    expect(headers['Access-Control-Allow-Origin']).toBe(ALLOWED);
  });

  it('never opens up with a wildcard', () => {
    expect(Object.values(sseHeaders(ALLOWED))).not.toContain('*');
  });
});
