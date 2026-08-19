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
  exchange, krw, lct, subsidy, kycRegistry, merchantRegistry,
  publicClient, explorerAddress, explorerTx,
} from '../chain/client.ts';
import { AppError } from '../lib/errors.ts';
import { foldNotes } from './auditFold.ts';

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
  // 남긴 뒤에만 평문 결과를 반환한다. 실제 PB profile은 AuditGateway가 수행한다
  // (privacy-boost-backend의 handleAuditTransactions → auditLogger.LogAsync).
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
  // 역할까지 실어 보내는 이유: 예치·인출은 한쪽 당사자가 풀이라 비어 있는데, 그
  // 자리를 '—'로 두면 어디서 와서 어디로 갔는지가 사라진다. 화면이 '김민수
  // (지자체지갑)'과 '동네슈퍼 (가맹점 지갑)'을 가려 부르려면 역할이 필요하다.
  const roleOf = new Map(wallets.map((w) => [w.address.toLowerCase(), w.role]));

  // 같은 사건의 온체인 흔적을 붙인다. PB 감사 응답은 트랜잭션 해시를 주지 않으므로
  // (ref는 PB 내부 식별자다) 우리가 제출하며 적어 둔 저널에서 되찾는다.
  //
  // 이 화면의 요점이 "감사자에게는 보이고 바깥에는 안 보인다"인데, 바깥에서 실제로
  // 무엇이 보이는지를 링크로 열어 보여 주지 못하면 주장에 그친다.
  const ops = await q<{
    kind: string; from_addr: string | null; to_addr: string | null;
    amount: string; tx_hash: string | null; created_at: string;
  }>(
    // 'completed'만 세지 않는다. 은닉 전송은 결제 응답이 preconfirmed에서 돌아오고
    // 완료 표시는 뒤따라오는 배경 작업이 하는데, 그 사이(또는 그 작업이 끊긴 뒤)의
    // 줄은 해시를 이미 들고 있으면서도 이 표에서는 '—'로 남았다 — 예치·인출은
    // completed까지 기다렸다 오므로 링크가 붙고 결제만 늘 비어 보인 이유다.
    // 해시가 적혀 있다는 것은 그 트랜잭션이 체인에 나갔다는 뜻이므로 그대로 잇는다.
    `SELECT kind, from_addr, to_addr, amount, tx_hash, created_at
       FROM pb_operations
      WHERE tx_hash IS NOT NULL AND status <> 'failed'`,
  );

  // 한 사건을 어느 쪽 주소로 찾든 걸리도록 양쪽에 색인한다. PB 감사 응답은 보낸
  // 쪽에서 본 줄과 받는 쪽에서 본 줄이 같은 사건을 가리키는데, 상대 계정을 우리
  // 명부에서 찾지 못하면 한쪽이 비어 받는 쪽 주소만 남는다. 한 축만 색인하면
  // 그런 줄은 저널에 해시가 있어도 영영 찾지 못했다.
  const candidates = new Map<string, typeof ops>();
  for (const op of ops) {
    const parties = new Set(
      [op.from_addr, op.to_addr].filter(Boolean).map((a) => a!.toLowerCase()),
    );
    for (const addr of parties) {
      const key = `${op.kind}:${op.amount}:${addr}`;
      (candidates.get(key) ?? candidates.set(key, []).get(key)!).push(op);
    }
  }

  // 한 트랜잭션은 한 사건에만 붙는다. 짝지은 것은 후보에서 빼야 한다 — 그러지 않으면
  // 같은 해시가 여러 줄에 걸리고, 없는 것보다 나쁜 '틀린 링크'가 된다.
  // (실제로 PB 감사 70건 대 저널 46건인데 50건이 붙었다.)
  //
  // 시간 창을 두는 이유: 저널은 demo:reset 때 비워지지만 PB 인덱서는 계정의 전체
  // 이력을 들고 있다. 창이 없으면 몇 달 전 사건이 엉뚱한 최근 트랜잭션을 집어 간다.
  const MATCH_WINDOW_MS = 10 * 60 * 1000;
  const used = new Set<string>();
  const txFor = (e: { kind: string; amount: bigint; from: string | null; to: string | null; at: Date }) => {
    const parties = [e.from, e.to].filter(Boolean).map((a) => a!.toLowerCase());
    const list = parties.flatMap(
      (addr) => candidates.get(`${e.kind}:${String(e.amount)}:${addr}`) ?? [],
    );
    if (!list.length) return null;
    const target = e.at.getTime();
    let best: (typeof ops)[number] | null = null;
    let bestGap = Infinity;
    for (const op of list) {
      if (!op.tx_hash || used.has(op.tx_hash)) continue;
      const gap = Math.abs(+new Date(op.created_at) - target);
      if (gap < bestGap) { best = op; bestGap = gap; }
    }
    if (!best || bestGap > MATCH_WINDOW_MS) return null;
    used.add(best.tx_hash!);
    return best.tx_hash;
  };

  // PB 감사 응답은 노트 단위다. 한 사건이 남긴 여러 노트를 한 줄로 접는다
  // (규칙은 auditFold에 따로 두었다 — 잘못 접으면 진짜 결제가 소리 없이 사라진다).
  const operations = foldNotes(entries);

  // 오래된 것부터 짝지어 소비 순서를 시간 순서와 맞춘다 (entries는 최신순이다).
  // 접힌 노트는 빼고 센다 — 같은 트랜잭션이므로 해시를 따로 먹으면 안 된다. 접기
  // 전에는 쓴 노트 하나하나가 저널의 해시를 집어 가, 정작 그 사건의 줄이 비었다.
  const matched = new Map<string, string | null>();
  for (const { row } of [...operations].sort((a, b) => a.row.at.getTime() - b.row.at.getTime())) {
    matched.set(row.ref, txFor(row));
  }

  const view = (e: {
    ref: string; kind: string; from: string | null; to: string | null;
    amount: bigint; at: Date; memo?: Record<string, string> | null;
  }) => ({
    ref: e.ref,
    kind: e.kind,
    from: e.from,
    fromName: e.from ? (nameOf.get(e.from.toLowerCase()) ?? null) : null,
    fromRole: e.from ? (roleOf.get(e.from.toLowerCase()) ?? null) : null,
    to: e.to,
    toName: e.to ? (nameOf.get(e.to.toLowerCase()) ?? null) : null,
    toRole: e.to ? (roleOf.get(e.to.toLowerCase()) ?? null) : null,
    amount: String(e.amount),
    at: e.at,
    memo: e.memo,
  });

  return operations.map(({ row, parts }) => {
    const hash = matched.get(row.ref) ?? null;
    return {
      ...view(row),
      // 바깥에서 보이는 것. 예치·인출은 지갑 주소와 금액이 그대로 드러나고,
      // 은닉 전송은 트랜잭션 자체는 있으나 풀 컨트랙트 호출로만 보인다.
      tx: hash ? { hash, explorer: explorerTx(hash) } : null,
      // 이 사건이 쓴 노트와 거스름. 접힌 줄이 없으면 빈 배열이다.
      parts: parts.map(view),
    };
  });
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

