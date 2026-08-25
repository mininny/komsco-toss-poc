import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Address, Hex } from '@chak/shared';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

// ENV_FILE swaps the entire environment file.
// The local chain (anvil) demo has different contract addresses, RPC and DB, so it
// uses .env.local instead of touching .env and never clobbers the devnet config.
//   ENV_FILE=.env.local pnpm api
loadEnv({ path: join(root, process.env.ENV_FILE ?? '.env') });

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env: ${name}`);
  return v;
}
const num = (n: string, d?: number) => Number(process.env[n] ?? d ?? req(n));
const bool = (n: string, d = false) => (process.env[n] ?? String(d)) === 'true';
const opt = (n: string) => process.env[n]?.trim() || undefined;
const csv = (n: string) =>
  (opt(n) ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

const corsOrigins = csv('CORS_ORIGINS');
if (process.env.NODE_ENV === 'production' && corsOrigins.length === 0) {
  throw new Error('missing env: CORS_ORIGINS (comma-separated exact web origins)');
}

const privacyAdapter = (process.env.PRIVACY_ADAPTER ?? 'mock') as 'mock' | 'pb';
if (!['mock', 'pb'].includes(privacyAdapter)) {
  throw new Error('PRIVACY_ADAPTER must be mock or pb');
}
if (privacyAdapter === 'pb') {
  for (const name of ['PB_SERVER_URL', 'PB_APP_ID', 'PB_ADMIN_KEY']) req(name);
  if (Boolean(opt('PB_CLIENT_ID')) !== Boolean(opt('PB_CLIENT_SECRET'))) {
    throw new Error('PB_CLIENT_ID and PB_CLIENT_SECRET must be configured together');
  }
}

export const config = {
  root,
  port: num('PORT', 3001),

  chain: {
    rpcUrl: req('RPC_URL'),
    chainId: num('CHAIN_ID'),
    explorerUrl: process.env.EXPLORER_URL ?? '',
  },

  keys: {
    deployer: req('DEPLOYER_PK') as Hex,
    operator: req('OPERATOR_PK') as Hex,
    relayerA: req('RELAYER_A_PK') as Hex,
    relayerB: req('RELAYER_B_PK') as Hex,
    pbRelayer: req('PB_RELAYER_PK') as Hex,
    auditor: req('AUDITOR_PK') as Hex,
  },

  addr: {
    krw: req('ADDR_KRW') as Address,
    kyc: req('ADDR_KYC') as Address,
    merchant: req('ADDR_MERCHANT') as Address,
    lct: req('ADDR_LCT') as Address,
    subsidy: req('ADDR_SUBSIDY') as Address,
    exchange: req('ADDR_EXCHANGE') as Address,
    privacyPool: req('PRIVACY_POOL_ADDR') as Address,
    auditor: req('AUDITOR_ADDR') as Address,
    operator: req('OPERATOR_ADDR') as Address,
  },

  wallets: {
    mnemonic: req('WALLET_MNEMONIC'),
    userBase: num('WALLET_INDEX_USER_BASE', 10),
    merchantBase: num('WALLET_INDEX_MERCHANT_BASE', 20),
    masterKey: req('KEYSTORE_MASTER_KEY'),
  },

  demo: {
    userCount: num('DEMO_USER_COUNT', 5),
    merchantCount: num('DEMO_MERCHANT_COUNT', 4),
    initialMkrw: BigInt(process.env.DEMO_USER_INITIAL_MKRW ?? '1000000'),
    subsidyBudget: BigInt(process.env.DEMO_SUBSIDY_BUDGET ?? '10000000'),
    regionCode: num('DEMO_REGION_CODE', 11110),
    // Cap on total accounts, which "create new" on the login screen can grow
    maxActors: num('DEMO_MAX_ACTORS', 60),
  },

  app: {
    databaseUrl: req('DATABASE_URL'),
    jwtSecret: req('JWT_SECRET'),
    qrHmacSecret: req('QR_HMAC_SECRET'),
    corsOrigins,
    cancelTimeoutSec: num('CANCEL_APPROVAL_TIMEOUT_SEC', 300),
    cancelSoftHold: bool('CANCEL_SOFT_HOLD', true),
    privacyAdapter,
    discountRateBps: num('DISCOUNT_RATE_BPS', 1000),
    /** Longest a single HTTP request may be held (see server.ts) */
    requestTimeoutMs: num('REQUEST_TIMEOUT_MS', 45_000),
  },

  privacyBoost: {
    serverUrl: opt('PB_SERVER_URL'),
    appId: opt('PB_APP_ID'),
    adminKey: opt('PB_ADMIN_KEY'),
    auditGateway: opt('PB_AUDIT_GATEWAY') as Address | undefined,
    clientId: opt('PB_CLIENT_ID'),
    clientSecret: opt('PB_CLIENT_SECRET'),
    allowPlaintext: bool('PB_ALLOW_PLAINTEXT', false),
    /** Ceiling the PB SDK applies to one HTTP call. Not a wait budget. */
    timeoutMs: num('PB_TIMEOUT_MS', 180_000),
    /**
     * Longest a request-path call waits for a PB operation to reach its target
     * state (payment preconfirm, redemption unshield).
     *
     * This must stay below REQUEST_TIMEOUT_MS. It used to borrow PB_TIMEOUT_MS,
     * which meant the wait could run to 180s inside a request the server now
     * closes at 45s — the wait could never finish, and the client saw a dropped
     * connection instead of an answer. The check below enforces the ordering.
     *
     * Exceeding it means "not yet", not failure: the operation is persisted and
     * converges under the same key, so the caller returns PROCESSING.
     */
    settleWaitMs: num('PB_SETTLE_WAIT_MS', 25_000),
    /**
     * Longest a status watch waits on one operation.
     *
     * A PB operation stuck in pending never fires the watch callback again. Without
     * a bound, that promise never settled and the recovery sweep slot holding the
     * payment stayed locked for the life of the process.
     */
    watchTimeoutMs: num('PB_WATCH_TIMEOUT_MS', 25_000),
    /** Consecutive status-read failures before giving up — prevents infinite retries */
    watchMaxErrors: num('PB_WATCH_MAX_ERRORS', 30),
  },

  report: {
    gasPriceGwei: Number(process.env.REPORT_GAS_PRICE_GWEI ?? '0.001'),
    ethKrw: Number(process.env.REPORT_ETH_KRW ?? '4500000'),
    openBankingFeeKrw: Number(process.env.REPORT_OPENBANKING_FEE_KRW ?? '40'),
    firmBankingFeeKrw: Number(process.env.REPORT_FIRMBANKING_FEE_KRW ?? '350'),
  },
} as const;

/**
 * A wait that outlives the request holding it is never useful.
 *
 * Both PB waits below run inside request handlers (POST /payments waits for
 * preconfirm, POST /redemptions for the unshield). If either is allowed to
 * exceed the server's own request ceiling, it can only ever end as a dropped
 * connection — the client loses the answer even though the operation succeeded.
 *
 * Fail at boot rather than let a deployment discover this under load.
 */
{
  const inRequestWait = Math.max(
    config.privacyBoost.settleWaitMs,
    config.privacyBoost.watchTimeoutMs,
  );
  if (inRequestWait >= config.app.requestTimeoutMs) {
    throw new Error(
      `PB_SETTLE_WAIT_MS/PB_WATCH_TIMEOUT_MS (${inRequestWait}ms) must be below ` +
        `REQUEST_TIMEOUT_MS (${config.app.requestTimeoutMs}ms)`,
    );
  }
}

/** Demo persona names (spec §2.5) */
export const USER_NAMES = ['김민수', '이서연', '박지훈', '최유진', '정하나'];
export const MERCHANT_NAMES = ['동네슈퍼', '우리정육점', '헤어살롱', '튼튼약국'];
export const MERCHANT_BIZ_CODES = [5100, 5200, 7200, 5910];
