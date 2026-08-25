import { config } from '../config.ts';

/**
 * CORS headers written directly onto SSE responses.
 *
 * Opening a stream means writing headers straight to the socket via
 * reply.raw.writeHead, which bypasses Fastify's response pipeline and leaves
 * @fastify/cors no place to act. Every other route on the same server got
 * Access-Control-Allow-Origin; only /me/feed, /merchant/feed, /admin/feed and
 * /admin/activity-feed lost it.
 *
 * In deployments where the frontend serves from another origin (Vercel), that gap
 * is a hard block. useSSE swallows the failure and silently reconnects every 1.5s
 * (packages/ui/src/hooks.ts), so it surfaces only as "notifications never arrive" —
 * no payment chime, no live log.
 *
 * The rule must match the cors config in server.ts: reflect only allowlisted
 * origins, or reflect anything when the allowlist is empty (local development).
 */
export function sseCorsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin) return {};
  const allowed = config.app.corsOrigins;
  if (allowed.length > 0 && !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    // The response varies per origin, so caches must not mix them
    Vary: 'Origin',
  };
}

/** Common headers for opening an SSE stream, CORS included */
export function sseHeaders(origin: string | undefined): Record<string, string> {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...sseCorsHeaders(origin),
  };
}
