/** External-effect/DB-commit windows exercised by the recovery drill. */
export const CHAOS_POINTS = [
  'charge.after_issue',
  'charge.after_shield',
  'payment.after_send',
  'redemption.after_send',
  'redemption.after_unshield',
  'redemption.after_redeem',
  'withdrawal.after_transfer',
  'cancel.after_branch',
  'cancel.after_shield',
] as const;

export type ChaosPoint = (typeof CHAOS_POINTS)[number];

const hardKill = () => process.kill(process.pid, 'SIGKILL');

/**
 * Explicit SIGKILL failpoint for local/CI recovery drills. It is inert unless
 * CHAOS_FAILPOINT exactly matches, so production cannot trigger it accidentally
 * through request data.
 */
export function crashPoint(
  point: ChaosPoint,
  selected = process.env.CHAOS_FAILPOINT,
  terminate: () => void = hardKill,
): void {
  if (selected !== point) return;
  if (terminate === hardKill) process.stderr.write(`[chaos] killing process at ${point}\n`);
  terminate();
}
