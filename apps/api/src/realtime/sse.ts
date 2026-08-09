import type { FastifyReply } from 'fastify';
import type { SseEvent } from '@chak/shared';
import { exec, q } from '../db/index.ts';
import { logger } from '../lib/logger.ts';

/**
 * SSE 팬아웃 (spec §12).
 *
 * outbox 테이블에 먼저 기록하고 인메모리로 팬아웃한다.
 * 클라이언트는 Last-Event-ID로 재연결 시 놓친 이벤트를 복원한다.
 */

type Sub = { topic: string; reply: FastifyReply };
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
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  reply.raw.write(': connected\n\n');

  // 재연결 시 놓친 이벤트 복원
  if (lastEventId) {
    const missed = await q<{ id: string; payload: SseEvent }>(
      `SELECT id, payload FROM outbox WHERE topic=$1 AND id > $2 ORDER BY id LIMIT 200`,
      [topic, lastEventId],
    );
    for (const m of missed) {
      reply.raw.write(
        `id: ${m.id}\nevent: ${m.payload.type}\ndata: ${JSON.stringify(m.payload)}\n\n`,
      );
    }
  }

  const sub: Sub = { topic, reply };
  subs.add(sub);

  // 프록시 타임아웃 방지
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

/** 운영자 콘솔은 모든 이벤트를 본다 (시연 화면용) */
export async function publishBoth(topic: string, event: SseEvent): Promise<void> {
  await publish(topic, event);
  await publish(topics.admin(), event);
}
