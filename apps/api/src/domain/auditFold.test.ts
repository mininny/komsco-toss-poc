import { describe, it, expect } from 'vitest';
import { foldNotes, isChangeNote } from './auditFold.ts';

const 김민수 = '0x71be63f3384f5fb98995898a86b02fb2426c5788';
const 동네슈퍼 = '0x02484cb50aac86eae85610d6f4bf026f30f6627d';
const 헤어살롱 = '0xdf37f81daad2b0327a0a50003740e1c935c70913';

let seq = 0;
const at = (iso: string) => new Date(iso);
const note = (o: {
  kind?: string;
  from?: string | null;
  to?: string | null;
  amount: bigint;
  at: string;
  viewer: string | null;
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
 * Folding PB audit responses (spec §7.5).
 *
 * These shapes came off the deployed sandbox: one 11,000 payment appeared in the
 * sender's ledger as spent notes 10,000 and 9,000 plus 8,000 change, and in the
 * receiver's ledger as a single 11,000 line.
 *
 * Two guarantees, the second far worse to break —
 *   1. One event, one row.
 *   2. Folding never loses a record.
 */
describe('foldNotes', () => {
  it('folds the sender notes and the change under the single row the recipient saw', () => {
    const transfer = note({ from: 김민수, to: 동네슈퍼, amount: 11_000n, at: T, viewer: 동네슈퍼 });
    const spent1 = note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 김민수 });
    const spent2 = note({ from: 김민수, to: 동네슈퍼, amount: 9_000n, at: T, viewer: 김민수 });
    const change = note({ from: 김민수, to: 김민수, amount: 8_000n, at: T, viewer: 김민수 });

    const ops = foldNotes([transfer, spent1, spent2, change]);

    expect(ops).toHaveLength(1);
    expect(ops[0]!.row.amount).toBe(11_000n);
    expect(ops[0]!.row.ref).toBe(transfer.ref);
    expect(ops[0]!.parts.map((p) => p.amount).sort((a, b) => Number(a - b))).toEqual([
      8_000n,
      9_000n,
      10_000n,
    ]);
    // Spent notes minus change is what actually moved
    expect(10_000n + 9_000n - 8_000n).toBe(ops[0]!.row.amount);
  });

  /**
   * Regression — before folding, each spent note stood as its own payment row,
   * inflating count and amount and stealing the journal hash, so the event's own row
   * looked empty.
   */
  it('discards nothing — whatever does not become a row stays as a note', () => {
    const all = [
      note({ from: 김민수, to: 동네슈퍼, amount: 11_000n, at: T, viewer: 동네슈퍼 }),
      note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 김민수 }),
      note({ from: 김민수, to: 김민수, amount: 8_000n, at: T, viewer: 김민수 }),
    ];
    const ops = foldNotes(all);
    const seen = ops.flatMap((o) => [o.row.ref, ...o.parts.map((p) => p.ref)]);
    expect(new Set(seen)).toEqual(new Set(all.map((e) => e.ref)));
  });

  it('an unshield has no recipient ledger, so it nets the change out of the spent notes', () => {
    const ops = foldNotes([
      note({ kind: 'unshield', to: 동네슈퍼, amount: 5_000n, at: T, viewer: 동네슈퍼 }),
      note({ kind: 'unshield', to: 동네슈퍼, amount: 10_000n, at: T, viewer: 동네슈퍼 }),
      note({ from: 동네슈퍼, to: 동네슈퍼, amount: 3_000n, at: T, viewer: 동네슈퍼 }),
    ]);

    expect(ops).toHaveLength(1);
    expect(ops[0]!.row.kind).toBe('unshield');
    expect(ops[0]!.row.amount).toBe(12_000n);
    expect(ops[0]!.row.to).toBe(동네슈퍼);
    // A merged row does not reuse a PB ref — the name must be visibly ours
    expect(ops[0]!.row.ref.startsWith('chak:op:')).toBe(true);
    expect(ops[0]!.parts).toHaveLength(3);
  });

  it('keeps the PB reference when a single note completes the event', () => {
    const one = note({ kind: 'unshield', to: 동네슈퍼, amount: 9_000n, at: T, viewer: 동네슈퍼 });
    const ops = foldNotes([one]);
    expect(ops[0]!.row.ref).toBe(one.ref);
    expect(ops[0]!.parts).toHaveLength(0);
  });

  it('a shield mints new notes, so it never splits', () => {
    const ops = foldNotes([
      note({ kind: 'shield', from: 김민수, amount: 50_000n, at: T, viewer: 김민수 }),
      note({ kind: 'shield', from: 동네슈퍼, amount: 30_000n, at: T, viewer: 동네슈퍼 }),
    ]);
    expect(ops).toHaveLength(2);
    expect(ops.every((o) => o.parts.length === 0)).toBe(true);
  });

  it('still forms one row from the notes when the recipient ledger is unreadable', () => {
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
   * Cases that choose not to fold. A payment lost to a bad fold is something an
   * auditor cannot even suspect, so when ambiguous an extra row always wins.
   */
  it('does not fold when one instant appears to send to two people', () => {
    const ops = foldNotes([
      note({ from: 김민수, to: 동네슈퍼, amount: 11_000n, at: T, viewer: 동네슈퍼 }),
      note({ from: 김민수, to: 헤어살롱, amount: 7_000n, at: T, viewer: 헤어살롱 }),
      note({ from: 김민수, to: 김민수, amount: 2_000n, at: T, viewer: 김민수 }),
    ]);
    expect(ops).toHaveLength(3);
    expect(ops.every((o) => o.parts.length === 0)).toBe(true);
  });

  it('does not fold when a send and an unshield share one instant', () => {
    const ops = foldNotes([
      note({ from: 동네슈퍼, to: 헤어살롱, amount: 5_000n, at: T, viewer: 동네슈퍼 }),
      note({ kind: 'unshield', to: 동네슈퍼, amount: 15_000n, at: T, viewer: 동네슈퍼 }),
    ]);
    expect(ops).toHaveLength(2);
  });

  it('leaves a row unpaired when its owner cannot be determined', () => {
    const orphan = {
      ref: 'pb:audit:x:1:1',
      kind: 'send',
      from: null,
      to: 동네슈퍼,
      amount: 3_000n,
      at: at(T),
      viewer: null,
    };
    const ops = foldNotes([orphan]);
    expect(ops).toEqual([{ row: orphan, parts: [] }]);
  });

  it('counts events separately at different timestamps, even for the same party', () => {
    const ops = foldNotes([
      note({
        from: 김민수,
        to: 동네슈퍼,
        amount: 10_000n,
        at: '2026-08-19T13:51:45.000Z',
        viewer: 동네슈퍼,
      }),
      note({
        from: 김민수,
        to: 동네슈퍼,
        amount: 10_000n,
        at: '2026-08-19T13:51:46.000Z',
        viewer: 동네슈퍼,
      }),
    ]);
    expect(ops).toHaveLength(2);
  });

  it('preserves the original order (the audit view is newest first)', () => {
    const newer = note({
      kind: 'shield',
      from: 김민수,
      amount: 1n,
      at: '2026-08-19T14:00:00.000Z',
      viewer: 김민수,
    });
    const spent = note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 김민수 });
    const transfer = note({ from: 김민수, to: 동네슈퍼, amount: 10_000n, at: T, viewer: 동네슈퍼 });
    const older = note({
      kind: 'shield',
      from: 김민수,
      amount: 2n,
      at: '2026-08-19T12:00:00.000Z',
      viewer: 김민수,
    });

    const ops = foldNotes([newer, spent, transfer, older]);
    expect(ops.map((o) => o.row.amount)).toEqual([1n, 10_000n, 2n]);
  });

  it('treats a transfer as change only when sender and recipient match', () => {
    expect(isChangeNote({ kind: 'send', from: 김민수, to: 김민수.toUpperCase() })).toBe(true);
    expect(isChangeNote({ kind: 'send', from: 김민수, to: 동네슈퍼 })).toBe(false);
    expect(isChangeNote({ kind: 'shield', from: 김민수, to: null })).toBe(false);
    expect(isChangeNote({ kind: 'unshield', from: null, to: 김민수 })).toBe(false);
  });
});
