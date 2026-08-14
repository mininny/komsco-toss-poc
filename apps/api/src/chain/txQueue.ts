import {
  encodeFunctionData,
  decodeErrorResult,
  keccak256,
  parseTransaction,
  type Abi,
  type Hex,
  BaseError,
  ContractFunctionRevertedError,
} from 'viem';
import { randomUUID } from 'node:crypto';
import { pool, q, q1, exec, withAdvisoryLock } from '../db/index.ts';
import { ALL_ABIS, publicClient, RELAYERS, walletClients, type RelayerName } from './client.ts';
import { awaitHead, confirmedHead, noteConfirmedBlock } from './head.ts';
import { logger } from '../lib/logger.ts';
import { recordActivity } from '../realtime/activity.ts';

export interface SubmitArgs {
  /** 도메인 단계마다 안정적인 키. 재시작/중복 worker가 같은 tx로 수렴한다. */
  operationKey?: string;
  relayer: RelayerName;
  to: Hex;
  abi: Abi | readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  label: string;
}

export interface SubmitCallArgs {
  /** Stable domain operation key, with the same replay semantics as submit(). */
  operationKey?: string;
  relayer: RelayerName;
  to: Hex;
  data: Hex;
  value?: bigint;
  label: string;
  /** Optional decoded action name for the human-readable activity feed. */
  functionName?: string;
}

export interface SubmitResult {
  txId: string;
  hash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  blockNumber: bigint;
}

export class ChainRevert extends Error {
  constructor(
    readonly errorName: string | undefined,
    readonly args: readonly unknown[] | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ChainRevert';
  }
}

/** 전송은 영속화됐지만 아직 receipt를 얻지 못했다. 도메인 상태를 failed로 만들면 안 된다. */
export class ChainPending extends Error {
  constructor(readonly txId: string, readonly hash: Hex | null) {
    super(`transaction still pending: ${hash ?? txId}`);
    this.name = 'ChainPending';
  }
}

const OPERATION_LABEL: Record<string, string> = {
  charge: '충전',
  redeem: '정산 상환',
  withdraw: '가맹점 출금',
  cancelBeforeRedeem: '정산 전 결제 취소',
  cancelAfterRedeem: '정산 후 결제 취소',
  pbShieldPull: 'PB 예치 자금 인수',
  pbPoolApproval: 'PB 풀 사용 승인',
  pbShieldDeposit: 'PB 풀 예치',
  shield: '은닉 예치',
  unshield: '은닉 인출',
  auditRead: '감사 조회',
  forceTransfer: '강제 전송',
  onramp: '충전 담보 예치',
  registerMerchant: '가맹점 등록',
  revokeKYC: '실명확인 해제',
  setKYC: '실명확인 등록',
  setLinkedPayer: '결제 계좌 연결',
  setMerchantStatus: '가맹점 상태 변경',
  subsidyApprove: '보조금 사용 승인',
  subsidyFund: '보조금 입금',
  subsidyMint: '보조금 발행',
  permit: '승인 서명',
};

function operationLabel(label: string): string {
  if (OPERATION_LABEL[label]) return OPERATION_LABEL[label];
  if (label.startsWith('reset:')) return `초기화 · ${OPERATION_LABEL[label.slice(6)] ?? label.slice(6)}`;
  return label;
}

interface TxRow {
  id: string;
  operation_key: string | null;
  relayer: RelayerName;
  nonce: string;
  to_addr: Hex;
  data: Hex;
  value: string;
  hash: Hex | null;
  raw_tx: Hex | null;
  status: string;
  attempts: number;
  gas_used: string | null;
  eff_gas_price: string | null;
  block_number: string | null;
  revert_reason: string | null;
  label: string;
}

interface AttemptRow {
  attempt: number;
  hash: Hex;
  raw_tx: Hex;
  sent_at: Date | null;
}

