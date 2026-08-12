import { maxUint256 } from 'viem';
import { KRWMockAbi, LocalCurrencyTokenAbi, type Address, type Hex } from '@chak/shared';
import { q, q1, exec, withAdvisoryLock } from '../db/index.ts';
import { config } from '../config.ts';
import { deriveAt, encryptKey, accountFromEncrypted, type EncryptedKey } from '../chain/keystore.ts';
import { submit } from '../chain/txQueue.ts';
import { krw, lct, exchange, kycRegistry, merchantRegistry, publicClient, RELAYERS } from '../chain/client.ts';
import { AppError } from '../lib/errors.ts';
import { logger } from '../lib/logger.ts';
import * as Admin from './admin.ts';
import { privacy } from '../privacy/index.ts';

/**
 * 런타임 계정 생성 (spec §13 확장).
 *
 * 시드 스크립트는 앱이 뜨기 전에 사용자 5인·가맹점 4곳을 한 번에 만든다. 여기서는
 * 같은 일을 **앱이 떠 있는 상태에서 요청 하나로** 한다 — 로그인 화면의 '새로 만들기'.
 *
 * 시드와 똑같은 순서를 따르되(Seed.s.sol), 각 단계는 온체인 상태를 먼저 확인하는
 * 멱등 연산이라 중간에 죽어도 재개하면 된다. 진행 상태는 provisioning_jobs에
 * 남고, 복구 스윕이 멈춰 있는 작업을 다시 집어 든다.
 *
 * 핵심 제약: 사용자·가맹점 지갑은 시퀀서 허용 목록 밖이라 자기 트랜잭션을 낼 수
 * 없다. 따라서 승인은 전부 EIP-2612 permit으로 서명만 하고 제출은 릴레이어가
 * 대행한다 (spec D1/D2).
 */

export type ProvisioningStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface StepView {
  key: string;
  label: string;
}

/** 사용자 5단계 / 가맹점 4단계 — 화면에 그대로 표시된다 */
const USER_STEPS: StepView[] = [
  { key: 'wallets', label: '지갑 생성' },
  { key: 'kyc', label: '실명확인 등록' },
  { key: 'link', label: '결제 계좌 연결' },
  { key: 'fund', label: '초기 자금 지급' },
  { key: 'permits', label: '승인 서명' },
];

const MERCHANT_STEPS: StepView[] = [
  { key: 'wallets', label: '지갑 생성' },
  { key: 'registry', label: '가맹점 명부 등록' },
  { key: 'permits', label: '승인 서명' },
];

export const stepsFor = (role: 'user' | 'merchant') =>
  role === 'merchant' ? MERCHANT_STEPS : USER_STEPS;

// ─── 1) 계정 만들기 ─────────────────────────────────────────────────

