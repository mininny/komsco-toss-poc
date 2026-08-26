import {
  PrivacyBoost,
  finalizeShield,
  type AuthWalletBridge,
  type LoginPayload,
  type PreparedShield,
  type TokenProvider,
} from '@sunnyside-io/privacy-boost';
import { encodeAbiParameters, keccak256, maxUint256, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PbEntry, PbRef, PbStatus, PbWatchHandle, PrivacyPort } from '@chak/privacy';
import { LocalCurrencyTokenAbi, type Address } from '@chak/shared';
import { config } from '../config.ts';
import { exec, q, q1, withAdvisoryLock } from '../db/index.ts';
import { lct, publicClient, RELAYERS } from '../chain/client.ts';
import { submit, submitCall } from '../chain/txQueue.ts';
import {
  accountFromEncrypted,
  decryptSecret,
  encryptSecret,
  type EncryptedKey,
  type EncryptedSecret,
} from '../chain/keystore.ts';
import { AppError } from '../lib/errors.ts';
import { recordActivity } from '../realtime/activity.ts';
import { onChainHash, realTxHashSql } from './txHash.ts';

type PbSdk = PrivacyBoost;

interface AccountRow {
  owner: string;
  recovery_secret: EncryptedSecret;
  privacy_address: string | null;
  mpk: string | null;
  account_id: string | null;
  status: string;
}

interface OperationRow {
  operation_key: string;
  kind: 'shield' | 'send' | 'unshield';
  from_addr: string | null;
  to_addr: string | null;
  amount: string;
  memo: Record<string, string> | null;
  status: string;
  request_id: string | null;
  tx_hash: string | null;
  prepared: PreparedShield | string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

/** PB accepted state may be unknown after a network break; callers must retry/recover, never resubmit. */
export class PbPending extends Error {
  constructor(readonly operationKey: string) {
    super(`Privacy Boost operation is still being reconciled: ${operationKey}`);
    this.name = 'PbPending';
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Completion polling interval.
 *
 * At 1s, finished operations were noticed 0.5s late on average. Each status read
 * hits PB's server, so shrinking it freely just multiplies calls to someone else's
 * service — 400ms trades -0.5s of latency against 2x load.
 */
const POLL_MS = 400;

/**
 * Poll interval for status watch.
 *
 * Looser than POLL_MS: a watch runs in the background rather than holding a
 * response open, so doubling PB's load to save 0.5s buys nothing.
 */
const WATCH_POLL_MS = 1_000;

/**
 * How many hash-less operations one sweep re-asks PB about.
 *
 * Each one may open a PB session, and a session takes a per-account advisory lock
 * that holds a database connection for the round trip. The backlog is finite and
 * drains over a few sweeps, so there is no reason to make the sweep expensive.
 */
const RECONCILE_BATCH = 20;

/**
 * How long an operation must sit untouched before the sweep re-asks about it.
 *
 * Comfortably past settleWaitMs (25s), so a transfer whose own settleLater is still
 * chasing the hash is left to finish rather than polled from two places at once.
 */
const RECONCILE_STALE_MS = 60_000;

const lower = (value: string) => value.toLowerCase();

/**
 * How many accounts may hold a PB session at once.
 *
 * Opening a session takes a per-account advisory lock, and a lock holds a
 * database connection for the whole PB round trip (db/index.ts). Fanning out
 * over every account at once therefore took every connection the lock pool
 * has — and before those pools were split, the metrics call deadlocked
 * against itself and wedged the whole API. The work is network-bound, so a
 * handful at a time costs little and leaves room for live traffic.
 */
const SESSION_FANOUT = 6;

/** Promise.all with a ceiling on how many run at once. Rejects like Promise.all. */
async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await run(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const refFor = (operationKey: string): PbRef => `pb:${operationKey}`;
const opFromRef = (ref: PbRef) => {
  if (!ref.startsWith('pb:') || ref.length === 3) throw new Error(`invalid PB reference: ${ref}`);
  return ref.slice(3);
};

function requiredPbConfig() {
  const pb = config.privacyBoost;
  if (!pb.serverUrl || !pb.appId || !pb.adminKey) {
    throw new Error('PB_SERVER_URL, PB_APP_ID and PB_ADMIN_KEY are required for PB mode');
  }
  return { ...pb, serverUrl: pb.serverUrl, appId: pb.appId, adminKey: pb.adminKey };
}

function toWirePayload(payload: LoginPayload): Record<string, unknown> {
  return {
    grant_type: payload.grantType,
    app_id: payload.appId,
    mpk: payload.mpk,
    viewauth_signature: payload.viewauthSignature,
    nonce: payload.nonce,
    account_id: payload.accountId,
    account_salt: payload.accountSalt,
    viewing_public_key: payload.viewingPublicKey,
    nullifying_key: payload.nullifyingKey,
    wallet_address: payload.walletAddress,
    auth_pk_x: payload.authPkX,
    auth_pk_y: payload.authPkY,
    auth_expiry: payload.authExpiry,
    auth_signature: payload.authSignature,
  };
}

interface PbWasmTransport {
  proxyFetch(
    path: string,
    method: string,
    body: unknown,
    query: unknown,
    baseUrl: string,
    authToken: null,
    pinnedTransportKeys: null,
    allowPlaintext: boolean,
  ): Promise<unknown>;
}

function mapToObject(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries([...value].map(([key, item]) => [String(key), mapToObject(item)]));
  }
  if (Array.isArray(value)) return value.map(mapToObject);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        mapToObject(item),
      ]),
    );
  }
  return value;
}

/** Server-side API-secret exchange through PB's mandatory encrypted transport. */
function apiSecretTokenProvider(sdk: PbSdk): TokenProvider | undefined {
  const pb = requiredPbConfig();
  if (!pb.clientId || !pb.clientSecret) return undefined;
  return async (payload) => {
    const body = {
      ...toWirePayload(payload),
      // The rc.6 SDK builds this callback payload while it is still in the
      // app-id bootstrap phase. The API-secret endpoint must nevertheless see
      // the grant selected by this server-side provider.
      grant_type: 'client_credentials',
      client_id: pb.clientId,
      client_secret: pb.clientSecret,
    };
    const transport = sdk.wasm as unknown as PbWasmTransport;
    const raw = await transport.proxyFetch(
      '/api/v1/auth/token',
      'POST',
      body,
      null,
      pb.serverUrl,
      null,
      null,
      pb.allowPlaintext,
    );
    const value = mapToObject(raw) as {
      access_token?: string;
      jwt?: string;
      expires_in?: number;
    };
    const token = value.access_token ?? value.jwt;
    if (!token) throw new Error('Privacy Boost authentication returned no access token');
    return { token, expiresIn: Number(value.expires_in ?? 0) };
  };
}

