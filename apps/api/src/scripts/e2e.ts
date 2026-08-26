/**
 * E2E verification (spec §15.4) — runs every flow against a real devnet.
 *
 *   charge → payment → settlement → withdrawal  +  the 4 cancellation cases (S1/S2/S3/S4)
 *
 * I1 (collateral == issued) is checked at every step.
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
 * Demo gate and auditor token (server.ts).
 *
 * E2E enters through the same door as a person — a back door around the gate would
 * make it impossible to verify the gate is actually locked.
 */
let gateToken = '';

async function api(
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<any> {
  const r = await fetch(`${API}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(gateToken ? { 'x-chak-gate': gateToken } : {}),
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

/** Waits for a charge to complete through the shielded deposit — POST /charges returns at mint */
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

// Single-record reads require a party session, so carry the reader's own token
async function waitCancel(id: string, want: string[], token: string, timeoutMs = 30_000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    const r = await api(`/refund-requests/${id}/status`, { token });
    last = r.body.status;
    if (want.includes(last)) return r.body;
    await sleep(500);
  }
  return { status: last };
}

async function waitPayment(id: string, want: string[], token: string, timeoutMs = 30_000) {
  const t0 = Date.now();
  let last: any = { status: '' };
  while (Date.now() - t0 < timeoutMs) {
    last = (await api(`/payments/${id}`, { token })).body;
    if (want.includes(last.status)) return last;
    await sleep(500);
  }
  return last;
}

/**
 * Passes the demo gate.
 *
 * There is no signup API (accounts are allowlisted), so the account is inserted
 * directly into the DB and then signed in. Opening a signup route on the server for
 * E2E would defeat verifying that the route is closed.
 */
async function openGate(): Promise<void> {
  const creds = {
    username: process.env.E2E_DEMO_USER ?? 'e2e-runner',
    password: process.env.E2E_DEMO_PASSWORD ?? 'e2e-runner-password',
  };

  const locked = (await api('/personas')).status;
  check('게이트: 계정 없이 API 접근 차단', locked === 401, `status=${locked}`);

  // The gate hook runs before the router, so a call without a token gets 401, not 404.
  // (With a token it becomes 404 — either way there is no signup.)
  const noSignup = await api('/auth/register', { method: 'POST', body: creds });
  check(
    '게이트: 가입 경로 없음',
    noSignup.status === 401 || noSignup.status === 404,
    `status=${noSignup.status}`,
  );

  // The operator persona is exercised too, so the E2E account carries the operator flag
  await dbPool.query(
    `INSERT INTO app_users (username, password_hash, is_admin) VALUES ($1,$2,true)
     ON CONFLICT (lower(username))
     DO UPDATE SET password_hash=EXCLUDED.password_hash, is_admin=true`,
    [creds.username, await hashPassword(creds.password)],
  );

  const r = await api('/auth/signin', { method: 'POST', body: creds });
  if (!r.body?.token) throw new Error(`gate auth failed: ${JSON.stringify(r.body)}`);
  gateToken = r.body.token;
  check('게이트: 발급된 계정으로 통과', (await api('/personas')).status === 200);

  await checkAdminIsGated(creds.username);
}

/**
 * The operator persona opens only to flagged accounts.
 *
 * There was a hole where anyone past the gate could take an operator session with
 * {personaId:"admin"}. A second plain account past the same gate proves it cannot
 * become operator.
 */
async function checkAdminIsGated(adminUsername: string): Promise<void> {
  const plain = {
    username: `${adminUsername}-plain`,
    password: 'e2e-plain-account-password',
  };
  await dbPool.query(
    `INSERT INTO app_users (username, password_hash, is_admin) VALUES ($1,$2,false)
     ON CONFLICT (lower(username))
     DO UPDATE SET password_hash=EXCLUDED.password_hash, is_admin=false`,
    [plain.username, await hashPassword(plain.password)],
  );

  const signedIn = await api('/auth/signin', { method: 'POST', body: plain });
  const plainGate = signedIn.body?.token;
  check('게이트: 일반 계정도 로그인은 된다', !!plainGate, JSON.stringify(signedIn.body));
  if (!plainGate) return;

  // Only this one request goes out under the plain account's gate token
  const saved = gateToken;
  gateToken = plainGate;
  const escalation = await api('/auth/login', { method: 'POST', body: { personaId: 'admin' } });
  gateToken = saved;

  check(
    '운영자 전환은 권한 없는 계정에 막힌다',
    escalation.status === 403,
    `status=${escalation.status} ${JSON.stringify(escalation.body)}`,
  );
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
  console.log(
    `chain ${health.chainId} @ block ${health.block}, privacy=${health.privacyAdapter}\n`,
  );

  await assertI1(admin, '시작');

  // ── 1. Charge ───────────────────────────────────────────────────
  console.log('\n[1] 충전 — 9만원 내고 10만원');
  const balBefore = (await api('/me/balance', { token: u1 })).body;
  const charge = await api('/charges', {
    method: 'POST',
    token: u1,
    body: { amount: '100000', idempotencyKey: key() },
  });
  check('충전 생성', charge.status === 201, JSON.stringify(charge.body));
  check(
    '90/10 분해',
    charge.body.payerAmount === '90000' && charge.body.subsidyAmount === '10000',
    JSON.stringify(charge.body),
  );

  // A charge responds once minting finishes and the shielded deposit continues
  // behind it. Balances already add up then (public plus shielded), but the
  // "shielded" state and I3 only hold after the deposit, so wait for completion.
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

  // Idempotency
  const dupKey = key();
  const c1 = await api('/charges', {
    method: 'POST',
    token: u1,
    body: { amount: '10000', idempotencyKey: dupKey },
  });
  const c2 = await api('/charges', {
    method: 'POST',
    token: u1,
    body: { amount: '10000', idempotencyKey: dupKey },
  });
  check(
    '멱등성: 같은 키 재요청이 같은 id 반환',
    c1.body.id === c2.body.id,
    `${c1.body.id} vs ${c2.body.id}`,
  );
  // The next step (payment) spends the shielded balance, so this deposit must finish too
  check('멱등 충전도 완료', (await waitCharge(c1.body.id, u1)) === 'completed');

  // ── 2. Payment ──────────────────────────────────────────────────
  console.log('\n[2] 결제 — QR 스캔, 풀 내부 은닉 전송');
  const qr = (await api('/merchant/qr?amount=30000', { token: m1 })).body;
  check('동적 QR 발급', !!qr.payload && !!qr.nonce);

  const t0 = Date.now();
  const pay = await api('/payments', {
    method: 'POST',
    token: u1,
    body: { qrPayload: qr.payload, idempotencyKey: key() },
  });
  const elapsed = Date.now() - t0;
  check('결제 생성', pay.status === 201, JSON.stringify(pay.body));
  check(`preconfirmed 도달 (${elapsed}ms)`, pay.body.status === 'preconfirmed', pay.body.status);
  check('가맹점명 반환', pay.body.merchantName === '동네슈퍼', pay.body.merchantName);

  // Double-scan blocked
  const dup = await api('/payments', {
    method: 'POST',
    token: u1,
    body: { qrPayload: qr.payload, idempotencyKey: key() },
  });
  check('동적 QR 재사용 차단', dup.status === 409, `${dup.status} ${JSON.stringify(dup.body)}`);

  // Real PB finality includes sequencer/prover/indexer latency. Poll the
  // application lifecycle instead of assuming mock-speed completion.
  const payDone = await waitPayment(pay.body.id, ['completed', 'failed'], u1);
  check('completed 도달', payDone.status === 'completed', payDone.status);
  await assertI1(admin, '결제 후');

  // Single-record reads open only to the parties. Previously the id alone exposed
  // any payment's amount and both names — the worst hole in a PoC about transaction privacy.
  const byStranger = await api(`/payments/${pay.body.id}`, { token: u2 });
  check('남의 결제는 조회되지 않는다', byStranger.status === 404, `status=${byStranger.status}`);
  const byMerchant = await api(`/payments/${pay.body.id}`, { token: m1 });
  check('결제 상대방(가맹점)은 조회된다', byMerchant.status === 200, `status=${byMerchant.status}`);
  const noSession = await api(`/payments/${pay.body.id}`);
  check('세션 없이는 조회되지 않는다', noSession.status === 403, `status=${noSession.status}`);
  const malformed = await api('/payments/not-a-uuid', { token: u1 });
  check('잘못된 id는 400 (500 아님)', malformed.status === 400, `status=${malformed.status}`);

  // Payments must not surface on chain — a shielded transfer leaves no payment tx in chain_txs
  const m1Summary = (await api('/merchant/summary', { token: m1 })).body;
  check(
    '가맹점 미정산 LCT +30,000',
    BigInt(m1Summary.unsettledLct) >= 30_000n,
    m1Summary.unsettledLct,
  );

  // ── 3. Cancel S1 (pre-settlement, reverse transfer inside the pool) ──
  console.log('\n[3] 취소 S1 — 정산 전, 풀 내부 은닉 역전송');
  const cancel1 = await api('/refund-requests', {
    method: 'POST',
    token: u1,
    body: { paymentId: pay.body.id, amount: '10000', reason: '테스트 취소', idempotencyKey: key() },
  });
  check('취소 요청 생성', cancel1.status === 201, JSON.stringify(cancel1.body));
  check('pending_approval 상태', cancel1.body.status === 'pending_approval', cancel1.body.status);

  const approvals = (await api('/merchant/refund-approvals', { token: m1 })).body;
  check(
    '가맹점 승인 대기 목록에 표시',
    approvals.some((a: any) => a.id === cancel1.body.id),
  );

  // Soft hold check
  const heldSummary = (await api('/merchant/summary', { token: m1 })).body;
  check(`소프트 홀드 10,000 반영`, BigInt(heldSummary.softHold) >= 10_000n, heldSummary.softHold);
  check(
    '승인 대기 카운터',
    heldSummary.pendingApprovals >= 1,
    String(heldSummary.pendingApprovals),
  );

  await api(`/merchant/refund-approvals/${cancel1.body.id}`, {
    method: 'POST',
    token: m1,
    body: { approve: true, idempotencyKey: key() },
  });
  const r1 = await waitCancel(cancel1.body.id, ['completed', 'failed'], u1);
  check('S1 취소 완료', r1.status === 'completed', JSON.stringify(r1));
  check('S1 분기 선택', r1.branch === 'S1', r1.branch);
  await assertI1(admin, 'S1 취소 후');

  // ── 4. Cancellation rejected ────────────────────────────────────
  console.log('\n[4] 취소 거절 — 가맹점이 거절');
  const cancel2 = await api('/refund-requests', {
    method: 'POST',
    token: u1,
    body: { paymentId: pay.body.id, amount: '1000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancel2.body.id}`, {
    method: 'POST',
    token: m1,
    body: { approve: false, idempotencyKey: key() },
  });
  const r2 = (await api(`/refund-requests/${cancel2.body.id}/status`, { token: u1 })).body;
  check('거절 시 rejected', r2.status === 'rejected', r2.status);
  check('실패 사유 기록', r2.failureCode === 'MERCHANT_REJECTED', r2.failureCode);

  // Two concurrent partial cancellations under different idempotency keys, together
  // exceeding the remaining amount: the payment row lock must let exactly one through.
  console.log('\n[4-a] 동시 부분취소 — 초과 환불 경합 차단');
  const concurrentBodies = [key(), key()].map((idempotencyKey) => ({
    paymentId: pay.body.id,
    amount: '15000',
    idempotencyKey,
  }));
  const concurrent = await Promise.all(
    concurrentBodies.map((body) => api('/refund-requests', { method: 'POST', token: u1, body })),
  );
  const accepted = concurrent.filter((r) => r.status === 201);
  const blocked = concurrent.filter((r) => r.status === 400);
  check('동시 요청 중 하나만 예약', accepted.length === 1, JSON.stringify(concurrent));
  check(
    '다른 요청은 CANCEL_AMOUNT_EXCEEDS',
    blocked.length === 1 && blocked[0].body?.error?.code === 'CANCEL_AMOUNT_EXCEEDS',
    JSON.stringify(blocked),
  );
  if (accepted[0]) {
    await api(`/merchant/refund-approvals/${accepted[0].body.id}`, {
      method: 'POST',
      token: m1,
      body: { approve: false, idempotencyKey: key() },
    });
  }

  // ── 4-b. Cancel S2 (after unshield, before redeem) ──────────────
  console.log('\n[4-b] 취소 S2 — 공개 LCT, redeem 전 역이동');
  const merchantMe = (await api('/me', { token: m1 })).body;
  const beforeS2Setup = (await api('/merchant/summary', { token: m1 })).body;
  const privateAmount = BigInt(beforeS2Setup.shieldedLct);
  if (privateAmount > 0n) {
    await privacy.unshield(merchantMe.gov, privateAmount, `e2e:s2:${key()}:unshield`);
  }
  const cancelS2 = await api('/refund-requests', {
    method: 'POST',
    token: u1,
    body: { paymentId: pay.body.id, amount: '2000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancelS2.body.id}`, {
    method: 'POST',
    token: m1,
    body: { approve: true, idempotencyKey: key() },
  });
  const s2 = await waitCancel(cancelS2.body.id, ['completed', 'failed'], u1);
  check('S2 취소 완료', s2.status === 'completed', JSON.stringify(s2));
  check('S2 분기 선택', s2.branch === 'S2', s2.branch);
  await assertI1(admin, 'S2 취소 후');

  // ── 5. Settlement ───────────────────────────────────────────────
  console.log('\n[5] 정산 — 가맹점이 원하는 시점에 즉시 (D+0)');
  const beforeRedeem = (await api('/merchant/summary', { token: m1 })).body;
  const redeemAmount =
    BigInt(beforeRedeem.redeemable) < 10_000n ? BigInt(beforeRedeem.redeemable) : 10_000n;
  const red = await api('/redemptions', {
    method: 'POST',
    token: m1,
    body: { amount: String(redeemAmount), idempotencyKey: key() },
  });
  check('정산 생성', red.status === 201, JSON.stringify(red.body));
  check('정산 완료', red.body.status === 'completed', red.body.status);
  const afterRedeem = (await api('/merchant/summary', { token: m1 })).body;
  check(
    `정산 mKRW +${redeemAmount} (${beforeRedeem.settledMkrw} → ${afterRedeem.settledMkrw})`,
    BigInt(afterRedeem.settledMkrw) - BigInt(beforeRedeem.settledMkrw) === redeemAmount,
  );
  await assertI1(admin, '정산 후');

  // ── 6. Cancel S3 (post-settlement, deducted from mKRW) ──────────
  console.log('\n[6] 취소 S3 — 정산 후, 가맹점 mKRW에서 차감');
  // Redeem all merchant LCT to remove the S1/S2 paths, then request the cancellation
  const s = (await api('/merchant/summary', { token: m1 })).body;
  if (BigInt(s.redeemable) > 0n) {
    await api('/redemptions', {
      method: 'POST',
      token: m1,
      body: { amount: s.redeemable, idempotencyKey: key() },
    });
  }
  const beforeS3 = (await api('/merchant/summary', { token: m1 })).body;
  check(
    'LCT 잔액 0 (S1/S2 경로 없음)',
    BigInt(beforeS3.unsettledLct) === 0n,
    beforeS3.unsettledLct,
  );

  const cancel3 = await api('/refund-requests', {
    method: 'POST',
    token: u1,
    body: { paymentId: pay.body.id, amount: '5000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancel3.body.id}`, {
    method: 'POST',
    token: m1,
    body: { approve: true, idempotencyKey: key() },
  });
  const r3 = await waitCancel(cancel3.body.id, ['completed', 'failed'], u1);
  check('S3 취소 완료', r3.status === 'completed', JSON.stringify(r3));
  check('S3 분기 선택', r3.branch === 'S3', r3.branch);
  const afterS3 = (await api('/merchant/summary', { token: m1 })).body;
  check(
    `가맹점 mKRW -5,000 (${beforeS3.settledMkrw} → ${afterS3.settledMkrw})`,
    BigInt(beforeS3.settledMkrw) - BigInt(afterS3.settledMkrw) === 5_000n,
  );
  await assertI1(admin, 'S3 취소 후');

  // ── 7. Withdrawal ───────────────────────────────────────────────
  console.log('\n[7] 출금 — 정산지갑 → 개인지갑');
  const w = await api('/merchant/withdrawals', {
    method: 'POST',
    token: m1,
    body: { amount: '5000', idempotencyKey: key() },
  });
  check('출금 완료', w.body.status === 'completed', JSON.stringify(w.body));
  await assertI1(admin, '출금 후');

  // ── 8. Cancel S4 (post-withdrawal, cannot be processed) ─────────
  console.log('\n[8] 취소 S4 — 가맹점 재원 부족 시 자금 대기 (자동 상계·대납 없음)');
  const m2qr = (await api('/merchant/qr?amount=5000', { token: m2 })).body;
  const pay2 = await api('/payments', {
    method: 'POST',
    token: u1,
    body: { qrPayload: m2qr.payload, idempotencyKey: key() },
  });
  // Wait for the sale to actually land, rather than hoping 1.5s is enough. When it
  // was not, redeemable read 0, the drain below was a no-op, and the merchant still
  // held the LCT — so the cancellation took S1 and this step silently tested
  // something else. The failure looked like a regression in whatever had changed.
  await waitPayment(pay2.body.id, ['completed', 'failed'], u1);
  // m2 settles then withdraws everything, exhausting its funds
  const m2s = (await api('/merchant/summary', { token: m2 })).body;
  await api('/redemptions', {
    method: 'POST',
    token: m2,
    body: { amount: m2s.redeemable, idempotencyKey: key() },
  });
  const m2s2 = (await api('/merchant/summary', { token: m2 })).body;
  await api('/merchant/withdrawals', {
    method: 'POST',
    token: m2,
    body: { amount: m2s2.withdrawable, idempotencyKey: key() },
  });

  const cancel4 = await api('/refund-requests', {
    method: 'POST',
    token: u1,
    body: { paymentId: pay2.body.id, amount: '5000', idempotencyKey: key() },
  });
  await api(`/merchant/refund-approvals/${cancel4.body.id}`, {
    method: 'POST',
    token: m2,
    body: { approve: true, idempotencyKey: key() },
  });
  // S4 parks instead of failing. '재원 없음' means "not yet", not "never" — one
  // incoming payment funds it, and the recovery sweep re-resolves the branch every
  // 5s (domain/cancel.ts). The drill still asserted the pre-c53d2f4 behaviour of a
  // permanent failure with FUNDS_UNAVAILABLE, so these two checks had been red
  // regardless of what was being tested.
  const r4 = await waitCancel(cancel4.body.id, ['completed', 'failed', 'awaiting_funds'], u1);
  check('S4 자금 대기로 전환', r4.status === 'awaiting_funds', JSON.stringify(r4));
  await assertI1(admin, 'S4 자금 대기 후');

  // ── 9b. Payout — the swap happens at the payout wallet ──────────
  //
  // Distinct from [5]+[7]. /redemptions burns at 가맹점 지갑 and leaves the won
  // there (still refundable, S3); /merchant/payouts hops inside the pool to
  // 출금 지갑 and burns there, so the won arrive already withdrawn and no
  // transfer leg runs. Nothing else in this drill covers that path.
  console.log('\n[9b] 출금 — 풀 안에서 출금 지갑으로 옮긴 뒤 그쪽에서 상환');
  const payQr = (await api('/merchant/qr?amount=20000', { token: m1 })).body;
  const payIn = await api('/payments', {
    method: 'POST',
    token: u1,
    body: { qrPayload: payQr.payload, idempotencyKey: key() },
  });
  check('출금용 매출 수령', payIn.status === 201, JSON.stringify(payIn.body));
  await waitPayment(payIn.body.id, ['completed', 'preconfirmed'], u1);

  const beforePayout = (await api('/merchant/summary', { token: m1 })).body;
  const payoutAmount = 20_000n;
  const po = await api('/merchant/payouts', {
    method: 'POST',
    token: m1,
    body: { amount: String(payoutAmount), idempotencyKey: key() },
  });
  check('출금 생성', po.status === 201, JSON.stringify(po.body));
  check('출금 상환 완료', po.body.redemption?.status === 'completed', JSON.stringify(po.body));
  check(
    "상환 destination='payout'",
    po.body.redemption?.destination === 'payout',
    String(po.body.redemption?.destination),
  );
  // The two legs are disjoint and sum to the request (splitPayout). Settled won are
  // spent first, so a transfer leg appears only for what was already sitting in
  // 가맹점 지갑 — here earlier steps left some, so both legs run. The sales screen
  // adds these rows together, which is only sound while this holds.
  const settledBefore = BigInt(beforePayout.settledMkrw);
  const expectFromSettlement = payoutAmount < settledBefore ? payoutAmount : settledBefore;
  const expectShortfall = payoutAmount - expectFromSettlement;
  const legRedeem = BigInt(po.body.redemption?.amount ?? '0');
  const legTransfer = BigInt(po.body.withdrawal?.amount ?? '0');
  check(
    `두 구간 합 = 요청 (${legRedeem} + ${legTransfer} = ${payoutAmount})`,
    legRedeem + legTransfer === payoutAmount,
  );
  check(`상환 구간 ${expectShortfall}`, legRedeem === expectShortfall);
  check(`전송 구간 ${expectFromSettlement}`, legTransfer === expectFromSettlement);

  const afterPayout = (await api('/merchant/summary', { token: m1 })).body;
  check(
    `출금 지갑 mKRW +${payoutAmount} (${beforePayout.payoutMkrw} → ${afterPayout.payoutMkrw})`,
    BigInt(afterPayout.payoutMkrw) - BigInt(beforePayout.payoutMkrw) === payoutAmount,
  );
  // Only the part that was already converted leaves 가맹점 지갑; the redeemed part
  // never passes through it at all
  check(
    `정산지갑 -${expectFromSettlement} (${beforePayout.settledMkrw} → ${afterPayout.settledMkrw})`,
    settledBefore - BigInt(afterPayout.settledMkrw) === expectFromSettlement,
  );
  await assertI1(admin, '출금(payout) 후');

  // ── 10. Audit view ──────────────────────────────────────────────
  console.log('\n[10] 감사 뷰 — 은닉 거래를 평문으로 열람');
  const audit = (await api('/admin/audit', { token: admin })).body;
  const sends = audit.filter((a: any) => a.kind === 'send');
  check('감사 뷰에서 은닉 전송 조회 가능', sends.length > 0, `${audit.length} entries`);
  check(
    '상대방 이름 해석',
    sends.some((a: any) => a.fromName && a.toName),
    JSON.stringify(sends[0] ?? {}),
  );
  const reads = (await api('/admin/audit/reads', { token: admin })).body;
  check('열람 이력 기록됨', reads.length > 0, `${reads.length} reads`);

  // Still closed to user and merchant sessions — the role is the door
  const asUser = (await api('/admin/audit', { token: u1 })).status;
  check('사용자 세션은 감사 뷰 차단', asUser === 403, `status=${asUser}`);

  // ── 11. Cost report ─────────────────────────────────────────────
  console.log('\n[11] 비용 리포트');
  const report = (await api('/admin/report', { token: admin })).body;
  check(
    'gasUsed 측정값 존재',
    Object.keys(report.measured).length > 0,
    JSON.stringify(report.measured),
  );
  check('절감률 산출', report.annualModel.savingPct > 0, String(report.annualModel.savingPct));
  console.log(
    `     charge ${report.measured.charge?.avgGasUsed ?? '-'} gas → ${report.perTxKrw.charge}원`,
  );
  console.log(
    `     redeem ${report.measured.redeem?.avgGasUsed ?? '-'} gas → ${report.perTxKrw.redeem}원`,
  );
  console.log(
    `     연간 절감 ${report.annualModel.savingKrw.toLocaleString()}원 (${report.annualModel.savingPct}%)`,
  );

  // ── Results ─────────────────────────────────────────────────────
  const finalM = await metrics(admin);
  console.log('\n=== 최종 상태 ===');
  console.log(
    `I1  담보 ${finalM.collateral.exchangeMkrw} == 발행 ${finalM.collateral.lctTotalSupply}  (delta ${finalM.collateral.delta})`,
  );
  console.log(
    `I3  풀보유 ${finalM.pool.holdings} == 은닉합 ${finalM.pool.totalShielded}  (delta ${finalM.pool.delta})`,
  );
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
