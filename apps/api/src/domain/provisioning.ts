import { maxUint256 } from 'viem';
import { KRWMockAbi, LocalCurrencyTokenAbi, type Address, type Hex } from '@chak/shared';
import { q, q1, exec, withAdvisoryLock } from '../db/index.ts';
import { config } from '../config.ts';
import {
  deriveAt,
  encryptKey,
  accountFromEncrypted,
  type EncryptedKey,
} from '../chain/keystore.ts';
import { submit } from '../chain/txQueue.ts';
import {
  krw,
  exchange,
  kycRegistry,
  merchantRegistry,
  publicClient,
  RELAYERS,
} from '../chain/client.ts';
import { AppError } from '../lib/errors.ts';
import { logger } from '../lib/logger.ts';
import * as Admin from './admin.ts';
import { privacy } from '../privacy/index.ts';

/**
 * Runtime account creation (spec §13 extension).
 *
 * The seed script creates 5 users and 4 merchants in one shot before the app starts.
 * This does the same thing **from a single request while the app is running** — the
 * login screen's "create new".
 *
 * Same order as the seed (Seed.s.sol), but every step checks on-chain state first and
 * is idempotent, so a crash mid-way only needs a resume. Progress lives in
 * provisioning_jobs and the recovery sweep picks up stalled jobs.
 *
 * Key constraint: user and merchant wallets are off the sequencer allowlist and cannot
 * send their own transactions, so every approval is an EIP-2612 permit — they sign, a
 * relayer submits (spec D1/D2).
 */

export type ProvisioningStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface StepView {
  key: string;
  label: string;
}

/** 5 user steps / 3 merchant steps — labels render verbatim in the UI. */
const USER_STEPS: StepView[] = [
  { key: 'wallets', label: '계정 생성' },
  { key: 'kyc', label: '실명확인 등록' },
  { key: 'link', label: '결제 계좌 연결' },
  { key: 'fund', label: '초기 금액 지급' },
  { key: 'permits', label: '결제 준비' },
];

const MERCHANT_STEPS: StepView[] = [
  { key: 'wallets', label: '계정 생성' },
  { key: 'registry', label: '가맹점 등록' },
  { key: 'permits', label: '정산 준비' },
];

export const stepsFor = (role: 'user' | 'merchant') =>
  role === 'merchant' ? MERCHANT_STEPS : USER_STEPS;

// ─── 1) Create the account ──────────────────────────────────────────

