import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import {
  CreateChargeBody, CreatePaymentBody, CreateRedemptionBody, CreateWithdrawalBody,
  CreateCancelBody, DecideCancelBody, type Address,
} from '@chak/shared';
import { config } from './config.ts';
import { pool, q, q1 } from './db/index.ts';
import { logger } from './lib/logger.ts';
import { AppError } from './lib/errors.ts';
import { idempotencyEntityId, withIdempotency } from './lib/idempotency.ts';
import { signToken, readSession, requireRole, loadActor } from './lib/auth.ts';
import {
  assertNotThrottled, clearFailures, hashPassword, normalizeUsername, readGate,
  recordFailure, signGateToken, throttleKey, verifyPassword,
} from './lib/gate.ts';
import { subscribe, topics } from './realtime/sse.ts';
import { recordActivity, subscribeActivity } from './realtime/activity.ts';
import { resyncNonces } from './chain/txQueue.ts';
import { startSweeper } from './recovery/sweep.ts';
import { krw, lct, exchange, explorerAddress, explorerTx } from './chain/client.ts';
import { initializePrivacy, privacy, privacyHealth } from './privacy/index.ts';
import { issueQr, decodeQr } from './qr.ts';
import * as Charge from './domain/charge.ts';
import * as Payment from './domain/payment.ts';
import * as Settle from './domain/settlement.ts';
import * as Cancel from './domain/cancel.ts';
import * as Admin from './domain/admin.ts';
import * as Provisioning from './domain/provisioning.ts';

const app = Fastify({ logger: false });
await app.register(cors, {
  // Local development remains convenient; production refuses to boot without an exact allowlist.
  origin: config.app.corsOrigins.length ? config.app.corsOrigins : true,
  credentials: true,
  // 커스텀 헤더는 노출 목록에 없으면 브라우저 쪽에서 읽히지 않는다
  exposedHeaders: ['x-total-count'],
});

const requestStarted = new WeakMap<object, number>();

/**
 * 활동 로그에 남기지 않는 경로.
 *
 * 화면이 몇 초마다 스스로 부르는 조회들이다. 여기서 걸러 내지 않으면 초당 몇
 * 줄씩 쌓여, 정작 보여 주려는 상태 전이·컨트랙트·PB 기록을 링 버퍼 밖으로
 * 밀어낸다. 앱 3개를 나란히 띄우면(=/stage) 그 속도가 다시 3배가 된다.
 */
const quietPaths = new Set([
  '/health',
  '/admin/activity-feed',
  '/admin/feed',
  '/me/feed',
  '/merchant/feed',
  '/admin/metrics',
  '/admin/snapshot',
  // 화면 폴링 — 값만 다시 읽을 뿐 시스템에서 일어난 일이 아니다
  '/me/balance',
  '/me/history',
  '/merchant/summary',
  '/merchant/refund-approvals',
  '/charges/preview',
]);

app.addHook('onRequest', async (req) => {
  requestStarted.set(req, Date.now());
});

app.addHook('onResponse', async (req, reply) => {
  // CORS 사전 요청은 브라우저가 본 요청 직전에 던지는 프로토콜 질문이다. 인증
  // 헤더도 실리지 않아 누가 무엇을 했는지 아무것도 남기지 못하고, 본 요청이
  // 바로 뒤에 기록된다. 게다가 GET은 debug라 기본 화면에서 접히는데 OPTIONS는
  // info로 잡혀 알맹이보다 더 크게 보였다.
  if (req.method === 'OPTIONS') return;

  const path = req.url.split('?')[0] ?? req.url;
  if (quietPaths.has(path)) return;
  let actor: { actorId: string; role: string } | null = null;
  if (req.headers.authorization) {
    try {
      const session = readSession(req);
      actor = { actorId: session.actorId, role: session.role };
    } catch {
      // Failed/expired authentication is represented by the response status.
    }
  }
  const durationMs = Date.now() - (requestStarted.get(req) ?? Date.now());
  const level = reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : req.method === 'GET' ? 'debug' : 'info';
  recordActivity('api', `${req.method} ${path} 응답 ${reply.statusCode}`, {
    requestId: req.id,
    durationMs,
    ...(req.demoUser ? { demoUser: req.demoUser } : {}),
    ...(actor ?? {}),
  }, level);
});

