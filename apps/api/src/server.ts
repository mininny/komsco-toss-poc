import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import {
  CreateChargeBody,
  CreatePaymentBody,
  CreateRedemptionBody,
  CreateWithdrawalBody,
  CreateCancelBody,
  DecideCancelBody,
  IdParam,
  AddressInput,
  type Address,
  splitPayout,
} from '@chak/shared';
import { config } from './config.ts';
import { pool, q, q1 } from './db/index.ts';
import { logger } from './lib/logger.ts';
import { AppError } from './lib/errors.ts';
import { idempotencyEntityId, withIdempotency } from './lib/idempotency.ts';
import { signToken, readSession, requireRole, loadActor, assertParty } from './lib/auth.ts';
import {
  assertNotThrottled,
  clearFailures,
  hashPassword,
  normalizeUsername,
  readGate,
  recordFailure,
  signGateToken,
  throttleKey,
  verifyPassword,
  type GateIdentity,
} from './lib/gate.ts';
import { subscribe, topics } from './realtime/sse.ts';
import { recordActivity, subscribeActivity } from './realtime/activity.ts';
import { resyncNonces } from './chain/txQueue.ts';
import { startSweeper } from './recovery/sweep.ts';
import { krw, lct, exchange, explorerAddress, explorerTx } from './chain/client.ts';
import { initializePrivacy, privacy, privacyHealth, PbPending } from './privacy/index.ts';
import { issueQr, decodeQr } from './qr.ts';
import * as Charge from './domain/charge.ts';
import * as Payment from './domain/payment.ts';
import * as Settle from './domain/settlement.ts';
import * as Cancel from './domain/cancel.ts';
import * as Admin from './domain/admin.ts';
import * as Provisioning from './domain/provisioning.ts';

/**
 * Request deadline.
 *
 * Privacy pool calls can wait up to PB_TIMEOUT_MS (180s by default), and that wait
 * happens inside the request path. Without a server-side deadline, a slow PB left
 * connections hanging for 3 minutes while holding DB connections (max 12), and a
 * demo with three apps polling side by side stalled entirely.
 *
 * Exceeding the deadline means "not yet", not failure — the work is already
 * persisted and calling again with the same idempotency key converges on the same result.
 */
const app = Fastify({
  logger: false,
  requestTimeout: config.app.requestTimeoutMs,
  connectionTimeout: config.app.requestTimeoutMs + 5_000,
});
await app.register(cors, {
  // Local development remains convenient; production refuses to boot without an exact allowlist.
  origin: config.app.corsOrigins.length ? config.app.corsOrigins : true,
  credentials: true,
  // Custom headers are unreadable in the browser unless they are exposed
  exposedHeaders: ['x-total-count'],
});

const requestStarted = new WeakMap<object, number>();

/**
 * Paths kept out of the activity log.
 *
 * These are reads the UI issues on its own every few seconds. Unfiltered they pile
 * up several lines per second and push the state transitions, contract and PB
 * records worth showing out of the ring buffer. Three apps side by side (/stage)
 * triples that rate.
 */
const quietPaths = new Set([
  '/health',
  '/admin/activity-feed',
  '/admin/feed',
  '/me/feed',
  '/merchant/feed',
  '/admin/metrics',
  '/admin/snapshot',
  // UI polling — rereads values rather than reflecting anything the system did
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
  // A CORS preflight is a protocol question the browser asks just before the real
  // request. It carries no auth header, so it records nothing about who did what,
  // and the real request is logged right after. Worse, GET logs at debug and folds
  // away by default while OPTIONS logged at info and loomed larger than the substance.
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
  const level =
    reply.statusCode >= 500
      ? 'error'
      : reply.statusCode >= 400
        ? 'warn'
        : req.method === 'GET'
          ? 'debug'
          : 'info';
  recordActivity(
    'api',
    `${req.method} ${path} 응답 ${reply.statusCode}`,
    {
      requestId: req.id,
      durationMs,
      ...(req.demoUser ? { demoUser: req.demoUser } : {}),
      ...(actor ?? {}),
    },
    level,
  );
});

