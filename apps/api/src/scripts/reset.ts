import { KRWMockAbi, ChakExchangeAbi, LocalCurrencyTokenAbi, SubsidyTreasuryAbi, KYCRegistryAbi } from '@chak/shared';
import type { Address } from '@chak/shared';
import { keccak256, toHex } from 'viem';
import { pool, q, q1, exec } from '../db/index.ts';
import { migrate } from '../db/migrate.ts';
import { config } from '../config.ts';
import { krw, lct, exchange, subsidy, kycRegistry } from '../chain/client.ts';
import { submit, resyncNonces } from '../chain/txQueue.ts';
import { privacy } from '../privacy/index.ts';
import { seed } from './seed.ts';
import { logger } from '../lib/logger.ts';

/**
 * demo:reset (spec §2.5) — 시연 반복 실행용 초기화.
 *
 * 온체인은 되감을 수 없으므로 "잔액을 초기값으로 맞추는" 방식이다.
 * 성공 판정: /admin/metrics 의 I1 게이지가 0 / 0 / delta 0.
 *
 *   1. 앱 테이블 트렁케이트 (actors·wallets 유지 — 지갑 주소 고정)
 *   2. 잔여 LCT 전량 소각
 *      사용자 지자체지갑의 LCT는 redeem이 불가하므로(NotActiveMerchant),
 *      forceTransfer로 회수용 가맹점 지갑에 옮긴 뒤 redeem한다.
 *   3. 사용자 개인지갑 mKRW를 초기값으로 재설정
 *   4. 할인 예산 재편성
 *   5. KYC 갱신 / 동결 해제
 *   6. relayer nonce 재동기화
 */
