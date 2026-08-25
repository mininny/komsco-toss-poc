/**
 * Chain view watermark (read-your-writes).
 *
 * A receipt means the block exists, but an eth_call issued right after against
 * 'latest' can still land on a view that has not caught up to it — and answers
 * "revert" because it cannot see the state just written.
 *
 * PB deposits failed on this path every time. transferFrom confirmed in block
 * 1835688, the deposit was simulated 347ms later, and replaying the same calldata
 * per block showed revert at 1835687 and success from 1835688: the simulation ran
 * one block in the past. Each failure dropped the charge into the recovery sweep,
 * costing 10+ extra seconds.
 *
 * So remember the highest block confirmed here and briefly wait for the node's
 * view to reach it before the next read.
 */

let watermark = 0n;
let watermarkAt = 0;

/** Highest block confirmed by a receipt */
export const confirmedHead = (): bigint => watermark;

export function noteConfirmedBlock(blockNumber: bigint, now = Date.now()): void {
  if (blockNumber > watermark) {
    watermark = blockNumber;
    watermarkAt = now;
  }
}

/**
 * Was something confirmed just now?
 *
 * Only a read immediately after a preceding transaction confirms can outrun the
 * node's view. A watermark from minutes ago is long past, so there is nothing to
 * check. Without this distinction every transaction pays an extra round trip.
 */
export const confirmedHeadIsFresh = (withinMs = 3_000, now = Date.now()): boolean =>
  watermark > 0n && now - watermarkAt < withinMs;

/** Test only — resets module-global state */
export function resetHeadWatermark(): void {
  watermark = 0n;
  watermarkAt = 0;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface AwaitHeadOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** Injectable so tests do not actually wait */
  sleep?: (ms: number) => Promise<void>;
}

export interface AwaitHeadResult {
  /** Did the node's view reach target? Callers proceed even on false; this never blocks. */
  reached: boolean;
  head: bigint;
  reads: number;
}

/**
 * Waits until the node's reported head reaches target.
 *
 * The bound is a read count rather than elapsed time so termination holds in
 * tests where the injected sleep returns immediately. Never throws if the node
 * does not catch up — waiting is only an optimization; the caller decides.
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