// Serialize BigInt to JSON as a string, in every response
app.setSerializerCompiler(
  () => (data) => JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
);

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof AppError) return reply.status(err.httpStatus).send(err.toJSON());
  if (err instanceof z.ZodError) {
    return reply.status(400).send({
      error: { code: 'VALIDATION', message: '요청 형식이 올바르지 않습니다', detail: err.issues },
    });
  }
  // Not settled yet is not failure. A 500 reads to the client as "it failed, start
  // over", when the right move is to call again with the same idempotency key.
  if (err instanceof PbPending) {
    return reply.status(409).send(new AppError('PROCESSING', 409).toJSON());
  }
  logger.error({ err }, 'unhandled');
  return reply
    .status(500)
    .send({ error: { code: 'INTERNAL', message: '일시적인 오류가 발생했습니다' } });
});

const body = <T extends z.ZodTypeAny>(s: T, raw: unknown): z.infer<T> => s.parse(raw);

// ─── Demo gate ──────────────────────────────────────────────────────
//
// Only the paths below are open without an account. Everything else (persona list
// and login included) requires a demo account token — the same door applies when
// the API is called directly, bypassing the frontend.

const PUBLIC_PATHS = new Set(['/health', '/auth/signin']);

declare module 'fastify' {
  interface FastifyRequest {
    demoUser?: string;
    gate?: GateIdentity;
  }
}

app.addHook('onRequest', async (req) => {
  if (req.method === 'OPTIONS') return; // a CORS preflight cannot carry the header
  const path = req.url.split('?')[0] ?? req.url;
  if (PUBLIC_PATHS.has(path)) return;
  const gate = readGate(req);
  req.gate = gate;
  req.demoUser = gate.username;
});

const Credentials = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(200),
});

/**
 * Demo login.
 *
 * There is no signup path — accounts exist only where an operator created them
 * (apps/api/src/scripts/users.ts). Knowing the public URL is not enough to get in.
 */
app.post('/auth/signin', async (req) => {
  const b = body(Credentials, req.body);
  const username = normalizeUsername(b.username);
  const key = throttleKey(req, username);
  assertNotThrottled(key);

  const row = await q1<{ id: string; username: string; password_hash: string; is_admin: boolean }>(
    `SELECT id::text, username, password_hash, is_admin FROM app_users WHERE lower(username)=lower($1)`,
    [username],
  );
  // Hash once even for an unknown username, so response time does not leak existence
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
    token: signGateToken({
      userId: row.id,
      username: row.username,
      isAdmin: row.is_admin === true,
    }),
    user: { username: row.username, isAdmin: row.is_admin === true },
  };
});

/** Token check — decides whether a reload or home-screen launch must show the gate again */
app.get('/auth/session', async (req) => {
  const gate = readGate(req);
  return { username: gate.username, isAdmin: gate.isAdmin };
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
    id: r.id,
    slug: r.slug,
    role: r.role,
    name: r.display_name,
    businessCode: r.business_code,
    personal: r.personal,
    gov: r.gov,
    // me right after login comes from this list. Omitting it leaves the registration
    // date blank in account management until a reload (present on /me, absent here).
    createdAt: r.created_at,
  }));
});