/**
 * 트랜잭션 제출 (spec §6.3, §8.6).
 *
 *   nonce 할당 → chain_txs 기록 → 서명·전송   [릴레이어별 advisory lock 안에서 직렬화]
 *   → receipt 대기                             [lock 밖]
 *
 * 트랜잭션은 전송 전에 반드시 DB에 먼저 기록한다. 크래시해도 어떤 nonce로 무엇을
 * 보냈는지 복원할 수 있어야 하기 때문이다.
 */
export async function submit(a: SubmitArgs): Promise<SubmitResult> {
  const data = encodeFunctionData({
    abi: a.abi as Abi,
    functionName: a.functionName,
    args: a.args as unknown[],
  });

  return submitEncoded({ ...a, data, value: 0n });
}

/** Submit already-encoded calldata (used by wallet-free PB shield payloads). */
export async function submitCall(a: SubmitCallArgs): Promise<SubmitResult> {
  return submitEncoded({ ...a, value: a.value ?? 0n });
}

type EncodedSubmitArgs = SubmitCallArgs & { value: bigint };

async function submitEncoded(a: EncodedSubmitArgs): Promise<SubmitResult> {
  const account = RELAYERS[a.relayer];
  const opLock = a.operationKey ?? `ephemeral:${randomUUID()}`;
  return withAdvisoryLock(`chain-op:${opLock}`, async () => {
    let row = a.operationKey
      ? await q1<TxRow>(`SELECT * FROM chain_txs WHERE operation_key=$1`, [a.operationKey])
      : null;

    if (row) {
      if (
        row.relayer !== a.relayer ||
        row.to_addr.toLowerCase() !== a.to.toLowerCase() ||
        row.data !== a.data ||
        BigInt(row.value) !== a.value
      ) {
        throw new Error(`chain operation key reused with different transaction: ${a.operationKey}`);
      }
      if (row.status === 'mined') {
        recordActivity('contract', `${operationLabel(a.label)} 트랜잭션 확인됨 (재사용)`, {
          operation: a.operationKey,
          action: a.functionName ?? a.label,
          transactionHash: row.hash,
          blockNumber: row.block_number,
        }, 'debug');
        return resultFromRow(row);
      }
      if (row.status === 'reverted') {
        throw new ChainRevert(undefined, undefined, row.revert_reason ?? `tx reverted: ${row.hash}`);
      }
    } else {
      // 새 작업만 사전 시뮬레이션한다. 복구 중에는 이미 체인에 반영되어 같은
      // simulation이 RefAlreadyUsed로 실패할 수 있으므로 다시 돌리면 안 된다.
      await preflight(a, account);
      row = await reserveTransaction(a);
      recordActivity('contract', `${operationLabel(a.label)} 트랜잭션 대기열 등록`, {
        operation: a.operationKey,
        action: a.functionName ?? a.label,
        relayer: a.relayer,
        contract: a.to,
        nonce: row.nonce,
      });
    }

    let attempts = await q<AttemptRow>(
      `SELECT attempt, hash, raw_tx, sent_at FROM chain_tx_attempts
       WHERE chain_tx_id=$1 ORDER BY attempt`,
      [row.id],
    );
    if (attempts.length === 0) {
      attempts = [await prepareAttempt(row, 1)];
    }

    for (const attempt of attempts) {
      if (!attempt.sent_at) await broadcastAttempt(row, attempt);
    }

    // 15초 뒤에도 포함되지 않으면 동일 nonce와 1.25배 fee로 한 번 교체한다.
    let receipt = await findReceipt(row.id, 15_000);
    if (!receipt) {
      const latest = (await q<AttemptRow>(
        `SELECT attempt, hash, raw_tx, sent_at FROM chain_tx_attempts
         WHERE chain_tx_id=$1 ORDER BY attempt DESC LIMIT 1`,
        [row.id],
      ))[0]!;
      const replacement = await prepareAttempt(row, latest.attempt + 1, latest.raw_tx);
      await broadcastAttempt(row, replacement);
      receipt = await findReceipt(row.id, 45_000);
    }

    if (!receipt) {
      const latest = await q1<{ hash: Hex }>(
        `SELECT hash FROM chain_tx_attempts WHERE chain_tx_id=$1 ORDER BY attempt DESC LIMIT 1`,
        [row.id],
      );
      recordActivity('contract', `${operationLabel(a.label)} 트랜잭션 처리 대기 중`, {
        operation: a.operationKey,
        transactionId: row.id,
        transactionHash: latest?.hash ?? null,
      }, 'warn');
      throw new ChainPending(row.id, latest?.hash ?? null);
    }

    const { hash, value } = receipt;
    // 이 블록을 목격했다 — 다음 사전 시뮬레이션은 최소한 여기까지 반영된 뷰에서 돌아야 한다
    noteConfirmedBlock(value.blockNumber);
    if (value.status === 'reverted') {
      await exec(
        `UPDATE chain_txs SET status='reverted', hash=$2, gas_used=$3, block_number=$4,
                 revert_reason=$5, updated_at=now() WHERE id=$1`,
        [row.id, hash, String(value.gasUsed), String(value.blockNumber), `tx reverted: ${hash}`],
      );
      recordActivity('contract', `${operationLabel(a.label)} 트랜잭션 되돌림`, {
        operation: a.operationKey,
        action: a.functionName ?? a.label,
        transactionHash: hash,
        blockNumber: value.blockNumber,
      }, 'error');
      throw new ChainRevert(undefined, undefined, `tx reverted: ${hash}`);
    }

    await exec(
      `UPDATE chain_txs
       SET status='mined', hash=$2, gas_used=$3, eff_gas_price=$4, block_number=$5,
           updated_at=now() WHERE id=$1`,
      [row.id, hash, String(value.gasUsed), String(value.effectiveGasPrice), String(value.blockNumber)],
    );
    recordActivity('contract', `${operationLabel(a.label)} 트랜잭션 확정`, {
      operation: a.operationKey,
      action: a.functionName ?? a.label,
      relayer: a.relayer,
      contract: a.to,
      transactionHash: hash,
      blockNumber: value.blockNumber,
      gasUsed: value.gasUsed,
    });
    logger.info({ activity: false, label: a.label, hash, gasUsed: String(value.gasUsed) }, 'tx mined');
    return {
      txId: row.id,
      hash,
      gasUsed: value.gasUsed,
      effectiveGasPrice: value.effectiveGasPrice,
      blockNumber: value.blockNumber,
    };
  });
}

