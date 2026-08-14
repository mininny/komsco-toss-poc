import { describe, expect, it, beforeEach } from 'vitest';
import {
  awaitHead, confirmedHead, confirmedHeadIsFresh, noteConfirmedBlock, resetHeadWatermark,
} from './head.ts';

const noSleep = async () => {};

/** 호출할 때마다 미리 정해둔 높이를 순서대로 돌려주는 가짜 노드 */
function fakeNode(heights: bigint[]) {
  const reads: number[] = [];
  return {
    reads,
    readHead: async () => {
      const i = Math.min(reads.length, heights.length - 1);
      reads.push(i);
      return heights[i]!;
    },
  };
}

describe('chain head watermark', () => {
  beforeEach(resetHeadWatermark);

  it('가장 높은 확정 블록만 기억한다', () => {
    expect(confirmedHead()).toBe(0n);
    noteConfirmedBlock(100n);
    noteConfirmedBlock(97n); // 늦게 도착한 낮은 블록이 워터마크를 되돌리면 안 된다
    expect(confirmedHead()).toBe(100n);
    noteConfirmedBlock(101n);
    expect(confirmedHead()).toBe(101n);
  });

  /**
   * 방금 확정된 직후의 조회만 노드 시야를 앞지를 수 있다. 이 구분이 없으면
   * 앞 단계와 무관한 트랜잭션까지 매번 확인 왕복(~200ms)을 한 번씩 더 낸다.
   */
  it('워터마크가 방금 갱신됐을 때만 신선하다고 본다', () => {
    const t0 = 1_000_000;
    expect(confirmedHeadIsFresh(3_000, t0)).toBe(false); // 아직 아무것도 확정 안 됨

    noteConfirmedBlock(1835688n, t0);
    expect(confirmedHeadIsFresh(3_000, t0 + 500)).toBe(true);   // 0.5초 전 — 기다린다
    expect(confirmedHeadIsFresh(3_000, t0 + 9_000)).toBe(false); // 9초 전 — 이미 지나쳤다
  });

  it('워터마크가 오르지 않으면 시각도 갱신하지 않는다', () => {
    noteConfirmedBlock(1835688n, 1_000_000);
    noteConfirmedBlock(1835687n, 9_000_000); // 뒤늦게 도착한 낮은 블록
    expect(confirmedHead()).toBe(1835688n);
    expect(confirmedHeadIsFresh(3_000, 1_000_500)).toBe(true);
  });

  it('시야가 이미 따라와 있으면 한 번만 읽고 끝낸다', async () => {
    const node = fakeNode([1835688n]);
    const r = await awaitHead(node.readHead, 1835688n, { sleep: noSleep });
    expect(r).toMatchObject({ reached: true, reads: 1 });
  });

  /**
   * 이 사건이 실제로 있었던 회귀: 자금 인수가 1835688에 확정됐는데 이어지는
   * 시뮬레이션이 1835687 시야에서 돌아 revert했다. 따라올 때까지 기다려야 한다.
   */
  it('시야가 뒤처져 있으면 따라올 때까지 기다린다', async () => {
    const node = fakeNode([1835686n, 1835687n, 1835688n]);
    const r = await awaitHead(node.readHead, 1835688n, { sleep: noSleep });
    expect(r.reached).toBe(true);
    expect(r.head).toBe(1835688n);
    expect(r.reads).toBe(3);
  });

  it('끝내 따라오지 못해도 예외 없이 유한하게 끝난다', async () => {
    const node = fakeNode([1835680n]);
    const r = await awaitHead(node.readHead, 1835688n, {
      sleep: noSleep, timeoutMs: 500, intervalMs: 100,
    });
    expect(r.reached).toBe(false);
    expect(r.reads).toBe(5); // 500ms / 100ms — 무한 루프가 아니다
  });

  it('워터마크가 없으면 노드를 조회하지 않는다', async () => {
    const node = fakeNode([1n]);
    const r = await awaitHead(node.readHead, 0n, { sleep: noSleep });
    expect(r).toMatchObject({ reached: true, reads: 0 });
    expect(node.reads).toHaveLength(0);
  });
});
