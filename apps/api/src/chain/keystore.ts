import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from '@chak/shared';
import { config } from '../config.ts';

/**
 * 키스토어 (spec §6.2).
 *
 * 공개된 테스트 니모닉을 쓰므로 가치 없는 데브넷 전용이지만, 키는 그대로
 * AES-256-GCM 키스토어를 거쳐 저장한다 — 운영 전환 시 신규 니모닉 + KMS로
 * 교체되는 경로를 PoC에서 그대로 검증하기 위함이다.
 */

export interface EncryptedKey {
  iv: string;
  tag: string;
  ciphertext: string;
  version: 1;
}

export type EncryptedSecret = EncryptedKey;

const masterKey = Buffer.from(config.wallets.masterKey, 'hex');
if (masterKey.length !== 32) {
  throw new Error('KEYSTORE_MASTER_KEY must be 32 bytes (64 hex chars)');
}

export function encryptKey(pk: Hex): EncryptedKey {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
  const ct = Buffer.concat([cipher.update(pk.slice(2), 'hex'), cipher.final()]);
  return {
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    ciphertext: ct.toString('hex'),
    version: 1,
  };
}

export function decryptKey(e: EncryptedKey): Hex {
  const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(e.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(e.tag, 'hex'));
  const pt = Buffer.concat([
    decipher.update(Buffer.from(e.ciphertext, 'hex')),
    decipher.final(),
  ]);
  return `0x${pt.toString('hex')}` as Hex;
}

/** Encrypt non-key recovery material (for example a PB mnemonic) at rest. */
export function encryptSecret(value: string): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    ciphertext: ct.toString('hex'),
    version: 1,
  };
}

export function decryptSecret(e: EncryptedSecret): string {
  const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(e.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(e.tag, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(e.ciphertext, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

// ─── HD 파생 (spec §2.5) ────────────────────────────────────────────
// 사용자 k → 개인 10+2k, 지자체 11+2k
// 가맹점 j → 개인 20+2j, 정산   21+2j

export interface DerivedWallet {
  address: Address;
  privateKey: Hex;
  path: string;
  index: number;
}

export function deriveAt(index: number): DerivedWallet {
  const path = `m/44'/60'/0'/0/${index}` as const;
  const account = mnemonicToAccount(config.wallets.mnemonic, { path });
  return {
    address: account.address as Address,
    privateKey: (account.getHdKey().privateKey
      ? `0x${Buffer.from(account.getHdKey().privateKey!).toString('hex')}`
      : '0x') as Hex,
    path,
    index,
  };
}

export function userWallets(k: number) {
  const base = config.wallets.userBase;
  return { personal: deriveAt(base + 2 * k), gov: deriveAt(base + 2 * k + 1) };
}

export function merchantWallets(j: number) {
  const base = config.wallets.merchantBase;
  return { personal: deriveAt(base + 2 * j), gov: deriveAt(base + 2 * j + 1) };
}

/** 저장된 암호화 키에서 서명 계정 복원 */
export function accountFromEncrypted(e: EncryptedKey) {
  return privateKeyToAccount(decryptKey(e));
}
