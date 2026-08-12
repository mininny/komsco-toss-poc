/**
 * PB 통합 스파이크 — 우리 LCT(전송 훅 있는 ERC20)를 PB 풀에 넣고 뺄 수 있는가?
 *
 *   shield(사용자) → send(사용자→가맹점) → unshield(가맹점) → audit
 *
 * 실패해도 어느 단계에서 왜 깨지는지 남기는 것이 목적이다.
 */
const J = (v, n=220) => JSON.stringify(v, (_k, x) => typeof x === 'bigint' ? String(x) : x)?.slice(0, n);
import { createWalletClient, createPublicClient, http, defineChain } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const SDK = '/Users/minhyuk/Desktop/ssl/privacy-boost-backend/sdk/packages/privacy-boost-ts/dist/index.node.js';
const { PrivacyBoost } = await import(SDK);

const RPC = 'http://127.0.0.1:8545';
const SERVER = 'http://127.0.0.1:8080';
const CHAIN_ID = 31337;
const LCT = process.env.ADDR_LCT;
const APP_ID = process.env.APP_ID || '';
const MNEMONIC = process.env.WALLET_MNEMONIC;

const chain = defineChain({
  id: CHAIN_ID,
  name: 'pb-anvil',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const pub = createPublicClient({ chain, transport: http(RPC) });

/** 커스터디 지갑 브리지 — SDK가 기대하는 AuthWalletBridge를 viem 계정으로 구현 */
function bridge(account) {
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });
  return {
    async connect() { return { address: account.address, chainId: CHAIN_ID }; },
    async disconnect() {},
    async getAddress() { return account.address; },
    async getChainId() { return CHAIN_ID; },
    async signMessage(message) { return account.signMessage({ message }); },
    async signTypedData(typedData) {
      const td = typeof typedData === 'string' ? JSON.parse(typedData) : typedData;
      const { EIP712Domain, ...types } = td.types ?? {};
      return account.signTypedData({
        domain: td.domain, types, primaryType: td.primaryType, message: td.message,
      });
    },
    async sendTransaction(tx) {
      return wallet.sendTransaction({
        to: tx.to,
        data: tx.data,
        value: tx.value ? BigInt(tx.value) : undefined,
        gas: tx.gas ? BigInt(tx.gas) : undefined,
      });
    },
  };
}


/** 최초 인증은 니모닉을 발급하고 멈춘다. 커스터디 백엔드라면 이 니모닉을 저장해야 한다. */
async function authFull(sdk, account, label) {
  const r = await sdk.auth.authenticate(bridge(account), { keySource: { type: 'walletDerived' } });
  if (r?.status === 'mnemonicGenerated') {
    console.log(`    ${label}: 신원 니모닉 발급됨 (백엔드가 보관해야 함) — proceedAfterMnemonic 진행`);
    const done = await sdk.keyVault.proceedAfterMnemonic(null, null);
    return { ...done, identityMnemonic: r.mnemonic };
  }
  return r;
}

const at = (i) => mnemonicToAccount(MNEMONIC, { path: `m/44'/60'/0'/0/${i}` });
const userGov = at(11);      // 사용자1 지자체지갑
const merchGov = at(21);     // 가맹점1 정산지갑

const step = async (label, fn) => {
  process.stdout.write(`\n▶ ${label}\n`);
  try {
    const out = await fn();
    console.log(`  ✓ ${label}`);
    return out;
  } catch (e) {
    console.log(`  ✗ ${label}`);
    console.log(`    ${(e?.message ?? String(e)).slice(0, 400)}`);
    if (e?.code) console.log(`    code=${e.code}`);
    if (e?.cause) console.log(`    cause=${String(e.cause).slice(0, 200)}`);
    throw e;
  }
};

const lctBal = async (a) =>
  pub.readContract({
    address: LCT,
    abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }],
    functionName: 'balanceOf', args: [a],
  });

console.log('LCT           ', LCT);
console.log('user gov      ', userGov.address, 'LCT', String(await lctBal(userGov.address)));
console.log('merchant gov  ', merchGov.address, 'LCT', String(await lctBal(merchGov.address)));