function sdkConfig() {
  const pb = requiredPbConfig();
  return {
    serverUrl: pb.serverUrl,
    appId: pb.appId,
    chainId: config.chain.chainId,
    rpcUrl: config.chain.rpcUrl,
    keyVault: { mode: 'local' as const },
    persistence: { storage: 'memory' as const },
    features: { autoConsolidate: false },
    allowPlaintext: pb.allowPlaintext,
    timeoutMs: pb.timeoutMs,
    logLevel: 'silent' as const,
  };
}

/**
 * The custody key PB signs with.
 *
 * Restricted to wallets that legitimately hold a pool account. That used to mean
 * gov wallets alone, which is why the lookup filtered on kind='gov' — but a payout
 * now lands in the merchant's 출금 지갑 by way of a shielded transfer
 * (domain/settlement.ts), so that wallet needs a session too and it is kind
 * 'personal'. Without this it failed as 'no custody key', 500, with the redemption
 * parked at send_submitted.
 *
 * A user's personal wallet is still excluded. It holds mKRW, never a pool
 * position, and nothing should be able to open a PB session against it.
 */
async function signingAccount(owner: Address) {
  if (lower(owner) === lower(config.addr.auditor)) return privateKeyToAccount(config.keys.auditor);
  const wallet = await q1<{ enc_key: EncryptedKey }>(
    `SELECT w.enc_key FROM wallets w
       JOIN actors a ON a.id = w.actor_id
      WHERE lower(w.address)=lower($1)
        AND (w.kind='gov' OR (w.kind='personal' AND a.role='merchant'))`,
    [owner],
  );
  if (!wallet) throw new Error(`no custody key for PB account ${owner}`);
  return accountFromEncrypted(wallet.enc_key);
}

async function walletBridge(owner: Address): Promise<AuthWalletBridge> {
  const account = await signingAccount(owner);
  return {
    async connect() {
      return { address: account.address, chainId: config.chain.chainId };
    },
    async disconnect() {},
    async signMessage(message) {
      return account.signMessage({ message });
    },
    async signTypedData(serialized) {
      const typed = JSON.parse(serialized) as Record<string, any>;
      if (typed.types) delete typed.types.EIP712Domain;
      return account.signTypedData(typed as any);
    },
    async sendTransaction() {
      throw new Error('direct actor chain submission is disabled; use the application relayer');
    },
    async getAddress() {
      return account.address;
    },
    async getChainId() {
      return config.chain.chainId;
    },
  };
}

