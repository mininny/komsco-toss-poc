import {
  ChakExchangeAbi,
  KRWMockAbi,
  KYCRegistryAbi,
  LocalCurrencyTokenAbi,
  MerchantRegistryAbi,
  SubsidyTreasuryAbi,
} from '@chak/shared';
import type { Address } from '@chak/shared';
import { keccak256, toHex, zeroAddress } from 'viem';
import { q, q1, exec } from '../db/index.ts';
import { config } from '../config.ts';
import { submit } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import {
  exchange,
  krw,
  lct,
  subsidy,
  kycRegistry,
  merchantRegistry,
  explorerAddress,
  explorerTx,
} from '../chain/client.ts';
import { AppError } from '../lib/errors.ts';
import { foldNotes } from './auditFold.ts';
import { realTxHashSql } from '../privacy/txHash.ts';

/**
 * Operator console (spec §10.6, §14).
 */

// ─── Metrics ────────────────────────────────────────────────────────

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
    // I1 — collateral invariant. On-chain evidence for the "reconciliation disappears" claim.
    collateral: {
      exchangeMkrw: String(collateral),
      lctTotalSupply: String(issued),
      delta: String(collateral - issued),
      ok: collateral === issued,
    },
    // I3 — pool holdings == sum of shielded balances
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

// ─── Audit view (spec §7.5) ─────────────────────────────────────────

export async function auditView(target: Address | null, from?: Date, to?: Date) {
  const entries = await privacy.auditDecrypt(config.addr.auditor, target, { from, to });

  // Every read is recorded — even the Mock profile returns plaintext only after the
  // auditor EOA writes on-chain evidence itself. The real PB profile does this in
  // AuditGateway (privacy-boost-backend handleAuditTransactions → auditLogger.LogAsync).
  const read = await q1<{ id: string }>(
    `INSERT INTO audit_reads (auditor, target, range_from, range_to)
     VALUES ($1,$2,$3,$4) RETURNING id::text`,
    [config.addr.auditor, target, from ?? null, to ?? null],
  );
  if (privacy.kind === 'mock') {
    const digest = keccak256(
      toHex(
        JSON.stringify(entries, (_key, value) =>
          typeof value === 'bigint' ? String(value) : value,
        ),
      ),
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

  // Address → persona name (plaintext-level read)
  const wallets = await q<{ address: string; display_name: string; role: string }>(
    `SELECT w.address, a.display_name, a.role FROM wallets w JOIN actors a ON a.id=w.actor_id`,
  );
  const nameOf = new Map(wallets.map((w) => [w.address.toLowerCase(), w.display_name]));
  // Roles ride along because shield/unshield leave one party empty (it is the pool),
  // and rendering that as '—' loses where the funds came from and went. The UI needs
  // the role to tell a user's gov wallet from a merchant's settlement wallet.
  const roleOf = new Map(wallets.map((w) => [w.address.toLowerCase(), w.role]));

  // Attach the on-chain trace for the same event. PB's audit response carries no
  // transaction hash (ref is a PB-internal id), so recover it from the journal written
  // at submit time. This screen's whole point — "visible to the auditor, invisible
  // outside" — stays an assertion without a link to what outsiders actually see.
  const ops = await q<{
    kind: string;
    from_addr: string | null;
    to_addr: string | null;
    amount: string;
    tx_hash: string | null;
    created_at: string;
  }>(
    // Not filtered to 'completed'. A shielded transfer returns at preconfirmed and a
    // background job marks it complete, so rows in between (or after that job died)
    // held a hash yet still showed '—' here — which is why shield/unshield got links
    // and payments never did. A recorded hash means the transaction reached the chain.
    `SELECT kind, from_addr, to_addr, amount, tx_hash, created_at
       FROM pb_operations
      WHERE ${realTxHashSql()} AND status <> 'failed'`,
  );

  // Index by both parties so an event is found from either address. PB reports the
  // sender's view and the receiver's view of one event, and when the counterparty is
  // not in our directory one side is blank. Indexing on a single axis left those rows
  // unmatchable even though the journal held their hash.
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

  // One transaction belongs to one event, so consume candidates as they are matched —
  // otherwise the same hash lands on several rows, and a wrong link is worse than none.
  // (Observed: 70 PB audit entries against 46 journal rows produced 50 matches.)
  //
  // The time window exists because demo:reset empties the journal while the PB indexer
  // keeps an account's full history; without it a months-old event grabs an unrelated
  // recent transaction.
  const MATCH_WINDOW_MS = 10 * 60 * 1000;
  const used = new Set<string>();
  const txFor = (e: {
    kind: string;
    amount: bigint;
    from: string | null;
    to: string | null;
    at: Date;
  }) => {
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
      if (gap < bestGap) {
        best = op;
        bestGap = gap;
      }
    }
    if (!best || bestGap > MATCH_WINDOW_MS) return null;
    used.add(best.tx_hash!);
    return best.tx_hash;
  };

  // PB reports per note. Fold the several notes one event leaves into a single row
  // (rules live in auditFold — a wrong fold silently erases a real payment).
  const operations = foldNotes(entries);

  // Match oldest-first so consumption order follows time order (entries are
  // newest-first). Folded notes are excluded: they are the same transaction and must
  // not each eat a hash — before folding, spent notes took the journal's hash and left
  // the event's own row empty.
  const matched = new Map<string, string | null>();
  for (const { row } of [...operations].sort((a, b) => a.row.at.getTime() - b.row.at.getTime())) {
    matched.set(row.ref, txFor(row));
  }

  const view = (e: {
    ref: string;
    kind: string;
    from: string | null;
    to: string | null;
    amount: bigint;
    at: Date;
    memo?: Record<string, string> | null;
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
      // What outsiders see: shield/unshield expose wallet address and amount, while a
      // shielded transfer exists as a transaction but reads only as a pool contract call.
      tx: hash ? { hash, explorer: explorerTx(hash) } : null,
      // Notes spent and change for this event. Empty when nothing was folded.
      parts: parts.map(view),
    };
  });
}

