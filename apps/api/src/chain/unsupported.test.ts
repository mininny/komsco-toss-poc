import { describe, expect, it } from 'vitest';
import { isUnsupportedMethod } from './client.ts';

/**
 * viem은 eth_fillTransaction 같은 확장 메서드를 클라이언트마다 한 번 찔러 보고
 * 지원 여부를 기억한다. 그 실패까지 경고로 남기면 부팅마다 릴레이어 수만큼
 * 빨간 줄이 시연 로그에 찍힌다 — 고장이 아니라 협상 과정이다.
 *
 * 반대로 진짜 실패(revert·타임아웃)는 계속 경고여야 하므로, 그 경계를 고정한다.
 */
describe('지원하지 않는 RPC 메서드 판별', () => {
  it('JSON-RPC -32601을 알아본다', () => {
    expect(isUnsupportedMethod({ code: -32601, message: 'the method eth_fillTransaction does not exist' }))
      .toBe(true);
  });

  it('원인 체인 안쪽에 붙은 코드도 찾는다', () => {
    const wrapped = Object.assign(new Error('RPC Request failed.'), {
      cause: Object.assign(new Error('inner'), { code: -32601 }),
    });
    expect(isUnsupportedMethod(wrapped)).toBe(true);
  });

  it('viem 오류 이름으로도 알아본다', () => {
    expect(isUnsupportedMethod(Object.assign(new Error('x'), { name: 'MethodNotSupportedRpcError' })))
      .toBe(true);
  });

  it('revert는 지원 문제가 아니다 — 계속 경고로 남아야 한다', () => {
    expect(isUnsupportedMethod(Object.assign(new Error('execution reverted'), { code: 3 })))
      .toBe(false);
  });

  it('타임아웃도 경고로 남는다', () => {
    expect(isUnsupportedMethod(new Error('The request took too long to respond.'))).toBe(false);
  });

  it('순환 참조가 있어도 끝난다', () => {
    const a: any = new Error('a');
    a.cause = a;
    expect(isUnsupportedMethod(a)).toBe(false);
  });
});
