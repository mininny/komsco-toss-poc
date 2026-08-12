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
          recordActivity('contract', `RPC ${args.method}`, {
            chainId: config.chain.chainId,
            durationMs: Date.now() - started,
          }, 'debug');
          return result;
        } catch (error) {
          recordActivity('contract', `RPC ${args.method} 호출 실패`, {
            chainId: config.chain.chainId,
            durationMs: Date.now() - started,
            error,
          }, 'warn');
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

// 블록 타임이 1초이므로 기본 4초 폴링은 과하다. 500ms로 낮춰 체감 지연을 줄인다.
export const publicClient = createPublicClient({
  chain: devnet,
  transport: rpcTransport(),
  pollingInterval: 500,
});

/**
 * 트랜잭션을 제출할 수 있는 것은 허용 목록 10개 주소뿐이다 (spec §2.2/§2.3).
 * 사용자·가맹점 지갑은 토큰 보유 전용이며 절대 여기 오지 않는다.
 */
export const RELAYERS = {
  operator: privateKeyToAccount(config.keys.operator),
  relayerA: privateKeyToAccount(config.keys.relayerA), // 충전·정산·출금
  relayerB: privateKeyToAccount(config.keys.relayerB), // 취소
  pbRelayer: privateKeyToAccount(config.keys.pbRelayer), // 프라이버시 풀
  auditor: privateKeyToAccount(config.keys.auditor), // 감사 열람 증적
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

// ─── 컨트랙트 (읽기 전용 인스턴스) ──────────────────────────────────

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

/** revert 디코딩을 위해 전 컨트랙트 ABI를 합쳐 둔다 */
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
