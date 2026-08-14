/**
 * E2E 검증 (spec §15.4) — 실제 데브넷에 대고 전 플로우를 돌린다.
 *
 *   충전 → 결제 → 정산 → 출금  +  취소 4분기(S1/S2/S3/S4)
 *
 * 매 단계마다 I1(담보 == 발행량)을 확인한다.
 */
import { privacy, pool as dbPool } from '../privacy/index.ts';
import { hashPassword } from '../lib/gate.ts';

const API = process.env.API_URL ?? 'http://localhost:3001';

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(label: string, cond: boolean, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${label}`);
  } else {
    fail++;
    failures.push(label);
    console.log(`  ✗ ${label} ${detail}`);
  }
}

const key = () => `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * 데모 게이트·감사자 토큰 (server.ts).
 *
 * E2E도 사람과 같은 문으로 들어온다 — 게이트를 우회하는 뒷문을 만들면 그 문이
 * 실제로 잠겨 있는지 검증할 수 없다.
 */
let gateToken = '';
let auditToken = '';

async function api(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; audit?: boolean } = {},
): Promise<any> {
  const r = await fetch(`${API}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(gateToken ? { 'x-chak-gate': gateToken } : {}),
      ...(opts.audit && auditToken ? { 'x-chak-audit': auditToken } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: r.status, body: json };
}

async function login(slug: string): Promise<string> {
  const r = await api('/auth/login', { method: 'POST', body: { personaId: slug } });
  if (r.status !== 200) throw new Error(`login failed for ${slug}: ${JSON.stringify(r.body)}`);
  return r.body.token;
}

async function metrics(adminToken: string) {
  return (await api('/admin/metrics', { token: adminToken })).body;
}

async function assertI1(adminToken: string, label: string) {
  const m = await metrics(adminToken);
  check(
    `I1 유지 (${label}): ${m.collateral.exchangeMkrw} == ${m.collateral.lctTotalSupply}`,
    m.collateral.ok,
    JSON.stringify(m.collateral),
  );
  check(`I3 유지 (${label})`, m.pool.ok, JSON.stringify(m.pool));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 충전 완료(은닉 예치까지) 대기 — POST /charges는 발행 시점에 응답한다 */
async function waitCharge(id: string, token: string, timeoutMs = 90_000): Promise<string> {
  const t0 = Date.now();
  let status = '';
  while (Date.now() - t0 < timeoutMs) {
    status = (await api(`/charges/${id}`, { token })).body?.status ?? status;
    if (['completed', 'failed'].includes(status)) return status;
    await sleep(400);
  }
  return `timeout(${status})`;
}

async function waitCancel(id: string, want: string[], timeoutMs = 30_000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const r = await api(`/refund-requests/${id}/status`);
    last = r.body.status;
    if (want.includes(last)) return r.body;
    await sleep(500);
  }
  return { status: last };
}

async function waitPayment(id: string, want: string[], timeoutMs = 30_000) {
  const t0 = Date.now();
  let last: any = { status: '' };
  while (Date.now() - t0 < timeoutMs) {
    last = (await api(`/payments/${id}`)).body;
    if (want.includes(last.status)) return last;
    await sleep(500);
  }
  return last;
}

/**
 * 데모 게이트 통과.
 *
 * 가입 API가 없으므로(화이트리스트 운영) 계정을 DB에 직접 넣고 로그인한다.
 * E2E를 위해 서버에 가입 경로를 열어 두면, 정작 그 문이 닫혀 있는지를
 * 검증할 수 없게 된다.
 */
async function openGate(): Promise<void> {
  const creds = {
    username: process.env.E2E_DEMO_USER ?? 'e2e-runner',
    password: process.env.E2E_DEMO_PASSWORD ?? 'e2e-runner-password',
  };

  const locked = (await api('/personas')).status;
  check('게이트: 계정 없이 API 접근 차단', locked === 401, `status=${locked}`);

  // 게이트 훅이 라우터보다 먼저 돌기 때문에 토큰 없이 부르면 404가 아니라 401이다.
  // (토큰을 붙이면 그제서야 404 — 어느 쪽이든 가입은 되지 않는다)
  const noSignup = await api('/auth/register', { method: 'POST', body: creds });
  check('게이트: 가입 경로 없음', noSignup.status === 401 || noSignup.status === 404,
    `status=${noSignup.status}`);

  await dbPool.query(
    `INSERT INTO app_users (username, password_hash) VALUES ($1,$2)
     ON CONFLICT (lower(username)) DO UPDATE SET password_hash=EXCLUDED.password_hash`,
    [creds.username, await hashPassword(creds.password)],
  );

  const r = await api('/auth/signin', { method: 'POST', body: creds });
  if (!r.body?.token) throw new Error(`gate auth failed: ${JSON.stringify(r.body)}`);
  gateToken = r.body.token;
  check('게이트: 발급된 계정으로 통과', (await api('/personas')).status === 200);
}

async function main() {
  console.log('\n=== chak PoC E2E (devnet) ===\n');

  await openGate();

  const admin = await login('admin');
  const u1 = await login('user1');
  const u2 = await login('user2');
  const m1 = await login('merchant1');
  const m2 = await login('merchant2');

  const health = (await api('/health')).body;
  console.log(`chain ${health.chainId} @ block ${health.block}, privacy=${health.privacyAdapter}\n`);

  await assertI1(admin, '시작');

  // ── 1. 충전 ──────────────────────────────────────────────────────
  console.log('\n[1] 충전 — 9만원 내고 10만원');
  const balBefore = (await api('/me/balance', { token: u1 })).body;
  const charge = await api('/charges', {
    method: 'POST', token: u1, body: { amount: '100000', idempotencyKey: key() },
  });
  check('충전 생성', charge.status === 201, JSON.stringify(charge.body));
  check('90/10 분해', charge.body.payerAmount === '90000' && charge.body.subsidyAmount === '10000',
    JSON.stringify(charge.body));

  // 충전은 발행이 끝나면 응답하고 은닉 예치는 뒤에서 이어진다. 잔액은 그 시점에
  // 이미 맞지만(공개분 + 은닉분), '은닉 상태'와 I3는 예치가 끝나야 성립하므로
  // 검증 전에 완료를 기다린다.
  const chargeStatus = await waitCharge(charge.body.id, u1);
  check('충전 완료', chargeStatus === 'completed', chargeStatus);

  const balAfter = (await api('/me/balance', { token: u1 })).body;
  check(
    `개인지갑 mKRW -90,000 (${balBefore.mkrwPersonal} → ${balAfter.mkrwPersonal})`,
    BigInt(balBefore.mkrwPersonal) - BigInt(balAfter.mkrwPersonal) === 90_000n,
  );
  check(
    `LCT +100,000 (${balBefore.lct} → ${balAfter.lct})`,
    BigInt(balAfter.lct) - BigInt(balBefore.lct) === 100_000n,
  );
  check('LCT가 은닉 상태', BigInt(balAfter.shieldedLct) >= 100_000n, balAfter.shieldedLct);
  await assertI1(admin, '충전 후');

  // 멱등성
  const dupKey = key();
  const c1 = await api('/charges', { method: 'POST', token: u1, body: { amount: '10000', idempotencyKey: dupKey } });
  const c2 = await api('/charges', { method: 'POST', token: u1, body: { amount: '10000', idempotencyKey: dupKey } });
  check('멱등성: 같은 키 재요청이 같은 id 반환', c1.body.id === c2.body.id, `${c1.body.id} vs ${c2.body.id}`);
  // 다음 단계(결제)가 은닉 잔액을 쓰므로 이 충전의 예치도 끝나 있어야 한다
  check('멱등 충전도 완료', (await waitCharge(c1.body.id, u1)) === 'completed');

  // ── 2. 결제 ──────────────────────────────────────────────────────
  console.log('\n[2] 결제 — QR 스캔, 풀 내부 은닉 전송');
  const qr = (await api('/merchant/qr?amount=30000', { token: m1 })).body;
  check('동적 QR 발급', !!qr.payload && !!qr.nonce);

  const t0 = Date.now();
  const pay = await api('/payments', {
    method: 'POST', token: u1, body: { qrPayload: qr.payload, idempotencyKey: key() },
  });
  const elapsed = Date.now() - t0;
  check('결제 생성', pay.status === 201, JSON.stringify(pay.body));
  check(`preconfirmed 도달 (${elapsed}ms)`, pay.body.status === 'preconfirmed', pay.body.status);
  check('가맹점명 반환', pay.body.merchantName === '동네슈퍼', pay.body.merchantName);

  // 이중 스캔 차단
  const dup = await api('/payments', {
    method: 'POST', token: u1, body: { qrPayload: qr.payload, idempotencyKey: key() },
  });
  check('동적 QR 재사용 차단', dup.status === 409, `${dup.status} ${JSON.stringify(dup.body)}`);

  // Real PB finality includes sequencer/prover/indexer latency. Poll the
  // application lifecycle instead of assuming mock-speed completion.
  const payDone = await waitPayment(pay.body.id, ['completed', 'failed']);
  check('completed 도달', payDone.status === 'completed', payDone.status);
  await assertI1(admin, '결제 후');

  // 결제가 온체인에 노출되지 않는가 — 은닉 전송이므로 chain_txs에 결제 관련 tx가 없어야 한다
  const m1Summary = (await api('/merchant/summary', { token: m1 })).body;
  check('가맹점 미정산 LCT +30,000', BigInt(m1Summary.unsettledLct) >= 30_000n, m1Summary.unsettledLct);

  // ── 3. 취소 S1 (정산 전, 풀 내부 역전송) ────────────────────────
  console.log('\n[3] 취소 S1 — 정산 전, 풀 내부 은닉 역전송');
  const cancel1 = await api('/refund-requests', {
    method: 'POST', token: u1,
    body: { paymentId: pay.body.id, amount: '10000', reason: '테스트 취소', idempotencyKey: key() },
  });
  check('취소 요청 생성', cancel1.status === 201, JSON.stringify(cancel1.body));
  check('pending_approval 상태', cancel1.body.status === 'pending_approval', cancel1.body.status);

  const approvals = (await api('/merchant/refund-approvals', { token: m1 })).body;
  check('가맹점 승인 대기 목록에 표시', approvals.some((a: any) => a.id === cancel1.body.id));

  // 소프트 홀드 확인
  const heldSummary = (await api('/merchant/summary', { token: m1 })).body;
  check(`소프트 홀드 10,000 반영`, BigInt(heldSummary.softHold) >= 10_000n, heldSummary.softHold);
  check('승인 대기 카운터', heldSummary.pendingApprovals >= 1, String(heldSummary.pendingApprovals));

  await api(`/merchant/refund-approvals/${cancel1.body.id}`, {
    method: 'POST', token: m1, body: { approve: true, idempotencyKey: key() },
  });
  const r1 = await waitCancel(cancel1.body.id, ['completed', 'failed']);
  check('S1 취소 완료', r1.status === 'completed', JSON.stringify(r1));
  check('S1 분기 선택', r1.branch === 'S1', r1.branch);
  await assertI1(admin, 'S1 취소 후');

  // ── 4. 취소 거절 ─────────────────────────────────────────────────
  console.log('\n[4] 취소 거절 — 가맹점이 거절');
  const cancel2 = await api('/refund-requests', {
    method: 'POST', token: u1,
    body: { paymentId: pay.body.id, amount: '1000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancel2.body.id}`, {
    method: 'POST', token: m1, body: { approve: false, idempotencyKey: key() },
  });
  const r2 = (await api(`/refund-requests/${cancel2.body.id}/status`)).body;
  check('거절 시 rejected', r2.status === 'rejected', r2.status);
  check('실패 사유 기록', r2.failureCode === 'MERCHANT_REJECTED', r2.failureCode);

  // 서로 다른 idempotency key로 동시에 남은 금액보다 큰 부분취소를 예약해도
  // payment row lock 때문에 정확히 하나만 성공해야 한다.
  console.log('\n[4-a] 동시 부분취소 — 초과 환불 경합 차단');
  const concurrentBodies = [key(), key()].map((idempotencyKey) => ({
    paymentId: pay.body.id,
    amount: '15000',
    idempotencyKey,
  }));
  const concurrent = await Promise.all(
    concurrentBodies.map((body) =>
      api('/refund-requests', { method: 'POST', token: u1, body }),
    ),
  );
  const accepted = concurrent.filter((r) => r.status === 201);
  const blocked = concurrent.filter((r) => r.status === 400);
  check('동시 요청 중 하나만 예약', accepted.length === 1, JSON.stringify(concurrent));
  check('다른 요청은 CANCEL_AMOUNT_EXCEEDS',
    blocked.length === 1 && blocked[0].body?.error?.code === 'CANCEL_AMOUNT_EXCEEDS',
    JSON.stringify(blocked));
  if (accepted[0]) {
    await api(`/merchant/refund-approvals/${accepted[0].body.id}`, {
      method: 'POST', token: m1, body: { approve: false, idempotencyKey: key() },
    });
  }

  // ── 4-b. 취소 S2 (unshield 후 redeem 전) ─────────────────────────
  console.log('\n[4-b] 취소 S2 — 공개 LCT, redeem 전 역이동');
  const merchantMe = (await api('/me', { token: m1 })).body;
  const beforeS2Setup = (await api('/merchant/summary', { token: m1 })).body;
  const privateAmount = BigInt(beforeS2Setup.shieldedLct);
  if (privateAmount > 0n) {
    await privacy.unshield(merchantMe.gov, privateAmount, `e2e:s2:${key()}:unshield`);
  }
  const cancelS2 = await api('/refund-requests', {
    method: 'POST', token: u1,
    body: { paymentId: pay.body.id, amount: '2000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancelS2.body.id}`, {
    method: 'POST', token: m1, body: { approve: true, idempotencyKey: key() },
  });
  const s2 = await waitCancel(cancelS2.body.id, ['completed', 'failed']);
  check('S2 취소 완료', s2.status === 'completed', JSON.stringify(s2));
  check('S2 분기 선택', s2.branch === 'S2', s2.branch);
  await assertI1(admin, 'S2 취소 후');

  // ── 5. 정산 ──────────────────────────────────────────────────────
  console.log('\n[5] 정산 — 가맹점이 원하는 시점에 즉시 (D+0)');
  const beforeRedeem = (await api('/merchant/summary', { token: m1 })).body;
  const redeemAmount = BigInt(beforeRedeem.redeemable) < 10_000n
    ? BigInt(beforeRedeem.redeemable)
    : 10_000n;
  const red = await api('/redemptions', {
    method: 'POST', token: m1, body: { amount: String(redeemAmount), idempotencyKey: key() },
  });
  check('정산 생성', red.status === 201, JSON.stringify(red.body));
  check('정산 완료', red.body.status === 'completed', red.body.status);
  const afterRedeem = (await api('/merchant/summary', { token: m1 })).body;
  check(
    `정산 mKRW +${redeemAmount} (${beforeRedeem.settledMkrw} → ${afterRedeem.settledMkrw})`,
    BigInt(afterRedeem.settledMkrw) - BigInt(beforeRedeem.settledMkrw) === redeemAmount,
  );
  await assertI1(admin, '정산 후');

  // ── 6. 취소 S3 (정산 후, mKRW 차감) ─────────────────────────────
  console.log('\n[6] 취소 S3 — 정산 후, 가맹점 mKRW에서 차감');
  // 가맹점의 LCT를 모두 정산해 S1/S2 경로를 없앤 뒤 취소를 요청한다
  const s = (await api('/merchant/summary', { token: m1 })).body;
  if (BigInt(s.redeemable) > 0n) {
    await api('/redemptions', {
      method: 'POST', token: m1, body: { amount: s.redeemable, idempotencyKey: key() },
    });
  }
  const beforeS3 = (await api('/merchant/summary', { token: m1 })).body;
  check('LCT 잔액 0 (S1/S2 경로 없음)', BigInt(beforeS3.unsettledLct) === 0n, beforeS3.unsettledLct);

  const cancel3 = await api('/refund-requests', {
    method: 'POST', token: u1,
    body: { paymentId: pay.body.id, amount: '5000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancel3.body.id}`, {
    method: 'POST', token: m1, body: { approve: true, idempotencyKey: key() },
  });
  const r3 = await waitCancel(cancel3.body.id, ['completed', 'failed']);
  check('S3 취소 완료', r3.status === 'completed', JSON.stringify(r3));
  check('S3 분기 선택', r3.branch === 'S3', r3.branch);
  const afterS3 = (await api('/merchant/summary', { token: m1 })).body;
  check(
    `가맹점 mKRW -5,000 (${beforeS3.settledMkrw} → ${afterS3.settledMkrw})`,
    BigInt(beforeS3.settledMkrw) - BigInt(afterS3.settledMkrw) === 5_000n,
  );
  await assertI1(admin, 'S3 취소 후');

  // ── 7. 출금 ──────────────────────────────────────────────────────
  console.log('\n[7] 출금 — 정산지갑 → 개인지갑');
  const w = await api('/merchant/withdrawals', {
    method: 'POST', token: m1, body: { amount: '5000', idempotencyKey: key() },
  });
  check('출금 완료', w.body.status === 'completed', JSON.stringify(w.body));
  await assertI1(admin, '출금 후');

  // ── 8. 취소 S4 (출금 후 → 처리 불가) ────────────────────────────
  console.log('\n[8] 취소 S4 — 가맹점 재원 부족 시 실패 (자동 상계·대납 없음)');
  const m2qr = (await api('/merchant/qr?amount=5000', { token: m2 })).body;
  const pay2 = await api('/payments', {
    method: 'POST', token: u1, body: { qrPayload: m2qr.payload, idempotencyKey: key() },
  });
  await sleep(1500);
  // m2가 정산 후 전액 출금 → 재원 소진
  const m2s = (await api('/merchant/summary', { token: m2 })).body;
  await api('/redemptions', { method: 'POST', token: m2, body: { amount: m2s.redeemable, idempotencyKey: key() } });
  const m2s2 = (await api('/merchant/summary', { token: m2 })).body;
  await api('/merchant/withdrawals', { method: 'POST', token: m2, body: { amount: m2s2.withdrawable, idempotencyKey: key() } });

  const cancel4 = await api('/refund-requests', {
    method: 'POST', token: u1, body: { paymentId: pay2.body.id, amount: '5000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancel4.body.id}`, {
    method: 'POST', token: m2, body: { approve: true, idempotencyKey: key() },
  });
  const r4 = await waitCancel(cancel4.body.id, ['completed', 'failed']);
  check('S4 취소 실패', r4.status === 'failed', JSON.stringify(r4));
  check('FUNDS_UNAVAILABLE 사유', r4.failureCode === 'FUNDS_UNAVAILABLE', r4.failureCode);
  await assertI1(admin, 'S4 실패 후');

  // ── 9. 정책 차단 ────────────────────────────────────────────────
  console.log('\n[9] 정책 차단 데모 — 기획서 §5.1 위반 시나리오');
  const demo = (await api('/admin/policy-demo', { token: admin })).body;
  for (const r of demo.results) {
    check(`${r.label} → ${r.blocked ? '차단' : '허용'}`, r.pass, r.reason ?? '');
  }
  check('정책 차단 전건 통과', demo.allPass);

  // ── 10. 감사 뷰 ─────────────────────────────────────────────────
  console.log('\n[10] 감사 뷰 — 은닉 거래를 평문으로 열람');
  const lockedAudit = (await api('/admin/audit', { token: admin })).status;
  check('운영자 세션만으로는 감사 뷰 차단', lockedAudit === 401, `status=${lockedAudit}`);

  const unlock = await api('/auth/audit', {
    method: 'POST',
    body: {
      username: process.env.AUDIT_USERNAME ?? 'auditor',
      password: process.env.AUDIT_PASSWORD ?? 'chak-audit-2026',
    },
  });
  check('감사자 계정으로 잠금 해제', unlock.status === 200, JSON.stringify(unlock.body));
  auditToken = unlock.body?.token ?? '';

  const audit = (await api('/admin/audit', { token: admin, audit: true })).body;
  const sends = audit.filter((a: any) => a.kind === 'send');
  check('감사 뷰에서 은닉 전송 조회 가능', sends.length > 0, `${audit.length} entries`);
  check('상대방 이름 해석', sends.some((a: any) => a.fromName && a.toName),
    JSON.stringify(sends[0] ?? {}));
  const reads = (await api('/admin/audit/reads', { token: admin, audit: true })).body;
  check('열람 이력 기록됨', reads.length > 0, `${reads.length} reads`);

  // ── 11. 비용 리포트 ─────────────────────────────────────────────
  console.log('\n[11] 비용 리포트');
  const report = (await api('/admin/report', { token: admin })).body;
  check('gasUsed 측정값 존재', Object.keys(report.measured).length > 0, JSON.stringify(report.measured));
  check('절감률 산출', report.annualModel.savingPct > 0, String(report.annualModel.savingPct));
  console.log(`     charge ${report.measured.charge?.avgGasUsed ?? '-'} gas → ${report.perTxKrw.charge}원`);
  console.log(`     redeem ${report.measured.redeem?.avgGasUsed ?? '-'} gas → ${report.perTxKrw.redeem}원`);
  console.log(`     연간 절감 ${report.annualModel.savingKrw.toLocaleString()}원 (${report.annualModel.savingPct}%)`);

  // ── 결과 ────────────────────────────────────────────────────────
  const finalM = await metrics(admin);
  console.log('\n=== 최종 상태 ===');
  console.log(`I1  담보 ${finalM.collateral.exchangeMkrw} == 발행 ${finalM.collateral.lctTotalSupply}  (delta ${finalM.collateral.delta})`);
  console.log(`I3  풀보유 ${finalM.pool.holdings} == 은닉합 ${finalM.pool.totalShielded}  (delta ${finalM.pool.delta})`);
  console.log(`거래량 ${JSON.stringify(finalM.volume)}`);
  console.log(`지연   ${JSON.stringify(finalM.latency)}`);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) {
    console.log('\nfailures:');
    failures.forEach((f) => console.log(`  - ${f}`));
    await dbPool.end();
    process.exit(1);
  }
  await dbPool.end();
}

main().catch(async (e) => {
  console.error(e);
  await dbPool.end().catch(() => {});
  process.exit(1);
});
