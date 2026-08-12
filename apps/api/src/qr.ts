import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { QrPayload } from '@chak/shared';
import { config } from './config.ts';
import { q1, exec } from './db/index.ts';
import { AppError } from './lib/errors.ts';

/**
 * QR 명세 (spec §11).
 *
 * 가맹점 제시형(MPM) 2종. 서버가 발급하면서 HMAC 서명을 붙이기 때문에,
 * QR을 위조해 다른 가맹점으로 결제를 돌리는 공격(오결제)이 차단된다.
 */

/** 서명 대상 바이트를 일의적으로 결정한다 (키 정렬 + 구분자 고정) */
function canonical(p: Omit<QrPayload, 'sig'>): string {
  return [
    `v=${p.v}`,
    `merchantId=${p.merchantId}`,
    `amount=${p.amount ?? ''}`,
    `nonce=${p.nonce ?? ''}`,
    `exp=${p.exp ?? ''}`,
  ].join('&');
}

function sign(p: Omit<QrPayload, 'sig'>): string {
  return createHmac('sha256', config.app.qrHmacSecret).update(canonical(p)).digest('hex');
}

export async function issueQr(merchantId: string, amount?: bigint) {
  const isDynamic = amount !== undefined;
  const base: Omit<QrPayload, 'sig'> = {
    v: 1,
    merchantId,
    ...(isDynamic
      ? {
          amount: Number(amount),
          nonce: randomBytes(16).toString('hex'),
          exp: Math.floor(Date.now() / 1000) + 300, // 동적 QR 유효기간 5분
        }
      : {}),
  };
  const payload: QrPayload = { ...base, sig: sign(base) };

  if (isDynamic) {
    await exec(
      `INSERT INTO qr_codes (nonce, merchant_id, amount, expires_at)
       VALUES ($1,$2,$3,to_timestamp($4))`,
      [payload.nonce, merchantId, String(amount), payload.exp],
    );
  }

  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return {
    payload: `chak://pay?d=${encoded}`,
    raw: payload,
    nonce: payload.nonce ?? null,
    amount: amount !== undefined ? String(amount) : null,
    expiresAt: payload.exp ? new Date(payload.exp * 1000).toISOString() : null,
  };
}

export interface VerifiedQr {
  merchantId: string;
  amount: bigint | null;
  nonce: string | null;
}

/**
 * QR 검증 — 서명·만료·nonce 미사용까지 본다. nonce를 소비하지는 않는다.
 *
 * 금액은 여기서 강제하지 않는다. 정적 QR은 금액이 비어 있는 것이 정상이고,
 * 결제 확인 화면은 금액을 받기 전에도 가맹점 이름을 보여줘야 하기 때문이다.
 * ("가맹점명 반드시 확인" — 오결제·사칭 QR을 사용자가 걸러내는 지점)
 */
export async function decodeQr(encoded: string): Promise<VerifiedQr> {
  const d = encoded.startsWith('chak://pay?d=') ? encoded.slice('chak://pay?d='.length) : encoded;

  let parsed: QrPayload;
  try {
    parsed = QrPayload.parse(JSON.parse(Buffer.from(d, 'base64url').toString('utf8')));
  } catch {
    throw new AppError('QR_INVALID', 400);
  }

  // 1. HMAC 서명 — timingSafeEqual
  const { sig, ...rest } = parsed;
  const expected = sign(rest);
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AppError('QR_INVALID', 400);
  }

  // 2. 만료
  if (parsed.exp && parsed.exp * 1000 < Date.now()) {
    throw new AppError('QR_EXPIRED', 400);
  }

  // 3. nonce 미사용 (동적 QR 1회용)
  if (parsed.nonce) {
    const row = await q1<{ used_at: string | null }>(
      `SELECT used_at FROM qr_codes WHERE nonce=$1`,
      [parsed.nonce],
    );
    if (!row) throw new AppError('QR_INVALID', 400);
    if (row.used_at) throw new AppError('QR_ALREADY_USED', 409);
  }

  return {
    merchantId: parsed.merchantId,
    amount: parsed.amount !== undefined ? BigInt(parsed.amount) : null,
    nonce: parsed.nonce ?? null,
  };
}

/** 결제용 검증 — 정적 QR이면 사용자가 입력한 금액이 있어야 한다 */
export async function verifyQr(encoded: string, userAmount?: bigint): Promise<VerifiedQr> {
  const qr = await decodeQr(encoded);
  const amount = qr.amount ?? userAmount ?? null;
  if (amount === null || amount <= 0n) throw new AppError('QR_INVALID', 400);
  return { ...qr, amount };
}