// ── 1. SDK 생성 + 사용자 인증 ──────────────────────────────
const userSdk = await step('SDK 생성 (사용자)', () =>
  PrivacyBoost.create({ serverUrl: SERVER, appId: APP_ID, rpcUrl: RPC, chainId: CHAIN_ID }));

const userAuth = await step('사용자 인증 (지자체지갑 서명)', () =>
  authFull(userSdk, userGov, '사용자'));
console.log('    privacyAddress:', userAuth?.privacyAddress ?? J(userAuth, 160));

// ── 2. 가맹점 인증 (프라이버시 주소 확보) ──────────────────
const merchSdk = await step('SDK 생성 (가맹점)', () =>
  PrivacyBoost.create({ serverUrl: SERVER, appId: APP_ID, rpcUrl: RPC, chainId: CHAIN_ID }));
const merchAuth = await step('가맹점 인증', () =>
  authFull(merchSdk, merchGov, '가맹점'));
const merchPrivacy = merchAuth?.privacyAddress;
console.log('    가맹점 privacyAddress:', merchPrivacy);

// ── 3. shield — 핵심 질문 ─────────────────────────────────
await step('shield 10,000 LCT (훅 있는 ERC20을 PB 풀이 받는가)', async () => {
  const r = await userSdk.vault.shield({
    tokenAddress: LCT,
    amount: 10000n,
    onProgress: (p) => console.log('    …', J(p, 120)),
  });
  console.log('    result:', J(r, 200));
  return r;
});

await step('은닉 잔액 확인', async () => {
  const b = await userSdk.vault.getBalance(LCT);
  console.log('    balance:', J(b, 200));
});

// ── 4. send — 은닉 전송 ───────────────────────────────────
await step('send 3,000 → 가맹점 (완전 은닉)', async () => {
  const r = await userSdk.vault.send({ recipient: merchPrivacy, amount: 3000n, tokenAddress: LCT });
  console.log('    result:', J(r, 200));
});

// ── 5. unshield — 정산 ────────────────────────────────────

// 은닉 전송은 컴플라이언스 윈도가 지나야 수취인이 쓸 수 있다 (로컬 dev ~35초).
// 우리 정산 플로우가 "결제 직후 바로 redeem"을 가정하면 여기서 걸린다 — 중요한 발견.
await step('가맹점 수취 대기 (컴플라이언스 윈도)', async () => {
  for (let i = 0; i < 40; i++) {
    try { await merchSdk.transactions.poll(); } catch {}
    const b = await merchSdk.vault.getBalance(LCT);
    const avail = BigInt(b.availableBalance ?? b.shieldedBalance ?? 0);
    if (i % 4 === 0) console.log(`    ${i * 5}s — shielded=${b.shieldedBalance} available=${b.availableBalance}`);
    if (avail >= 3000n) { console.log(`    수취 확인 (${i * 5}s)`); return; }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error('컴플라이언스 윈도 내에 수취되지 않음 (200s 초과)');
});

await step('가맹점 unshield 3,000 → 정산지갑', async () => {
  const r = await merchSdk.vault.unshield({
    tokenAddress: LCT, amount: 3000n, recipient: merchGov.address,
    onProgress: (p) => console.log('    …', J(p, 120)),
  });
  console.log('    result:', J(r, 200));
});

console.log('\n온체인 LCT 잔액');
console.log('  user gov     ', String(await lctBal(userGov.address)));
console.log('  merchant gov ', String(await lctBal(merchGov.address)));
console.log('  PB pool      ', String(await lctBal(process.env.PRIVACY_POOL_ADDR)));

// ── 6. audit ──────────────────────────────────────────────
if (process.env.SUPERADMIN_KEY) {
  await step('감사 조회 (auditQueryTransactions)', async () => {
    const r = await userSdk.audit.queryTransactions({
      adminKey: process.env.SUPERADMIN_KEY,
      eoaAddress: userGov.address,
    });
    console.log('    entries:', J(r, 300));
  });
}
console.log('\n스파이크 종료');
