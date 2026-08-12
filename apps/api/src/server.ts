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
});

const requestStarted = new WeakMap<object, number>();
const quietPaths = new Set([
  '/health',
  '/admin/activity-feed',
  '/admin/feed',
  '/me/feed',
  '/merchant/feed',
  '/admin/metrics',
  '/admin/snapshot',
]);

app.addHook('onRequest', async (req) => {
  requestStarted.set(req, Date.now());
});

app.addHook('onResponse', async (req, reply) => {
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

// ─── auth ───────────────────────────────────────────────────────────

app.get('/personas', async () => {
  const rows = await q<any>(
    `SELECT a.id, a.slug, a.role, a.display_name, a.business_code,
            MAX(CASE WHEN w.kind='personal' THEN w.address END) AS personal,
            MAX(CASE WHEN w.kind='gov' THEN w.address END) AS gov
     FROM actors a JOIN wallets w ON w.actor_id=a.id
     GROUP BY a.id ORDER BY a.role DESC, a.slug`,
  );
  return rows.map((r) => ({
    id: r.id, slug: r.slug, role: r.role, name: r.display_name,
    businessCode: r.business_code, personal: r.personal, gov: r.gov,
  }));
});

/**
 * 계정 신규 생성 (로그인 화면의 '새로 만들기').
 *
 * 지갑 파생·명부 등록·permit까지 끝나야 쓸 수 있는데 온체인 트랜잭션이 3~5건이라
 * 몇 초 걸린다. 요청을 붙잡아 두지 않고 202로 토큰을 먼저 주고, 진행 상황은
 * /personas/:id/provisioning으로 폴링하게 한다.
 *
 * 데모용이라 인증을 걸지 않는다 — 기존 /auth/login이 이미 무인증 페르소나
 * 스위처이므로 여기만 잠가 봐야 의미가 없다. 공개 배포 시 둘 다 막아야 한다.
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
  const [payments, charges, cancels] = await Promise.all([
    Payment.listHistory(s.actorId, s.role === 'merchant' ? 'merchant' : 'user'),
    q<any>(`SELECT * FROM charges WHERE actor_id=$1 ORDER BY created_at DESC LIMIT 50`, [s.actorId]),
    Cancel.listForUser(s.actorId),
  ]);
  return {
    payments: payments.map(Payment.present),
    charges: charges.map(Charge.present),
    cancels,
  };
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

app.get('/admin/snapshot', async (req) => {
  requireRole(req, 'admin');
  return Admin.onchainSnapshot();
});

app.get('/admin/audit', async (req) => {
  requireRole(req, 'admin');
  const { target, from, to } = body(
    z.object({ target: z.string().optional(), from: z.string().optional(), to: z.string().optional() }),
    req.query,
  );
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

app.get('/admin/policy-demo', async (req) => {
  requireRole(req, 'admin');
  return Admin.policyDemo();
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