/**
 * 전송 전 사전 시뮬레이션.
 *
 * 앞 단계에서 확정된 트랜잭션에 기대는 호출이 많다(예: PB 예치는 바로 앞의
 * transferFrom으로 릴레이어가 받은 잔액을 쓴다). 노드 시야가 그 블록에 아직
 * 닿지 않았으면 멀쩡한 호출이 revert로 돌아오므로, 워터마크까지 기다린 뒤에 본다.
 *
 * 그래도 실패하면 한 번 더 본다. RPC 앞에 복제본이 여러 대면 첫 조회가 뒤처진
 * 노드에 닿을 수 있기 때문이다. 진짜 revert는 두 번째에도 그대로 revert이므로
 * 이 재시도가 실패를 숨기지 않는다 — 비용은 200ms뿐이다.
 */
async function preflight(a: EncodedSubmitArgs, account: (typeof RELAYERS)[RelayerName]): Promise<void> {
  const target = confirmedHead();
  const readHead = () => publicClient.getBlockNumber({ cacheTime: 0 });
  const simulate = () => publicClient.call({ account, to: a.to, data: a.data, value: a.value });

  await awaitHead(readHead, target);
  try {
    await simulate();
    return;
  } catch (first) {
    if (target <= 0n) throw toChainRevert(first);
    await new Promise((r) => setTimeout(r, 200));
    await awaitHead(readHead, target, { timeoutMs: 1_000 });
    try {
      await simulate();
    } catch {
      throw toChainRevert(first);
    }
    recordActivity('contract', `${operationLabel(a.label)} 사전 시뮬레이션 재시도 후 통과`, {
      operation: a.operationKey,
      blockNumber: target,
    }, 'debug');
  }
}

