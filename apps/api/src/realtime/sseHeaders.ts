import { config } from '../config.ts';

/**
 * SSE 응답에 직접 붙이는 CORS 헤더.
 *
 * 왜 손으로 붙이는가: SSE는 스트림을 열어야 하므로 reply.raw.writeHead로 소켓에
 * 직접 헤더를 쓴다. 그러면 Fastify의 응답 파이프라인을 건너뛰어 @fastify/cors가
 * 끼어들 자리가 없다. 그래서 같은 서버의 다른 경로에는 Access-Control-Allow-Origin이
 * 붙는데 /me/feed, /merchant/feed, /admin/feed, /admin/activity-feed에만 빠졌다.
 *
 * 프런트가 다른 오리진(Vercel)에서 뜨는 배포에서는 이 누락이 곧 차단이다. 게다가
 * useSSE는 실패를 삼키고 1.5초마다 조용히 재연결하므로(packages/ui/src/hooks.ts)
 * 화면에는 '알림이 안 온다'로만 보인다 — 결제 도착 알림음도, 실시간 로그도.
 *
 * 규칙은 server.ts의 cors 설정과 같아야 한다: 허용 목록이 있으면 그 안에 있을 때만
 * 반사하고, 비어 있으면(로컬 개발) 그대로 반사한다.
 */
export function sseCorsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin) return {};
  const allowed = config.app.corsOrigins;
  if (allowed.length > 0 && !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    // 오리진마다 응답이 다르므로 캐시가 섞이지 않게 한다
    Vary: 'Origin',
  };
}

/** SSE 스트림을 여는 공통 헤더 (CORS 포함) */
export function sseHeaders(origin: string | undefined): Record<string, string> {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...sseCorsHeaders(origin),
  };
}