// BigInt를 JSON으로 직렬화 (전 응답에서 문자열로)
app.setSerializerCompiler(() => (data) =>
  JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
);

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof AppError) return reply.status(err.httpStatus).send(err.toJSON());
  if (err instanceof z.ZodError) {
    return reply.status(400).send({
      error: { code: 'VALIDATION', message: '요청 형식이 올바르지 않습니다', detail: err.issues },
    });
  }
  logger.error({ err }, 'unhandled');
  return reply
    .status(500)
    .send({ error: { code: 'INTERNAL', message: '일시적인 오류가 발생했습니다' } });
});

const body = <T extends z.ZodTypeAny>(s: T, raw: unknown): z.infer<T> => s.parse(raw);

// ─── 데모 게이트 ────────────────────────────────────────────────────
//
// 아래 세 경로만 계정 없이 열려 있다. 나머지 전부(페르소나 목록·로그인 포함)는
// 데모 계정 토큰을 요구한다 — 프런트를 우회해 API를 직접 두드려도 같은 문이다.

const PUBLIC_PATHS = new Set(['/health', '/auth/signin']);

declare module 'fastify' {
  interface FastifyRequest {
    demoUser?: string;
  }
}

app.addHook('onRequest', async (req) => {
  if (req.method === 'OPTIONS') return; // CORS 프리플라이트에는 헤더를 붙일 수 없다
  const path = req.url.split('?')[0] ?? req.url;
  if (PUBLIC_PATHS.has(path)) return;
  req.demoUser = readGate(req).username;
});

const Credentials = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(200),
});

/**
 * 데모 로그인.
 *
 * 가입 경로는 없다 — 계정은 운영자가 미리 만든 것만 존재한다
 * (apps/api/src/scripts/users.ts). 공개 주소를 아는 것만으로는 들어올 수 없다.
 */
app.post('/auth/signin', async (req) => {
  const b = body(Credentials, req.body);
  const username = normalizeUsername(b.username);
  const key = throttleKey(req, username);
  assertNotThrottled(key);

  const row = await q1<{ id: string; username: string; password_hash: string }>(
    `SELECT id::text, username, password_hash FROM app_users WHERE lower(username)=lower($1)`,
    [username],
  );
  // 아이디가 없어도 해시를 한 번 계산해, 존재 여부가 응답 시간으로 새지 않게 한다
  const ok = await verifyPassword(
    b.password,
    row?.password_hash ?? (await hashPassword('placeholder-not-a-real-password')),
  );
  if (!row || !ok) {
    recordFailure(key);
    throw new AppError('AUTH_INVALID', 401);
  }

  clearFailures(key);
  await q(`UPDATE app_users SET last_login_at=now() WHERE id=$1`, [row.id]);
  return {
    token: signGateToken({ userId: row.id, username: row.username }),
    user: { username: row.username },
  };
});

/** 토큰 유효성 확인 — 새로고침·홈화면 실행 시 게이트를 다시 띄울지 판단한다 */
app.get('/auth/session', async (req) => {
  const gate = readGate(req);
  return { username: gate.username };
});

// ─── auth ───────────────────────────────────────────────────────────

app.get('/personas', async () => {
  const rows = await q<any>(
    `SELECT a.id, a.slug, a.role, a.display_name, a.business_code, a.created_at,
            MAX(CASE WHEN w.kind='personal' THEN w.address END) AS personal,
            MAX(CASE WHEN w.kind='gov' THEN w.address END) AS gov
     FROM actors a JOIN wallets w ON w.actor_id=a.id
     GROUP BY a.id ORDER BY a.role DESC, a.slug`,
  );
  return rows.map((r) => ({
    id: r.id, slug: r.slug, role: r.role, name: r.display_name,
    businessCode: r.business_code, personal: r.personal, gov: r.gov,
    // 로그인 직후의 me는 이 목록에서 온다. 여기에 없으면 계좌관리의 등록일이
    // 새로고침 전까지 비어 보인다(/me에는 있는데 목록에는 없던 상태).
    createdAt: r.created_at,
  }));
});