async function reserveTransaction(a: EncodedSubmitArgs): Promise<TxRow> {
  const account = RELAYERS[a.relayer];
  return withAdvisoryLock(`relayer:${a.relayer}`, async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const existing = await c.query<{ next_nonce: string }>(
        `SELECT next_nonce FROM relayer_nonces WHERE relayer=$1 FOR UPDATE`, [a.relayer],
      );
      const chainNonce = await publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
      const nonce = Math.max(chainNonce, Number(existing.rows[0]?.next_nonce ?? chainNonce));
      await c.query(
        `INSERT INTO relayer_nonces (relayer, next_nonce) VALUES ($1,$2)
         ON CONFLICT (relayer) DO UPDATE SET next_nonce=EXCLUDED.next_nonce`,
        [a.relayer, String(nonce + 1)],
      );
      const inserted = await c.query<TxRow>(
        `INSERT INTO chain_txs
           (operation_key, relayer, nonce, to_addr, data, value, status, label)
         VALUES ($1,$2,$3,$4,$5,$6,'queued',$7) RETURNING *`,
        [a.operationKey ?? null, a.relayer, String(nonce), a.to, a.data, String(a.value), a.label],
      );
      await c.query('COMMIT');
      return inserted.rows[0]!;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  });
}

async function prepareAttempt(row: TxRow, attempt: number, replaces?: Hex): Promise<AttemptRow> {
  const account = RELAYERS[row.relayer];
  let raw: Hex;
  if (!replaces) {
    const request = await walletClients[row.relayer].prepareTransactionRequest({
      account,
      chain: null,
      to: row.to_addr,
      data: row.data,
      value: BigInt(row.value),
      nonce: Number(row.nonce),
    });
    raw = (await account.signTransaction(request as any)) as Hex;
  } else {
    const old = parseTransaction(replaces);
    const bump = (v: bigint | undefined) => (v === undefined ? undefined : (v * 125n) / 100n + 1n);
    const request: any = {
      chainId: old.chainId,
      nonce: old.nonce,
      gas: old.gas,
      to: old.to,
      value: old.value,
      data: old.data,
      type: old.type,
      accessList: old.accessList,
    };
    if (old.maxFeePerGas !== undefined) {
      request.maxFeePerGas = bump(old.maxFeePerGas);
      request.maxPriorityFeePerGas = bump(old.maxPriorityFeePerGas);
    } else {
      request.gasPrice = bump(old.gasPrice);
    }
    raw = (await account.signTransaction(request)) as Hex;
  }
  const hash = keccak256(raw);
  const inserted = await q1<AttemptRow>(
    `INSERT INTO chain_tx_attempts (chain_tx_id, attempt, hash, raw_tx)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (chain_tx_id, attempt) DO UPDATE SET hash=EXCLUDED.hash, raw_tx=EXCLUDED.raw_tx
     RETURNING attempt, hash, raw_tx, sent_at`,
    [row.id, attempt, hash, raw],
  );
  await exec(
    `UPDATE chain_txs SET hash=$2, raw_tx=$3, attempts=GREATEST(attempts,$4), updated_at=now()
     WHERE id=$1`,
    [row.id, hash, raw, attempt],
  );
  return inserted!;
}

