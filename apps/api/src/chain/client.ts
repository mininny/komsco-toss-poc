import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getContract,
  http,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  ChakExchangeAbi,
  KRWMockAbi,
  KYCRegistryAbi,
  LocalCurrencyTokenAbi,
  MerchantRegistryAbi,
  SubsidyTreasuryAbi,
} from '@chak/shared';
import { config } from '../config.ts';
import { recordActivity } from '../realtime/activity.ts';

/** A normal round trip is ~200ms, gas estimation about a second. Log anything far slower. */
const SLOW_RPC_MS = 3_000;

/**
 * Is this a "no such method" response (JSON-RPC -32601)?
 *
 * viem probes extension methods to learn whether a node supports them, so this
 * failure is not a fault. The code sometimes rides on the wrapped cause, so check both.
 */
export function isUnsupportedMethod(error: unknown): boolean {
  const codes: unknown[] = [];
  for (let e: any = error, depth = 0; e && depth < 4; e = e.cause, depth++) {
    codes.push(e.code);
    if (e.name === 'MethodNotSupportedRpcError' || e.name === 'MethodNotFoundRpcError') return true;
  }
  if (codes.includes(-32601)) return true;
  const message = String((error as any)?.message ?? '').toLowerCase();
  return message.includes('method not found') || message.includes('not supported');
}

const rpcTransport = () => {
  const base = http(config.chain.rpcUrl);
  return ((options: any) => {
    const transport = base(options);
    return {
      ...transport,
      async request(args: any, requestOptions: any) {
        const started = Date.now();
        try {
          const result = await transport.request(args, requestOptions);
          // Successful RPCs are not logged individually. One charge produced 55
          // lines, pushing the state transitions and contract records that matter
          // out of the ring buffer and filling detail view with contextless
          // eth_call. The broadcast/confirm lines already carry hash, gas and block.
          //
          // Unusually slow calls are a signal in themselves, so keep those.
          const durationMs = Date.now() - started;
          if (durationMs > SLOW_RPC_MS) {
            recordActivity(
              'contract',
              `RPC ${args.method} 응답 지연`,
              {
                chainId: config.chain.chainId,
                durationMs,
              },
              'warn',
            );
          }
          return result;
        } catch (error) {
          // An optional method the node lacks is not a warning. viem probes
          // extensions like eth_fillTransaction once per client and remembers the
          // answer, so the failure is normal negotiation. Logging it as a warning
          // paints one red line per relayer into the demo log on every boot.
          recordActivity(
            'contract',
            `RPC ${args.method} 호출 실패`,
            {
              chainId: config.chain.chainId,
              durationMs: Date.now() - started,
              error,
            },
            isUnsupportedMethod(error) ? 'debug' : 'warn',
          );
          throw error;
        }
      },
    };
  }) as ReturnType<typeof http>;
};

export const devnet = defineChain({
  id: config.chain.chainId,
  name: 'toss-0 devnet',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [config.chain.rpcUrl] } },
  blockExplorers: {
    default: { name: 'blockscout', url: config.chain.explorerUrl || 'about:blank' },
  },
});

// Block time is 1s, so the default 4s polling is excessive. 500ms cuts perceived latency.
export const publicClient = createPublicClient({
  chain: devnet,
  transport: rpcTransport(),
  pollingInterval: 500,
});

/**
 * Only the 10 allowlisted addresses may submit transactions (spec §2.2/§2.3).
 * User and merchant wallets hold tokens only and never appear here.
 */
export const RELAYERS = {
  operator: privateKeyToAccount(config.keys.operator),
  relayerA: privateKeyToAccount(config.keys.relayerA), // charge, settlement, withdrawal
  relayerB: privateKeyToAccount(config.keys.relayerB), // cancellation
  pbRelayer: privateKeyToAccount(config.keys.pbRelayer), // privacy pool
  auditor: privateKeyToAccount(config.keys.auditor), // audit access records
} as const;

export type RelayerName = keyof typeof RELAYERS;

function makeWallet(account: (typeof RELAYERS)[RelayerName]) {
  return createWalletClient({ account, chain: devnet, transport: rpcTransport() });
}

export const walletClients: Record<RelayerName, ReturnType<typeof makeWallet>> = {
  operator: makeWallet(RELAYERS.operator),
  relayerA: makeWallet(RELAYERS.relayerA),
  relayerB: makeWallet(RELAYERS.relayerB),
  pbRelayer: makeWallet(RELAYERS.pbRelayer),
  auditor: makeWallet(RELAYERS.auditor),
};

// ─── Contracts (read-only instances) ────────────────────────────────

export const krw = getContract({
  address: config.addr.krw,
  abi: KRWMockAbi,
  client: publicClient,
});
export const kycRegistry = getContract({
  address: config.addr.kyc,
  abi: KYCRegistryAbi,
  client: publicClient,
});
export const merchantRegistry = getContract({
  address: config.addr.merchant,
  abi: MerchantRegistryAbi,
  client: publicClient,
});
export const lct = getContract({
  address: config.addr.lct,
  abi: LocalCurrencyTokenAbi,
  client: publicClient,
});
export const subsidy = getContract({
  address: config.addr.subsidy,
  abi: SubsidyTreasuryAbi,
  client: publicClient,
});
export const exchange = getContract({
  address: config.addr.exchange,
  abi: ChakExchangeAbi,
  client: publicClient,
});

/** All contract ABIs merged, for decoding reverts */
export const ALL_ABIS = [
  ...ChakExchangeAbi,
  ...LocalCurrencyTokenAbi,
  ...SubsidyTreasuryAbi,
  ...KRWMockAbi,
  ...KYCRegistryAbi,
  ...MerchantRegistryAbi,
] as const;

export function explorerTx(hash: Hex | string | null | undefined): string | null {
  if (!hash || !config.chain.explorerUrl) return null;
  return `${config.chain.explorerUrl}/tx/${hash}`;
}

export function explorerAddress(addr: string | null | undefined): string | null {
  if (!addr || !config.chain.explorerUrl) return null;
  return `${config.chain.explorerUrl}/address/${addr}`;
}