/**
 * 시스템 전체 이벤트 이력 (운영자 대시보드).
 *
 * 실시간 피드는 화면을 연 뒤에 벌어진 일만 보여 주므로, 새로고침하면 그전 일이
 * 사라진다. 이 조회는 state_events에 남은 '모든 사용자'의 상태 전이를 그대로
 * 읽는다 — 시연 중간에 들어온 사람도 지금까지의 흐름을 처음부터 볼 수 있다.
 *
 * ── 한 건은 한 줄로
 *
 * 상태머신은 외부 호출(체인·프라이버시 풀)마다 '제출됨'을 먼저 적고 결과를
 * 나중에 적는다. 복구 스윕이 어디서 끊겼는지 알아야 하기 때문인데(spec §8.5),
 * 그 덕에 충전 한 건이 표에서는 네 줄이 된다. 운영자가 보고 싶은 단위는 '전이'가
 * 아니라 '일' — 누가 얼마를 충전했고 지금 어디까지 왔는가 — 이므로 엔티티별로
 * 접어서 첫 상태 → 현재 상태 한 줄로 준다. 접힌 단계는 timeline에 그대로 담아
 * 보내므로 감사에 필요한 낱낱의 전이는 하나도 잃지 않는다.
 *
 * 접기는 SQL에서 한다. 페이지를 먼저 자르고 화면에서 묶으면 한 건의 전이가
 * 페이지 경계에 걸쳐 반쪽짜리 줄이 생긴다.
 *
 * 두 가지를 붙여 준다.
 *   1) 누구의 일인가 — transition()은 actor_id를 남기지 않으므로 대상 엔티티에서
 *      거슬러 올라가 이름을 찾는다(충전=본인, 결제·취소=사용자와 가맹점 양쪽).
 *   2) 온체인 흔적 — meta.chain_tx_id로 chain_txs를 이어 해시·블록·가스를 얹고
 *      익스플로러 링크까지 만들어 준다.
 */