async function broadcastAttempt(row: TxRow, attempt: AttemptRow): Promise<void> {
  try {
    await publicClient.sendRawTransaction({ serializedTransaction: attempt.raw_tx });
  } catch (e: any) {
    const message = String(e?.shortMessage ?? e?.message ?? e).toLowerCase();
    // 재시작 뒤 같은 원문을 다시 보내면 노드가 이미 보유/채굴했다는 응답을 줄 수 있다.
    if (!message.includes('already known') && !message.includes('nonce too low')) {
      recordActivity('contract', `${operationLabel(row.label)} 트랜잭션 브로드캐스트 지연`, {
        transactionId: row.id,
        transactionHash: attempt.hash,
        attempt: attempt.attempt,
        error: e,
      }, 'warn');
      logger.warn({ activity: false, err: e, txId: row.id, hash: attempt.hash }, 'raw transaction broadcast deferred');
      throw new ChainPending(row.id, attempt.hash);
    }
  }
  await exec(
    `UPDATE chain_tx_attempts SET sent_at=COALESCE(sent_at,now())
     WHERE chain_tx_id=$1 AND attempt=$2`,
    [row.id, attempt.attempt],
  );
  await exec(`UPDATE chain_txs SET status='sent', updated_at=now() WHERE id=$1`, [row.id]);
  recordActivity('contract', `${operationLabel(row.label)} 트랜잭션 브로드캐스트`, {
    operation: row.operation_key,
    relayer: row.relayer,
    transactionId: row.id,
    transactionHash: attempt.hash,
    attempt: attempt.attempt,
    nonce: row.nonce,
  });
}

async function findReceipt(txId: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const attempts = await q<{ hash: Hex }>(
      `SELECT hash FROM chain_tx_attempts WHERE chain_tx_id=$1 ORDER BY attempt DESC`, [txId],
    );
    for (const a of attempts) {
      try {
        const value = await publicClient.getTransactionReceipt({ hash: a.hash });
        return { hash: a.hash, value };
      } catch {
        // 아직 미채굴
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

function resultFromRow(row: TxRow): SubmitResult {
  if (!row.hash || row.gas_used === null || row.eff_gas_price === null || row.block_number === null) {
    throw new Error(`mined transaction is missing receipt fields: ${row.id}`);
  }
  return {
    txId: row.id,
    hash: row.hash,
    gasUsed: BigInt(row.gas_used),
    effectiveGasPrice: BigInt(row.eff_gas_price),
    blockNumber: BigInt(row.block_number),
  };
}

/** 부팅 시 릴레이어 nonce 재동기화 (spec §6.3) */
export async function resyncNonces(): Promise<void> {
  for (const [name, account] of Object.entries(RELAYERS)) {
    const onchain = await publicClient.getTransactionCount({
      address: account.address,
      blockTag: 'pending',
    });
    const reserved = await q1<{ next: string | null }>(
      `SELECT (MAX(nonce) + 1)::text AS next FROM chain_txs
       WHERE relayer=$1 AND nonce IS NOT NULL AND status <> 'dropped'`,
      [name],
    );
    const next = Math.max(onchain, Number(reserved?.next ?? onchain));
    await exec(
      `INSERT INTO relayer_nonces (relayer, next_nonce) VALUES ($1,$2)
       ON CONFLICT (relayer) DO UPDATE SET next_nonce = EXCLUDED.next_nonce`,
      [name, String(next)],
    );
    logger.info({ relayer: name, nonce: next, onchain }, 'nonce resynced');
  }
}

/** viem 에러에서 커스텀 에러 이름을 추출한다 */
export function toChainRevert(e: unknown): ChainRevert {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as
      | ContractFunctionRevertedError
      | undefined;
    if (reverted?.data?.errorName) {
      return new ChainRevert(reverted.data.errorName, reverted.data.args, e.shortMessage);
    }
    // raw data가 있으면 전 컨트랙트 ABI로 디코딩 시도
    const raw = (e as any)?.cause?.data ?? (e as any)?.data;
    if (typeof raw === 'string' && raw.startsWith('0x') && raw.length >= 10) {
      try {
        const d = decodeErrorResult({ abi: ALL_ABIS as unknown as Abi, data: raw as Hex });
        return new ChainRevert(d.errorName, d.args as unknown[], e.shortMessage);
      } catch {
        /* fallthrough */
      }
    }
    return new ChainRevert(undefined, undefined, e.shortMessage);
  }
  return new ChainRevert(undefined, undefined, String((e as Error)?.message ?? e));
}
