import { pool, q } from '../db/index.ts';
import { config } from '../config.ts';
import { PbPrivacyPort } from '../privacy/pb.ts';
import type { Address } from '@chak/shared';

/**
 * Does PB still know the transaction hash of a long-finished request?
 *
 * The audit log recovers a pool transfer's hash from pb_operations, but send()
 * returns at preconfirmed and PB only reports the hash with the completed status.
 * Flows that stop at preconfirmed — a cancel's reverse leg (환불) and a redemption's
 * payout transfer (출금) — therefore never went back for it, so their rows hold a
 * request id and no trace.
 *
 * A backfill would replay `get*Status(request_id)` for those rows. That only works
 * if PB's queue-status endpoint retains finished requests. It is a *queue*, and
 * queues get pruned, so this measures the answer before anything is built on it.
 *
 * Reads only. It deliberately does not call refreshOperation, so no pb_operations
 * row is written. Opening a PB session does refresh that account's pb_accounts row
 * with its own already-stored values — unavoidable, and the same write any ordinary
 * request touching the account performs.
 *
 *   DATABASE_URL="$(node scripts/deploy-aws.mjs --profile sandbox \
 *     --region ap-northeast-1 --print-db-url)" \
 *     ENV_FILE=.env.devnet-pb pnpm --filter @chak/api probe-tx-hash
 */

interface Row {
  operation_key: string;
  kind: 'shield' | 'send' | 'unshield';
  from_addr: string | null;
  to_addr: string | null;
  request_id: string;
  status: string;
  tx_hash: string | null;
  age_hours: string;
}

/** Enough rows to see whether age is what decides it, few enough to stay cheap. */
const SAMPLE = 8;

const short = (v: string | null) => (v ? `${v.slice(0, 10)}…${v.slice(-6)}` : '—');

async function main() {
  if (config.app.privacyAdapter !== 'pb') {
    console.error(`privacy adapter is '${config.app.privacyAdapter}', not 'pb' — nothing to probe`);
    console.error('point ENV_FILE at the PB profile (ENV_FILE=.env.devnet-pb)');
    process.exitCode = 1;
    return;
  }

  // Rows the backfill would target: a request id to ask about, no usable hash yet.
  // Oldest and newest both, because retention is the thing in question.
  const rows = await q<Row>(
    `(SELECT operation_key, kind, from_addr, to_addr, request_id, status, tx_hash,
             round(extract(epoch FROM now() - created_at) / 3600)::text AS age_hours
        FROM pb_operations
       WHERE request_id IS NOT NULL AND status <> 'failed'
         AND (tx_hash IS NULL OR tx_hash LIKE '0x' || repeat('0', 38) || '%')
       ORDER BY created_at ASC LIMIT $1)
     UNION
     (SELECT operation_key, kind, from_addr, to_addr, request_id, status, tx_hash,
             round(extract(epoch FROM now() - created_at) / 3600)::text AS age_hours
        FROM pb_operations
       WHERE request_id IS NOT NULL AND status <> 'failed'
         AND (tx_hash IS NULL OR tx_hash LIKE '0x' || repeat('0', 38) || '%')
       ORDER BY created_at DESC LIMIT $1)`,
    [Math.ceil(SAMPLE / 2)],
  );

  const total = await q<{ kind: string; n: string; recoverable: string }>(
    `SELECT kind, count(*)::text AS n,
            count(*) FILTER (WHERE request_id IS NOT NULL)::text AS recoverable
       FROM pb_operations
      WHERE status <> 'failed'
        AND (tx_hash IS NULL OR tx_hash LIKE '0x' || repeat('0', 38) || '%')
      GROUP BY kind ORDER BY kind`,
  );

  console.log('\nrows with no usable transaction hash:');
  if (!total.length) console.log('  (none — nothing to back-fill)');
  for (const t of total) {
    console.log(
      `  ${t.kind.padEnd(9)} ${t.n.padStart(4)} rows, ${t.recoverable} with a request id`,
    );
  }

  if (!rows.length) {
    console.log('\nnothing to probe.');
    return;
  }

  // Instantiated directly rather than through the exported singleton, which wraps
  // the adapter in the policy port and hides the session handle.
  const port = new PbPrivacyPort();
  const openSession = (port as unknown as { session(owner: Address): Promise<any> }).session.bind(
    port,
  );

  console.log(`\nasking PB about ${rows.length} of them:\n`);
  let answered = 0;

  for (const row of rows) {
    const owner = (row.from_addr ?? row.to_addr) as Address;
    const label = `${row.operation_key}  (${row.age_hours}h old, ${row.status})`;
    try {
      const sdk = await openSession(owner);
      const remote =
        row.kind === 'shield'
          ? await sdk.transactions.getShieldStatus(row.request_id)
          : row.kind === 'send'
            ? await sdk.transactions.getTransferStatus(row.request_id)
            : await sdk.transactions.getUnshieldStatus(row.request_id);
      const hash = remote?.txHash ?? null;
      if (hash) answered += 1;
      console.log(`  ${label}`);
      console.log(`      stored   ${short(row.tx_hash)}`);
      console.log(`      PB says  status=${remote?.status ?? '—'}  txHash=${hash ?? 'MISSING'}`);
    } catch (error) {
      console.log(`  ${label}`);
      console.log(`      PB error ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(
    `\nverdict: ${answered}/${rows.length} returned a real transaction hash.` +
      (answered === rows.length
        ? '\n  → status endpoint retains finished requests; the backfill will work as designed.'
        : answered === 0
          ? '\n  → PB has pruned these requests. The backfill needs the wallet-transactions\n' +
            '    history (nullifier join) instead of the queue-status endpoint.'
          : '\n  → partial retention. Check whether the misses correlate with age above;\n' +
            '    the older rows likely need the history path as a fallback.'),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