export async function reset(): Promise<void> {
  await migrate();
  await resyncNonces();

  const wallets = await q<{ address: string; kind: string; role: string; slug: string }>(
    `SELECT w.address, w.kind, a.role, a.slug FROM wallets w JOIN actors a ON a.id=w.actor_id
     WHERE a.role IN ('user','merchant')`,
  );
  const govs = wallets.filter((w) => w.kind === 'gov');
  const merchantGovs = govs.filter((w) => w.role === 'merchant');
  const sink = merchantGovs[0]?.address as Address | undefined;

  // A real PB contract cannot be drained by impersonating the pool address.
  // Materialize every owned note back to its policy-approved government wallet
  // before clearing the operation journal.
  if (privacy.kind === 'pb') {
    for (const w of govs) {
      if ((await lct.read.frozen([w.address as Address])) as boolean) {
        await submit({
          relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
          functionName: 'unfreeze', args: [w.address as Address], label: 'reset:prePbUnfreeze',
        });
      }
      const hidden = await privacy.balanceOf(w.address as Address);
      if (hidden === 0n) continue;
      const pending = await q1<{ operation_key: string }>(
        `SELECT operation_key FROM pb_operations
         WHERE kind='unshield' AND to_addr=$1 AND operation_key LIKE 'reset:pb:%'
           AND status<>'completed' ORDER BY created_at DESC LIMIT 1`,
        [w.address.toLowerCase()],
      );
      const operationKey = pending?.operation_key ??
        `reset:pb:${w.address.toLowerCase()}:${Date.now()}`;
      await privacy.unshield(w.address as Address, hidden, operationKey);
    }
  }

  // ── 1. 앱 테이블 초기화 ──────────────────────────────────────────
  await exec(`TRUNCATE cancel_requests, payments, qr_codes, redemptions, withdrawals, charges,
              idempotency_keys, state_events, outbox, latency_samples, audit_reads,
              recovery_jobs, shielded_entries, shielded_balances, pb_operations, chain_txs
              RESTART IDENTITY CASCADE`);
  logger.info('app tables truncated');

  // ── 2. 잔여 LCT 전량 소각 ───────────────────────────────────────
  // forceTransfer는 동결된 출발지만 허용한다. 먼저 목적지와 전체 지갑을 해제해
  // pool drain이 정책 훅을 통과하게 한 뒤, 회수할 출발지만 다시 동결한다.
  for (const w of govs) {
    if ((await lct.read.frozen([w.address as Address])) as boolean) {
      await submit({
        relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
        functionName: 'unfreeze', args: [w.address as Address], label: 'reset:preUnfreeze',
      });
    }
  }

  // 2a. 풀에 있는 LCT를 원소유자 대신 회수 지갑으로 인출
  const poolBal = (await lct.read.balanceOf([config.addr.privacyPool])) as bigint;
  if (poolBal > 0n && sink && privacy.kind === 'mock') {
    await submit({
      relayer: 'pbRelayer', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
      functionName: 'transfer', args: [sink, poolBal], label: 'reset:unshield',
    });
    logger.info({ amount: String(poolBal) }, 'pool drained to sink merchant');
  } else if (poolBal > 0n && privacy.kind === 'pb') {
    throw new Error(`PB pool still holds ${poolBal} LCT after account unshield; check PB fees/in-flight notes`);
  }

  // 2b. 각 지갑의 공개 LCT를 회수 지갑으로 모은다
  for (const w of govs) {
    const bal = (await lct.read.balanceOf([w.address as Address])) as bigint;
    if (bal === 0n || w.address === sink) continue;
    await submit({
      relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
      functionName: 'freeze', args: [w.address as Address], label: 'reset:freeze',
    });
    await submit({
      relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
      functionName: 'forceTransfer',
      args: [w.address as Address, sink!, bal, 'demo reset'],
      label: 'reset:forceTransfer',
    });
  }

  // 2c. 회수 지갑에서 전량 redeem → LCT 소각, mKRW 수령
  if (sink) {
    const bal = (await lct.read.balanceOf([sink])) as bigint;
    if (bal > 0n) {
      await submit({
        relayer: 'relayerA', to: config.addr.exchange, abi: ChakExchangeAbi,
        functionName: 'redeem',
        args: [sink, bal, keccak256(toHex(`reset-${Date.now()}`))],
        label: 'reset:redeem',
      });
      logger.info({ amount: String(bal) }, 'LCT burned');
    }
  }

  // ── 3~4. mKRW 잔액 재설정 ───────────────────────────────────────
  for (const w of wallets) {
    const target =
      w.kind === 'personal' && w.role === 'user' ? config.demo.initialMkrw : 0n;
    const bal = (await krw.read.balanceOf([w.address as Address])) as bigint;
    if (bal > target) {
      await submit({
        relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
        functionName: 'burnFrom', args: [w.address as Address, bal - target],
        label: 'reset:burn',
      });
    } else if (bal < target) {
      await submit({
        relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
        functionName: 'mint', args: [w.address as Address, target - bal],
        label: 'reset:mint',
      });
    }
  }

  // 할인 예산 재편성
  const budget = (await subsidy.read.available()) as bigint;
  if (budget < config.demo.subsidyBudget) {
    const need = config.demo.subsidyBudget - budget;
    const opAddr = config.addr.operator;
    await submit({
      relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
      functionName: 'mint', args: [opAddr, need], label: 'reset:mintBudget',
    });
    await submit({
      relayer: 'operator', to: config.addr.krw, abi: KRWMockAbi,
      functionName: 'approve', args: [config.addr.subsidy, need], label: 'reset:approve',
    });
    await submit({
      relayer: 'operator', to: config.addr.subsidy, abi: SubsidyTreasuryAbi,
      functionName: 'fund', args: [need], label: 'reset:fund',
    });
  }

  // ── 5. KYC 갱신 / 동결 해제 ─────────────────────────────────────
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 365 * 24 * 3600);
  for (const w of govs) {
    if (w.role === 'user') {
      const valid = (await kycRegistry.read.isValid([w.address as Address])) as boolean;
      if (!valid) {
        await submit({
          relayer: 'operator', to: config.addr.kyc, abi: KYCRegistryAbi,
          functionName: 'setKYC', args: [w.address as Address, expiry], label: 'reset:kyc',
        });
      }
    }
    const frozen = (await lct.read.frozen([w.address as Address])) as boolean;
    if (frozen) {
      await submit({
        relayer: 'operator', to: config.addr.lct, abi: LocalCurrencyTokenAbi,
        functionName: 'unfreeze', args: [w.address as Address], label: 'reset:unfreeze',
      });
    }
  }

  // ── 6. 런타임 생성 계정 정리 ────────────────────────────────────
  //
  // 로그인 화면에서 만든 계정(slug: user-xxxxxx / merchant-xxxxxx)은 시연이
  // 반복될수록 쌓인다. 잔액은 위에서 이미 회수됐으므로 여기서 명부만 지우면
  // 로그인 목록이 페르소나 9인으로 되돌아간다. 시드 계정은 slug에 하이픈이
  // 없으므로 패턴만으로 안전하게 구분된다.
  const removed = await exec(`DELETE FROM actors WHERE slug LIKE 'user-%' OR slug LIKE 'merchant-%'`);
  if (removed > 0) logger.info({ removed }, 'runtime-created actors removed');
  await exec(
    `DELETE FROM pb_accounts p
     WHERE NOT EXISTS (
       SELECT 1 FROM wallets w WHERE w.kind='gov' AND lower(w.address)=p.owner
     )`,
  );

  // ── 7. 재시딩 + 검증 ────────────────────────────────────────────
  await seed();

  const [collateral, issued] = await Promise.all([
    exchange.read.collateral() as Promise<bigint>,
    exchange.read.issued() as Promise<bigint>,
  ]);
  const shielded = await privacy.totalShielded();

  logger.info(
    { collateral: String(collateral), issued: String(issued), shielded: String(shielded) },
    'reset complete',
  );

  if (collateral !== issued) {
    throw new Error(`I1 violated after reset: ${collateral} != ${issued}`);
  }
  console.log(`\n✓ reset 완료 — I1 담보 ${collateral} == 발행 ${issued} (delta 0)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  reset()
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
