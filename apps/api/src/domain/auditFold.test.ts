import { describe, it, expect } from 'vitest';
import { foldNotes, isChangeNote } from './auditFold.ts';

const 김민수 = '0x71be63f3384f5fb98995898a86b02fb2426c5788';
const 동네슈퍼 = '0x02484cb50aac86eae85610d6f4bf026f30f6627d';
const 헤어살롱 = '0xdf37f81daad2b0327a0a50003740e1c935c70913';

let seq = 0;
const at = (iso: string) => new Date(iso);
const note = (o: {
  kind?: string; from?: string | null; to?: string | null;
  amount: bigint; at: string; viewer: string | null;
}) => ({
  ref: `pb:audit:acct:${o.at}:${seq++}`,
  kind: o.kind ?? 'send',
  from: o.from ?? null,
  to: o.to ?? null,
  amount: o.amount,
  at: at(o.at),
  viewer: o.viewer,
});

const T = '2026-08-19T13:51:45.000Z';

/**
 * PB 감사 응답 접기 (spec §7.5).
 *
 * 여기 세운 모양은 배포된 샌드박스에서 실제로 받아 온 것이다. 한 번의 11,000원
 * 결제가 보낸 쪽 장부에는 쓴 노트 10,000·9,000과 거스름 8,000으로, 받는 쪽 장부에는
 * 11,000 한 줄로 적혀 있었다.
 *
 * 지키려는 것은 둘이고, 뒤쪽이 훨씬 나쁜 실패다 —
 *   1. 한 사건은 한 줄일 것.
 *   2. 접느라 어떤 기록도 사라지지 않을 것.
 */
