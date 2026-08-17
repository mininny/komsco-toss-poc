import {
  ChakExchangeAbi, KRWMockAbi, KYCRegistryAbi, LocalCurrencyTokenAbi, MerchantRegistryAbi,
  SubsidyTreasuryAbi,
} from '@chak/shared';
import type { Address } from '@chak/shared';
import { keccak256, toHex, zeroAddress } from 'viem';
import { q, q1, exec } from '../db/index.ts';
import { config } from '../config.ts';
import { submit } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import {
  exchange, krw, lct, subsidy, publicClient, explorerAddress, explorerTx, withExpectedRevert,
} from '../chain/client.ts';
import { AppError } from '../lib/errors.ts';

/**
 * 운영자 콘솔 (spec §10.6, §14).
 */

// ─── 지표 ───────────────────────────────────────────────────────────

export async function metrics() {
  const [collateral, issued, budget, poolHoldings, totalShielded] = await Promise.all([
    exchange.read.collateral() as Promise<bigint>,
    exchange.read.issued() as Promise<bigint>,
    subsidy.read.available() as Promise<bigint>,
    privacy.poolHoldings(),
    privacy.totalShielded(),
  ]);

  const volume = await q1<any>(`
    SELECT (SELECT COUNT(*) FROM charges     WHERE status='completed')::int AS charges,
           (SELECT COUNT(*) FROM payments    WHERE status IN ('preconfirmed','completed'))::int AS payments,
           (SELECT COUNT(*) FROM redemptions WHERE status='completed')::int AS redemptions,
           (SELECT COUNT(*) FROM withdrawals WHERE status='completed')::int AS withdrawals,
           (SELECT COUNT(*) FROM cancel_requests WHERE status='completed')::int AS cancels_completed,
           (SELECT COUNT(*) FROM cancel_requests WHERE status IN ('failed','rejected','expired'))::int AS cancels_failed,
           (SELECT COUNT(*) FROM cancel_requests WHERE status='pending_approval')::int AS cancels_pending
  `);

  const latency = await q<any>(`
    SELECT kind,
           percentile_disc(0.5)  WITHIN GROUP (ORDER BY ms)::int AS p50,
           percentile_disc(0.95) WITHIN GROUP (ORDER BY ms)::int AS p95,
           percentile_disc(0.99) WITHIN GROUP (ORDER BY ms)::int AS p99,
           COUNT(*)::int AS n
    FROM latency_samples GROUP BY kind
  `);

  const gas = await q<any>(`
    SELECT label, COUNT(*)::int AS n, AVG(gas_used)::bigint AS avg_gas, SUM(gas_used)::bigint AS total_gas
    FROM chain_txs WHERE status='mined' AND gas_used IS NOT NULL GROUP BY label ORDER BY label
  `);

  const subsidyPulled = await q1<{ sum: string }>(
    `SELECT COALESCE(SUM(subsidy_amount),0)::text AS sum FROM charges WHERE status='completed'`,
  );

  return {
    // I1 — 담보 불변식. 대사 업무 소멸 가설의 온체인 증거물.
    collateral: {
      exchangeMkrw: String(collateral),
      lctTotalSupply: String(issued),
      delta: String(collateral - issued),
      ok: collateral === issued,
    },
    // I3 — 풀 보유량 == 은닉 잔액 합
    pool: {
      holdings: String(poolHoldings),
      totalShielded: String(totalShielded),
      delta: String(poolHoldings - totalShielded),
      ok: poolHoldings === totalShielded,
    },
    subsidy: { available: String(budget), pulledTotal: subsidyPulled?.sum ?? '0' },
    volume,
    latency: Object.fromEntries(latency.map((l) => [l.kind, l])),
    gas: gas.map((g) => ({
      label: g.label,
      n: g.n,
      avgGasUsed: String(g.avg_gas ?? 0),
      totalGasUsed: String(g.total_gas ?? 0),
    })),
    invariants: {
      I1: collateral === issued ? 'ok' : 'VIOLATED',
      I3: poolHoldings === totalShielded ? 'ok' : 'VIOLATED',
      lastCheckedAt: new Date().toISOString(),
    },
  };
}

