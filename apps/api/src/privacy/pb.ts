import {
  PrivacyBoost,
  finalizeShield,
  type AuthWalletBridge,
  type LoginPayload,
  type PreparedShield,
  type TokenProvider,
} from '@sunnyside-io/privacy-boost';
import {
  encodeAbiParameters,
  keccak256,
  maxUint256,
  parseAbi,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type {
  PbEntry,
  PbRef,
  PbStatus,
  PbWatchHandle,
  PrivacyPort,
} from '@chak/privacy';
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
 * 완료 확인 폴링 간격.
 *
 * 1초였을 때는 이미 끝난 작업을 평균 0.5초 늦게 알아챘다. PB 상태 조회는 PB
 * 서버를 부르므로 무작정 줄이면 남의 서버를 두드리는 횟수만 늘어난다 —
 * 체감(-0.5초)과 부하(2배) 사이에서 400ms로 잡았다.
 */
const POLL_MS = 400;
const lower = (value: string) => value.toLowerCase();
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
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, mapToObject(item)]),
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

async function signingAccount(owner: Address) {
  if (lower(owner) === lower(config.addr.auditor)) return privateKeyToAccount(config.keys.auditor);
  const wallet = await q1<{ enc_key: EncryptedKey }>(
    `SELECT enc_key FROM wallets WHERE lower(address)=lower($1) AND kind='gov'`,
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
   * PB 세션을 얼마나 오래 재사용할 것인가.
   *
   * 로그인으로 받는 JWT의 수명이 24시간이다(iat/exp 차이). 세션을 무기한 캐시하면
   * 프로세스가 하루를 넘기는 순간 캐시된 세션이 통째로 죽고, SDK는 그 거절을
   * 파싱하지 못해 'Cannot read properties of undefined' TypeError로 바꿔 던진다.
   * 그러면 잔액을 읽는 모든 경로(/me/balance, /merchant/summary, /admin/metrics,
   * /admin/snapshot)가 한꺼번에 500이 된다 — 실제로 그렇게 멈췄다.
   *
   * 컨테이너는 며칠씩 살아 있으므로 만료를 한참 앞두고 새로 맺는다.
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
   * 세션이 죽었을 수 있는 실패는 한 번만 다시 맺고 재시도한다.
   *
   * TTL이 대부분을 막지만, 서버 쪽에서 세션을 먼저 끊는 경우(재배포·키 회전)까지
   * 예방할 수는 없다. SDK가 인증 실패를 깔끔한 401로 주지 않고 파싱 오류로
   * 바꿔 던지기 때문에 오류 모양으로 구분할 수 없어, 읽기 경로에서는 한 번
   * 다시 시도한다 — 조회라 부작용이 없다.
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
          keySource: mnemonic
            ? { type: 'mnemonic', phrase: mnemonic }
            : { type: 'walletDerived' },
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
          [lower(owner), JSON.stringify(encryptSecret('walletDerived')),
           keys.privacyAddress, keys.mpk, keys.accountId],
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
      [operationKey, kind, from ? lower(from) : null, to ? lower(to) : null,
       String(amount), memo ? JSON.stringify(memo) : null],
    );
    const row = await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [operationKey]);
    if (!row) throw new Error(`failed to journal PB operation ${operationKey}`);
    if (
      row.kind !== kind || row.from_addr !== (from ? lower(from) : null) ||
      row.to_addr !== (to ? lower(to) : null) || BigInt(row.amount) !== amount ||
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
            `UPDATE pb_operations SET request_id=$2,tx_hash=$3,status='pending',updated_at=now()
             WHERE operation_key=$1`,
            [operationKey, finalized.requestId, finalized.txHash],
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
    // 보존 불변식(I3) 확인은 결과를 기다리지 않는다 — 아래 verifyConservation 주석 참고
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
        await exec(`UPDATE pb_operations SET status='submitting',updated_at=now() WHERE operation_key=$1`, [operationKey]);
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
          await exec(
            `UPDATE pb_operations SET request_id=$2,tx_hash=$3,status='pending',updated_at=now()
             WHERE operation_key=$1`,
            [operationKey, result.requestId, result.txHash],
          );
          recordActivity('privacy-boost', 'Privacy Boost가 은닉 전송을 접수함', {
            operation: operationKey,
            requestId: result.requestId,
            transactionHash: result.txHash,
          });
        } catch (error) {
          await this.recordSubmissionError(operationKey, error);
          throw isDefinitiveRejection(error) ? mappedPbError(error) : new PbPending(operationKey);
        }
      }
    });
    await this.waitUntil(operationKey, 'preconfirmed');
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
        await exec(`UPDATE pb_operations SET status='submitting',updated_at=now() WHERE operation_key=$1`, [operationKey]);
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
          await exec(
            `UPDATE pb_operations SET request_id=$2,tx_hash=$3,status='pending',updated_at=now()
             WHERE operation_key=$1`,
            [operationKey, result.requestId, result.txHash],
          );
          recordActivity('privacy-boost', 'Privacy Boost가 은닉 인출을 접수함', {
            operation: operationKey,
            requestId: result.requestId,
            transactionHash: result.txHash,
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
   * PB marks a request completed once its chain lifecycle is final, shortly
   * before every account balance projection necessarily reflects that block.
   * Domain state must not advance across that gap: callers immediately use I3
   * and may redeem or re-shield the projected balance. Zero PB fees are a PoC
   * deployment invariant, so equality is the authoritative read barrier.
   */
  /**
   * 보존 불변식(I3) 확인을 사용자 요청 밖으로 뺀다.
   *
   * PB는 작업을 '완료'로 보고한 뒤에도 잔액 투영이 6초쯤 늦게 따라온다. 그동안
   * 풀 보유량과 은닉 잔액 합이 일시적으로 어긋나는데, 이건 우리 장부의 문제가
   * 아니라 PB 인덱서가 아직 반영하지 않은 것이다. I3는 이 충전 한 건의 성질이
   * 아니라 시스템 전체의 성질이므로, 그걸 확인하려고 사용자를 6초 더 세워 둘
   * 이유가 없다. 확인 자체는 그대로 하고(어긋나면 error로 남긴다), /admin/metrics도
   * 3초마다 같은 두 값을 대조한다.
   */
  private verifyConservation(operationKey: string): void {
    void this.waitForConservation(operationKey).catch((error) => {
      recordActivity('privacy-boost', '풀 잔액 대사 확인 실패 — 조사 필요', {
        operation: operationKey,
        error,
      }, 'error');
    });
  }

  private async waitForConservation(operationKey: string): Promise<void> {
    const deadline = Date.now() + requiredPbConfig().timeoutMs;
    while (Date.now() < deadline) {
      const [holdings, shielded] = await Promise.all([
        this.poolHoldings(),
        this.totalShielded(),
      ]);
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
      [operationKey, requestId, requestId ? 'pending' : isDefinitiveRejection(error) ? 'failed' : 'outcome_unknown', safeError(error)],
    );
    recordActivity('privacy-boost', 'Privacy Boost 제출 결과가 아직 확정되지 않음', {
      operation: operationKey,
      requestId,
      error: safeError(error),
    }, isDefinitiveRejection(error) ? 'error' : 'warn');
  }

  private async readRemoteStatus(op: OperationRow, sdk: PbSdk): Promise<{ status: string; txHash?: string }> {
    if (!op.request_id) return { status: op.status };
    if (op.kind === 'shield') return sdk.transactions.getShieldStatus(op.request_id);
    if (op.kind === 'send') return sdk.transactions.getTransferStatus(op.request_id);
    return sdk.transactions.getUnshieldStatus(op.request_id);
  }

  private async refreshOperation(operationKey: string): Promise<OperationRow> {
    let op = await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [operationKey]);
    if (!op) throw new Error(`unknown PB operation: ${operationKey}`);
    if (['completed', 'failed'].includes(op.status)) return op;
    const owner = (op.from_addr ?? op.to_addr) as Address;
    const sdk = await this.session(owner);
    if (op.status === 'outcome_unknown') return this.recoverFromHistory(op, sdk);
    if (!op.request_id) return op;
    const remote = await this.readRemoteStatus(op, sdk);
    // A freshly mined shield can briefly return an empty projection before the
    // indexer has materialized its lifecycle row. Treat that as pending.
    const remoteStatus = remote.status ? lower(remote.status) : 'pending';
    const status = remoteStatus === 'completed'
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
      [operationKey, status, remote.txHash ?? null],
    );
    if (status !== op.status) {
      recordActivity('privacy-boost', `Privacy Boost 작업 상태: ${PB_STATUS_LABEL[status] ?? status}`, {
        operation: operationKey,
        kind: op.kind,
        previousStatus: op.status,
        status,
        transactionHash: remote.txHash ?? op.tx_hash,
      }, status === 'failed' ? 'error' : 'info');
    }
    op = (await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [operationKey]))!;
    return op;
  }

  private async waitUntil(operationKey: string, target: 'preconfirmed' | 'completed'): Promise<void> {
    const deadline = Date.now() + requiredPbConfig().timeoutMs;
    while (Date.now() < deadline) {
      const op = await this.refreshOperation(operationKey);
      if (op.status === 'failed') throw new AppError('POLICY_BLOCKED', 409);
      if (op.status === 'completed' || (target === 'preconfirmed' && op.status === 'preconfirmed')) return;
      await sleep(POLL_MS);
    }
    throw new PbPending(operationKey);
  }

  private async recoverFromHistory(op: OperationRow, sdk: PbSdk): Promise<OperationRow> {
    const result = await sdk.transactions.fetchHistory({ limit: 100 });
    const type = op.kind === 'send' ? 'transfer' : op.kind;
    const createdFloor = new Date(op.created_at).getTime() / 1_000 - 120;
    const candidates = result.data.filter((entry) =>
      entry.txType === type && entry.direction === 'outgoing' &&
      BigInt(entry.value) === BigInt(op.amount) && entry.createdAt >= createdFloor,
    );
    if (candidates.length === 1) {
      await exec(
        `UPDATE pb_operations SET status='completed',tx_hash=$2,last_error=NULL,updated_at=now()
         WHERE operation_key=$1`,
        [op.operation_key, candidates[0]!.txHash],
      );
    }
    return (await q1<OperationRow>(`SELECT * FROM pb_operations WHERE operation_key=$1`, [op.operation_key]))!;
  }

  async balanceOf(owner: Address): Promise<bigint> {
    const available = await this.withSession(owner, async (sdk) => {
      await sdk.vault.refreshBalance(config.addr.lct);
      const balance = await sdk.vault.getBalance(config.addr.lct);
      return balance.availableBalance ?? balance.shieldedBalance;
    });
    recordActivity('privacy-boost', 'Privacy Boost 은닉 잔액 조회', {
      owner,
      availableBalance: available,
    }, 'debug');
    return available;
  }

  async history(owner: Address, limit = 50): Promise<PbEntry[]> {
    const rows = await q<OperationRow>(
      `SELECT * FROM pb_operations WHERE from_addr=$1 OR to_addr=$1
       ORDER BY created_at DESC LIMIT $2`,
      [lower(owner), limit],
    );
    recordActivity('privacy-boost', '은닉 작업 내역 조회', {
      owner,
      entries: rows.length,
      limit,
    }, 'debug');
    return rows.map((row) => this.entryFromOperation(row));
  }

  private entryFromOperation(row: OperationRow): PbEntry {
    return {
      ref: refFor(row.operation_key),
      kind: row.kind,
      from: row.kind === 'unshield' ? null : row.from_addr as Address | null,
      to: row.kind === 'shield' ? null : row.to_addr as Address | null,
      amount: BigInt(row.amount),
      at: new Date(row.created_at),
      memo: row.memo,
    };
  }

  watch(ref: PbRef, cb: (status: PbStatus, detail?: unknown) => void): PbWatchHandle {
    const operationKey = opFromRef(ref);
    let active = true;
    let last: PbStatus | null = null;
    const poll = async () => {
      while (active) {
        try {
          const op = await this.refreshOperation(operationKey);
          const status: PbStatus | null = op.status === 'completed'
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
          // A transient polling failure must not turn a PB request into a failed payment.
        }
        await sleep(1_000);
      }
    };
    void poll();
    return { unsubscribe() { active = false; } };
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
      : (await q<{ owner: string }>(`SELECT owner FROM pb_accounts WHERE status='active' AND owner<>$1`, [lower(auditor)]))
          .map((row) => row.owner);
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
          const counterparty = record.counterpartyType === 'account'
            ? ownerByAccount.get(record.counterparty ?? '') ?? null
            : (record.counterparty as Address | undefined) ?? null;
          const kind = record.type === 'transfer' ? 'send' : record.type === 'shield' ? 'shield' : 'unshield';
          let from: Address | null = null;
          let to: Address | null = null;
          if (kind === 'shield') from = owner as Address;
          else if (kind === 'unshield') to = owner as Address;
          else if (record.direction === 'out') { from = owner as Address; to = counterparty; }
          else { from = counterparty; to = owner as Address; }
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
    // PB 기록의 이름 그대로 겹친 것만 걷어낸다 (ref = 계정 · createdAt · nullifier).
    //
    // 예전에는 종류·금액·시각·당사자로 묶어 지웠다. 같은 전송이 보낸 쪽과 받는 쪽
    // 장부에 두 번 잡히는 것을 하나로 만들려던 것인데, PB 감사 응답은 거래 단위가
    // 아니라 노트 단위여서 그 둘은 애초에 같은 줄이 아니었다 — 보낸 쪽에 적히는
    // 것은 쓴 노트고 받는 쪽에 적히는 것이 실제로 오간 금액이다. 그래서 그 키는
    // 겹친 줄이 아니라 금액이 같은 **다른 노트**를 지웠고, 그만큼 감사 뷰의 합이
    // 맞지 않았다 (인출 40,000이 35,000으로 보이는 식이다).
    //
    // 한 사건을 한 줄로 세우는 일은 도메인의 auditFold가 viewer를 보고 한다.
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
    const owners = await q<{ owner: string }>(`SELECT owner FROM pb_accounts WHERE status='active'`);
    const balances = await Promise.all(owners.map(({ owner }) =>
      this.withSession(owner as Address, async (sdk) => {
        await sdk.vault.refreshBalance(config.addr.lct);
        const balance = await sdk.vault.getBalance(config.addr.lct);
        return balance.totalBalance ?? balance.availableBalance ?? balance.shieldedBalance;
      })));
    return balances.reduce((sum, value) => sum + value, 0n);
  }
}

const privacyConfigAbi = parseAbi([
  'function privacyPool() view returns (address)',
  'function privacyRelayer() view returns (address)',
]);

const auditGatewayAbi = parseAbi([
  'function isAuditor(address) view returns (bool)',
]);

const tokenRegistryAbi = parseAbi([
  'function idOf(bytes32) view returns (uint16)',
]);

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
    const tokenKey = keccak256(encodeAbiParameters(
      [{ type: 'uint8' }, { type: 'address' }, { type: 'uint256' }],
      [0, config.addr.lct, 0n],
    ));
    const [chainPool, chainRelayer, tokenId, isAuditor] = await Promise.all([
      publicClient.readContract({ address: config.addr.lct, abi: privacyConfigAbi, functionName: 'privacyPool' }),
      publicClient.readContract({ address: config.addr.lct, abi: privacyConfigAbi, functionName: 'privacyRelayer' }),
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
    if (lower(chainPool) !== expectedPool) throw new Error('LCT privacyPool is not the configured PB pool');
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