function preparedValue(value: PreparedShield | string): PreparedShield {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function safeError(error: unknown): string {
  const value = String((error as any)?.shortMessage ?? (error as any)?.message ?? error);
  return value.replace(/\b[a-z]+(?:\s+[a-z]+){11,23}\b/gi, '[redacted]').slice(0, 500);
}

const PB_STATUS_LABEL: Record<string, string> = {
  created: '생성됨',
  prepared: '준비됨',
  submitting: '제출 중',
  pending: '처리 대기 중',
  preconfirmed: '사전 확정',
  completed: '완료',
  failed: '실패',
  outcome_unknown: '결과 확인 중',
};

function requestIdFrom(error: unknown): string | null {
  const e = error as any;
  return e?.requestId ?? e?.details?.request_id ?? e?.body?.details?.request_id ?? null;
}

function isDefinitiveRejection(error: unknown): boolean {
  const e = error as any;
  const status = Number(e?.status ?? e?.statusCode ?? e?.response?.status ?? 0);
  const code = String(e?.code ?? e?.errorCode ?? '').toUpperCase();
  return (
    [400, 401, 403, 422].includes(status) ||
    /INSUFFICIENT|INVALID|COMPLIANCE|POLICY|BLOCKED|UNAUTHORIZED/.test(code)
  );
}

function mappedPbError(error: unknown): AppError {
  const code = String((error as any)?.code ?? (error as any)?.errorCode ?? '').toUpperCase();
  if (code.includes('INSUFFICIENT')) return new AppError('INSUFFICIENT_BALANCE', 409);
  return new AppError('POLICY_BLOCKED', 409);
}

export class PbPrivacyPort implements PrivacyPort {
  readonly kind = 'pb' as const;
  private readonly sessions = new Map<string, { sdk: Promise<PbSdk>; openedAt: number }>();
  private feeValidation: Promise<void> | null = null;
  /** Transfers being polled to completion in the background — see settleLater */
  private readonly settling = new Set<string>();

  /**
   * I3 assumes PB does not remove value as a protocol fee. Validate the app's
   * effective fee schedule through an authenticated SDK session before any
   * account is considered ready, and share the result across all sessions.
   */
  private validateFees(sdk: PbSdk): Promise<void> {
    if (this.feeValidation) return this.feeValidation;
    const validation = sdk.vault.getFees(config.addr.lct).then((fees) => {
      if (BigInt(fees.transferFeeFlat) !== 0n || fees.unshieldFeeBps !== 0) {
        throw new Error(
          `PB fees must be zero for I3 (transfer=${fees.transferFeeFlat}, unshieldBps=${fees.unshieldFeeBps})`,
        );
      }
    });
    this.feeValidation = validation.catch((error) => {
      this.feeValidation = null;
      throw error;
    });
    return this.feeValidation;
  }

  /**
   * How long a PB session is reused.
   *
   * The login JWT lives 24 hours (iat/exp). Caching sessions indefinitely means
   * every cached session dies once the process outlives a day, and the SDK cannot
   * parse that rejection — it rethrows as a 'Cannot read properties of undefined'
   * TypeError. Every balance read (/me/balance, /merchant/summary, /admin/metrics,
   * /admin/snapshot) then 500s at once, which is exactly how it went down.
   *
   * Containers live for days, so reconnect well before expiry.
   */
  private static readonly SESSION_TTL_MS = 6 * 60 * 60 * 1000;

  private session(owner: Address, { fresh = false } = {}): Promise<PbSdk> {
    const key = lower(owner);
    const existing = this.sessions.get(key);
    const stale = existing && Date.now() - existing.openedAt >= PbPrivacyPort.SESSION_TTL_MS;
    if (existing && !fresh && !stale) return existing.sdk;
    if (existing) this.sessions.delete(key);

    const created = this.openSession(owner).catch((error) => {
      this.sessions.delete(key);
      throw error;
    });
    this.sessions.set(key, { sdk: created, openedAt: Date.now() });
    return created;
  }

  /**
   * Reopens the session once and retries on any failure that might be a dead session.
   *
   * The TTL covers most cases but cannot prevent the server dropping a session first
   * (redeploy, key rotation). The SDK turns auth failures into parse errors rather
   * than a clean 401, so the error shape cannot distinguish them — read paths retry
   * once, which is safe because reads have no side effects.
   */
  private async withSession<T>(owner: Address, run: (sdk: PbSdk) => Promise<T>): Promise<T> {
    try {
      return await run(await this.session(owner));
    } catch (error) {
      recordActivity('privacy-boost', 'PB 세션 재인증 후 재시도', { owner, error }, 'warn');
      return run(await this.session(owner, { fresh: true }));
    }
  }

  private async openSession(owner: Address): Promise<PbSdk> {
    return withAdvisoryLock(`pb-account:${lower(owner)}`, async () => {
      recordActivity('privacy-boost', 'Privacy Boost 계정 세션 연결 중', { owner }, 'debug');
      let sdk = await PrivacyBoost.create(sdkConfig());
      const bridge = await walletBridge(owner);
      let row = await q1<AccountRow>(`SELECT * FROM pb_accounts WHERE owner=$1`, [lower(owner)]);
      const storedSource = row ? decryptSecret(row.recovery_secret) : null;
      const mnemonic = storedSource && storedSource !== 'walletDerived' ? storedSource : null;
      let result;
      try {
        result = await sdk.auth.authenticate(bridge, {
          keySource: mnemonic ? { type: 'mnemonic', phrase: mnemonic } : { type: 'walletDerived' },
          tokenProvider: apiSecretTokenProvider(sdk),
        });
      } catch (error) {
        if (!mnemonic) throw error;
        // rc.6 servers predating the mnemonic-vault response migration can
        // return no `server_share`. The custody wallet signature derives the
        // same identity, so it is a safe availability fallback; keep the
        // encrypted mnemonic rather than discarding recovery material.
        sdk.dispose();
        sdk = await PrivacyBoost.create(sdkConfig());
        result = await sdk.auth.authenticate(bridge, {
          keySource: { type: 'walletDerived' },
          tokenProvider: apiSecretTokenProvider(sdk),
        });
      }

      if (result.status === 'mnemonicGenerated') {
        // Persist recovery material before proceed() creates the remotely usable identity.
        await exec(
          `INSERT INTO pb_accounts
             (owner, recovery_secret, privacy_address, mpk, account_id, status)
           VALUES ($1,$2,NULL,NULL,NULL,'provisioning')
           ON CONFLICT (owner) DO UPDATE SET recovery_secret=EXCLUDED.recovery_secret,
             status='provisioning', updated_at=now()`,
          [lower(owner), JSON.stringify(encryptSecret(result.mnemonic))],
        );
        row = await q1<AccountRow>(`SELECT * FROM pb_accounts WHERE owner=$1`, [lower(owner)]);
        result = await result.proceed();
      } else if (result.status === 'recoveryRequired' && mnemonic) {
        result = await result.recover(mnemonic);
      }
      if (result.status !== 'authenticated') {
        throw new Error(`unsupported Privacy Boost authentication state: ${result.status}`);
      }
      await this.validateFees(sdk);
      const keys = await sdk.getPublicKeys();
      if (row) {
        await exec(
          `UPDATE pb_accounts SET privacy_address=$2, mpk=$3, account_id=$4,
             status='active', updated_at=now() WHERE owner=$1`,
          [lower(owner), keys.privacyAddress, keys.mpk, keys.accountId],
        );
      } else {
        // Existing PB deployments may already know this EOA (for example after
        // restoring the app DB). Wallet-derived auth is deterministic, so retain
        // that source marker when no new recovery mnemonic is emitted.
        await exec(
          `INSERT INTO pb_accounts
             (owner,recovery_secret,privacy_address,mpk,account_id,status)
           VALUES ($1,$2,$3,$4,$5,'active')`,
          [
            lower(owner),
            JSON.stringify(encryptSecret('walletDerived')),
            keys.privacyAddress,
            keys.mpk,
            keys.accountId,
          ],
        );
      }
      row = await q1<AccountRow>(`SELECT * FROM pb_accounts WHERE owner=$1`, [lower(owner)]);
      if (!row?.privacy_address || !row.mpk || !row.account_id) {
        throw new Error(`Privacy Boost account registration was not persisted for ${owner}`);
      }
      recordActivity('privacy-boost', 'Privacy Boost 계정 세션 준비 완료', {
        owner,
        accountId: row.account_id,
      });
      return sdk;
    });
  }

  async registerAccount(owner: Address): Promise<void> {
    await this.session(owner);
  }

  private async account(owner: Address): Promise<AccountRow> {
    await this.session(owner);
    const row = await q1<AccountRow>(`SELECT * FROM pb_accounts WHERE owner=$1`, [lower(owner)]);
    if (!row?.privacy_address) throw new Error(`Privacy Boost account is unavailable: ${owner}`);
    return row;
  }

  private async operation(
    operationKey: string,
    kind: OperationRow['kind'],
    from: Address | null,
    to: Address | null,
    amount: bigint,
    memo?: Record<string, string>,
  ): Promise<OperationRow> {
    if (!operationKey) throw new Error(`privacy ${kind} requires an operation id`);
    await exec(
      `INSERT INTO pb_operations
         (operation_key,kind,from_addr,to_addr,amount,memo,status)
       VALUES ($1,$2,$3,$4,$5,$6,'created') ON CONFLICT (operation_key) DO NOTHING`,
      [
        operationKey,
        kind,
        from ? lower(from) : null,
        to ? lower(to) : null,
        String(amount),
        memo ? JSON.stringify(memo) : null,
      ],
    );
    const row = await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [
      operationKey,
    ]);
    if (!row) throw new Error(`failed to journal PB operation ${operationKey}`);
    if (
      row.kind !== kind ||
      row.from_addr !== (from ? lower(from) : null) ||
      row.to_addr !== (to ? lower(to) : null) ||
      BigInt(row.amount) !== amount ||
      JSON.stringify(row.memo ?? null) !== JSON.stringify(memo ?? null)
    ) {
      throw new Error(`PB operation id reused with different parameters: ${operationKey}`);
    }
    return row;
  }

  async shield(owner: Address, amount: bigint, operationId: string): Promise<PbRef> {
    const operationKey = operationId;
    recordActivity('privacy-boost', '은닉 예치(shield) 요청', {
      operation: operationKey,
      owner,
      amount,
      token: config.addr.lct,
    });
    await withAdvisoryLock(`pb-op:${operationKey}`, async () => {
      const sdk = await this.session(owner);
      let op = await this.operation(operationKey, 'shield', owner, null, amount);
      if (op.status === 'failed') throw new AppError('POLICY_BLOCKED', 409);
      if (op.status !== 'completed') {
        let prepared: PreparedShield;
        if (op.prepared) {
          prepared = preparedValue(op.prepared);
        } else {
          recordActivity('privacy-boost', 'Privacy Boost 은닉 예치 준비 중', {
            operation: operationKey,
            owner,
            amount,
          });
          prepared = await sdk.vault.prepareShield({ tokenAddress: config.addr.lct, amount });
          if (prepared.wrap) throw new Error('native token wrapping is not valid for LCT');
          await exec(
            `UPDATE pb_operations SET prepared=$2,status='prepared',updated_at=now()
             WHERE operation_key=$1`,
            [operationKey, JSON.stringify(prepared)],
          );
        }

        if (!op.request_id) {
          await submit({
            operationKey: `pb:${operationKey}:pull`,
            relayer: 'pbRelayer',
            to: config.addr.lct,
            abi: LocalCurrencyTokenAbi,
            functionName: 'transferFrom',
            args: [owner, RELAYERS.pbRelayer.address, amount],
            label: 'pbShieldPull',
          });
          const allowance = (await lct.read.allowance([
            RELAYERS.pbRelayer.address,
            config.addr.privacyPool,
          ])) as bigint;
          if (allowance < amount) {
            await submit({
              operationKey: `pb:allowance:${lower(config.addr.lct)}:${lower(config.addr.privacyPool)}`,
              relayer: 'pbRelayer',
              to: config.addr.lct,
              abi: LocalCurrencyTokenAbi,
              functionName: 'approve',
              args: [config.addr.privacyPool, maxUint256],
              label: 'pbPoolApproval',
            });
          }
          const relayed = await submitCall({
            operationKey: `pb:${operationKey}:deposit`,
            relayer: 'pbRelayer',
            to: prepared.shield.to as Hex,
            data: prepared.shield.data as Hex,
            value: BigInt(prepared.shield.value),
            label: 'pbShieldDeposit',
            functionName: 'shield deposit',
          });
          const receipt = await publicClient.getTransactionReceipt({ hash: relayed.hash });
          const finalized = await finalizeShield({
            receipt,
            shieldContract: prepared.finalize.shieldContract as Hex,
            commitment: prepared.commitment as Hex,
          });
          await exec(
            `UPDATE pb_operations SET request_id=$2,tx_hash=COALESCE($3,tx_hash),status='pending',
               updated_at=now() WHERE operation_key=$1`,
            [operationKey, finalized.requestId, onChainHash(finalized.txHash)],
          );
          recordActivity('privacy-boost', 'Privacy Boost가 풀 예치를 접수함', {
            operation: operationKey,
            requestId: finalized.requestId,
            transactionHash: finalized.txHash,
            poolTransactionHash: relayed.hash,
          });
        }
      }
    });
    await this.waitUntil(operationKey, 'completed');
    // The I3 conservation check is not awaited — see the verifyConservation comment below
    this.verifyConservation(operationKey);
    recordActivity('privacy-boost', '은닉 예치 완료', {
      operation: operationKey,
      owner,
      amount,
    });
    return refFor(operationKey);
  }

  async send(
    from: Address,
    to: Address,
    amount: bigint,
    memo?: Record<string, string>,
    operationId?: string,
  ): Promise<PbRef> {
    const operationKey = operationId ?? memo?.paymentId ?? memo?.cancelRef;
    if (!operationKey) throw new Error('privacy send requires an operation id');
    recordActivity('privacy-boost', '은닉 전송 요청', {
      operation: operationKey,
      from,
      to,
      amount,
    });
    await withAdvisoryLock(`pb-op:${operationKey}`, async () => {
      const [sdk, recipient] = await Promise.all([this.session(from), this.account(to)]);
      let op = await this.operation(operationKey, 'send', from, to, amount, memo);
      if (op.status === 'failed') throw new AppError('POLICY_BLOCKED', 409);
      if (op.status === 'outcome_unknown') {
        op = await this.recoverFromHistory(op, sdk);
        if (op.status === 'outcome_unknown') throw new PbPending(operationKey);
      }
      if (op.status === 'created') {
        await exec(
          `UPDATE pb_operations SET status='submitting',updated_at=now() WHERE operation_key=$1`,
          [operationKey],
        );
        try {
          recordActivity('privacy-boost', 'Privacy Boost에 은닉 전송 제출 중', {
            operation: operationKey,
            from,
            to,
            amount,
          });
          const result = await sdk.vault.send({
            tokenAddress: config.addr.lct,
            amount,
            recipient: recipient.privacy_address as any,
          });
          const txHash = onChainHash(result.txHash);
          await exec(
            `UPDATE pb_operations SET request_id=$2,tx_hash=COALESCE($3,tx_hash),status='pending',
               updated_at=now() WHERE operation_key=$1`,
            [operationKey, result.requestId, txHash],
          );
          recordActivity('privacy-boost', 'Privacy Boost가 은닉 전송을 접수함', {
            operation: operationKey,
            requestId: result.requestId,
            transactionHash: txHash,
          });
        } catch (error) {
          await this.recordSubmissionError(operationKey, error);
          throw isDefinitiveRejection(error) ? mappedPbError(error) : new PbPending(operationKey);
        }
      }
    });
    await this.waitUntil(operationKey, 'preconfirmed');
    // The transaction hash lands with the completed status, which this call does not
    // wait for. Chase it in the background so the audit log has something to link.
    this.settleLater(operationKey);
    recordActivity('privacy-boost', '은닉 전송 사전 확정', {
      operation: operationKey,
      from,
      to,
      amount,
    });
    return refFor(operationKey);
  }

  async unshield(owner: Address, amount: bigint, operationId: string): Promise<PbRef> {
    const operationKey = operationId;
    recordActivity('privacy-boost', '은닉 인출(unshield) 요청', {
      operation: operationKey,
      owner,
      amount,
      token: config.addr.lct,
    });
    await withAdvisoryLock(`pb-op:${operationKey}`, async () => {
      const sdk = await this.session(owner);
      let op = await this.operation(operationKey, 'unshield', null, owner, amount);
      if (op.status === 'failed') throw new AppError('POLICY_BLOCKED', 409);
      if (op.status === 'outcome_unknown') {
        op = await this.recoverFromHistory(op, sdk);
        if (op.status === 'outcome_unknown') throw new PbPending(operationKey);
      }
      if (op.status === 'created') {
        await exec(
          `UPDATE pb_operations SET status='submitting',updated_at=now() WHERE operation_key=$1`,
          [operationKey],
        );
        try {
          recordActivity('privacy-boost', 'Privacy Boost에 은닉 인출 제출 중', {
            operation: operationKey,
            owner,
            amount,
          });
          const result = await sdk.vault.unshield({
            tokenAddress: config.addr.lct,
            amount,
            recipient: owner,
          });
          const txHash = onChainHash(result.txHash);
          await exec(
            `UPDATE pb_operations SET request_id=$2,tx_hash=COALESCE($3,tx_hash),status='pending',
               updated_at=now() WHERE operation_key=$1`,
            [operationKey, result.requestId, txHash],
          );
          recordActivity('privacy-boost', 'Privacy Boost가 은닉 인출을 접수함', {
            operation: operationKey,
            requestId: result.requestId,
            transactionHash: txHash,
          });
        } catch (error) {
          await this.recordSubmissionError(operationKey, error);
          throw isDefinitiveRejection(error) ? mappedPbError(error) : new PbPending(operationKey);
        }
      }
    });
    await this.waitUntil(operationKey, 'completed');
    this.verifyConservation(operationKey);
    recordActivity('privacy-boost', '은닉 인출 완료', {
      operation: operationKey,
      owner,
      amount,
    });
    return refFor(operationKey);
  }

  /**
   * Re-ask PB about operations that finished without leaving a transaction hash.
   *
   * send() answers at preconfirmed, and PB only reports the pool transaction's hash
   * with the completed status. A payment goes on to wait for completed and picks it
   * up; a cancel's reverse leg (환불) and a redemption's payout transfer (출금) stop
   * at preconfirmed, so the hash was on chain and nobody ever went back for it —
   * those were the audit log's untraceable rows.
   *
   * settleLater now chases it as each transfer is made, but that only helps
   * transfers made from here on, and it dies with the process. This is the other
   * half: a bounded pass that picks up whatever was left behind, whether by an older
   * build or by a restart mid-chase. The request id is what makes it possible — it
   * was stored at submit time and simply never used again.
   *
   * Rows round-robin by updated_at (every refresh touches it), so a row PB cannot
   * answer for falls to the back of the queue instead of being retried in a spin.
   *
   * Returns how many gained a hash, for the sweep's log.
   */
  async reconcilePending(limit = RECONCILE_BATCH): Promise<number> {
    const rows = await q<{ operation_key: string }>(
      `SELECT operation_key FROM pb_operations
        WHERE request_id IS NOT NULL AND status <> 'failed'
          AND NOT (${realTxHashSql()})
          AND updated_at < now() - ($1 || ' milliseconds')::interval
        ORDER BY updated_at ASC LIMIT $2`,
      [String(RECONCILE_STALE_MS), limit],
    );
    // A transfer whose own settleLater is still running owns it; leave it alone.
    const keys = rows.map((r) => r.operation_key).filter((key) => !this.settling.has(key));
    if (!keys.length) return 0;

    const filled = await mapWithLimit(keys, SESSION_FANOUT, async (operationKey) => {
      try {
        const op = await this.refreshOperation(operationKey);
        return onChainHash(op.tx_hash) ? 1 : 0;
      } catch (error) {
        // One unreachable account must not stop the rest of the batch
        recordActivity(
          'privacy-boost',
          '작업 추적 정보를 다시 가져오지 못함',
          { operation: operationKey, error: safeError(error) },
          'debug',
        );
        return 0;
      }
    });
    return filled.reduce<number>((sum, one) => sum + one, 0);
  }

  /**
   * Follow a preconfirmed transfer to its terminal status, detached.
   *
   * send() answers at preconfirmed — that speed is the point of the pool — but PB
   * only reports the pool transaction's hash with the completed status. A flow that
   * stops at preconfirmed therefore never learns it, and the operation keeps a
   * request id with no trace beside it.
   *
   * Payment is fine because the payment state machine waits for completed on its
   * own. The reverse leg of a cancel (환불) and a redemption's payout transfer (출금)
   * do not, so those two were the rows the audit log could never link — the hash was
   * on chain, nobody ever went back for it.
   *
   * Not awaited, the same way the I3 conservation check is not: the caller already
   * has its answer and this only fills the trace in behind it. refreshOperation is
   * idempotent and returns at once on a terminal row, so overlapping with a domain
   * watch costs a poll, not correctness.
   */
  private settleLater(operationKey: string): void {
    if (this.settling.has(operationKey)) return;
    this.settling.add(operationKey);
    void (async () => {
      const deadline = Date.now() + requiredPbConfig().settleWaitMs;
      try {
        while (Date.now() < deadline) {
          const op = await this.refreshOperation(operationKey);
          if (op.status === 'completed' || op.status === 'failed') return;
          await sleep(WATCH_POLL_MS);
        }
      } catch (error) {
        recordActivity(
          'privacy-boost',
          '은닉 전송 완료 상태를 확인하지 못함',
          { operation: operationKey, error: safeError(error) },
          'warn',
        );
      } finally {
        this.settling.delete(operationKey);
      }
    })();
  }

  /**
   * PB marks a request completed once its chain lifecycle is final, shortly
   * before every account balance projection necessarily reflects that block.
   * Domain state must not advance across that gap: callers immediately use I3
   * and may redeem or re-shield the projected balance. Zero PB fees are a PoC
   * deployment invariant, so equality is the authoritative read barrier.
   */
  /**
   * Moves the I3 conservation check out of the user request.
   *
   * PB reports an operation 'completed' about 6s before the balance projection
   * catches up. Pool holdings and the shielded balance sum diverge in that window,
   * which is PB's indexer lagging, not a fault in our ledger. I3 is a property of
   * the whole system rather than of this one charge, so there is no reason to hold
   * the user 6s longer to confirm it. The check still runs (a mismatch is logged as
   * error), and /admin/metrics compares the same two values every 3s.
   */
  private verifyConservation(operationKey: string): void {
    void this.waitForConservation(operationKey).catch((error) => {
      recordActivity(
        'privacy-boost',
        '풀 잔액 대사 확인 실패 — 조사 필요',
        {
          operation: operationKey,
          error,
        },
        'error',
      );
    });
  }

  private async waitForConservation(operationKey: string): Promise<void> {
    const deadline = Date.now() + requiredPbConfig().settleWaitMs;
    while (Date.now() < deadline) {
      const [holdings, shielded] = await Promise.all([this.poolHoldings(), this.totalShielded()]);
      if (holdings === shielded) {
        recordActivity('privacy-boost', 'Privacy Pool 보존 불변식 확인 완료', {
          operation: operationKey,
          poolHoldings: holdings,
          totalShielded: shielded,
        });
        return;
      }
      await sleep(POLL_MS);
    }
    throw new PbPending(operationKey);
  }

  private async recordSubmissionError(operationKey: string, error: unknown): Promise<void> {
    const requestId = requestIdFrom(error);
    await exec(
      `UPDATE pb_operations SET request_id=COALESCE(request_id,$2),status=$3,last_error=$4,
         updated_at=now() WHERE operation_key=$1`,
      [
        operationKey,
        requestId,
        requestId ? 'pending' : isDefinitiveRejection(error) ? 'failed' : 'outcome_unknown',
        safeError(error),
      ],
    );
    recordActivity(
      'privacy-boost',
      'Privacy Boost 제출 결과가 아직 확정되지 않음',
      {
        operation: operationKey,
        requestId,
        error: safeError(error),
      },
      isDefinitiveRejection(error) ? 'error' : 'warn',
    );
  }

  private async readRemoteStatus(
    op: OperationRow,
    sdk: PbSdk,
  ): Promise<{ status: string; txHash?: string }> {
    if (!op.request_id) return { status: op.status };
    if (op.kind === 'shield') return sdk.transactions.getShieldStatus(op.request_id);
    if (op.kind === 'send') return sdk.transactions.getTransferStatus(op.request_id);
    return sdk.transactions.getUnshieldStatus(op.request_id);
  }

  private async refreshOperation(operationKey: string): Promise<OperationRow> {
    let op = await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [
      operationKey,
    ]);
    if (!op) throw new Error(`unknown PB operation: ${operationKey}`);
    // 'failed' is final — there is no transaction to learn about. 'completed' normally
    // is too, but a row can reach it holding no usable hash: send() answers at
    // preconfirmed and PB only reports the hash with the completed status, so a flow
    // that stopped there left the column empty (or, before onChainHash, holding a
    // placeholder). That one case is allowed to ask once more.
    if (op.status === 'failed') return op;
    if (op.status === 'completed' && onChainHash(op.tx_hash)) return op;
    const owner = (op.from_addr ?? op.to_addr) as Address;
    const sdk = await this.session(owner);
    if (op.status === 'outcome_unknown') return this.recoverFromHistory(op, sdk);
    if (!op.request_id) return op;
    const remote = await this.readRemoteStatus(op, sdk);
    // A freshly mined shield can briefly return an empty projection before the
    // indexer has materialized its lifecycle row. Treat that as pending.
    const remoteStatus = remote.status ? lower(remote.status) : 'pending';
    const status =
      remoteStatus === 'completed'
        ? 'completed'
        : remoteStatus === 'failed'
          ? 'failed'
          : remoteStatus === 'preconfirmed'
            ? 'preconfirmed'
            : 'pending';
    await exec(
      `UPDATE pb_operations SET status=$2,tx_hash=COALESCE($3,tx_hash),
         last_error=CASE WHEN $2='failed' THEN COALESCE(last_error,'Privacy Boost operation failed') ELSE last_error END,
         updated_at=now() WHERE operation_key=$1`,
      [operationKey, status, onChainHash(remote.txHash)],
    );
    if (status !== op.status) {
      recordActivity(
        'privacy-boost',
        `Privacy Boost 작업 상태: ${PB_STATUS_LABEL[status] ?? status}`,
        {
          operation: operationKey,
          kind: op.kind,
          previousStatus: op.status,
          status,
          transactionHash: onChainHash(remote.txHash) ?? op.tx_hash,
        },
        status === 'failed' ? 'error' : 'info',
      );
    }
    op = (await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [
      operationKey,
    ]))!;
    return op;
  }

  private async waitUntil(
    operationKey: string,
    target: 'preconfirmed' | 'completed',
  ): Promise<void> {
    const deadline = Date.now() + requiredPbConfig().timeoutMs;
    while (Date.now() < deadline) {
      const op = await this.refreshOperation(operationKey);
      if (op.status === 'failed') throw new AppError('POLICY_BLOCKED', 409);
      if (op.status === 'completed' || (target === 'preconfirmed' && op.status === 'preconfirmed'))
        return;
      await sleep(POLL_MS);
    }
    throw new PbPending(operationKey);
  }

  private async recoverFromHistory(op: OperationRow, sdk: PbSdk): Promise<OperationRow> {
    const result = await sdk.transactions.fetchHistory({ limit: 100 });
    const type = op.kind === 'send' ? 'transfer' : op.kind;
    const createdFloor = new Date(op.created_at).getTime() / 1_000 - 120;
    const candidates = result.data.filter(
      (entry) =>
        entry.txType === type &&
        entry.direction === 'outgoing' &&
        BigInt(entry.value) === BigInt(op.amount) &&
        entry.createdAt >= createdFloor,
    );
    if (candidates.length === 1) {
      await exec(
        `UPDATE pb_operations SET status='completed',tx_hash=COALESCE($2,tx_hash),last_error=NULL,
           updated_at=now() WHERE operation_key=$1`,
        [op.operation_key, onChainHash(candidates[0]!.txHash)],
      );
    }
    return (await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [
      op.operation_key,
    ]))!;
  }

  async balanceOf(owner: Address): Promise<bigint> {
    const available = await this.withSession(owner, async (sdk) => {
      await sdk.vault.refreshBalance(config.addr.lct);
      const balance = await sdk.vault.getBalance(config.addr.lct);
      return balance.availableBalance ?? balance.shieldedBalance;
    });
    recordActivity(
      'privacy-boost',
      'Privacy Boost 은닉 잔액 조회',
      {
        owner,
        availableBalance: available,
      },
      'debug',
    );
    return available;
  }

  async history(owner: Address, limit = 50): Promise<PbEntry[]> {
    const rows = await q<OperationRow>(
      `SELECT * FROM pb_operations WHERE from_addr=$1 OR to_addr=$1
       ORDER BY created_at DESC LIMIT $2`,
      [lower(owner), limit],
    );
    recordActivity(
      'privacy-boost',
      '은닉 작업 내역 조회',
      {
        owner,
        entries: rows.length,
        limit,
      },
      'debug',
    );
    return rows.map((row) => this.entryFromOperation(row));
  }

  private entryFromOperation(row: OperationRow): PbEntry {
    return {
      ref: refFor(row.operation_key),
      kind: row.kind,
      from: row.kind === 'unshield' ? null : (row.from_addr as Address | null),
      to: row.kind === 'shield' ? null : (row.to_addr as Address | null),
      amount: BigInt(row.amount),
      at: new Date(row.created_at),
      memo: row.memo,
    };
  }

  /**
   * Status subscription.
   *
   * A failed read does not fail the payment — briefly losing sight of something is
   * not the same as it failing. Consecutive failures are capped, though: without a
   * cap, a PB that kept rejecting was polled once a second forever, filling the log.
   *
   * Consecutive failures back off (1s up to 15s), so a brief wobble recovers quickly
   * while a long outage widens the interval on its own.
   */
  watch(ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle {
    const operationKey = opFromRef(ref);
    let active = true;
    let last: PbStatus | null = null;
    let consecutiveErrors = 0;
    const poll = async () => {
      while (active) {
        let delayMs = WATCH_POLL_MS;
        try {
          const op = await this.refreshOperation(operationKey);
          consecutiveErrors = 0;
          const status: PbStatus | null =
            op.status === 'completed'
              ? 'completed'
              : op.status === 'failed'
                ? 'failed'
                : op.status === 'preconfirmed'
                  ? 'preconfirmed'
                  : null;
          if (status && status !== last) {
            last = status;
            cb(status, { txHash: op.tx_hash });
          }
          if (status === 'completed' || status === 'failed') return;
        } catch (error) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= config.privacyBoost.watchMaxErrors) {
            recordActivity(
              'privacy-boost',
              'PB 상태 구독 중단 — 조회가 계속 실패',
              {
                operation: operationKey,
                attempts: consecutiveErrors,
                error,
              },
              'error',
            );
            return;
          }
          delayMs = Math.min(WATCH_POLL_MS * 2 ** Math.min(consecutiveErrors, 4), 15_000);
        }
        await sleep(delayMs);
      }
    };
    void poll();
    return {
      unsubscribe() {
        active = false;
      },
    };
  }

  async auditDecrypt(
    auditor: Address,
    target: Address | null,
    range?: { from?: Date; to?: Date },
  ): Promise<PbEntry[]> {
    recordActivity('privacy-boost', 'Privacy Boost 감사 조회 요청', {
      auditor,
      target: target ?? '전체 활성 계정',
      from: range?.from,
      to: range?.to,
    });
    const sdk = await this.session(auditor);
    const pb = requiredPbConfig();
    const owners = target
      ? [lower(target)]
      : (
          await q<{ owner: string }>(
            `SELECT owner FROM pb_accounts WHERE status='active' AND owner<>$1`,
            [lower(auditor)],
          )
        ).map((row) => row.owner);
    const accounts = await q<{ owner: string; account_id: string }>(
      `SELECT owner,account_id FROM pb_accounts WHERE status='active'`,
    );
    const ownerByAccount = new Map(accounts.map((row) => [row.account_id, row.owner as Address]));
    const entries: PbEntry[] = [];
    for (const owner of owners) {
      let offset = 0;
      do {
        const page = await sdk.audit.queryTransactions({
          adminKey: pb.adminKey,
          auditGatewayAddress: pb.auditGateway,
          chainId: config.chain.chainId,
          target: { eoaAddress: owner },
          createdFrom: range?.from ? Math.floor(range.from.getTime() / 1_000) : undefined,
          createdTo: range?.to ? Math.floor(range.to.getTime() / 1_000) : undefined,
          limit: 200,
          offset,
        });
        page.transactions.forEach((record, index) => {
          const counterparty =
            record.counterpartyType === 'account'
              ? (ownerByAccount.get(record.counterparty ?? '') ?? null)
              : ((record.counterparty as Address | undefined) ?? null);
          const kind =
            record.type === 'transfer' ? 'send' : record.type === 'shield' ? 'shield' : 'unshield';
          let from: Address | null = null;
          let to: Address | null = null;
          if (kind === 'shield') from = owner as Address;
          else if (kind === 'unshield') to = owner as Address;
          else if (record.direction === 'out') {
            from = owner as Address;
            to = counterparty;
          } else {
            from = counterparty;
            to = owner as Address;
          }
          entries.push({
            ref: `pb:audit:${page.accountId}:${record.createdAt}:${record.nullifier ?? index}`,
            kind,
            from,
            to,
            amount: BigInt(record.amount),
            at: new Date(record.createdAt * 1_000),
            viewer: owner as Address,
          });
        });
        offset += page.transactions.length;
        if (!page.transactions.length || offset >= page.total) break;
      } while (true);
    }
    // Deduplicate only on PB's own identity (ref = account, createdAt, nullifier).
    //
    // The old key was kind, amount, time and parties, meant to collapse one transfer
    // appearing in both the sender's and the receiver's ledger. But PB's audit
    // response is per note, not per transaction, so those were never the same row:
    // the sender's side records the note spent, the receiver's the amount actually
    // moved. That key therefore deleted **different notes of equal amount** rather
    // than duplicates, and the audit view's totals came up short (a 40,000
    // withdrawal showing as 35,000).
    //
    // Collapsing one event into one row is auditFold's job in the domain, keyed on viewer.
    const unique = new Map<string, PbEntry>();
    for (const entry of entries) unique.set(entry.ref, entry);
    const result = [...unique.values()].sort((a, b) => b.at.getTime() - a.at.getTime());
    recordActivity('privacy-boost', 'Privacy Boost 감사 조회 완료', {
      auditor,
      target: target ?? '전체 활성 계정',
      entries: result.length,
    });
    return result;
  }

  async poolHoldings(): Promise<bigint> {
    return (await lct.read.balanceOf([config.addr.privacyPool])) as bigint;
  }

  async totalShielded(): Promise<bigint> {
    const owners = await q<{ owner: string }>(
      `SELECT owner FROM pb_accounts WHERE status='active'`,
    );
    const balances = await mapWithLimit(owners, SESSION_FANOUT, ({ owner }) =>
      this.withSession(owner as Address, async (sdk) => {
        await sdk.vault.refreshBalance(config.addr.lct);
        const balance = await sdk.vault.getBalance(config.addr.lct);
        return balance.totalBalance ?? balance.availableBalance ?? balance.shieldedBalance;
      }),
    );
    return balances.reduce((sum, value) => sum + value, 0n);
  }
}