export async function auditReads() {
  return q(`SELECT * FROM audit_reads ORDER BY id DESC LIMIT 100`);
}

// ─── Registry / freeze / recovery ───────────────────────────────────

export async function setKyc(address: Address, expirySec: number, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator',
    to: config.addr.kyc,
    abi: KYCRegistryAbi,
    functionName: 'setKYC',
    args: [address, BigInt(expirySec)],
    label: 'setKYC',
  });
}

export async function revokeKyc(address: Address, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator',
    to: config.addr.kyc,
    abi: KYCRegistryAbi,
    functionName: 'revoke',
    args: [address],
    label: 'revokeKYC',
  });
}

export async function setMerchantStatus(address: Address, status: number, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator',
    to: config.addr.merchant,
    abi: MerchantRegistryAbi,
    functionName: 'setStatus',
    args: [address, status],
    label: 'setMerchantStatus',
  });
}

/**
 * Link gov wallet ↔ personal wallet (spec §4.1).
 *
 * Charging pulls mKRW from the personal wallet and mints LCT to the gov wallet, so the
 * contract must know both belong to the same person. Without the link, charge reverts
 * with PayerNotLinked.
 */
export async function setLinkedPayer(govWallet: Address, payer: Address) {
  return submit({
    relayer: 'operator',
    to: config.addr.exchange,
    abi: ChakExchangeAbi,
    functionName: 'setLinkedPayer',
    args: [govWallet, payer],
    label: 'setLinkedPayer',
  });
}

/** Register a new merchant (spec §10.6) — item 1 of the demo script. */
export async function registerMerchant(
  address: Address,
  regionCode: number,
  businessCode: number,
  operationKey?: string,
) {
  return submit({
    operationKey,
    relayer: 'operator',
    to: config.addr.merchant,
    abi: MerchantRegistryAbi,
    functionName: 'register',
    args: [address, regionCode, businessCode],
    label: 'registerMerchant',
  });
}

/**
 * Fund the discount budget (spec §10.6, §13.3).
 *
 * `SubsidyTreasury.fund` pulls from the caller's wallet, so the operator needs mKRW.
 * Bank transfer (on-ramp) is mocked in the PoC, so whatever is missing gets minted at
 * funding time — in a real system this money arrives from the municipal budget account.
 *
 * Three transactions (mint → approve → fund) run as one request so the console can show
 * "budget exhausted → charge fails → budget funded → charge succeeds" without a break.
 */
