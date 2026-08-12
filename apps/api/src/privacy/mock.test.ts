import { describe, expect, it } from 'vitest';
import { MockPrivacyPort, type MockStore, type PbEntry } from '@chak/privacy';
import type { Address } from '@chak/shared';

const alice = '0x0000000000000000000000000000000000000001' as Address;
const bob = '0x0000000000000000000000000000000000000002' as Address;
const pool = '0x0000000000000000000000000000000000000003' as Address;

function fixture() {
  const balances = new Map<string, bigint>();
  const entries = new Map<string, PbEntry>();
  const chainEffects = new Map<string, string>();
  let effectCalls = 0;

  const put = (entry: Omit<PbEntry, 'at'>) => {
    if (entries.has(entry.ref)) return false;
    entries.set(entry.ref, { ...entry, at: new Date() });
    return true;
  };
  const store: MockStore = {
    async getBalance(owner) {
      return balances.get(owner) ?? 0n;
    },
    async creditAndRecord(entry) {
      if (!put(entry)) return;
      balances.set(entry.from!, (balances.get(entry.from!) ?? 0n) + entry.amount);
    },
    async transferAndRecord(entry) {
      if (!put(entry)) return;
      const available = balances.get(entry.from!) ?? 0n;
      if (available < entry.amount) {
        entries.delete(entry.ref);
        throw new Error('insufficient shielded balance');
      }
      balances.set(entry.from!, available - entry.amount);
      balances.set(entry.to!, (balances.get(entry.to!) ?? 0n) + entry.amount);
    },
    async unshieldAndRecord(entry, effect) {
      if (entries.has(entry.ref)) return;
      const available = balances.get(entry.to!) ?? 0n;
      if (available < entry.amount) throw new Error('insufficient shielded balance');
      await effect();
      balances.set(entry.to!, available - entry.amount);
      put(entry);
    },
    async history(owner, limit) {
      return [...entries.values()]
        .filter((entry) => entry.from === owner || entry.to === owner)
        .slice(0, limit);
    },
    async all(_range, target) {
      return [...entries.values()].filter(
        (entry) => !target || entry.from === target || entry.to === target,
      );
    },
    async totalShielded() {
      return [...balances.values()].reduce((sum, value) => sum + value, 0n);
    },
  };

  const privacy = new MockPrivacyPort({
    poolAddress: pool,
    store,
    async pullIntoPool(_owner, _amount, operationId) {
      effectCalls += chainEffects.has(operationId) ? 0 : 1;
      chainEffects.set(operationId, `0x${operationId}`);
      return chainEffects.get(operationId)!;
    },
    async pushOutOfPool(_owner, _amount, operationId) {
      effectCalls += chainEffects.has(operationId) ? 0 : 1;
      chainEffects.set(operationId, `0x${operationId}`);
      return chainEffects.get(operationId)!;
    },
    async poolLctBalance() {
      return [...balances.values()].reduce((sum, value) => sum + value, 0n);
    },
  });

  return { privacy, balances, entries, effectCalls: () => effectCalls };
}

describe('MockPrivacyPort durability', () => {
  it('deduplicates a retried shield and private send by operation id', async () => {
    const f = fixture();
    await f.privacy.shield(alice, 100n, 'charge-1');
    await f.privacy.shield(alice, 100n, 'charge-1');

    await f.privacy.send(alice, bob, 35n, undefined, 'payment-1');
    await f.privacy.send(alice, bob, 35n, undefined, 'payment-1');

    expect(await f.privacy.balanceOf(alice)).toBe(65n);
    expect(await f.privacy.balanceOf(bob)).toBe(35n);
    expect(f.entries.size).toBe(2);
    expect(f.effectCalls()).toBe(1);
  });

  it('deduplicates a retried unshield including its durable chain effect', async () => {
    const f = fixture();
    await f.privacy.shield(alice, 100n, 'charge-1');
    await f.privacy.unshield(alice, 40n, 'redemption-1');
    await f.privacy.unshield(alice, 40n, 'redemption-1');

    expect(await f.privacy.balanceOf(alice)).toBe(60n);
    expect(f.entries.size).toBe(2);
    expect(f.effectCalls()).toBe(2);
  });

  it('rejects operation-id reuse with insufficient funds without changing balances', async () => {
    const f = fixture();
    await f.privacy.shield(alice, 10n, 'charge-1');
    await expect(f.privacy.send(alice, bob, 11n, undefined, 'payment-1')).rejects.toThrow(
      'insufficient shielded balance',
    );
    expect(await f.privacy.balanceOf(alice)).toBe(10n);
    expect(await f.privacy.balanceOf(bob)).toBe(0n);
  });
});