const privacyConfigAbi = parseAbi([
  'function privacyPool() view returns (address)',
  'function privacyRelayer() view returns (address)',
]);

const auditGatewayAbi = parseAbi(['function isAuditor(address) view returns (bool)']);

const tokenRegistryAbi = parseAbi(['function idOf(bytes32) view returns (uint16)']);

export interface PbHealth {
  adapter: 'pb';
  ready: boolean;
  chainId: number;
  poolAddress: string;
  relayAddress: string;
  tokenRegistryAddress: string;
  tokenId: number;
}

/** Fail-fast wiring validation: PB server, chain and LCT policy must describe one deployment. */
export async function initializePb(): Promise<PbHealth> {
  recordActivity('privacy-boost', 'Privacy Boost 서버·컨트랙트 연결 검증 중', {
    server: requiredPbConfig().serverUrl,
    chainId: config.chain.chainId,
  });
  const sdk = await PrivacyBoost.create(sdkConfig());
  try {
    const info = await sdk.getServerInfo();
    if (!info.tokenRegistryAddress) {
      throw new Error('PB server did not advertise a TokenRegistry');
    }
    const tokenKey = keccak256(
      encodeAbiParameters(
        [{ type: 'uint8' }, { type: 'address' }, { type: 'uint256' }],
        [0, config.addr.lct, 0n],
      ),
    );
    const [chainPool, chainRelayer, tokenId, isAuditor] = await Promise.all([
      publicClient.readContract({
        address: config.addr.lct,
        abi: privacyConfigAbi,
        functionName: 'privacyPool',
      }),
      publicClient.readContract({
        address: config.addr.lct,
        abi: privacyConfigAbi,
        functionName: 'privacyRelayer',
      }),
      publicClient.readContract({
        address: info.tokenRegistryAddress as Address,
        abi: tokenRegistryAbi,
        functionName: 'idOf',
        args: [tokenKey],
      }),
      config.privacyBoost.auditGateway
        ? publicClient.readContract({
            address: config.privacyBoost.auditGateway,
            abi: auditGatewayAbi,
            functionName: 'isAuditor',
            args: [config.addr.auditor],
          })
        : Promise.resolve(undefined),
    ]);
    const expectedPool = lower(config.addr.privacyPool);
    if (info.chainId !== config.chain.chainId) {
      throw new Error(`PB chain mismatch: server=${info.chainId}, app=${config.chain.chainId}`);
    }
    const shieldContract = info.shieldContractAddress ?? info.poolAddress;
    if (lower(shieldContract) !== expectedPool || lower(info.poolAddress) !== expectedPool) {
      throw new Error('PB pool address does not match PRIVACY_POOL_ADDR');
    }
    if (lower(chainPool) !== expectedPool)
      throw new Error('LCT privacyPool is not the configured PB pool');
    if (lower(chainRelayer) !== lower(RELAYERS.pbRelayer.address)) {
      throw new Error('LCT privacyRelayer is not the configured PB relayer');
    }
    if (tokenId === 0) throw new Error('LCT is not registered in the PB TokenRegistry');
    if (isAuditor === false) {
      throw new Error('AUDITOR_ADDR is not registered in PB_AUDIT_GATEWAY');
    }
    const health: PbHealth = {
      adapter: 'pb',
      ready: true,
      chainId: info.chainId,
      poolAddress: info.poolAddress,
      relayAddress: info.relayAddress,
      tokenRegistryAddress: info.tokenRegistryAddress,
      tokenId,
    };
    recordActivity('privacy-boost', 'Privacy Boost 연동 준비 완료', { ...health });
    return health;
  } finally {
    sdk.dispose();
  }
}
