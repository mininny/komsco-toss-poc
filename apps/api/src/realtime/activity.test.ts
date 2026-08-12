import { describe, expect, it } from 'vitest';
import { recentActivity, recordActivity } from './activity.ts';

describe('admin activity feed', () => {
  it('redacts credential-bearing keys and strings before buffering', () => {
    const marker = `redaction-${crypto.randomUUID()}`;
    recordActivity('backend', marker, {
      privateKey: '0xdo-not-leak',
      nested: { PB_ADMIN_KEY: 'admin-do-not-leak' },
      authorization: 'Bearer do-not-leak',
      message: 'Bearer header-do-not-leak',
      databaseUrl: 'postgres://chak:database-do-not-leak@127.0.0.1/chak',
      rpcError: `payload 0x${'ab'.repeat(100)}`,
      amount: 123n,
    });

    const entry = recentActivity().find((candidate) => candidate.message === marker);
    expect(entry).toBeDefined();
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('0xdo-not-leak');
    expect(serialized).not.toContain('admin-do-not-leak');
    expect(serialized).not.toContain('header-do-not-leak');
    expect(serialized).not.toContain('database-do-not-leak');
    expect(serialized).not.toContain('abababababababab');
    expect(serialized).toContain('[REDACTED]');
    expect(entry?.details.amount).toBe('123');
  });
});