export async function fundSubsidy(amount: bigint, operationKey?: string) {
  const operator = config.addr.operator;
  const bal = (await krw.read.balanceOf([operator])) as bigint;
  if (bal < amount) {
    await submit({
      operationKey: operationKey ? `${operationKey}:mint` : undefined,
      relayer: 'operator',
      to: config.addr.krw,
      abi: KRWMockAbi,
      functionName: 'mint',
      args: [operator, amount - bal],
      label: 'subsidyMint',
    });
  }
  await submit({
    operationKey: operationKey ? `${operationKey}:approve` : undefined,
    relayer: 'operator',
    to: config.addr.krw,
    abi: KRWMockAbi,
    functionName: 'approve',
    args: [config.addr.subsidy, amount],
    label: 'subsidyApprove',
  });
  return submit({
    operationKey: operationKey ? `${operationKey}:fund` : undefined,
    relayer: 'operator',
    to: config.addr.subsidy,
    abi: SubsidyTreasuryAbi,
    functionName: 'fund',
    args: [amount],
    label: 'subsidyFund',
  });
}

export async function freeze(address: Address, on: boolean, operationKey?: string) {
  return submit({
    operationKey,
    relayer: 'operator',
    to: config.addr.lct,
    abi: LocalCurrencyTokenAbi,
    functionName: on ? 'freeze' : 'unfreeze',
    args: [address],
    label: on ? 'freeze' : 'unfreeze',
  });
}

/**
 * Forced recovery. If the public balance is short, restore the private balance to open
 * LCT first, then freeze + forceTransfer. The operation key derives from the whole
 * input, so the same request replays safely after a crash at any on-chain step.
 */
export async function forceRecover(
  from: Address,
  to: Address,
  amount: bigint,
  reason: string,
  operationKey?: string,
) {
  const operation =
    operationKey ?? `force-recover:${keccak256(toHex(`${from}:${to}:${amount}:${reason}`))}`;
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
    // unshield is an ordinary LCT transfer, so unfreeze a frozen account for this step only.
    const frozen = (await lct.read.frozen([from])) as boolean;
    if (frozen) await freeze(from, false);
    await privacy.unshield(from, toUnshield, `${operation}:unshield`);
  }
  if (!((await lct.read.frozen([from])) as boolean)) await freeze(from, true);
  const result = await submit({
    operationKey: `${operation}:transfer`,
    relayer: 'operator',
    to: config.addr.lct,
    abi: LocalCurrencyTokenAbi,
    functionName: 'forceTransfer',
    args: [from, to, amount, reason],
    label: 'forceTransfer',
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
    relayer: 'operator',
    to: config.addr.krw,
    abi: KRWMockAbi,
    functionName: 'mint',
    args: [address, amount],
    label: 'onramp',
  });
}

// ─── Cost report (spec §14.3, D9) ───────────────────────────────────

export async function costReport(inputs?: {
  settlementsPerYear?: number;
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

  // Settlement transfers are counted directly rather than derived from
  // 가맹점 수 × 정산일: after tokenization a merchant settles when it wants to,
  // so the count no longer follows from the merchant roster.
  const settlementsPerYear = inputs?.settlementsPerYear ?? 1_200_000;
  const chargesPerYear = inputs?.chargesPerYear ?? 1_200_000;

  const chargeKrw = toKrw(byLabel['charge'] ?? 0);
  const redeemKrw = toKrw(byLabel['redeem'] ?? 0);

  const current = {
    chargeFeeKrw: chargesPerYear * openBankingFeeKrw,
    settlementFeeKrw: settlementsPerYear * firmBankingFeeKrw,
  };
  const tokenized = {
    chargeFeeKrw: Math.round(chargesPerYear * chargeKrw),
    // Both sides are priced on the same count. Holding it fixed is conservative —
    // tokenized settlement is on demand, so the count itself tends to drop too.
    settlementFeeKrw: Math.round(settlementsPerYear * redeemKrw),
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
      inputs: { settlementsPerYear, chargesPerYear },
      current: { ...current, totalKrw: currentTotal },
      tokenized: { ...tokenized, totalKrw: tokenizedTotal },
      savingKrw: currentTotal - tokenizedTotal,
      savingPct: currentTotal
        ? Number((((currentTotal - tokenizedTotal) / currentTotal) * 100).toFixed(2))
        : 0,
    },
  };
}

