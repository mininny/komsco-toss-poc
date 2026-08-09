import {
  encodeFunctionData,
  decodeErrorResult,
  type Abi,
  type Hex,
  BaseError,
  ContractFunctionRevertedError,
} from 'viem';
import { pool, q1, exec, withAdvisoryLock } from '../db/index.ts';
import { ALL_ABIS, publicClient, RELAYERS, walletClients, type RelayerName } from './client.ts';
import { logger } from '../lib/logger.ts';

export interface SubmitArgs {
  relayer: RelayerName;
  to: Hex;
  abi: Abi | readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  label: string;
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
  const account = RELAYERS[a.relayer];
  const data = encodeFunctionData({
    abi: a.abi as Abi,
    functionName: a.functionName,
    args: a.args as unknown[],
  });

  // 사전 시뮬레이션 — revert를 트랜잭션 낭비 없이 먼저 잡는다
  try {
    await publicClient.simulateContract({
      address: a.to,
      abi: a.abi as Abi,
      functionName: a.functionName,
      args: a.args as unknown[],
      account,
    });
  } catch (e) {
    throw toChainRevert(e);
  }

  const { txId, hash } = await withAdvisoryLock(`relayer:${a.relayer}`, async () => {
    const nonce = await allocateNonce(a.relayer, account.address);
    const row = await q1<{ id: string }>(
      `INSERT INTO chain_txs (relayer, nonce, to_addr, data, status, label)
       VALUES ($1,$2,$3,$4,'queued',$5) RETURNING id`,
      [a.relayer, String(nonce), a.to, data, a.label],
    );
    const id = row!.id;

    try {
      const h = await walletClients[a.relayer].sendTransaction({
        account,
        chain: null,
        to: a.to,
        data,
        nonce,
      });
      await exec(`UPDATE chain_txs SET status='sent', hash=$2, attempts=attempts+1,
                  updated_at=now() WHERE id=$1`, [id, h]);
      return { txId: id, hash: h };
    } catch (e) {
      await exec(
        `UPDATE chain_txs SET status='dropped', revert_reason=$2, updated_at=now() WHERE id=$1`,
        [id, String((e as Error).message).slice(0, 500)],
      );
      // nonce를 소비하지 못했으므로 되돌린다
      await exec(`UPDATE relayer_nonces SET next_nonce=$2 WHERE relayer=$1`, [
        a.relayer,
        String(nonce),
      ]);
      throw e;
    }
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });

  if (receipt.status === 'reverted') {
    await exec(
      `UPDATE chain_txs SET status='reverted', gas_used=$2, updated_at=now() WHERE id=$1`,
      [txId, String(receipt.gasUsed)],
    );
    throw new ChainRevert(undefined, undefined, `tx reverted: ${hash}`);
  }

  await exec(
    `UPDATE chain_txs SET status='mined', gas_used=$2, eff_gas_price=$3, updated_at=now()
     WHERE id=$1`,
    [txId, String(receipt.gasUsed), String(receipt.effectiveGasPrice)],
  );

  logger.info(
    { label: a.label, hash, gasUsed: String(receipt.gasUsed) },
    'tx mined',
  );

  return {
    txId,
    hash,
    gasUsed: receipt.gasUsed,
    effectiveGasPrice: receipt.effectiveGasPrice,
    blockNumber: receipt.blockNumber,
  };
}

/**
 * nonce 할당. 절대 건너뛰지 않는다.
 * 부팅 시 및 최초 사용 시 체인의 pending count로 재동기화한다.
 */
async function allocateNonce(relayer: RelayerName, address: Hex): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const existing = await c.query<{ next_nonce: string }>(
      `SELECT next_nonce FROM relayer_nonces WHERE relayer=$1 FOR UPDATE`,
      [relayer],
    );
    let next: number;
    if (existing.rowCount === 0) {
      next = await publicClient.getTransactionCount({ address, blockTag: 'pending' });
      await c.query(`INSERT INTO relayer_nonces (relayer, next_nonce) VALUES ($1,$2)`, [
        relayer,
        String(next + 1),
      ]);
    } else {
      next = Number(existing.rows[0]!.next_nonce);
      await c.query(`UPDATE relayer_nonces SET next_nonce=$2 WHERE relayer=$1`, [
        relayer,
        String(next + 1),
      ]);
    }
    await c.query('COMMIT');
    return next;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** 부팅 시 릴레이어 nonce 재동기화 (spec §6.3) */
export async function resyncNonces(): Promise<void> {
  for (const [name, account] of Object.entries(RELAYERS)) {
    const onchain = await publicClient.getTransactionCount({
      address: account.address,
      blockTag: 'pending',
    });
    await exec(
      `INSERT INTO relayer_nonces (relayer, next_nonce) VALUES ($1,$2)
       ON CONFLICT (relayer) DO UPDATE SET next_nonce = EXCLUDED.next_nonce`,
      [name, String(onchain)],
    );
    logger.info({ relayer: name, nonce: onchain }, 'nonce resynced');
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