/**
 * 계정 신규 생성 (로그인 화면의 '새로 만들기').
 *
 * 지갑 파생·명부 등록·permit까지 끝나야 쓸 수 있는데 온체인 트랜잭션이 3~5건이라
 * 몇 초 걸린다. 요청을 붙잡아 두지 않고 202로 토큰을 먼저 주고, 진행 상황은
 * /personas/:id/provisioning으로 폴링하게 한다.
 *
 * 페르소나 층에는 비밀번호가 없다 — /auth/login이 이미 무인증 스위처이므로
 * 여기만 잠가 봐야 의미가 없다. 대신 두 경로 모두 데모 게이트 뒤에 있다(위 훅).
 */
app.post('/personas', async (req, reply) => {
  const b = body(
    z.object({
      role: z.enum(['user', 'merchant']),
      name: z.string().min(1).max(40),
      businessCode: z.number().int().min(0).max(65535).optional(),
    }),
    req.body,
  );

  const created = await Provisioning.createActor(b);
  // 백그라운드로 진행 — 실패해도 provisioning_jobs에 남고 복구 스윕이 재개한다
  void Provisioning.provision(created.id).catch(() => {});

  const session = { actorId: created.id, role: b.role, displayName: b.name };
  return reply.status(202).send({
    token: signToken(session),
    actor: session,
    persona: { id: created.id, slug: created.slug, role: b.role, name: b.name },
    provisioning: await Provisioning.jobStatus(created.id),
  });
});

app.get('/personas/:id/provisioning', async (req) => {
  const { id } = req.params as { id: string };
  return Provisioning.jobStatus(id);
});

app.post('/auth/login', async (req) => {
  const { personaId } = body(z.object({ personaId: z.string() }), req.body);
  const a = await q1<any>(
    `SELECT id, role, display_name FROM actors WHERE slug=$1 OR id::text=$1`, [personaId],
  );
  if (!a) throw new AppError('NOT_FOUND', 404);
  const session = { actorId: a.id, role: a.role, displayName: a.display_name };
  return { token: signToken(session), actor: session };
});

app.get('/me', async (req) => {
  const s = readSession(req);
  const a = await loadActor(s.actorId);
  return {
    ...a,
    explorer: { personal: explorerAddress(a.personal), gov: explorerAddress(a.gov) },
  };
});

app.get('/me/balance', async (req) => {
  const s = readSession(req);
  const a = await loadActor(s.actorId);
  const [shielded, openLct, mkrw] = await Promise.all([
    privacy.balanceOf(a.gov),
    lct.read.balanceOf([a.gov]) as Promise<bigint>,
    krw.read.balanceOf([a.personal]) as Promise<bigint>,
  ]);
  return {
    lct: String(shielded + openLct),
    shieldedLct: String(shielded),
    openLct: String(openLct),
    mkrwPersonal: String(mkrw),
  };
});

app.get('/me/history', async (req) => {
  const s = readSession(req);
  const isMerchant = s.role === 'merchant';
  const [payments, charges, cancels, redemptions, withdrawals] = await Promise.all([
    Payment.listHistory(s.actorId, isMerchant ? 'merchant' : 'user'),
    q<any>(`SELECT * FROM charges WHERE actor_id=$1 ORDER BY created_at DESC LIMIT 50`, [s.actorId]),
    Cancel.listForUser(s.actorId),
    // 가맹점 매출내역의 '정산' 탭이 읽는다. 상환(상품권→원화)과 출금(정산계좌→
    // 출금계좌)은 서로 다른 표에 있지만 화면에서는 한 줄기로 읽히는 편이 낫다.
    isMerchant
      ? q<any>(`SELECT * FROM redemptions WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 50`, [s.actorId])
      : Promise.resolve([]),
    isMerchant
      ? q<any>(`SELECT * FROM withdrawals WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 50`, [s.actorId])
      : Promise.resolve([]),
  ]);
  return {
    payments: payments.map(Payment.present),
    charges: charges.map(Charge.present),
    cancels,
    settlements: [
      ...redemptions.map((r) => ({ ...Settle.presentRedemption(r), kind: 'redeem' as const })),
      ...withdrawals.map((w) => ({ ...Settle.presentWithdrawal(w), kind: 'withdraw' as const })),
    ].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)),
  };
});