// ─── 감사 뷰 (spec §7.5) ────────────────────────────────────────────

export async function auditView(target: Address | null, from?: Date, to?: Date) {
  const entries = await privacy.auditDecrypt(config.addr.auditor, target, { from, to });

  // 모든 열람을 기록한다 — Mock profile도 감사자 EOA가 직접 온체인 증적을
  // 남긴 뒤에만 평문 결과를 반환한다. 실제 PB profile은 AuditGateway가 수행한다.
  const read = await q1<{ id: string }>(
    `INSERT INTO audit_reads (auditor, target, range_from, range_to)
     VALUES ($1,$2,$3,$4) RETURNING id::text`,
    [config.addr.auditor, target, from ?? null, to ?? null],
  );
  if (privacy.kind === 'mock') {
    const digest = keccak256(
      toHex(JSON.stringify(entries, (_key, value) =>
        typeof value === 'bigint' ? String(value) : value)),
    );
    const chainRead = await submit({
      operationKey: `audit-read:${read!.id}`,
      relayer: 'auditor',
      to: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'logAuditRead',
      args: [
        target ?? zeroAddress,
        BigInt(from ? Math.max(0, Math.floor(from.getTime() / 1000)) : 0),
        BigInt(to ? Math.max(0, Math.floor(to.getTime() / 1000)) : 0),
        digest,
      ],
      label: 'auditRead',
    });
    await exec(`UPDATE audit_reads SET onchain_tx=$2 WHERE id=$1`, [read!.id, chainRead.hash]);
  }

  // 주소 → 페르소나 이름 해석 (평문 수준 열람)
  const wallets = await q<{ address: string; display_name: string; role: string }>(
    `SELECT w.address, a.display_name, a.role FROM wallets w JOIN actors a ON a.id=w.actor_id`,
  );
  const nameOf = new Map(wallets.map((w) => [w.address.toLowerCase(), w.display_name]));

  return entries.map((e) => ({
    ref: e.ref,
    kind: e.kind,
    from: e.from,
    fromName: e.from ? (nameOf.get(e.from.toLowerCase()) ?? null) : null,
    to: e.to,
    toName: e.to ? (nameOf.get(e.to.toLowerCase()) ?? null) : null,
    amount: String(e.amount),
    at: e.at,
    memo: e.memo,
  }));
}

export async function auditReads() {
  return q(`SELECT * FROM audit_reads ORDER BY id DESC LIMIT 100`);
}

// ─── 명부 / 동결 / 회수 ─────────────────────────────────────────────

export async function setKyc(address: Address, expirySec: number, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator', to: config.addr.kyc, abi: KYCRegistryAbi,
    functionName: 'setKYC', args: [address, BigInt(expirySec)], label: 'setKYC',
  });
}

export async function revokeKyc(address: Address, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator', to: config.addr.kyc, abi: KYCRegistryAbi,
    functionName: 'revoke', args: [address], label: 'revokeKYC',
  });
}

export async function setMerchantStatus(address: Address, status: number, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator', to: config.addr.merchant, abi: MerchantRegistryAbi,
    functionName: 'setStatus', args: [address, status], label: 'setMerchantStatus',
  });
}

/**
 * 지자체지갑 ↔ 개인지갑 연결 (spec §4.1).
 *
 * 충전은 개인지갑의 mKRW를 끌어와 지자체지갑으로 LCT를 발행하므로, 두 지갑이
 * 같은 사람의 것임을 컨트랙트가 알아야 한다. 연결이 없으면 charge가
 * PayerNotLinked로 되돌아간다.
 */
export async function setLinkedPayer(govWallet: Address, payer: Address) {
  return submit({
    relayer: 'operator', to: config.addr.exchange, abi: ChakExchangeAbi,
    functionName: 'setLinkedPayer', args: [govWallet, payer], label: 'setLinkedPayer',
  });
}

/** 가맹점 신규 등록 (spec §10.6). 시연 1번 항목의 '가맹점 등록'에 대응한다. */
export async function registerMerchant(
  address: Address,
  regionCode: number,
  businessCode: number,
  operationKey?: string,
) {
  return submit({
    operationKey,
    relayer: 'operator', to: config.addr.merchant, abi: MerchantRegistryAbi,
    functionName: 'register', args: [address, regionCode, businessCode],
    label: 'registerMerchant',
  });
}

