import { describe, expect, it } from 'vitest';
import { isUnsupportedMethod } from './client.ts';

/**
 * viem probes extension methods like eth_fillTransaction once per client and
 * remembers the answer. Warning on those failures paints one red line per relayer
 * into the demo log on every boot — that is negotiation, not a fault.
 *
 * Real failures (revert, timeout) must stay warnings, so pin the boundary.
 */
describe('detecting unsupported RPC methods', () => {
  it('recognises JSON-RPC -32601', () => {
    expect(
      isUnsupportedMethod({
        code: -32601,
        message: 'the method eth_fillTransaction does not exist',
      }),
    ).toBe(true);
  });

  it('finds a code nested inside the cause chain', () => {
    const wrapped = Object.assign(new Error('RPC Request failed.'), {
      cause: Object.assign(new Error('inner'), { code: -32601 }),
    });
    expect(isUnsupportedMethod(wrapped)).toBe(true);
  });

  it('recognises it from the viem error name too', () => {
    expect(
      isUnsupportedMethod(Object.assign(new Error('x'), { name: 'MethodNotSupportedRpcError' })),
    ).toBe(true);
  });

  it('treats a revert as a warning, not an unsupported method', () => {
    expect(isUnsupportedMethod(Object.assign(new Error('execution reverted'), { code: 3 }))).toBe(
      false,
    );
  });

  it('leaves a timeout as a warning', () => {
    expect(isUnsupportedMethod(new Error('The request took too long to respond.'))).toBe(false);
  });

  it('terminates on a cyclic cause chain', () => {
    const a: any = new Error('a');
    a.cause = a;
    expect(isUnsupportedMethod(a)).toBe(false);
  });
});
