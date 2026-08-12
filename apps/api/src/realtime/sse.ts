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
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  reply.raw.write(': connected\n\n');

  // 먼저 구독 목록에 넣고 replay 중 들어오는 live 이벤트는 잠시 큐에 둔다.
  // high-water mark 조회와 구독 등록 사이의 이벤트 유실 창을 없앤다.
  const sub: Sub = { topic, reply, replaying: true, pending: [] };
  subs.add(sub);
  const high = await q<{ id: string }>(
    `SELECT COALESCE(MAX(id),0)::text AS id FROM outbox WHERE topic=$1`,
    [topic],
  );
  const highId = high[0]?.id ?? '0';

  // 재연결 시 놓친 이벤트 복원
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

  // replay 범위와 겹치는 live 큐 항목은 이미 위에서 전송했다. 최초 연결은
  // 과거 replay를 하지 않으므로 연결 설정 중 큐에 들어온 항목을 모두 보낸다.
  const pending = sub.pending
    .filter((p) => !lastEventId || BigInt(p.id) > BigInt(highId))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  sub.pending = [];
  for (const p of pending) {
    reply.raw.write(`id: ${p.id}\nevent: ${p.event.type}\ndata: ${JSON.stringify(p.event)}\n\n`);
  }
  sub.replaying = false;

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
