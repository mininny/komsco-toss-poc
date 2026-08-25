import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { QrPayload } from '@chak/shared';
import { config } from './config.ts';
import { q1, exec } from './db/index.ts';
import { AppError } from './lib/errors.ts';

/**
 * QR spec (spec §11).
 *
 * Two merchant-presented (MPM) variants. The server HMAC-signs each code at issue,
 * which blocks forging a QR to redirect a payment to another merchant.
 */

/** Fixes the bytes to be signed unambiguously (sorted keys, fixed separators) */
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
          exp: Math.floor(Date.now() / 1000) + 300, // dynamic QR lifetime: 5 minutes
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
 * QR verification — checks signature, expiry and nonce reuse. Does not consume the nonce.
 *
 * Amount is not enforced here: a static QR legitimately carries none, and the
 * payment confirmation screen must show the merchant name before an amount is
 * entered. That name is where a user catches a misdirected or spoofed QR.
 */
export async function decodeQr(encoded: string): Promise<VerifiedQr> {
  const d = encoded.startsWith('chak://pay?d=') ? encoded.slice('chak://pay?d='.length) : encoded;

  let parsed: QrPayload;
  try {
    parsed = QrPayload.parse(JSON.parse(Buffer.from(d, 'base64url').toString('utf8')));
  } catch {
    throw new AppError('QR_INVALID', 400);
  }

  // 1. HMAC signature — timingSafeEqual
  const { sig, ...rest } = parsed;
  const expected = sign(rest);
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AppError('QR_INVALID', 400);
  }

  // 2. Expiry
  if (parsed.exp && parsed.exp * 1000 < Date.now()) {
    throw new AppError('QR_EXPIRED', 400);
  }

  // 3. Nonce unused (dynamic QR is single-use)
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

/** Payment-time verification — a static QR requires a user-entered amount */
export async function verifyQr(encoded: string, userAmount?: bigint): Promise<VerifiedQr> {
  const qr = await decodeQr(encoded);
  const amount = qr.amount ?? userAmount ?? null;
  if (amount === null || amount <= 0n) throw new AppError('QR_INVALID', 400);
  return { ...qr, amount };
}