/**
 * Creates a new account ("create new" on the login screen).
 *
 * An account is usable only after wallet derivation, registry entries and permit,
 * which takes seconds across 3-5 on-chain transactions. Rather than holding the
 * request, return 202 with the token and let the client poll
 * /personas/:id/provisioning.
 *
 * Only user and merchant can be created here (role enum). The operator persona
 * comes from seed only, and switching to it requires the operator flag on the demo
 * account (see /auth/login). Both paths sit behind the demo gate (hook above).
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
  // Runs in the background — a failure stays in provisioning_jobs and the sweep resumes it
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
  const s = readSession(req);
  const { id } = body(IdParam, req.params);
  // A freshly created account polls its own provisioning state with its own token
  // (the one POST /personas returned)
  assertParty(s, id);
  return Provisioning.jobStatus(id);
});

/**
 * Persona switching.
 *
 * User and merchant personas have no password — the demo exists to show paying as
 * 김민수 and receiving as 동네슈퍼 in one sitting, and a login screen in between
 * breaks that. This layer assumes the demo gate already vetted the person.
 *
 * The operator is the exception. An operator session opens other people's shielded
 * transactions (/admin/audit), force recovery (/admin/force-recover), minting
 * (/admin/onramp) and freezing, yet anyone past the gate used to obtain it with a
 * single {personaId:"admin"}. It is now granted only to demo accounts carrying the
 * operator flag (`pnpm users grant <username>`).
 */