export async function eventHistory(limit = 25, offset = 0) {
  // noUncheckedIndexedAccess 때문에 구조 분해로 꺼내면 undefined가 섞인다
  const counted = await q1<{ total: string }>(
    `SELECT count(*)::text AS total
       FROM (SELECT 1 FROM state_events GROUP BY entity_type, entity_id) s`,
  );
  const total = Number(counted?.total ?? 0);
  const rows = await q<any>(
    `WITH grouped AS (
       SELECT e.entity_type, e.entity_id,
              MIN(e.created_at) AS started_at,
              MAX(e.created_at) AS ended_at,
              MAX(e.id)         AS last_id,
              COUNT(*)::int     AS steps,
              (ARRAY_AGG(e.from_status ORDER BY e.id))[1]                AS first_from,
              (ARRAY_AGG(e.to_status   ORDER BY e.id DESC))[1]           AS last_to,
              (ARRAY_AGG(e.meta->>'failure_code' ORDER BY e.id DESC))[1] AS failure_code,
              JSONB_AGG(JSONB_BUILD_OBJECT(
                'at', e.created_at, 'from', e.from_status, 'to', e.to_status,
                'txHash', t.hash, 'blockNumber', t.block_number, 'gasUsed', t.gas_used
              ) ORDER BY e.id) AS timeline
         FROM state_events e
         LEFT JOIN chain_txs t ON t.id = NULLIF(e.meta->>'chain_tx_id', '')::uuid
        GROUP BY e.entity_type, e.entity_id
     )
     SELECT g.entity_type, g.entity_id::text AS entity_id,
            g.started_at, g.ended_at, g.steps, g.first_from, g.last_to,
            g.failure_code, g.timeline,
            -- 그 일의 주인. 정산·출금은 가맹점이 주체이므로 상대가 아니라 주체 칸에 온다
            COALESCE(cu.display_name, pu.display_name, rm.display_name, wm.display_name, xu.display_name) AS actor_name,
            -- 상대가 있는 흐름(결제·취소)만 채워진다
            COALESCE(pm.display_name, xm.display_name) AS party_name,
            COALESCE(c.gross_amount, p.amount, r.amount, w.amount, x.amount)::text AS amount,
            pbop.tx_hash AS pb_tx_hash, pbop.kind AS pb_tx_kind
       FROM grouped g
       LEFT JOIN charges c          ON g.entity_type = 'charges'         AND c.id = g.entity_id
       LEFT JOIN actors  cu         ON cu.id = c.actor_id
       LEFT JOIN payments p         ON g.entity_type = 'payments'        AND p.id = g.entity_id
       LEFT JOIN actors  pu         ON pu.id = p.user_id
       LEFT JOIN actors  pm         ON pm.id = p.merchant_id
       LEFT JOIN redemptions r      ON g.entity_type = 'redemptions'     AND r.id = g.entity_id
       LEFT JOIN actors  rm         ON rm.id = r.merchant_id
       LEFT JOIN withdrawals w      ON g.entity_type = 'withdrawals'     AND w.id = g.entity_id
       LEFT JOIN actors  wm         ON wm.id = w.merchant_id
       LEFT JOIN cancel_requests x  ON g.entity_type = 'cancel_requests' AND x.id = g.entity_id
       LEFT JOIN actors  xu         ON xu.id = x.user_id
       LEFT JOIN actors  xm         ON xm.id = x.merchant_id
       -- 결제·취소의 온체인 흔적은 chain_txs가 아니라 pb_operations에 있다.
       -- 그쪽은 PB(또는 우리 릴레이어)가 풀에 직접 낸 트랜잭션이라 우리 큐를
       -- 거치지 않는다. 그래서 이 표의 '트랜잭션' 칸이 결제·취소에서 늘 비어
       -- 있었다 — 실제로는 체인에 있는데 이어 줄 곳이 없었을 뿐이다.
       -- operation_key가 '{종류}:{엔티티ID}:{동작}'이라 엔티티로 곧장 잇는다.
       LEFT JOIN LATERAL (
         SELECT o.tx_hash, o.kind
           FROM pb_operations o
          WHERE o.tx_hash IS NOT NULL
            AND split_part(o.operation_key, ':', 2) = g.entity_id::text
            AND split_part(o.operation_key, ':', 1) = CASE g.entity_type
                  WHEN 'charges'         THEN 'charge'
                  WHEN 'payments'        THEN 'payment'
                  WHEN 'redemptions'     THEN 'redemption'
                  WHEN 'cancel_requests' THEN 'cancel'
                END
          ORDER BY o.created_at DESC
          LIMIT 1
       ) pbop ON TRUE
      ORDER BY g.last_id DESC
      LIMIT $1 OFFSET $2`,
    [Math.min(limit, 200), Math.max(offset, 0)],
  );

  const withTx = (step: any) =>
    step.txHash
      ? {
          hash: step.txHash,
          blockNumber: step.blockNumber,
          gasUsed: step.gasUsed,
          explorer: explorerTx(step.txHash),
        }
      : null;

  return {
    total,
    events: rows.map((r) => {
      const timeline = (r.timeline ?? []).map((step: any) => ({
        at: step.at,
        from: step.from,
        to: step.to,
        tx: withTx(step),
      }));
      // 접힌 줄에는 마지막 온체인 흔적을 세운다 — 결제·취소처럼 체인 트랜잭션이
      // 여러 번인 흐름에서도 가장 최근 것이 그 건의 현재 상태를 가리킨다.
      // 우리 큐를 거친 것이 없으면 PB가 풀에 낸 트랜잭션으로 대신한다.
      const lastTx = [...timeline].reverse().find((step: any) => step.tx)?.tx
        ?? (r.pb_tx_hash
          ? {
              hash: r.pb_tx_hash,
              blockNumber: null,
              gasUsed: null,
              explorer: explorerTx(r.pb_tx_hash),
              // 풀 트랜잭션임을 화면이 구분해 표시할 수 있게 종류를 함께 준다
              pool: r.pb_tx_kind as 'shield' | 'send' | 'unshield',
            }
          : null);
      return {
        id: `${r.entity_type}:${r.entity_id}`,
        entity: r.entity_type,
        entityId: r.entity_id,
        at: r.ended_at,
        startedAt: r.started_at,
        from: r.first_from,
        to: r.last_to,
        steps: r.steps,
        actor: r.actor_name,
        party: r.party_name,
        amount: r.amount,
        failureCode: r.failure_code ?? null,
        tx: lastTx,
        txCount: timeline.filter((step: any) => step.tx).length,
        timeline,
      };
    }),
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
      // 잔액과 함께 '지금 이 계정이 쓸 수 있는 상태인가'를 같이 읽는다. 콘솔은
      // 명부를 바꾸는 곳이 아니라 상태를 보는 곳이므로 이 값들이 화면의 본문이다.
      const [mkrwPersonal, mkrwGov, openLct, shielded, frozen, kycValid, merchantStatus] =
        await Promise.all([
          krw.read.balanceOf([r.personal]) as Promise<bigint>,
          krw.read.balanceOf([r.gov]) as Promise<bigint>,
          lct.read.balanceOf([r.gov]) as Promise<bigint>,
          // 프라이버시 어댑터는 바깥 서비스다. 그것 하나가 죽었다고 콘솔 전체가
          // 비면 운영자는 명부도 상태도 못 본다 — 모르는 값은 null로 두고 나머지를
          // 살린다 (화면에서는 '—'로 그린다).
          privacy.balanceOf(r.gov).catch(() => null),
          lct.read.frozen([r.gov]) as Promise<boolean>,
          kycRegistry.read.isValid([r.gov]) as Promise<boolean>,
          r.role === 'merchant'
            ? (merchantRegistry.read.merchants([r.gov]) as Promise<
                readonly [number, number, number, bigint]
              >).then((m) => m[2])
            : Promise.resolve(null),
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
        shieldedLct: shielded === null ? null : String(shielded),
        frozen,
        kycValid,
        // 0 None · 1 Active · 2 Suspended · 3 Terminated (MerchantRegistry)
        merchantStatus,
      };
    }),
  );
}
