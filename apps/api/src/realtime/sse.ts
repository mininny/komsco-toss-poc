import type { FastifyReply } from 'fastify';
import type { SseEvent } from '@chak/shared';
import { exec, q } from '../db/index.ts';
import { sseHeaders } from './sseHeaders.ts';
import { logger } from '../lib/logger.ts';

/**
 * SSE fanout (spec §12).
 *
 * Events are written to the outbox table first, then fanned out in memory.
 * On reconnect, clients recover missed events via Last-Event-ID.
 */

type PendingEvent = { id: string; event: SseEvent };
type Sub = {
  topic: string;
  reply: FastifyReply;
  replaying: boolean;
  pending: PendingEvent[];
};
const subs = new Set<Sub>();

export async function publish(topic: string, event: SseEvent): Promise<void> {
  const rows = await q<{ id: string }>(
    `INSERT INTO outbox (topic, payload) VALUES ($1,$2) RETURNING id`,
    [topic, JSON.stringify(event)],
  );
  const id = rows[0]!.id;
  fanout(topic, id, event);
  await exec(`UPDATE outbox SET published_at=now() WHERE id=$1`, [id]);
}

function fanout(topic: string, id: string, event: SseEvent) {
  for (const s of subs) {
    if (s.topic !== topic) continue;
    if (s.replaying) {
      s.pending.push({ id, event });
      continue;
    }
    try {
      s.reply.raw.write(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch (e) {
      logger.warn({ err: e, topic }, 'sse write failed');
      subs.delete(s);
    }
  }
}

export async function subscribe(
  reply: FastifyReply,
  topic: string,
  lastEventId?: string,
): Promise<void> {
  if (lastEventId && !/^\d+$/.test(lastEventId)) lastEventId = undefined;
  reply.raw.writeHead(200, sseHeaders(reply.request.headers.origin));
  reply.raw.write(': connected\n\n');

  // Register the subscription first and queue live events arriving during replay.
  // This closes the loss window between reading the high-water mark and subscribing.
  const sub: Sub = { topic, reply, replaying: true, pending: [] };
  subs.add(sub);
  const high = await q<{ id: string }>(
    `SELECT COALESCE(MAX(id),0)::text AS id FROM outbox WHERE topic=$1`,
    [topic],
  );
  const highId = high[0]?.id ?? '0';

  // Replay events missed while disconnected
  if (lastEventId) {
    let cursor = lastEventId;
    while (BigInt(cursor) < BigInt(highId)) {
      const missed = await q<{ id: string; payload: SseEvent }>(
        `SELECT id, payload FROM outbox
         WHERE topic=$1 AND id > $2 AND id <= $3 ORDER BY id LIMIT 200`,
        [topic, cursor, highId],
      );
      if (missed.length === 0) break;
      for (const m of missed) {
        reply.raw.write(
          `id: ${m.id}\nevent: ${m.payload.type}\ndata: ${JSON.stringify(m.payload)}\n\n`,
        );
        cursor = m.id;
      }
    }
  }

  // Queued live events inside the replay range were already sent above. A first
  // connection replays nothing, so everything queued during setup is sent.
  const pending = sub.pending
    .filter((p) => !lastEventId || BigInt(p.id) > BigInt(highId))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  sub.pending = [];
  for (const p of pending) {
    reply.raw.write(`id: ${p.id}\nevent: ${p.event.type}\ndata: ${JSON.stringify(p.event)}\n\n`);
  }
  sub.replaying = false;

  // Keepalive against proxy timeouts
  const ka = setInterval(() => {
    try {
      reply.raw.write(':ka\n\n');
    } catch {
      clearInterval(ka);
      subs.delete(sub);
    }
  }, 15_000);

  reply.raw.on('close', () => {
    clearInterval(ka);
    subs.delete(sub);
  });
}

export const topics = {
  user: (id: string) => `user:${id}`,
  merchant: (id: string) => `merchant:${id}`,
  admin: () => 'admin',
};

/** The operator console sees every event (for the demo screen) */
export async function publishBoth(topic: string, event: SseEvent): Promise<void> {
  await publish(topic, event);
  await publish(topics.admin(), event);
}
