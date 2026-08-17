import { AsyncLocalStorage } from 'node:async_hooks';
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

/**
 * 이 범위 안의 RPC 실패는 '예상된 실패'다.
 *
 * 정책 차단 시연(domain/admin.ts policyDemo)은 금지된 전송을 일부러 시뮬레이션해
 * revert되는 것을 확인한다 — 거기서는 revert가 곧 합격이다. 그것까지 경고로
 * 남기면 아무 문제 없이 돌아가는데 실시간 로그에 빨간 줄이 네 개 뜬다.
 *
 * 플래그를 모듈 전역에 두면 그 사이 들어온 다른 요청의 진짜 실패까지 함께
 * 묻히므로, 비동기 문맥별로 범위를 잡는다.
 */
const expectedRevert = new AsyncLocalStorage<true>();

export const withExpectedRevert = <T>(fn: () => Promise<T>): Promise<T> =>
  expectedRevert.run(true, fn);

/** 정상 왕복은 200ms 안팎, 가스 추정이 1초 남짓이다. 그보다 한참 느리면 기록한다 */
const SLOW_RPC_MS = 3_000;

/**
 * "그런 메서드 없다"는 응답인가 (JSON-RPC -32601).
 *
 * viem이 확장 메서드를 찔러 보고 지원 여부를 학습하는 경로라, 이 실패는 고장이
 * 아니다. 코드가 래핑된 원인 쪽에 붙어 오는 경우가 있어 양쪽을 다 본다.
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
          // 성공한 RPC를 한 건씩 남기지 않는다. 충전 한 번에 55줄이 쌓여 정작
          // 보여 줘야 할 상태 전이·컨트랙트 기록을 링 버퍼 밖으로 밀어냈고,
          // 상세 보기를 켜면 맥락 없는 eth_call만 줄줄이 흘렀다. 같은 내용은
          // '트랜잭션 브로드캐스트/확정' 줄이 해시·가스·블록까지 담아 말해 준다.
          //
          // 다만 유난히 느린 호출은 그 자체가 신호이므로 남긴다.
          const durationMs = Date.now() - started;
          if (durationMs > SLOW_RPC_MS) {
            recordActivity('contract', `RPC ${args.method} 응답 지연`, {
              chainId: config.chain.chainId,
              durationMs,
            }, 'warn');
          }
          return result;
        } catch (error) {
          // 노드가 지원하지 않는 선택적 메서드는 경고가 아니다. viem은
          // eth_fillTransaction 같은 확장을 클라이언트마다 한 번 찔러 보고 지원
          // 여부를 기억하므로, 실패가 곧 정상적인 협상 과정이다. 이것을 경고로
          // 남기면 시연 로그에 매 부팅마다 빨간 줄이 릴레이어 수만큼 찍힌다.
          recordActivity('contract', `RPC ${args.method} 호출 실패`, {
            chainId: config.chain.chainId,
            durationMs: Date.now() - started,
            error,
          }, isUnsupportedMethod(error) || expectedRevert.getStore() ? 'debug' : 'warn');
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
