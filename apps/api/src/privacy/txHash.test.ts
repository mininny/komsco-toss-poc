import { describe, expect, it } from 'vitest';
import { isPendingTxHash } from '@sunnyside-io/privacy-boost';
import { onChainHash, realTxHashSql, PENDING_TX_PREFIX } from './txHash.ts';

/**
 * The bug this guards: PB's placeholder hash reached pb_operations.tx_hash and the
 * audit log rendered it as a trace — a link to an explorer page that does not exist.
 * 환불 and 출금 rows showed it because their flows stop at preconfirmed, so the
 * placeholder was never replaced by the hash that arrives with completed.
 */

/** What the SDK's generatePendingTxHash builds: prefix, type code, timestamp, random. */
const placeholder = (typeCode: '01' | '02' | '03') =>
  `${PENDING_TX_PREFIX}${typeCode}${Date.now().toString(16).padStart(12, '0')}abcdef012345`;

const TYPE_CODES = ['01', '02', '03'] as const; // shield, unshield, transfer
const REAL = '0x9f2c1a4b3d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8';

describe('onChainHash', () => {
  it('drops the placeholder PB returns from every submit call', () => {
    for (const code of TYPE_CODES) {
      expect(onChainHash(placeholder(code))).toBeNull();
    }
  });

  it('keeps a real hash', () => {
    expect(onChainHash(REAL)).toBe(REAL);
  });

  it('treats a missing hash as nothing to store', () => {
    expect(onChainHash(null)).toBeNull();
    expect(onChainHash(undefined)).toBeNull();
    expect(onChainHash('')).toBeNull();
  });
});

describe('realTxHashSql', () => {
  // The SQL cannot ask the SDK, so it spells the prefix out. Pin the two to each
  // other: if PB ever changes the placeholder format, this fails rather than letting
  // stored placeholders leak back into the console.
  it('uses the prefix the SDK itself calls pending', () => {
    for (const code of TYPE_CODES) {
      expect(isPendingTxHash(placeholder(code) as `0x${string}`)).toBe(true);
    }
    expect(placeholder('03').length).toBe(REAL.length);
    expect(isPendingTxHash(REAL)).toBe(false);
  });

  it('qualifies the column it is given', () => {
    expect(realTxHashSql()).toContain('tx_hash IS NOT NULL');
    expect(realTxHashSql('o.tx_hash')).toContain('o.tx_hash IS NOT NULL');
    expect(realTxHashSql('o.tx_hash')).toContain(`o.tx_hash NOT LIKE '${PENDING_TX_PREFIX}%'`);
  });
});
