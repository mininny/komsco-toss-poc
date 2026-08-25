/**
 * Fold PB's audit response into one row per event (spec §7.5).
 *
 * PB reports per **note**, not per transaction. The pool spends whole notes and sends
 * the remainder back to itself, so one shielded transfer appears in the sender's
 * ledger as:
 *
 *   김민수 → 동네슈퍼  10,000   (spent note)
 *   김민수 → 동네슈퍼   9,000   (spent note)
 *   김민수 → 김민수     8,000   (change)
 *
 * and the same event appears in the receiver's ledger as a single line carrying the
 * amount that actually moved:
 *
 *   김민수 → 동네슈퍼  11,000   (= 19,000 − 8,000)
 *
 * Rendered raw, one 11,000 payment became four rows and inflated both count and
 * amount. Unshield is the same — a 40,000 unshield scatters into 5,000/10,000/20,000
 * notes.
 *
 * So rows group by (owner of the event, timestamp) into one line, with spent notes and
 * change folded underneath as parts. Timestamp is the key because PB's audit response
 * never says two entries came from one transaction — it only gives them the same
 * `createdAt` (second granularity).
 *
 * Two guarantees:
 *   1. Nothing is dropped. Whatever does not become a row must appear in parts.
 *   2. When the shape is ambiguous, do not fold. A payment lost to a bad fold is
 *      something an auditor cannot even suspect, so an extra row is always better.
 *
 * Kept as pure computation, off DB and chain, because this pairing is the easiest
 * thing in the audit view to get wrong.
 */

export interface NoteEntry {
  ref: string;
  kind: string;
  from: string | null;
  to: string | null;
  amount: bigint;
  at: Date;
  /** Whose ledger this was read from. Sender's view is a note; receiver's view is the transfer. */
  viewer?: string | null;
}

/** A row in the table after folding. If it merges notes, the ref is one we minted. */
export interface FoldedRow {
  ref: string;
  kind: string;
  from: string | null;
  to: string | null;
  amount: bigint;
  at: Date;
}

export interface FoldedOperation<T extends NoteEntry> {
  row: FoldedRow | T;
  parts: T[];
}

const lower = (a: string | null | undefined) => (a ? a.toLowerCase() : null);

/**
 * A transfer to oneself is change from splitting a note, not a payment — a by-product
 * of the pool moving note by note, not an event an auditor should count.
 */
export function isChangeNote(e: Pick<NoteEntry, 'kind' | 'from' | 'to'>): boolean {
  return e.kind === 'send' && !!e.from && !!e.to && lower(e.from) === lower(e.to);
}

/**
 * The account that caused the entry. For transfers the sender owns it regardless of
 * which ledger it was read from; for shield/unshield the ledger's owner does.
 */
function ownerOf(e: NoteEntry): string | null {
  return e.kind === 'send' ? lower(e.from) : lower(e.viewer);
}

const sum = (xs: NoteEntry[]) => xs.reduce((s, e) => s + e.amount, 0n);

export function foldNotes<T extends NoteEntry>(entries: T[]): FoldedOperation<T>[] {
  // Remember each group's first position to preserve the original newest-first order
  const groups = new Map<string, { owner: string; items: T[]; order: number }>();
  const loose: { row: T; order: number }[] = [];

  entries.forEach((e, order) => {
    const owner = ownerOf(e);
    // No owner, no grouping. Rows with one side blank (counterparty not resolvable in
    // the directory) land here — with no way to tell which event they belong to, they
    // stand on their own.
    if (!owner) return void loose.push({ row: e, order });
    const key = `${owner}@${e.at.getTime()}`;
    const g = groups.get(key) ?? groups.set(key, { owner, items: [], order }).get(key)!;
    g.items.push(e);
  });

  const folded: { op: FoldedOperation<T>; order: number }[] = [];
  for (const { owner, items, order } of groups.values()) {
    const op = resolve(owner, items);
    if (op) folded.push({ op, order });
    // A group that would not fold becomes individual rows
    else for (const e of items) loose.push({ row: e, order: entries.indexOf(e) });
  }

  return [...folded, ...loose.map(({ row, order }) => ({ op: { row, parts: [] as T[] }, order }))]
    .sort((a, b) => a.order - b.order)
    .map(({ op }) => op);
}

function resolve<T extends NoteEntry>(owner: string, items: T[]): FoldedOperation<T> | null {
  const change = items.filter(isChangeNote);
  const rest = items.filter((e) => !isChangeNote(e));
  const sends = rest.filter((e) => e.kind === 'send');
  const unshields = rest.filter((e) => e.kind === 'unshield');
  const shields = rest.filter((e) => e.kind === 'shield');

  // Two kinds at the same instant makes it impossible to tell whose change is whose
  if ([sends.length, unshields.length, shields.length].filter(Boolean).length > 1) return null;

  if (shields.length) {
    // Shield creates notes rather than splitting them — leave a single row alone
    return shields.length === 1 && !change.length ? { row: shields[0]!, parts: [] } : null;
  }

  if (unshields.length) {
    // Unshield goes to an EOA, so there is no receiver ledger: spent notes minus change.
    const amount = sum(unshields) - sum(change);
    if (amount <= 0n) return null;
    const at = unshields[0]!.at;
    if (unshields.length === 1 && !change.length) return { row: unshields[0]!, parts: [] };
    return {
      row: {
        ref: opRef('unshield', owner, at),
        kind: 'unshield',
        from: null,
        to: unshields[0]!.to,
        amount,
        at,
      },
      parts: [...unshields, ...change],
    };
  }

  if (!sends.length) return change.length === 1 ? { row: change[0]!, parts: [] } : null;

  // Transfer — the receiver's ledger line carries the amount that actually moved; the
  // sender's lines are spent notes and drop into parts.
  const spent = sends.filter((e) => lower(e.viewer) === owner);
  const received = sends.filter((e) => lower(e.viewer) !== owner);
  if (received.length > 1) return null; // one sender, two recipients at once — cannot disambiguate
  if (received.length === 1) {
    return { row: received[0]!, parts: [...spent, ...change] };
  }

  // Receiver not in our directory, so its ledger is unreadable: spent notes minus change.
  if (spent.length === 1 && !change.length) return { row: spent[0]!, parts: [] };
  const amount = sum(spent) - sum(change);
  if (amount <= 0n) return null;
  const head = spent[0]!;
  return {
    row: {
      ref: opRef('send', owner, head.at),
      kind: 'send',
      from: head.from,
      to: head.to,
      amount,
      at: head.at,
    },
    parts: [...spent, ...change],
  };
}

/** Ref for a merged row. Must be visibly ours, not a PB reference. */
function opRef(kind: string, owner: string, at: Date): string {
  return `chak:op:${kind}:${owner}:${Math.floor(at.getTime() / 1_000)}`;
}