/**
 * 할인 예산 편성 (spec §10.6, §13.3).
 *
 * `SubsidyTreasury.fund`는 호출자 지갑에서 pull하므로 운영자에게 mKRW가 있어야
 * 한다. 은행 이체(온램프)가 목업인 PoC에서는 편성 시점에 필요한 만큼 mint한다 —
 * 실제 시스템에서는 지자체 예산 계좌에서 들어오는 자금이다.
 *
 * 세 트랜잭션(mint → approve → fund)을 한 요청으로 묶어 콘솔에서 "예산 소진 →
 * 충전 실패 → 예산 편성 → 충전 성공"을 끊김 없이 보여줄 수 있게 한다.
 */
export async function fundSubsidy(amount: bigint, operationKey?: string) {
  const operator = config.addr.operator;
  const bal = (await krw.read.balanceOf([operator])) as bigint;
  if (bal < amount) {
    await submit({
      operationKey: operationKey ? `${operationKey}:mint` : undefined,
      relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
      functionName: 'mint', args: [operator, amount - bal], label: 'subsidyMint',
    });
  }
  await submit({
    operationKey: operationKey ? `${operationKey}:approve` : undefined,
    relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
    functionName: 'approve', args: [config.addr.subsidy, amount], label: 'subsidyApprove',
  });
  return submit({
    operationKey: operationKey ? `${operationKey}:fund` : undefined,
    relayer: 'operator', to: config.addr.subsidy, abi: SubsidyTreasuryAbi,
    functionName: 'fund', args: [amount], label: 'subsidyFund',
  });
}

export async function freeze(address: Address, on: boolean, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
    functionName: on ? 'freeze' : 'unfreeze', args: [address], label: on ? 'freeze' : 'unfreeze',
  });
}

/**
 * 강제 회수. 공개 잔액이 부족하면 먼저 private balance를 공개 LCT로 복원한 뒤
 * freeze + forceTransfer한다. operation key가 입력 전체에서 결정되므로 어느 체인
 * 단계 직후 프로세스가 죽어도 같은 요청을 안전하게 다시 실행할 수 있다.
 */
export async function forceRecover(
  from: Address,
  to: Address,
  amount: bigint,
  reason: string,
  operationKey?: string,
) {
  const operation = operationKey
    ?? `force-recover:${keccak256(toHex(`${from}:${to}:${amount}:${reason}`))}`;
  let job = await q1<any>(`SELECT * FROM recovery_jobs WHERE operation_key=$1`, [operation]);
  if (!job) {
    const [open, shielded] = await Promise.all([
      lct.read.balanceOf([from]) as Promise<bigint>,
      privacy.balanceOf(from),
    ]);
    if (open + shielded < amount) {
      throw new AppError('INSUFFICIENT_BALANCE', 400, {
        available: String(open + shielded),
        requested: String(amount),
      });
    }
    const toUnshield = amount > open ? amount - open : 0n;
    job = await q1<any>(
      `INSERT INTO recovery_jobs
         (operation_key, from_addr, to_addr, amount, reason, unshield_amount)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (operation_key) DO UPDATE SET operation_key=EXCLUDED.operation_key
       RETURNING *`,
      [operation, from, to, String(amount), reason, String(toUnshield)],
    );
  }

  const toUnshield = BigInt(job.unshield_amount);
  if (toUnshield > 0n) {
    // unshield도 일반 LCT 전송이므로 이미 동결된 계정은 이 단계 동안만 해제한다.
    const frozen = (await lct.read.frozen([from])) as boolean;
    if (frozen) await freeze(from, false);
    await privacy.unshield(from, toUnshield, `${operation}:unshield`);
  }
  if (!((await lct.read.frozen([from])) as boolean)) await freeze(from, true);
  const result = await submit({
    operationKey: `${operation}:transfer`,
    relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
    functionName: 'forceTransfer', args: [from, to, amount, reason], label: 'forceTransfer',
  });
  await exec(
    `UPDATE recovery_jobs SET status='completed', chain_tx_id=$2, updated_at=now()
     WHERE operation_key=$1`,
    [operation, result.txId],
  );
  return result;
}