/**
 * System-wide event history (operator dashboard).
 *
 * The realtime feed only shows what happened after the screen was opened, so a refresh
 * loses everything before it. This reads every actor's state transitions straight from
 * state_events — someone arriving mid-demo still sees the whole flow from the start.
 *
 * ── One operation, one row
 *
 * The state machine writes "submitted" before each external call (chain, privacy pool)
 * and the result after, so the recovery sweep knows where it stopped (spec §8.5) —
 * which turns one charge into four rows. Operators care about the operation, not the
 * transition — who charged how much and where it stands — so rows fold per entity into
 * first status → current status. Every folded step still ships in timeline, so no
 * individual transition is lost for audit.
 *
 * Folding happens in SQL: paginating first and grouping in the UI splits one
 * operation's transitions across a page boundary and leaves half-rows.
 *
 * Two things are joined in:
 *   1) Whose operation it is — transition() records no actor_id, so names are traced
 *      back from the target entity (charge = self, payment/cancel = both the user and
 *      the merchant).
 *   2) The on-chain trace — meta.chain_tx_id joins chain_txs for hash, block and gas,
 *      plus an explorer link.
 */
export async function eventHistory(limit = 25, offset = 0) {
  // Destructuring would admit undefined under noUncheckedIndexedAccess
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
            -- Who owns the operation. Redemption/withdrawal are merchant-driven, so the
            -- merchant belongs in the actor column, not the counterparty one
            COALESCE(cu.display_name, pu.display_name, rm.display_name, wm.display_name, xu.display_name) AS actor_name,
            -- Only flows with a counterparty (payment, cancel) fill this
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
       -- On-chain traces for payment/cancel live in pb_operations, not chain_txs: PB
       -- (or our relayer) submits those to the pool directly, bypassing our queue.
       -- That is why the transaction column was always empty for them — the tx was on
       -- chain, there was just nothing joining it. operation_key is
       -- '{kind}:{entityId}:{action}', so it joins straight to the entity.
       LEFT JOIN LATERAL (
         SELECT o.tx_hash, o.kind
           FROM pb_operations o
          WHERE ${realTxHashSql('o.tx_hash')}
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
      // The folded row shows the last on-chain trace — for multi-transaction flows like
      // payment and cancel, the most recent one reflects the operation's current state.
      // If nothing went through our queue, fall back to PB's pool transaction.
      const lastTx =
        [...timeline].reverse().find((step: any) => step.tx)?.tx ??
        (r.pb_tx_hash
          ? {
              hash: r.pb_tx_hash,
              blockNumber: null,
              gasUsed: null,
              explorer: explorerTx(r.pb_tx_hash),
              // Kind rides along so the UI can mark it as a pool transaction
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
      // Read "is this account usable right now" alongside the balances. The console is
      // for observing state, not editing the registry, so these values are the page body.
      const [mkrwPersonal, mkrwGov, openLct, shielded, frozen, kycValid, merchantStatus] =
        await Promise.all([
          krw.read.balanceOf([r.personal]) as Promise<bigint>,
          krw.read.balanceOf([r.gov]) as Promise<bigint>,
          lct.read.balanceOf([r.gov]) as Promise<bigint>,
          // The privacy adapter is an external service. One outage must not blank the
          // whole console — leave the unknown value null and keep the rest alive (the
          // UI draws it as '—').
          privacy.balanceOf(r.gov).catch(() => null),
          lct.read.frozen([r.gov]) as Promise<boolean>,
          kycRegistry.read.isValid([r.gov]) as Promise<boolean>,
          r.role === 'merchant'
            ? (
                merchantRegistry.read.merchants([r.gov]) as Promise<
                  readonly [number, number, number, bigint]
                >
              ).then((m) => m[2])
            : Promise.resolve(null),
        ]);
      return {
        id: r.id,
        role: r.role,
        name: r.display_name,
        personal: r.personal,
        gov: r.gov,
        // Lets the console open an address straight in the explorer (demo §15.5 item 4)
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
