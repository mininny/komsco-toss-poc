import { describe, expect, it, beforeEach } from 'vitest';
import {
  awaitHead,
  confirmedHead,
  confirmedHeadIsFresh,
  noteConfirmedBlock,
  resetHeadWatermark,
} from './head.ts';

const noSleep = async () => {};

/** Fake node returning the preset heights in order, one per call */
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

  it('remembers only the highest confirmed block', () => {
    expect(confirmedHead()).toBe(0n);
    noteConfirmedBlock(100n);
    noteConfirmedBlock(97n); // a late lower block must not roll the watermark back
    expect(confirmedHead()).toBe(100n);
    noteConfirmedBlock(101n);
    expect(confirmedHead()).toBe(101n);
  });

  /**
   * Only a read right after a confirmation can outrun the node's view. Without
   * this distinction, unrelated transactions each pay an extra ~200ms round trip.
   */
  it('counts the watermark as fresh only when just updated', () => {
    const t0 = 1_000_000;
    expect(confirmedHeadIsFresh(3_000, t0)).toBe(false); // nothing confirmed yet

    noteConfirmedBlock(1835688n, t0);
    expect(confirmedHeadIsFresh(3_000, t0 + 500)).toBe(true); // 0.5s ago — wait
    expect(confirmedHeadIsFresh(3_000, t0 + 9_000)).toBe(false); // 9s ago — long past
  });

  it('leaves the timestamp alone when the watermark does not rise', () => {
    noteConfirmedBlock(1835688n, 1_000_000);
    noteConfirmedBlock(1835687n, 9_000_000); // late-arriving lower block
    expect(confirmedHead()).toBe(1835688n);
    expect(confirmedHeadIsFresh(3_000, 1_000_500)).toBe(true);
  });

  it('reads once and stops when the node has already caught up', async () => {
    const node = fakeNode([1835688n]);
    const r = await awaitHead(node.readHead, 1835688n, { sleep: noSleep });
    expect(r).toMatchObject({ reached: true, reads: 1 });
  });

  /**
   * A real regression: transferFrom confirmed at 1835688 but the following
   * simulation ran on the 1835687 view and reverted. Wait for the node to catch up.
   */
  it('waits for a lagging node to catch up', async () => {
    const node = fakeNode([1835686n, 1835687n, 1835688n]);
    const r = await awaitHead(node.readHead, 1835688n, { sleep: noSleep });
    expect(r.reached).toBe(true);
    expect(r.head).toBe(1835688n);
    expect(r.reads).toBe(3);
  });

  it('terminates without throwing even if it never catches up', async () => {
    const node = fakeNode([1835680n]);
    const r = await awaitHead(node.readHead, 1835688n, {
      sleep: noSleep,
      timeoutMs: 500,
      intervalMs: 100,
    });
    expect(r.reached).toBe(false);
    expect(r.reads).toBe(5); // 500ms / 100ms — not an infinite loop
  });

  it('does not poll the node when there is no watermark', async () => {
    const node = fakeNode([1n]);
    const r = await awaitHead(node.readHead, 0n, { sleep: noSleep });
    expect(r).toMatchObject({ reached: true, reads: 0 });
    expect(node.reads).toHaveLength(0);
  });
});