export async function mintMkrw(address: Address, amount: bigint, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
    functionName: 'mint', args: [address, amount], label: 'onramp',
  });
}

// ─── 비용 리포트 (spec §14.3, D9) ───────────────────────────────────

export async function costReport(inputs?: {
  merchants?: number;
  settlementDaysPerYear?: number;
  chargesPerYear?: number;
}) {
  const gas = await q<any>(`
    SELECT label, AVG(gas_used)::bigint AS avg_gas, COUNT(*)::int AS n
    FROM chain_txs WHERE status='mined' AND gas_used IS NOT NULL GROUP BY label
  `);
  const byLabel = Object.fromEntries(gas.map((g) => [g.label, Number(g.avg_gas ?? 0)]));

  const { gasPriceGwei, ethKrw, openBankingFeeKrw, firmBankingFeeKrw } = config.report;
  const krwPerGas = gasPriceGwei * 1e-9 * ethKrw;
  const toKrw = (g: number) => Number((g * krwPerGas).toFixed(4));

  const merchants = inputs?.merchants ?? 5000;
  const settlementDays = inputs?.settlementDaysPerYear ?? 250;
  const chargesPerYear = inputs?.chargesPerYear ?? 1_200_000;

  const chargeKrw = toKrw(byLabel['charge'] ?? 0);
  const redeemKrw = toKrw(byLabel['redeem'] ?? 0);

  const current = {
    chargeFeeKrw: chargesPerYear * openBankingFeeKrw,
    settlementFeeKrw: merchants * settlementDays * firmBankingFeeKrw,
  };
  const tokenized = {
    chargeFeeKrw: Math.round(chargesPerYear * chargeKrw),
    // 토큰화 후에는 가맹점이 원할 때만 정산하므로 건수 자체가 줄어든다.
    // 보수적으로 현행과 동일 건수를 가정해도 단가 차이만으로 절감이 성립한다.
    settlementFeeKrw: Math.round(merchants * settlementDays * redeemKrw),
  };
  const currentTotal = current.chargeFeeKrw + current.settlementFeeKrw;
  const tokenizedTotal = tokenized.chargeFeeKrw + tokenized.settlementFeeKrw;

  return {
    assumptions: {
      gasPriceGwei,
      ethKrw,
      openBankingFeeKrw,
      firmBankingFeeKrw,
      note:
        '데브넷 가스는 무료에 가까워(baseFee ~251 wei) gasUsed만 측정값이며, ' +
        '원화 환산은 위 가정값 기반 모델이다.',
    },
    measured: Object.fromEntries(
      gas.map((g) => [g.label, { avgGasUsed: Number(g.avg_gas ?? 0), samples: g.n }]),
    ),
    perTxKrw: {
      charge: chargeKrw,
      redeem: redeemKrw,
      current_openbanking: openBankingFeeKrw,
      current_firmbanking: firmBankingFeeKrw,
    },
    annualModel: {
      inputs: { merchants, settlementDaysPerYear: settlementDays, chargesPerYear },
      current: { ...current, totalKrw: currentTotal },
      tokenized: { ...tokenized, totalKrw: tokenizedTotal },
      savingKrw: currentTotal - tokenizedTotal,
      savingPct: currentTotal ? Number((((currentTotal - tokenizedTotal) / currentTotal) * 100).toFixed(2)) : 0,
    },
  };
}

// ─── 정책 차단 데모 (spec §15.3) ────────────────────────────────────

/**
 * 기획서 §5.1의 위반 시나리오를 실제 체인에 대고 실행해 차단을 증명한다.
 * eth_call로 시뮬레이션하므로 상태를 바꾸지 않는다.
 */