export async function createActor(input: {
  role: 'user' | 'merchant';
  name: string;
  businessCode?: number;
}): Promise<{ id: string; slug: string }> {
  const name = input.name.trim();
  if (!name) throw new AppError('INVALID_NAME', 400);

  // Caps unbounded account growth during a demo (demo:reset clears it)
  const total = await q1<{ n: string }>(`SELECT COUNT(*)::text AS n FROM actors`);
  if (Number(total?.n ?? '0') >= config.demo.maxActors) {
    throw new AppError('DEMO_ACTOR_LIMIT', 409, { limit: config.demo.maxActors });
  }

  // Wallet index allocation must serialize — two concurrent signups otherwise take
  // the same index and hit UNIQUE(address).
  return withAdvisoryLock('provision:index', async () => {
    const index = await nextWalletIndex();
    const personal = deriveAt(index);
    const gov = deriveAt(index + 1);

    const slug = `${input.role}-${Math.random().toString(36).slice(2, 8)}`;
    const row = await q1<{ id: string }>(
      `INSERT INTO actors (role, display_name, slug, region_code, business_code)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [
        input.role,
        name.slice(0, 40),
        slug,
        config.demo.regionCode,
        input.role === 'merchant' ? (input.businessCode ?? 0) : null,
      ],
    );
    const actorId = row!.id;

    for (const [kind, w] of [
      ['personal', personal],
      ['gov', gov],
    ] as const) {
      await exec(
        `INSERT INTO wallets (actor_id, kind, address, hd_path, enc_key) VALUES ($1,$2,$3,$4,$5)`,
        [actorId, kind, w.address, w.path, JSON.stringify(encryptKey(w.privateKey))],
      );
    }
    await setJob(actorId, 'pending', { step: 'wallets', done: 1 });
    logger.info({ actorId, slug, index }, 'actor created');
    return { id: actorId, slug };
  });
}

/**
 * Next free HD index.
 *
 * Continues past the blocks the seed uses (users from 10, merchants from 20).
 * Operator wallets come from .env keys with hd_path 'env', so they drop out.
 */
async function nextWalletIndex(): Promise<number> {
  const rows = await q<{ hd_path: string }>(`SELECT hd_path FROM wallets`);
  const used = rows
    .map((r) => Number(r.hd_path.split('/').pop()))
    .filter((n) => Number.isFinite(n));
  const seedTop = Math.max(
    config.wallets.userBase + 2 * config.demo.userCount,
    config.wallets.merchantBase + 2 * config.demo.merchantCount,
  );
  return Math.max(seedTop, used.length ? Math.max(...used) + 1 : 0);
}

// ─── 2) On-chain provisioning ───────────────────────────────────────

/**
 * Run the steps — all idempotent. Each decides "already done, skip" from on-chain
 * state, so calling this again after a break at any point is safe.
 */
export async function provision(actorId: string): Promise<void> {
  const actor = await loadWallets(actorId);
  const steps = stepsFor(actor.role);
  let done = 1; // Wallet creation finished in createActor

  const mark = (key: string) =>
    setJob(actorId, 'running', { step: key, done, total: steps.length });

  try {
    if (actor.role === 'user') {
      await mark('kyc');
      if (!(await kycRegistry.read.isValid([actor.gov]))) {
        await Admin.setKyc(actor.gov, Math.floor(Date.now() / 1000) + 365 * 24 * 3600);
      }
      done++;

      await mark('link');
      const linked = (await exchange.read.linkedPayer([actor.gov])) as Address;
      if (linked === '0x0000000000000000000000000000000000000000') {
        await Admin.setLinkedPayer(actor.gov, actor.personal);
      }
      done++;

      await mark('fund');
      const bal = (await krw.read.balanceOf([actor.personal])) as bigint;
      if (bal < config.demo.initialMkrw) {
        await Admin.mintMkrw(actor.personal, config.demo.initialMkrw - bal);
      }
      done++;

      await mark('permits');
      // #1 personal wallet → Exchange (mKRW, for charging)
      await grantPermit(config.addr.krw, KRWMockAbi, actor.personalKey, config.addr.exchange);
      // #2 gov wallet → PB relayer (for relayed shielding)
      await grantPermit(
        config.addr.lct,
        LocalCurrencyTokenAbi,
        actor.govKey,
        RELAYERS.pbRelayer.address,
      );
      await privacy.registerAccount(actor.gov);
      done++;
    } else {
      await mark('registry');
      if (!(await merchantRegistry.read.isActive([actor.gov]))) {
        await Admin.registerMerchant(actor.gov, actor.regionCode ?? 0, actor.businessCode ?? 0);
      }
      done++;

      await mark('permits');
      // #2 settlement wallet → PB relayer (for relayed shielding)
      await grantPermit(
        config.addr.lct,
        LocalCurrencyTokenAbi,
        actor.govKey,
        RELAYERS.pbRelayer.address,
      );
      await privacy.registerAccount(actor.gov);
      // #3 settlement wallet → Exchange (mKRW, for cancel-after-redeem)
      await grantPermit(config.addr.krw, KRWMockAbi, actor.govKey, config.addr.exchange);
      // #4 settlement wallet → relayer (mKRW, for withdrawal — relayer transferFroms directly)
      await grantPermit(config.addr.krw, KRWMockAbi, actor.govKey, RELAYERS.relayerA.address);
      done++;
    }

    await setJob(actorId, 'completed', {
      step: 'completed',
      done: steps.length,
      total: steps.length,
    });
    logger.info({ actorId }, 'provisioning complete');
  } catch (e: any) {
    await setJob(actorId, 'failed', {
      step: 'failed',
      done,
      total: steps.length,
      error: String(e?.message ?? e).slice(0, 300),
    });
    logger.error({ err: e, actorId }, 'provisioning failed');
    throw e;
  }
}

/** For the recovery sweep — re-runs a stalled job from the top (safe: steps are idempotent). */
export async function resumeProvisioning(actorId: string): Promise<void> {
  await provision(actorId);
}

// ─── permit ─────────────────────────────────────────────────────────

/**
 * EIP-2612 unlimited approval.
 *
 * The wallet key signs, a relayer submits. Skipped when an allowance already exists
 * (same check as Seed.s.sol's _permit).
 */
async function grantPermit(
  token: Address,
  abi: typeof KRWMockAbi | typeof LocalCurrencyTokenAbi,
  ownerKey: EncryptedKey,
  spender: Address,
): Promise<void> {
  const account = accountFromEncrypted(ownerKey);
  const allowance = (await publicClient.readContract({
    address: token,
    abi,
    functionName: 'allowance',
    args: [account.address, spender],
  })) as bigint;
  if (allowance > 0n) return;

  // Read the EIP-712 domain from the token — hardcoding name/version silently breaks
  // signatures whenever the contract changes.
  const nonce = await publicClient.readContract({
    address: token,
    abi,
    functionName: 'nonces',
    args: [account.address],
  });
  const domain = await publicClient.readContract({
    address: token,
    abi,
    functionName: 'eip712Domain',
  });

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 365 * 24 * 3600);
  const signature = await account.signTypedData({
    domain: {
      name: domain[1],
      version: domain[2],
      chainId: Number(domain[3]),
      verifyingContract: domain[4],
    },
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: {
      owner: account.address,
      spender,
      value: maxUint256,
      nonce,
      deadline,
    },
  });

  // parseSignature's shape varies by viem version, so split manually (r|s|v = 32|32|1 bytes)
  const r = `0x${signature.slice(2, 66)}` as Hex;
  const s = `0x${signature.slice(66, 130)}` as Hex;
  const v = Number.parseInt(signature.slice(130, 132), 16);

  await submit({
    relayer: 'relayerA',
    to: token,
    abi,
    functionName: 'permit',
    args: [account.address, spender, maxUint256, deadline, v, r, s],
    label: 'permit',
  });
}

// ─── Queries ────────────────────────────────────────────────────────

interface ActorKeys {
  id: string;
  role: 'user' | 'merchant';
  regionCode: number | null;
  businessCode: number | null;
  personal: Address;
  gov: Address;
  personalKey: EncryptedKey;
  govKey: EncryptedKey;
}

async function loadWallets(actorId: string): Promise<ActorKeys> {
  const r = await q1<any>(
    `SELECT a.id, a.role, a.region_code, a.business_code,
            MAX(CASE WHEN w.kind='personal' THEN w.address END) AS personal,
            MAX(CASE WHEN w.kind='gov'      THEN w.address END) AS gov,
            MAX(CASE WHEN w.kind='personal' THEN w.enc_key::text END) AS personal_key,
            MAX(CASE WHEN w.kind='gov'      THEN w.enc_key::text END) AS gov_key
     FROM actors a JOIN wallets w ON w.actor_id=a.id
     WHERE a.id=$1 GROUP BY a.id`,
    [actorId],
  );
  if (!r) throw new AppError('NOT_FOUND', 404);
  return {
    id: r.id,
    role: r.role,
    regionCode: r.region_code,
    businessCode: r.business_code,
    personal: r.personal,
    gov: r.gov,
    personalKey: JSON.parse(r.personal_key),
    govKey: JSON.parse(r.gov_key),
  };
}

async function setJob(actorId: string, status: ProvisioningStatus, detail: object): Promise<void> {
  await exec(
    `INSERT INTO provisioning_jobs (actor_id, status, detail) VALUES ($1,$2,$3)
     ON CONFLICT (actor_id) DO UPDATE SET status=$2, detail=$3, updated_at=now()`,
    [actorId, status, JSON.stringify(detail)],
  );
}

/** Progress — polled by the client. */
export async function jobStatus(actorId: string) {
  const [job, actor] = await Promise.all([
    q1<any>(`SELECT status, detail FROM provisioning_jobs WHERE actor_id=$1`, [actorId]),
    q1<any>(`SELECT role FROM actors WHERE id=$1`, [actorId]),
  ]);
  if (!actor) throw new AppError('NOT_FOUND', 404);
  const steps = stepsFor(actor.role);
  const detail = job?.detail ?? {};
  const label = steps.find((s) => s.key === detail.step)?.label ?? null;
  return {
    status: (job?.status ?? 'pending') as ProvisioningStatus,
    step: detail.step ?? 'wallets',
    label,
    done: detail.done ?? 0,
    total: steps.length,
    error: detail.error ?? null,
    steps,
  };
}