/**
 * 은행 입금 — 연결 지갑에 원화를 채운다.
 *
 * 실제 서비스라면 오픈뱅킹으로 사용자의 은행 계좌에서 돈을 끌어온다. PoC에는
 * 은행이 없으므로 같은 자리에서 mKRW를 발행한다. 예전에는 운영자 콘솔에만 있어
 * 시연자가 대신 눌러 줘야 했는데, 충전할 돈을 채우는 일은 사용자 자신의 일이라
 * 사용자 앱으로 옮겼다. 한도는 사고를 막는 선에서만 둔다.
 */
app.post('/me/onramp', async (req, reply) => {
  const s = requireRole(req, 'user');
  const b = body(
    z.object({
      amount: z.coerce.bigint().positive().max(10_000_000n),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  const a = await loadActor(s.actorId);
  const out = await withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { amount: String(b.amount) },
    async () => {
      const r = await Admin.mintMkrw(
        a.personal as Address,
        b.amount,
        `onramp:${s.actorId}:${b.idempotencyKey}`,
      );
      return { amount: String(b.amount), hash: r.hash };
    },
  );
  return reply.status(201).send(out);
});

app.get('/me/feed', async (req, reply) => {
  const s = readSession(req);
  const topic = s.role === 'merchant' ? topics.merchant(s.actorId) : topics.user(s.actorId);
  await subscribe(reply, topic, req.headers['last-event-id'] as string | undefined);
});

// ─── 1. 충전 ────────────────────────────────────────────────────────

app.get('/charges/preview', async (req) => {
  const { amount } = body(z.object({ amount: z.coerce.bigint().positive() }), req.query);
  const [payerAmount, subsidyAmount] = (await exchange.read.previewCharge([amount])) as [bigint, bigint];
  return { gross: String(amount), payerAmount: String(payerAmount), subsidyAmount: String(subsidyAmount) };
});

app.post('/charges', async (req, reply) => {
  const s = requireRole(req, 'user');
  const b = body(CreateChargeBody, req.body);
  const out = await withIdempotency(s.actorId, b.idempotencyKey, { amount: String(b.amount) }, () =>
    Charge.createCharge(
      s.actorId,
      b.amount,
      idempotencyEntityId(s.actorId, b.idempotencyKey, 'charge'),
    ),
  );
  return reply.status(201).send(out);
});

app.get('/charges/:id', async (req) => {
  const { id } = req.params as { id: string };
  const c = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (!c) throw new AppError('NOT_FOUND', 404);
  return Charge.present(c);
});

// ─── 2. QR 결제 ─────────────────────────────────────────────────────

app.get('/merchant/qr', async (req) => {
  const s = requireRole(req, 'merchant');
  const { amount } = body(z.object({ amount: z.coerce.bigint().positive().optional() }), req.query);
  return issueQr(s.actorId, amount);
});

/**
 * 결제 확인 화면용 조회 — QR을 검증만 하고 가맹점 이름·금액을 돌려준다.
 *
 * QR에는 가맹점 UUID만 들어 있어서 클라이언트 혼자서는 이름을 알 수 없다.
 * 사용자가 서명 전에 "누구에게 얼마를" 보내는지 확인하는 화면이 필요하므로
 * 여기서 이름을 해석해 준다. nonce는 소비하지 않는다(결제 시 소비).
 */
app.get('/payments/preview', async (req) => {
  requireRole(req, 'user');
  const { qrPayload } = body(z.object({ qrPayload: z.string().min(1) }), req.query);
  const qr = await decodeQr(qrPayload);
  const merchant = await loadActor(qr.merchantId);
  return {
    merchantId: merchant.id,
    merchantName: merchant.displayName,
    amount: qr.amount === null ? null : String(qr.amount),
    dynamic: qr.nonce !== null,
  };
});

app.post('/payments', async (req, reply) => {
  const s = requireRole(req, 'user');
  const b = body(CreatePaymentBody, req.body);
  const out = await withIdempotency(
    s.actorId, b.idempotencyKey,
    { qrPayload: b.qrPayload, amount: b.amount ? String(b.amount) : null },
    () => Payment.createPayment(
      s.actorId,
      b.qrPayload,
      b.amount,
      idempotencyEntityId(s.actorId, b.idempotencyKey, 'payment'),
    ),
  );
  return reply.status(201).send(out);
});

app.get('/payments/:id', async (req) => {
  const { id } = req.params as { id: string };
  const p = await q1<any>(
    `SELECT p.*, m.display_name AS merchant_name, u.display_name AS user_name
     FROM payments p JOIN actors m ON m.id=p.merchant_id JOIN actors u ON u.id=p.user_id
     WHERE p.id=$1`, [id],
  );
  if (!p) throw new AppError('NOT_FOUND', 404);
  return Payment.present(p);
});

// ─── 3~4. 정산 / 출금 ───────────────────────────────────────────────

app.get('/merchant/summary', async (req) => {
  const s = requireRole(req, 'merchant');
  return Settle.merchantSummary(s.actorId);
});

app.post('/redemptions', async (req, reply) => {
  const s = requireRole(req, 'merchant');
  const b = body(CreateRedemptionBody, req.body);
  const out = await withIdempotency(s.actorId, b.idempotencyKey, { amount: String(b.amount) }, () =>
    Settle.createRedemption(
      s.actorId,
      b.amount,
      idempotencyEntityId(s.actorId, b.idempotencyKey, 'redemption'),
    ),
  );
  return reply.status(201).send(out);
});

app.post('/merchant/withdrawals', async (req, reply) => {
  const s = requireRole(req, 'merchant');
  const b = body(CreateWithdrawalBody, req.body);
  const out = await withIdempotency(s.actorId, b.idempotencyKey, { amount: String(b.amount) }, () =>
    Settle.createWithdrawal(
      s.actorId,
      b.amount,
      idempotencyEntityId(s.actorId, b.idempotencyKey, 'withdrawal'),
    ),
  );
  return reply.status(201).send(out);
});

/**
 * 출금 — 상품권 매출을 원화로 바꿔 출금 지갑까지 한 번에 보낸다.
 *
 * 예전에는 '전환'과 '출금'이 따로였다. 가맹점이 하고 싶은 일은 하나뿐인데
 * (받은 돈을 내 지갑으로 빼기) 화면과 API가 둘로 나뉘어, 전환만 해 두고 출금을
 * 잊으면 돈이 중간에 서 있었다. 두 단계를 한 요청으로 묶는다.
 *
 * 두 단계 모두 요청 키에서 결정론적으로 파생된 id를 쓰므로, 중간에 끊겨 같은 키로
 * 다시 불러도 이어서 끝난다 — 전환만 끝난 상태에서 재요청하면 출금부터 이어간다.
 *
 * 바꾸는 금액은 요청액 전부가 아니라 정산 지갑에 모자란 만큼이다. 늘 전부를
 * 바꾸면 앞선 출금이 중간에 끊겨 정산 지갑에 남은 원화를 영영 빼지 못했다 —
 * 가맹점 앱에는 상환 없이 출금만 하는 길이 없기 때문이다.
 */
app.post('/merchant/payouts', async (req, reply) => {
  const s = requireRole(req, 'merchant');
  const b = body(CreateRedemptionBody, req.body);
  const out = await withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { amount: String(b.amount) },
    async () => {
      const before = await Settle.merchantSummary(s.actorId);
      const have = BigInt(before.settledMkrw);
      const shortfall = b.amount > have ? b.amount - have : 0n;
      const redemption =
        shortfall > 0n
          ? await Settle.createRedemption(
              s.actorId,
              shortfall,
              idempotencyEntityId(s.actorId, b.idempotencyKey, 'redemption'),
            )
          : null;
      const withdrawal = await Settle.createWithdrawal(
        s.actorId,
        b.amount,
        idempotencyEntityId(s.actorId, b.idempotencyKey, 'withdrawal'),
      );
      return { amount: String(b.amount), redemption, withdrawal };
    },
  );
  return reply.status(201).send(out);
});

app.get('/merchant/feed', async (req, reply) => {
  const s = requireRole(req, 'merchant');
  await subscribe(reply, topics.merchant(s.actorId), req.headers['last-event-id'] as string | undefined);
});

// ─── 5. 취소 ────────────────────────────────────────────────────────

app.post('/refund-requests', async (req, reply) => {
  const s = requireRole(req, 'user');
  const b = body(CreateCancelBody, req.body);
  const out = await withIdempotency(
    s.actorId, b.idempotencyKey,
    { paymentId: b.paymentId, amount: String(b.amount), reason: b.reason ?? null },
    () => Cancel.requestCancel(
      s.actorId,
      b.paymentId,
      b.amount,
      b.reason,
      idempotencyEntityId(s.actorId, b.idempotencyKey, 'cancel'),
    ),
  );
  return reply.status(201).send(out);
});

app.get('/refund-requests/:id/status', async (req) => {
  const { id } = req.params as { id: string };
  const c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [id]);
  if (!c) throw new AppError('NOT_FOUND', 404);
  return Cancel.present(c);
});