export async function policyDemo() {
  const outsider = '0x000000000000000000000000000000000000dEaD' as Address;
  const someUser = await q1<{ address: string }>(
    `SELECT w.address FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE a.role='user' AND w.kind='gov' LIMIT 1`,
  );
  const someMerchant = await q1<{ address: string }>(
    `SELECT w.address FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE a.role='merchant' AND w.kind='gov' LIMIT 1`,
  );
  const somePersonal = await q1<{ address: string }>(
    `SELECT w.address FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE a.role='user' AND w.kind='personal' LIMIT 1`,
  );
  const user = someUser?.address as Address;
  const merchant = someMerchant?.address as Address;
  const personal = somePersonal?.address as Address;

  const cases: { id: string; label: string; expectBlocked: boolean; run: () => Promise<void> }[] = [
    {
      id: 'non-kyc',
      label: '실명제 붕괴 — KYC 없는 주소로 전송',
      expectBlocked: true,
      run: () => tryTransfer(user, outsider),
    },
    {
      id: 'dex',
      label: '2차 시장 — 임의 컨트랙트(DEX)로 전송',
      expectBlocked: true,
      run: () => tryTransfer(user, config.addr.merchant), // 명부에 없는 임의 컨트랙트
    },
    {
      id: 'personal-wallet',
      label: 'I2 — 개인 지갑으로 LCT 전송',
      expectBlocked: true,
      run: () => tryTransfer(user, personal),
    },
    {
      id: 'pool-escape',
      label: '풀로 도피 — 풀에서 미등록 주소로 인출',
      expectBlocked: true,
      run: () => tryTransfer(config.addr.privacyPool, outsider),
    },
    {
      // 대조군(positive control) — 차단이 무차별적이지 않음을 보인다.
      // 은닉 모드에서는 LCT가 전부 풀에 있으므로, 실제로 실행 가능한 정상 경로는
      // 풀 → 활성 가맹점(unshield)이다. 사용자 지자체지갑은 공개 잔액이 0이라
      // 정책이 아닌 잔액 부족으로 실패하므로 대조군으로 부적합하다.
      id: 'allowed',
      label: '정상 경로 — 풀 → 활성 가맹점 인출 (허용되어야 함)',
      expectBlocked: false,
      run: () => tryTransfer(config.addr.privacyPool, merchant),
    },
  ];

  const results = [];
  for (const c of cases) {
    let blocked = false;
    let reason: string | null = null;
    try {
      await c.run();
    } catch (e: any) {
      blocked = true;
      reason = e?.shortMessage ?? e?.message ?? 'reverted';
    }
    results.push({
      id: c.id,
      label: c.label,
      expectBlocked: c.expectBlocked,
      blocked,
      pass: blocked === c.expectBlocked,
      reason: reason?.slice(0, 200) ?? null,
    });
  }
  return { results, allPass: results.every((r) => r.pass) };
}

async function tryTransfer(from: Address, to: Address): Promise<void> {
  // 여기서 나는 revert는 시연의 합격 조건이다 — 경고로 남기지 않는다(client.ts)
  await withExpectedRevert(async () => {
    await publicClient.simulateContract({
      address: config.addr.lct,
      abi: LocalCurrencyTokenAbi,
      functionName: 'transfer',
      args: [to, 1n],
      account: from,
    });
  });
}

/**
 * 시스템 전체 이벤트 이력 (운영자 대시보드).
 *
 * 실시간 피드는 화면을 연 뒤에 벌어진 일만 보여 주므로, 새로고침하면 그전 일이
 * 사라진다. 이 조회는 state_events에 남은 '모든 사용자'의 상태 전이를 그대로
 * 읽는다 — 시연 중간에 들어온 사람도 지금까지의 흐름을 처음부터 볼 수 있다.
 *
 * 두 가지를 붙여 준다.
 *   1) 누구의 일인가 — transition()은 actor_id를 남기지 않으므로 대상 엔티티에서
 *      거슬러 올라가 이름을 찾는다(충전=본인, 결제·취소=사용자와 가맹점 양쪽).
 *   2) 온체인 흔적 — meta.chain_tx_id로 chain_txs를 이어 해시·블록·가스를 얹고
 *      익스플로러 링크까지 만들어 준다.
 */
