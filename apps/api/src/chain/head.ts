/**
 * 체인 시야 워터마크 (read-your-writes).
 *
 * receipt를 받았다는 것은 그 블록이 체인에 존재한다는 뜻이지만, 바로 이어지는
 * eth_call이 'latest'로 나가면 아직 그 블록을 반영하지 않은 뷰에 닿을 수 있다.
 * 그러면 방금 만들어 놓은 상태를 못 본 채 "revert"라는 답이 돌아온다.
 *
 * 실제로 PB 예치가 매번 이 경로에서 헛되이 실패했다. 자금 인수(transferFrom)가
 * 블록 1835688에 확정된 뒤 347ms 만에 예치를 시뮬레이션했는데, 같은 calldata를
 * 블록별로 되돌려 보면 1835687에서는 revert, 1835688부터는 성공이었다. 즉
 * 시뮬레이션이 '한 블록 이전 세계'에서 돌았다. 그 실패가 충전을 복구 스윕으로
 * 떨어뜨려 매번 10초 이상을 더 썼다.
 *
 * 그래서 우리가 확정을 목격한 가장 높은 블록을 기억해 두고, 다음 조회 전에
 * 노드의 시야가 거기까지 따라오기를 잠깐 기다린다.
 */

let watermark = 0n;
let watermarkAt = 0;

/** 우리가 receipt로 확인한 가장 높은 블록 */
export const confirmedHead = (): bigint => watermark;

export function noteConfirmedBlock(blockNumber: bigint, now = Date.now()): void {
  if (blockNumber > watermark) {
    watermark = blockNumber;
    watermarkAt = now;
  }
}

/**
 * 방금 무언가를 확정시켰는가.
 *
 * 앞 단계 트랜잭션이 막 확정된 직후의 조회만 노드 시야를 앞지를 수 있다. 몇 분
 * 전에 갱신된 워터마크라면 노드는 이미 한참 지나쳤으므로 확인할 이유가 없다.
 * 이 구분이 없으면 모든 트랜잭션이 불필요한 왕복을 한 번씩 더 낸다.
 */
export const confirmedHeadIsFresh = (withinMs = 3_000, now = Date.now()): boolean =>
  watermark > 0n && now - watermarkAt < withinMs;

/** 테스트 전용 — 모듈 전역 상태를 초기화한다 */
export function resetHeadWatermark(): void {
  watermark = 0n;
  watermarkAt = 0;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface AwaitHeadOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** 주입 가능 — 테스트에서 실제로 기다리지 않기 위해 */
  sleep?: (ms: number) => Promise<void>;
}

export interface AwaitHeadResult {
  /** 노드 시야가 target에 도달했는가. false여도 호출부는 진행한다(막지 않는다). */
  reached: boolean;
  head: bigint;
  reads: number;
}

/**
 * 노드가 보고하는 head가 target 이상이 될 때까지 기다린다.
 *
 * 시간이 아니라 조회 횟수로 상한을 두는 이유는, 주입된 sleep이 즉시 반환하는
 * 테스트에서도 종료가 보장되어야 하기 때문이다. 끝내 따라오지 못해도 예외를
 * 던지지 않는다 — 기다림은 최적화일 뿐이고, 판단은 호출부가 한다.
 */
export async function awaitHead(
  readHead: () => Promise<bigint>,
  target: bigint,
  { timeoutMs = 3_000, intervalMs = 100, sleep = defaultSleep }: AwaitHeadOptions = {},
): Promise<AwaitHeadResult> {
  if (target <= 0n) return { reached: true, head: 0n, reads: 0 };

  const maxReads = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  let head = await readHead();
  let reads = 1;

  while (head < target && reads < maxReads) {
    await sleep(intervalMs);
    head = await readHead();
    reads += 1;
  }

  return { reached: head >= target, head, reads };
}