app.get('/merchant/refund-approvals', async (req) => {
  const s = requireRole(req, 'merchant');
  return Cancel.listPendingApprovals(s.actorId);
});

app.post('/merchant/refund-approvals/:id', async (req) => {
  const s = requireRole(req, 'merchant');
  const { id } = req.params as { id: string };
  const b = body(DecideCancelBody, req.body);
  return withIdempotency(s.actorId, b.idempotencyKey, { id, approve: b.approve }, () =>
    Cancel.decideCancel(s.actorId, id, b.approve),
  );
});

// ─── 운영자 콘솔 ────────────────────────────────────────────────────

app.get('/admin/metrics', async (req) => {
  requireRole(req, 'admin');
  return Admin.metrics();
});

app.get('/admin/events', async (req, reply) => {
  requireRole(req, 'admin');
  const { limit, offset } = body(
    z.object({
      limit: z.coerce.number().int().positive().max(200).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    }),
    req.query,
  );
  const { total, events } = await Admin.eventHistory(limit ?? 25, offset ?? 0);
  // 본문은 배열 그대로 두고 전체 건수는 헤더로 보낸다. 응답 모양을 객체로 바꿨더니
  // 아직 옛 번들을 들고 있던 브라우저가 [...data]에서 터져 콘솔이 빈 화면이 됐다.
  // 목록 API의 모양은 프런트 배포와 무관하게 유지한다.
  reply.header('x-total-count', String(total));
  return events;
});