export async function eventHistory(limit = 200, before?: string) {
  // noUncheckedIndexedAccess 때문에 구조 분해로 꺼내면 undefined가 섞인다
  const counted = await q1<{ total: string }>(`SELECT count(*)::text AS total FROM state_events`);
  const total = Number(counted?.total ?? 0);
  const rows = await q<any>(
    `SELECT e.id::text AS id, e.entity_type, e.entity_id::text AS entity_id,
            e.from_status, e.to_status, e.created_at, e.meta,
            t.hash AS tx_hash, t.block_number, t.gas_used,
            -- 그 일의 주인. 정산·출금은 가맹점이 주체이므로 상대가 아니라 주체 칸에 온다
            COALESCE(cu.display_name, pu.display_name, rm.display_name, wm.display_name, xu.display_name) AS actor_name,
            -- 상대가 있는 흐름(결제·취소)만 채워진다
            COALESCE(pm.display_name, xm.display_name) AS party_name,
            COALESCE(c.gross_amount, p.amount, r.amount, w.amount, x.amount)::text AS amount
       FROM state_events e
       LEFT JOIN chain_txs t ON t.id = NULLIF(e.meta->>'chain_tx_id', '')::uuid
       LEFT JOIN charges c          ON e.entity_type = 'charges'         AND c.id = e.entity_id
       LEFT JOIN actors  cu         ON cu.id = c.actor_id
       LEFT JOIN payments p         ON e.entity_type = 'payments'        AND p.id = e.entity_id
       LEFT JOIN actors  pu         ON pu.id = p.user_id
       LEFT JOIN actors  pm         ON pm.id = p.merchant_id
       LEFT JOIN redemptions r      ON e.entity_type = 'redemptions'     AND r.id = e.entity_id
       LEFT JOIN actors  rm         ON rm.id = r.merchant_id
       LEFT JOIN withdrawals w      ON e.entity_type = 'withdrawals'     AND w.id = e.entity_id
       LEFT JOIN actors  wm         ON wm.id = w.merchant_id
       LEFT JOIN cancel_requests x  ON e.entity_type = 'cancel_requests' AND x.id = e.entity_id
       LEFT JOIN actors  xu         ON xu.id = x.user_id
       LEFT JOIN actors  xm         ON xm.id = x.merchant_id
      WHERE ($2::bigint IS NULL OR e.id < $2::bigint)
      ORDER BY e.id DESC
      LIMIT $1`,
    [Math.min(limit, 200), before ?? null],
  );

  return {
    total,
    events: rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    entity: r.entity_type,
    entityId: r.entity_id,
    from: r.from_status,
    to: r.to_status,
    actor: r.actor_name,
    party: r.party_name,
    amount: r.amount,
    failureCode: r.meta?.failure_code ?? null,
    tx: r.tx_hash
      ? {
          hash: r.tx_hash,
          blockNumber: r.block_number,
          gasUsed: r.gas_used,
          explorer: explorerTx(r.tx_hash),
        }
      : null,
    })),
  };
}

export async function onchainSnapshot() {
  const rows = await q<any>(
    `SELECT a.id, a.role, a.display_name, a.slug,
            MAX(CASE WHEN w.kind='personal' THEN w.address END) AS personal,
            MAX(CASE WHEN w.kind='gov' THEN w.address END) AS gov
     FROM actors a JOIN wallets w ON w.actor_id=a.id
     GROUP BY a.id ORDER BY a.role, a.slug`,
  );
  return Promise.all(
    rows.map(async (r) => {
      const [mkrwPersonal, mkrwGov, openLct, shielded] = await Promise.all([
        krw.read.balanceOf([r.personal]) as Promise<bigint>,
        krw.read.balanceOf([r.gov]) as Promise<bigint>,
        lct.read.balanceOf([r.gov]) as Promise<bigint>,
        privacy.balanceOf(r.gov),
      ]);
      return {
        id: r.id,
        role: r.role,
        name: r.display_name,
        personal: r.personal,
        gov: r.gov,
        // 콘솔에서 주소를 바로 익스플로러로 열 수 있게 한다 (시연 §15.5 4번)
        explorerGov: explorerAddress(r.gov),
        explorerPersonal: explorerAddress(r.personal),
        mkrwPersonal: String(mkrwPersonal),
        mkrwGov: String(mkrwGov),
        openLct: String(openLct),
        shieldedLct: String(shielded),
      };
    }),
  );
}
