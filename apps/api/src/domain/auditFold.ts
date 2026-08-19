/**
 * PB 감사 응답을 '사건 한 줄'로 접는다 (spec §7.5).
 *
 * PB의 감사 응답은 거래 단위가 아니라 **노트 단위**다. 풀은 노트를 통째로 쓰고
 * 남는 몫을 자기에게 돌려보내는 식으로 움직이므로, 한 번의 은닉 전송이 보낸 쪽
 * 장부에는 이렇게 적힌다.
 *
 *   김민수 → 동네슈퍼  10,000   (쓴 노트)
 *   김민수 → 동네슈퍼   9,000   (쓴 노트)
 *   김민수 → 김민수     8,000   (거스름)
 *
 * 그리고 같은 사건이 받는 쪽 장부에는 한 줄, 실제로 오간 금액으로 적힌다.
 *
 *   김민수 → 동네슈퍼  11,000   (= 19,000 − 8,000)
 *
 * 그대로 세우면 한 번의 11,000원 결제가 네 줄이 되고 건수도 금액도 부풀었다.
 * 인출도 같다 — 40,000원 인출이 5,000·10,000·20,000… 노트로 흩어져 적힌다.
 *
 * 그래서 (사건을 낸 계정, 시각)으로 묶어 한 줄로 세우고, 쓴 노트와 거스름은
 * 그 줄의 낱낱(parts)으로 접는다. 시각으로 묶는 이유는 PB 감사 응답이 두 기록이
 * 한 트랜잭션에서 나왔다는 것을 직접 말해 주지 않기 때문이다 — 대신 같은
 * `createdAt`(초)을 달고 온다.
 *
 * 두 가지를 특히 지킨다.
 *   1. 어떤 기록도 버리지 않는다. 줄이 되지 않은 것은 반드시 parts에 남는다.
 *   2. 모양이 애매하면 접지 않는다. 잘못 접혀 사라진 결제는 감사자가 의심할
 *      길조차 없으므로, 줄이 하나 더 서는 쪽이 언제나 낫다.
 *
 * DB도 체인도 타지 않는 순수 계산으로 떼어 둔 것은 이 짝짓기가 감사 뷰에서 가장
 * 틀리기 쉬운 곳이어서다.
 */

export interface NoteEntry {
  ref: string;
  kind: string;
  from: string | null;
  to: string | null;
  amount: bigint;
  at: Date;
  /** 이 기록을 어느 계정의 장부에서 읽었는지. 보낸 쪽 시야면 노트, 받는 쪽 시야면 거래다. */
  viewer?: string | null;
}

/** 접고 난 뒤 표에 서는 한 줄. 노트를 합쳐 세운 것이면 ref는 우리가 만든 것이다. */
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
 * 보낸 쪽과 받는 쪽이 같은 전송은 결제가 아니라 노트를 쪼갠 거스름이다.
 * 풀이 노트 단위로 움직여서 생기는 부산물이지, 감사자가 세어야 할 사건이 아니다.
 */
export function isChangeNote(e: Pick<NoteEntry, 'kind' | 'from' | 'to'>): boolean {
  return e.kind === 'send' && !!e.from && !!e.to && lower(e.from) === lower(e.to);
}

/**
 * 이 기록을 낸 계정. 전송은 어느 쪽 장부에서 읽었든 보낸 사람이 주인이고,
 * 예치·인출은 그 장부의 주인이 곧 주인이다.
 */
function ownerOf(e: NoteEntry): string | null {
  return e.kind === 'send' ? lower(e.from) : lower(e.viewer);
}

const sum = (xs: NoteEntry[]) => xs.reduce((s, e) => s + e.amount, 0n);

export function foldNotes<T extends NoteEntry>(entries: T[]): FoldedOperation<T>[] {
  // 원래 차례(최신순)를 지키려고 묶음마다 처음 나온 자리를 기억해 둔다
  const groups = new Map<string, { owner: string; items: T[]; order: number }>();
  const loose: { row: T; order: number }[] = [];

  entries.forEach((e, order) => {
    const owner = ownerOf(e);
    // 주인을 못 밝히면 묶지 않는다. 상대 계정을 명부로 풀지 못해 한쪽이 빈 줄이
    // 여기 온다 — 어느 사건의 노트인지 알 수 없으므로 그대로 세운다.
    if (!owner) return void loose.push({ row: e, order });
    const key = `${owner}@${e.at.getTime()}`;
    const g = groups.get(key) ?? groups.set(key, { owner, items: [], order }).get(key)!;
    g.items.push(e);
  });

  const folded: { op: FoldedOperation<T>; order: number }[] = [];
  for (const { owner, items, order } of groups.values()) {
    const op = resolve(owner, items);
    if (op) folded.push({ op, order });
    // 접히지 않은 묶음은 낱낱이 그대로 줄이 된다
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

  // 한 순간에 두 종류가 섞여 있으면 거스름이 어느 쪽 것인지 가릴 수 없다
  if ([sends.length, unshields.length, shields.length].filter(Boolean).length > 1) return null;

  if (shields.length) {
    // 예치는 노트를 새로 만드는 일이라 쪼개지지 않는다 — 한 줄이면 그대로 둔다
    return shields.length === 1 && !change.length ? { row: shields[0]!, parts: [] } : null;
  }

  if (unshields.length) {
    // 인출은 받는 쪽이 EOA라 '받는 쪽 장부'가 없다. 쓴 노트에서 거스름을 빼서 센다.
    const amount = sum(unshields) - sum(change);
    if (amount <= 0n) return null;
    const at = unshields[0]!.at;
    if (unshields.length === 1 && !change.length) return { row: unshields[0]!, parts: [] };
    return {
      row: { ref: opRef('unshield', owner, at), kind: 'unshield', from: null, to: unshields[0]!.to, amount, at },
      parts: [...unshields, ...change],
    };
  }

  if (!sends.length) return change.length === 1 ? { row: change[0]!, parts: [] } : null;

  // 전송 — 받는 쪽 장부에서 읽은 줄이 실제로 오간 금액이다. 보낸 쪽 장부에서 읽은
  // 것은 쓴 노트이므로 낱낱으로 내린다.
  const spent = sends.filter((e) => lower(e.viewer) === owner);
  const received = sends.filter((e) => lower(e.viewer) !== owner);
  if (received.length > 1) return null;      // 같은 순간 같은 사람이 둘에게 보낸 셈 — 가릴 수 없다
  if (received.length === 1) {
    return { row: received[0]!, parts: [...spent, ...change] };
  }

  // 받는 쪽이 우리 명부에 없어 그 장부를 읽지 못한 경우. 쓴 노트에서 거스름을 뺀다.
  if (spent.length === 1 && !change.length) return { row: spent[0]!, parts: [] };
  const amount = sum(spent) - sum(change);
  if (amount <= 0n) return null;
  const head = spent[0]!;
  return {
    row: { ref: opRef('send', owner, head.at), kind: 'send', from: head.from, to: head.to, amount, at: head.at },
    parts: [...spent, ...change],
  };
}

/** 노트를 합쳐 세운 줄의 이름. PB 참조가 아니라 우리가 만든 것임이 드러나야 한다. */
function opRef(kind: string, owner: string, at: Date): string {
  return `chak:op:${kind}:${owner}:${Math.floor(at.getTime() / 1_000)}`;
}