app.get('/admin/snapshot', async (req) => {
  requireRole(req, 'admin');
  return Admin.onchainSnapshot();
});

// 감사 로그는 운영자 세션이면 열린다. 데모 게이트를 통과한 사람만 여기까지 오므로
// 문을 하나 더 두지 않는다 — 대신 누가 언제 무엇을 열람했는지는 그대로 남긴다.
app.get('/admin/audit', async (req) => {
  const s = requireRole(req, 'admin');
  const { target, from, to } = body(
    z.object({ target: z.string().optional(), from: z.string().optional(), to: z.string().optional() }),
    req.query,
  );
  recordActivity('backend', '감사 로그 열람', {
    auditor: s.displayName, target: target ?? '전체', demoUser: req.demoUser,
  });
  return Admin.auditView(
    (target as Address) ?? null,
    from ? new Date(from) : undefined,
    to ? new Date(to) : undefined,
  );
});

app.get('/admin/audit/reads', async (req) => {
  requireRole(req, 'admin');
  return Admin.auditReads();
});

app.post('/admin/kyc', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      address: z.string(),
      expiry: z.number().int().optional(),
      revoke: z.boolean().optional(),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const op = `admin:${s.actorId}:${b.idempotencyKey}:kyc`;
    const r = b.revoke
      ? await Admin.revokeKyc(b.address as Address, op)
      : await Admin.setKyc(
          b.address as Address,
          b.expiry ?? Math.floor(Date.now() / 1000) + 31_536_000,
          op,
        );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/merchants', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      address: z.string(),
      regionCode: z.number().int().min(0).max(65535),
      businessCode: z.number().int().min(0).max(65535),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const r = await Admin.registerMerchant(
      b.address as Address,
      b.regionCode,
      b.businessCode,
      `admin:${s.actorId}:${b.idempotencyKey}:register-merchant`,
    );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.patch('/admin/merchants', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(z.object({
    address: z.string(),
    status: z.number().int().min(0).max(3),
    idempotencyKey: z.string().min(8),
  }), req.body);
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const r = await Admin.setMerchantStatus(
      b.address as Address,
      b.status,
      `admin:${s.actorId}:${b.idempotencyKey}:merchant-status`,
    );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/subsidy/fund', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(z.object({
    amount: z.coerce.bigint().positive(), idempotencyKey: z.string().min(8),
  }), req.body);
  return withIdempotency(s.actorId, b.idempotencyKey, { amount: String(b.amount) }, async () => {
    const r = await Admin.fundSubsidy(
      b.amount,
      `admin:${s.actorId}:${b.idempotencyKey}:subsidy`,
    );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/freeze', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(z.object({
    address: z.string(), on: z.boolean(), idempotencyKey: z.string().min(8),
  }), req.body);
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const r = await Admin.freeze(
      b.address as Address,
      b.on,
      `admin:${s.actorId}:${b.idempotencyKey}:freeze`,
    );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/force-recover', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      from: z.string(), to: z.string(), amount: z.coerce.bigint().positive(),
      reason: z.string(), idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { ...b, amount: String(b.amount) },
    async () => {
      const r = await Admin.forceRecover(
        b.from as Address,
        b.to as Address,
        b.amount,
        b.reason,
        `admin:${s.actorId}:${b.idempotencyKey}:force-recover`,
      );
      return { hash: r.hash, explorer: explorerTx(r.hash) };
    },
  );
});