describe('foldNotes', () => {
  it('보낸 쪽 노트와 거스름을 받는 쪽이 본 한 줄 밑으로 접는다', () => {
    const transfer = note({ from: 김민수, to: 동네슈퍼, amount: 11_000n, at: T, viewer: 동네슈퍼 });
    const spent1 = note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 김민수 });
    const spent2 = note({ from: 김민수, to: 동네슈퍼, amount: 9_000n, at: T, viewer: 김민수 });
    const change = note({ from: 김민수, to: 김민수, amount: 8_000n, at: T, viewer: 김민수 });

    const ops = foldNotes([transfer, spent1, spent2, change]);

    expect(ops).toHaveLength(1);
    expect(ops[0]!.row.amount).toBe(11_000n);
    expect(ops[0]!.row.ref).toBe(transfer.ref);
    expect(ops[0]!.parts.map((p) => p.amount).sort((a, b) => Number(a - b)))
      .toEqual([8_000n, 9_000n, 10_000n]);
    // 쓴 노트에서 거스름을 뺀 것이 실제로 오간 금액이다
    expect(10_000n + 9_000n - 8_000n).toBe(ops[0]!.row.amount);
  });

  /**
   * 회귀 — 접기 전에는 쓴 노트 하나하나가 결제처럼 한 줄씩 서서 건수도 금액도
   * 부풀었고, 저널의 해시까지 먼저 집어 가 정작 그 사건의 줄이 비어 보였다.
   */
  it('어떤 기록도 버리지 않는다 — 줄이 되지 못한 것은 낱낱에 남는다', () => {
    const all = [
      note({ from: 김민수, to: 동네슈퍼, amount: 11_000n, at: T, viewer: 동네슈퍼 }),
      note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 김민수 }),
      note({ from: 김민수, to: 김민수, amount: 8_000n, at: T, viewer: 김민수 }),
    ];
    const ops = foldNotes(all);
    const seen = ops.flatMap((o) => [o.row.ref, ...o.parts.map((p) => p.ref)]);
    expect(new Set(seen)).toEqual(new Set(all.map((e) => e.ref)));
  });

  it('인출은 받는 쪽 장부가 없으므로 쓴 노트에서 거스름을 빼서 센다', () => {
    const ops = foldNotes([
      note({ kind: 'unshield', to: 동네슈퍼, amount: 5_000n, at: T, viewer: 동네슈퍼 }),
      note({ kind: 'unshield', to: 동네슈퍼, amount: 10_000n, at: T, viewer: 동네슈퍼 }),
      note({ from: 동네슈퍼, to: 동네슈퍼, amount: 3_000n, at: T, viewer: 동네슈퍼 }),
    ]);

    expect(ops).toHaveLength(1);
    expect(ops[0]!.row.kind).toBe('unshield');
    expect(ops[0]!.row.amount).toBe(12_000n);
    expect(ops[0]!.row.to).toBe(동네슈퍼);
    // 합쳐 세운 줄은 PB 참조를 쓰지 않는다 — 우리가 지은 이름임이 드러나야 한다
    expect(ops[0]!.row.ref.startsWith('chak:op:')).toBe(true);
    expect(ops[0]!.parts).toHaveLength(3);
  });

  it('노트 하나로 끝난 사건은 PB 참조를 그대로 지킨다', () => {
    const one = note({ kind: 'unshield', to: 동네슈퍼, amount: 9_000n, at: T, viewer: 동네슈퍼 });
    const ops = foldNotes([one]);
    expect(ops[0]!.row.ref).toBe(one.ref);
    expect(ops[0]!.parts).toHaveLength(0);
  });

  it('예치는 노트를 새로 만드는 일이라 쪼개지지 않는다', () => {
    const ops = foldNotes([
      note({ kind: 'shield', from: 김민수, amount: 50_000n, at: T, viewer: 김민수 }),
      note({ kind: 'shield', from: 동네슈퍼, amount: 30_000n, at: T, viewer: 동네슈퍼 }),
    ]);
    expect(ops).toHaveLength(2);
    expect(ops.every((o) => o.parts.length === 0)).toBe(true);
  });

  it('받는 쪽 장부를 읽지 못한 전송도 노트에서 셈해 한 줄로 세운다', () => {
    const ops = foldNotes([
      note({ from: 김민수, to: 헤어살롱, amount: 10_000n, at: T, viewer: 김민수 }),
      note({ from: 김민수, to: 헤어살롱, amount: 4_000n, at: T, viewer: 김민수 }),
      note({ from: 김민수, to: 김민수, amount: 9_000n, at: T, viewer: 김민수 }),
    ]);
    expect(ops).toHaveLength(1);
    expect(ops[0]!.row.amount).toBe(5_000n);
    expect(ops[0]!.row.to).toBe(헤어살롱);
  });

  /**
   * 접지 않는 쪽을 고르는 자리들. 잘못 접혀 사라진 결제는 감사자가 의심할 길조차
   * 없으므로, 애매하면 줄이 하나 더 서는 쪽이 언제나 낫다.
   */
  it('같은 순간 두 사람에게 보낸 것으로 보이면 접지 않는다', () => {
    const ops = foldNotes([
      note({ from: 김민수, to: 동네슈퍼, amount: 11_000n, at: T, viewer: 동네슈퍼 }),
      note({ from: 김민수, to: 헤어살롱, amount: 7_000n, at: T, viewer: 헤어살롱 }),
      note({ from: 김민수, to: 김민수, amount: 2_000n, at: T, viewer: 김민수 }),
    ]);
    expect(ops).toHaveLength(3);
    expect(ops.every((o) => o.parts.length === 0)).toBe(true);
  });

  it('한 순간에 전송과 인출이 섞여 있으면 접지 않는다', () => {
    const ops = foldNotes([
      note({ from: 동네슈퍼, to: 헤어살롱, amount: 5_000n, at: T, viewer: 동네슈퍼 }),
      note({ kind: 'unshield', to: 동네슈퍼, amount: 15_000n, at: T, viewer: 동네슈퍼 }),
    ]);
    expect(ops).toHaveLength(2);
  });

  it('주인을 밝히지 못한 줄은 묶지 않고 그대로 세운다', () => {
    const orphan = { ref: 'pb:audit:x:1:1', kind: 'send', from: null, to: 동네슈퍼, amount: 3_000n, at: at(T), viewer: null };
    const ops = foldNotes([orphan]);
    expect(ops).toEqual([{ row: orphan, parts: [] }]);
  });

  it('시각이 다르면 같은 사람의 사건이라도 따로 센다', () => {
    const ops = foldNotes([
      note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: '2026-08-19T13:51:45.000Z', viewer: 동네슈퍼 }),
      note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: '2026-08-19T13:51:46.000Z', viewer: 동네슈퍼 }),
    ]);
    expect(ops).toHaveLength(2);
  });

  it('원래 차례를 흩뜨리지 않는다 (감사 뷰는 최신순이다)', () => {
    const newer = note({ kind: 'shield', from: 김민수, amount: 1n, at: '2026-08-19T14:00:00.000Z', viewer: 김민수 });
    const spent = note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 김민수 });
    const transfer = note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 동네슈퍼 });
    const older = note({ kind: 'shield', from: 김민수, amount: 2n, at: '2026-08-19T12:00:00.000Z', viewer: 김민수 });

    const ops = foldNotes([newer, spent, transfer, older]);
    expect(ops.map((o) => o.row.amount)).toEqual([1n, 10_000n, 2n]);
  });

  it('보낸 쪽과 받는 쪽이 같은 전송만 거스름으로 본다', () => {
    expect(isChangeNote({ kind: 'send', from: 김민수, to: 김민수.toUpperCase() })).toBe(true);
    expect(isChangeNote({ kind: 'send', from: 김민수, to: 동네슈퍼 })).toBe(false);
    expect(isChangeNote({ kind: 'shield', from: 김민수, to: null })).toBe(false);
    expect(isChangeNote({ kind: 'unshield', from: null, to: 김민수 })).toBe(false);
  });
});
