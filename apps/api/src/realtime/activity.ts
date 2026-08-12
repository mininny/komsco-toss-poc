import type { FastifyReply } from 'fastify';

export type ActivityLevel = 'debug' | 'info' | 'warn' | 'error';
export type ActivitySource =
  | 'api'
  | 'backend'
  | 'database'
  | 'contract'
  | 'privacy-boost'
  | 'system';

export interface ActivityEntry {
  id: string;
  at: string;
  level: ActivityLevel;
  source: ActivitySource;
  message: string;
  details: Record<string, unknown>;
}

const MAX_ENTRIES = 5_000;
const MAX_STRING = 500;
const entries: ActivityEntry[] = [];
const subscribers = new Set<FastifyReply>();
let sequence = 0;

const SECRET_KEY_PARTS = [
  'authorization',
  'cookie',
  'password',
  'privatekey',
  'secret',
  'clientsecret',
  'adminkey',
  'mnemonic',
  'recoverysecret',
  'ciphertext',
  'enckey',
  'rawtx',
  'signature',
  'accesstoken',
  'refreshtoken',
  'jwt',
];

function sensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET_KEY_PARTS.some((part) => normalized.includes(part));
}

function safeString(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED JWT]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^\s@/]+@/gi, '$1[REDACTED]@')
    .replace(/\b0x[a-f0-9]{130,}\b/gi, '[REDACTED HEX PAYLOAD]')
    .replace(/\b[a-z]+(?:\s+[a-z]+){11,23}\b/gi, '[REDACTED RECOVERY PHRASE]')
    .slice(0, MAX_STRING);
}

function safeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return safeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: safeValue(value.message, seen) };
  }
  if (Array.isArray(value)) return value.slice(0, 30).map((item) => safeValue(item, seen));
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  const clean: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
    if (sensitiveKey(key)) clean[key] = '[REDACTED]';
    else clean[key] = safeValue(nested, seen);
  }
  return clean;
}

/**
 * Add one safe, human-facing line to the admin activity feed.
 *
 * This deliberately accepts curated metadata rather than raw HTTP bodies,
 * calldata, signed transactions, or SDK responses. The recursive sanitizer is
 * a second line of defence for accidental secret-bearing fields.
 */
export function recordActivity(
  source: ActivitySource,
  message: string,
  details: Record<string, unknown> = {},
  level: ActivityLevel = 'info',
): ActivityEntry {
  const safeDetails = safeValue(details, new WeakSet()) as Record<string, unknown>;
  const entry: ActivityEntry = {
    id: String(++sequence),
    at: new Date().toISOString(),
    level,
    source,
    message: String(safeValue(message, new WeakSet())),
    details: safeDetails,
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  fanout(entry);
  return entry;
}

function write(reply: FastifyReply, entry: ActivityEntry): void {
  reply.raw.write(`id: ${entry.id}\nevent: activity\ndata: ${JSON.stringify(entry)}\n\n`);
}

function fanout(entry: ActivityEntry): void {
  for (const reply of subscribers) {
    try {
      write(reply, entry);
    } catch {
      subscribers.delete(reply);
    }
  }
}

/**
 * Authenticated SSE stream with an in-memory backlog from the current API
 * process. Replaying the backlog on every connection makes tab changes and
 * transient reconnects useful; clients deduplicate on entry id.
 */
export function subscribeActivity(reply: FastifyReply): void {
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  reply.raw.write(': connected\n\n');

  subscribers.add(reply);
  for (const entry of entries.slice(-1_000)) write(reply, entry);

  const keepalive = setInterval(() => {
    try {
      reply.raw.write(':ka\n\n');
    } catch {
      clearInterval(keepalive);
      subscribers.delete(reply);
    }
  }, 15_000);

  reply.raw.on('close', () => {
    clearInterval(keepalive);
    subscribers.delete(reply);
  });
}

export function recentActivity(limit = 300): ActivityEntry[] {
  return entries.slice(-Math.max(1, Math.min(limit, MAX_ENTRIES)));
}