app.post('/admin/onramp', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(z.object({
    address: z.string(), amount: z.coerce.bigint().positive(), idempotencyKey: z.string().min(8),
  }), req.body);
  return withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { address: b.address, amount: String(b.amount) },
    async () => {
      const r = await Admin.mintMkrw(
        b.address as Address,
        b.amount,
        `admin:${s.actorId}:${b.idempotencyKey}:onramp`,
      );
      return { hash: r.hash, explorer: explorerTx(r.hash) };
    },
  );
});

app.get('/admin/report', async (req) => {
  requireRole(req, 'admin');
  const qs = body(
    z.object({
      merchants: z.coerce.number().int().positive().optional(),
      settlementDaysPerYear: z.coerce.number().int().positive().optional(),
      chargesPerYear: z.coerce.number().int().positive().optional(),
    }),
    req.query,
  );
  return Admin.costReport(qs);
});

app.get('/admin/feed', async (req, reply) => {
  requireRole(req, 'admin');
  await subscribe(reply, topics.admin(), req.headers['last-event-id'] as string | undefined);
});

app.get('/admin/activity-feed', async (req, reply) => {
  requireRole(req, 'admin');
  subscribeActivity(reply);
});

// ─── health ─────────────────────────────────────────────────────────

app.get('/health', async () => {
  const [block, dbOk] = await Promise.all([
    (await import('./chain/client.ts')).publicClient.getBlockNumber(),
    pool.query('SELECT 1').then(() => true).catch(() => false),
  ]);
  return {
    ok: dbOk,
    chainId: config.chain.chainId,
    block: String(block),
    privacyAdapter: privacy.kind,
    privacy: privacyHealth(),
    contracts: config.addr,
  };
});

// ─── boot ───────────────────────────────────────────────────────────

const start = async () => {
  recordActivity('system', 'Chak API 시작 중', {
    port: config.port,
    chainId: config.chain.chainId,
    privacyAdapter: config.app.privacyAdapter,
  });
  await initializePrivacy();
  await resyncNonces();
  startSweeper(5_000);
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info(
    { port: config.port, chainId: config.chain.chainId, privacy: privacy.kind },
    'chak api ready',
  );
};

start().catch((e) => {
  logger.error({ err: e }, 'boot failed');
  process.exit(1);
});
