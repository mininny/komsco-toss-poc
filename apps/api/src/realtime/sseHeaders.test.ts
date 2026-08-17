import { describe, expect, it, vi } from 'vitest';

/**
 * SSE는 reply.raw.writeHead로 소켓에 직접 헤더를 쓰기 때문에 @fastify/cors가
 * 끼어들지 못한다. 그래서 다른 경로에는 붙는 CORS 헤더가 피드에만 빠졌고,
 * 브라우저에서 /me/feed가 통째로 차단됐다 — 결제 알림도 실시간 로그도.
 *
 * useSSE가 실패를 삼키고 조용히 재연결하므로 이 누락은 화면에 오류로 드러나지
 * 않는다. 그래서 헤더가 붙는다는 사실 자체를 테스트로 묶어 둔다.
 */
const ALLOWED = 'https://toss-poc-web.vercel.app';
vi.mock('../config.ts', () => ({ config: { app: { corsOrigins: [ALLOWED] } } }));

const { sseCorsHeaders, sseHeaders } = await import('./sseHeaders.ts');

describe('SSE CORS 헤더', () => {
  it('허용 목록에 있는 오리진은 반사한다', () => {
    expect(sseCorsHeaders(ALLOWED)).toMatchObject({
      'Access-Control-Allow-Origin': ALLOWED,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
    });
  });

  it('허용 목록에 없는 오리진에는 붙이지 않는다', () => {
    expect(sseCorsHeaders('https://evil.example.com')).toEqual({});
  });

  it('오리진이 없는 요청(curl·서버 간)에는 붙일 것이 없다', () => {
    expect(sseCorsHeaders(undefined)).toEqual({});
  });

  it('스트림 헤더에 CORS가 함께 실린다', () => {
    const headers = sseHeaders(ALLOWED);
    expect(headers['Content-Type']).toBe('text/event-stream');
    expect(headers['Cache-Control']).toBe('no-cache, no-transform');
    // 프록시 버퍼링을 끄지 않으면 이벤트가 뭉쳐서 늦게 도착한다
    expect(headers['X-Accel-Buffering']).toBe('no');
    expect(headers['Access-Control-Allow-Origin']).toBe(ALLOWED);
  });

  it('와일드카드(*)로 열지 않는다', () => {
    expect(Object.values(sseHeaders(ALLOWED))).not.toContain('*');
  });
});
