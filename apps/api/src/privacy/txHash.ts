import { isPendingTxHash } from '@sunnyside-io/privacy-boost';

/**
 * Telling a pool transaction's hash from PB's stand-in for one.
 *
 * PB's SDK answers a submit call the moment the request is queued — before the pool
 * transaction exists — so the hash it returns is one it invents client-side:
 * `0x`, 38 zeros, a type code, then a timestamp (its generatePendingTxHash). The
 * real hash arrives later, with the completed status.
 *
 * Nothing in the shape of that string says it is not a hash — it is 32 bytes of hex
 * like any other — so stored in pb_operations.tx_hash it read as a trace, and the
 * admin console drew it in the transaction column and linked it to an explorer page
 * that resolves to nothing. It showed on 환불 and 출금 rows in particular: those two
 * flows stop at preconfirmed, so unlike a payment they never went back for the real
 * hash and the placeholder was all the row ever held.
 *
 * One rule for the column, then: a hash in tx_hash reached the chain, and an
 * operation still waiting for one holds null.
 */

/** The prefix PB gives every placeholder — 19 zero bytes, which no real hash has. */
const PENDING_PREFIX = `0x${'0'.repeat(38)}`;

/** A hash to store, or null while PB has only given us a placeholder. */
export function onChainHash(hash: string | null | undefined): string | null {
  return hash && !isPendingTxHash(hash as `0x${string}`) ? hash : null;
}

/**
 * The same test as SQL, for queries that read the journal back.
 *
 * Rows written before onChainHash existed still carry a placeholder, and a reader
 * cannot ask the SDK about a column, so the prefix is spelled out here. The unit
 * test pins the two to each other.
 */
export function realTxHashSql(col = 'tx_hash'): string {
  return `${col} IS NOT NULL AND ${col} NOT LIKE '${PENDING_PREFIX}%'`;
}

/** Exported for the test that keeps the SQL and the SDK's predicate in agreement. */
export const PENDING_TX_PREFIX = PENDING_PREFIX;