export async function createActor(input: {
  role: 'user' | 'merchant';
  name: string;
  businessCode?: number;
}): Promise<{ id: string; slug: string }> {
  const name = input.name.trim();
  if (!name) throw new AppError('INVALID_NAME', 400);

  // 시연 중에 계정이 무한정 늘어나는 것을 막는다 (demo:reset으로 초기화)
  const total = await q1<{ n: string }>(`SELECT COUNT(*)::text AS n FROM actors`);
  if (Number(total?.n ?? '0') >= config.demo.maxActors) {
    throw new AppError('DEMO_ACTOR_LIMIT', 409, { limit: config.demo.maxActors });
  }

  // 지갑 인덱스 할당은 직렬화해야 한다 — 동시에 두 명이 가입하면 같은 인덱스를
  // 집어 UNIQUE(address)에 걸린다.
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

    for (const [kind, w] of [['personal', personal], ['gov', gov]] as const) {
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
 * 다음 빈 HD 인덱스.
 *
 * 시드가 쓰는 블록(사용자 10~, 가맹점 20~)을 피해 그 뒤부터 이어 붙인다.
 * 운영자 지갑은 .env 키라 hd_path가 'env'이므로 계산에서 빠진다.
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

// ─── 2) 온체인 프로비저닝 ───────────────────────────────────────────

/**
 * 단계 실행 — 전부 멱등이다. 각 단계는 "이미 되어 있으면 건너뛴다"를 온체인
 * 상태로 판정하므로, 어느 지점에서 끊겨도 같은 함수를 다시 부르면 된다.
 */
export async function provision(actorId: string): Promise<void> {
  const actor = await loadWallets(actorId);
  const steps = stepsFor(actor.role);
  let done = 1; // 지갑 생성은 createActor에서 끝났다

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
      // #1 개인지갑 → Exchange (mKRW, 충전용)
      await grantPermit(config.addr.krw, KRWMockAbi, actor.personalKey, config.addr.exchange);
      // #2 지자체지갑 → PB 릴레이어 (릴레이 예치용)
      await grantPermit(config.addr.lct, LocalCurrencyTokenAbi, actor.govKey, RELAYERS.pbRelayer.address);
      await privacy.registerAccount(actor.gov);
      done++;
    } else {
      await mark('registry');
      if (!(await merchantRegistry.read.isActive([actor.gov]))) {
        await Admin.registerMerchant(actor.gov, actor.regionCode ?? 0, actor.businessCode ?? 0);
      }
      done++;

      await mark('permits');
      // #2 정산지갑 → PB 릴레이어 (릴레이 예치용)
      await grantPermit(config.addr.lct, LocalCurrencyTokenAbi, actor.govKey, RELAYERS.pbRelayer.address);
      await privacy.registerAccount(actor.gov);
      // #3 정산지갑 → Exchange (mKRW, 정산 후 취소용)
      await grantPermit(config.addr.krw, KRWMockAbi, actor.govKey, config.addr.exchange);
      // #4 정산지갑 → 릴레이어 (mKRW, 출금용 — 릴레이어가 직접 transferFrom)
      await grantPermit(config.addr.krw, KRWMockAbi, actor.govKey, RELAYERS.relayerA.address);
      done++;
    }

    await setJob(actorId, 'completed', { step: 'completed', done: steps.length, total: steps.length });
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

/** 복구 스윕용 — 멈춰 있는 작업을 처음부터 다시 훑는다 (단계가 멱등이라 안전) */
export async function resumeProvisioning(actorId: string): Promise<void> {
  await provision(actorId);
}

// ─── permit ─────────────────────────────────────────────────────────

/**
 * EIP-2612 무제한 승인.
 *
 * 서명은 지갑 키로 만들고 제출은 릴레이어가 한다. 이미 승인이 있으면 건너뛴다
 * (Seed.s.sol의 _permit과 같은 판정).
 */
async function grantPermit(
  token: Address,
  abi: typeof KRWMockAbi | typeof LocalCurrencyTokenAbi,
  ownerKey: EncryptedKey,
  spender: Address,
): Promise<void> {
  const account = accountFromEncrypted(ownerKey);
  const allowance = (await publicClient.readContract({
    address: token, abi, functionName: 'allowance', args: [account.address, spender],
  })) as bigint;
  if (allowance > 0n) return;

  // EIP-712 도메인은 토큰이 스스로 알려 준다 — name/version을 코드에 박아 두면
  // 컨트랙트를 바꿨을 때 서명만 조용히 어긋난다.
  const nonce = await publicClient.readContract({
    address: token, abi, functionName: 'nonces', args: [account.address],
  });
  const domain = await publicClient.readContract({ address: token, abi, functionName: 'eip712Domain' });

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

  // viem 버전에 따라 parseSignature 시그니처가 달라서 직접 자른다 (r|s|v = 32|32|1 바이트)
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

// ─── 조회 ───────────────────────────────────────────────────────────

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

/** 진행 상황 — 클라이언트가 폴링한다 */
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