app.post('/auth/login', async (req) => {
  const { personaId } = body(z.object({ personaId: z.string().min(1).max(64) }), req.body);
  const a = await q1<any>(
    `SELECT id, role, display_name FROM actors WHERE slug=$1 OR id::text=$1`,
    [personaId],
  );
  if (!a) throw new AppError('NOT_FOUND', 404);
  if (a.role === 'admin' && !req.gate?.isAdmin) throw new AppError('FORBIDDEN', 403);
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
    q<any>(`SELECT * FROM charges WHERE actor_id=$1 ORDER BY created_at DESC LIMIT 50`, [
      s.actorId,
    ]),
    Cancel.listForUser(s.actorId),
    // Read by the settlement tab of merchant sales history. Redemption (voucher to
    // KRW) and withdrawal (settlement account to payout account) live in separate
    // tables but read better as one thread on screen.
    isMerchant
      ? q<any>(`SELECT * FROM redemptions WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 50`, [
          s.actorId,
        ])
      : Promise.resolve([]),
    isMerchant
      ? q<any>(`SELECT * FROM withdrawals WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 50`, [
          s.actorId,
        ])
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
 * Bank deposit — funds the linked wallet with KRW.
 *
 * A real service would pull from the user's bank account over open banking. The PoC
 * has no bank, so it mints mKRW in the same place. This used to live only in the
 * operator console, forcing the presenter to press it on the user's behalf; funding
 * one's own charge is the user's job, so it moved into the user app. The cap exists
 * only to bound mistakes.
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

// ─── 1. Charge ──────────────────────────────────────────────────────

app.get('/charges/preview', async (req) => {
  const { amount } = body(z.object({ amount: z.coerce.bigint().positive() }), req.query);
  const [payerAmount, subsidyAmount] = (await exchange.read.previewCharge([amount])) as [
    bigint,
    bigint,
  ];
  return {
    gross: String(amount),
    payerAmount: String(payerAmount),
    subsidyAmount: String(subsidyAmount),
  };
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
  const s = readSession(req);
  const { id } = body(IdParam, req.params);
  const c = await q1<any>(`SELECT * FROM charges WHERE id=$1`, [id]);
  if (!c) throw new AppError('NOT_FOUND', 404);
  assertParty(s, c.actor_id);
  return Charge.present(c);
});

// ─── 2. QR payment ──────────────────────────────────────────────────

app.get('/merchant/qr', async (req) => {
  const s = requireRole(req, 'merchant');
  const { amount } = body(z.object({ amount: z.coerce.bigint().positive().optional() }), req.query);
  return issueQr(s.actorId, amount);
});

/**
 * Read for the payment confirmation screen — verifies the QR and returns the
 * merchant name and amount.
 *
 * A QR carries only the merchant UUID, so the client cannot resolve the name on its
 * own. The user needs to see who and how much before signing, so the name is
 * resolved here. The nonce is not consumed; payment consumes it.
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
    s.actorId,
    b.idempotencyKey,
    { qrPayload: b.qrPayload, amount: b.amount ? String(b.amount) : null },
    () =>
      Payment.createPayment(
        s.actorId,
        b.qrPayload,
        b.amount,
        idempotencyEntityId(s.actorId, b.idempotencyKey, 'payment'),
      ),
  );
  return reply.status(201).send(out);
});

app.get('/payments/:id', async (req) => {
  const s = readSession(req);
  const { id } = body(IdParam, req.params);
  const p = await q1<any>(
    `SELECT p.*, m.display_name AS merchant_name, u.display_name AS user_name
     FROM payments p JOIN actors m ON m.id=p.merchant_id JOIN actors u ON u.id=p.user_id
     WHERE p.id=$1`,
    [id],
  );
  if (!p) throw new AppError('NOT_FOUND', 404);
  // A payment has two parties — payer and payee may both read it as their own
  assertParty(s, p.user_id, p.merchant_id);
  return Payment.present(p);
});

// ─── 3-4. Settlement / withdrawal ───────────────────────────────────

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
 * Payout — converts voucher revenue to KRW and sends it to the payout wallet in one go.
 *
 * Conversion and withdrawal used to be separate. A merchant wants one thing (move
 * received money to their wallet), but the screen and API split it in two, so
 * converting and forgetting to withdraw left money stranded midway. Both steps are
 * now one request.
 *
 * Both steps use ids derived deterministically from the request key, so an
 * interruption followed by a call with the same key finishes the rest — a retry
 * after conversion alone resumes at the withdrawal.
 *
 * The converted amount is the shortfall in the settlement wallet, not the full
 * request. Always converting everything meant KRW left in the settlement wallet by
 * an interrupted earlier withdrawal could never be taken out, because the merchant
 * app has no withdraw-without-redeem path.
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

      // Redemption pays the won straight into the payout wallet now (it unshields
      // and redeems there), so the transfer leg is only for won an older payout
      // left behind in the settlement wallet. On the ordinary path there are none
      // and no withdrawal row is written at all.
      const { fromSettlement, shortfall } = splitPayout(b.amount, BigInt(before.settledMkrw));

      const redemption =
        shortfall > 0n
          ? await Settle.createRedemption(
              s.actorId,
              shortfall,
              idempotencyEntityId(s.actorId, b.idempotencyKey, 'redemption'),
              'payout',
            )
          : null;
      const withdrawal =
        fromSettlement > 0n
          ? await Settle.createWithdrawal(
              s.actorId,
              fromSettlement,
              idempotencyEntityId(s.actorId, b.idempotencyKey, 'withdrawal'),
            )
          : null;
      return { amount: String(b.amount), redemption, withdrawal };
    },
  );
  return reply.status(201).send(out);
});

app.get('/merchant/feed', async (req, reply) => {
  const s = requireRole(req, 'merchant');
  await subscribe(
    reply,
    topics.merchant(s.actorId),
    req.headers['last-event-id'] as string | undefined,
  );
});

// ─── 5. Cancellation ────────────────────────────────────────────────

app.post('/refund-requests', async (req, reply) => {
  const s = requireRole(req, 'user');
  const b = body(CreateCancelBody, req.body);
  const out = await withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { paymentId: b.paymentId, amount: String(b.amount), reason: b.reason ?? null },
    () =>
      Cancel.requestCancel(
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
  const s = readSession(req);
  const { id } = body(IdParam, req.params);
  const c = await q1<any>(`SELECT * FROM cancel_requests WHERE id=$1`, [id]);
  if (!c) throw new AppError('NOT_FOUND', 404);
  assertParty(s, c.user_id, c.merchant_id);
  return Cancel.present(c);
});

app.get('/merchant/refund-approvals', async (req) => {
  const s = requireRole(req, 'merchant');
  return Cancel.listPendingApprovals(s.actorId);
});

app.post('/merchant/refund-approvals/:id', async (req) => {
  const s = requireRole(req, 'merchant');
  const { id } = body(IdParam, req.params);
  const b = body(DecideCancelBody, req.body);
  return withIdempotency(s.actorId, b.idempotencyKey, { id, approve: b.approve }, () =>
    Cancel.decideCancel(s.actorId, id, b.approve),
  );
});

// ─── Operator console ───────────────────────────────────────────────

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
  // The body stays an array and the total goes in a header. Changing the response
  // to an object broke [...data] in browsers still holding the old bundle, leaving
  // the console blank. List API shapes stay stable regardless of frontend deploys.
  reply.header('x-total-count', String(total));
  return events;
});

app.get('/admin/snapshot', async (req) => {
  requireRole(req, 'admin');
  return Admin.onchainSnapshot();
});

// The audit log opens only to an operator session, and that session is issued only
// to demo accounts with the operator flag (POST /auth/login), so passing the gate
// alone does not reach here — and every access is recorded with who, when and what.
app.get('/admin/audit', async (req) => {
  const s = requireRole(req, 'admin');
  const { target, from, to } = body(
    z.object({
      target: AddressInput.optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
    }),
    req.query,
  );
  recordActivity('backend', '감사 로그 열람', {
    auditor: s.displayName,
    target: target ?? '전체',
    demoUser: req.demoUser,
  });
  return Admin.auditView(target ?? null, from, to);
});

app.get('/admin/audit/reads', async (req) => {
  requireRole(req, 'admin');
  return Admin.auditReads();
});

app.post('/admin/kyc', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      address: AddressInput,
      expiry: z.number().int().optional(),
      revoke: z.boolean().optional(),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const op = `admin:${s.actorId}:${b.idempotencyKey}:kyc`;
    const r = b.revoke
      ? await Admin.revokeKyc(b.address, op)
      : await Admin.setKyc(b.address, b.expiry ?? Math.floor(Date.now() / 1000) + 31_536_000, op);
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/merchants', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      address: AddressInput,
      regionCode: z.number().int().min(0).max(65535),
      businessCode: z.number().int().min(0).max(65535),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const r = await Admin.registerMerchant(
      b.address,
      b.regionCode,
      b.businessCode,
      `admin:${s.actorId}:${b.idempotencyKey}:register-merchant`,
    );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.patch('/admin/merchants', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      address: AddressInput,
      status: z.number().int().min(0).max(3),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const r = await Admin.setMerchantStatus(
      b.address,
      b.status,
      `admin:${s.actorId}:${b.idempotencyKey}:merchant-status`,
    );
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/subsidy/fund', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      amount: z.coerce.bigint().positive(),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, { amount: String(b.amount) }, async () => {
    const r = await Admin.fundSubsidy(b.amount, `admin:${s.actorId}:${b.idempotencyKey}:subsidy`);
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/freeze', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      address: AddressInput,
      on: z.boolean(),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(s.actorId, b.idempotencyKey, b, async () => {
    const r = await Admin.freeze(b.address, b.on, `admin:${s.actorId}:${b.idempotencyKey}:freeze`);
    return { hash: r.hash, explorer: explorerTx(r.hash) };
  });
});

app.post('/admin/force-recover', async (req) => {
  const s = requireRole(req, 'admin');
  const b = body(
    z.object({
      from: AddressInput,
      to: AddressInput,
      amount: z.coerce.bigint().positive(),
      reason: z.string().min(1).max(200),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { ...b, amount: String(b.amount) },
    async () => {
      const r = await Admin.forceRecover(
        b.from,
        b.to,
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
  const b = body(
    z.object({
      address: AddressInput,
      amount: z.coerce.bigint().positive(),
      idempotencyKey: z.string().min(8),
    }),
    req.body,
  );
  return withIdempotency(
    s.actorId,
    b.idempotencyKey,
    { address: b.address, amount: String(b.amount) },
    async () => {
      const r = await Admin.mintMkrw(
        b.address,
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
    pool
      .query('SELECT 1')
      .then(() => true)
      .catch(() => false),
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
