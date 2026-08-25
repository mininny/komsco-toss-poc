/**
 * PB relayed deposit spike — can a deposit happen without the user wallet sending a
 * transaction?
 *
 * requestDeposit pulls tokens from msg.sender (LibDeposit.sol:88), so depositor ==
 * token holder == submitter. Letting our relayer play that role leaves the user
 * wallet needing neither gas nor submit rights (D1/D2 hold).
 *
 *   1) user municipal wallet → relayer  (permit + transferFrom, LCT hooks: user KYC ✓ / relayer bypass ✓)
 *   2) relayer → pool                   (approve + requestDeposit, hooks: both bypass ✓)
 *   3) finalizeShield(receipt)          (recovers the on-chain request id)
 *   4) verify: the note lands on the *user's* balance and no LCT is left on the relayer
 */
import {
  createWalletClient,
  createPublicClient,
  http,
  defineChain,
  maxUint256,
  encodeFunctionData,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

const SDK =
  '/Users/minhyuk/Desktop/ssl/privacy-boost-backend/sdk/packages/privacy-boost-ts/dist/index.node.js';
const { PrivacyBoost, buildShieldPayload, finalizeShield } = await import(SDK);

const RPC = 'http://127.0.0.1:8545';
const SERVER = 'http://127.0.0.1:8080';
const CHAIN_ID = 31337;
const LCT = process.env.ADDR_LCT;
const POOL = process.env.PRIVACY_POOL_ADDR;
const APP_ID = process.env.APP_ID;
const AMOUNT = BigInt(process.env.AMT ?? '5000');

const chain = defineChain({
  id: CHAIN_ID,
  name: 'pb',
  nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const pub = createPublicClient({ chain, transport: http(RPC) });

const ERC20 = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [{ type: 'address' }, { type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'nonces',
    stateMutability: 'view',
    inputs: [{ type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'eip712Domain',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { type: 'bytes1' },
      { type: 'string' },
      { type: 'string' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'uint256[]' },
    ],
  },
  {
    type: 'function',
    name: 'permit',
    stateMutability: 'nonpayable',
    inputs: [
      { type: 'address' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint8' },
      { type: 'bytes32' },
      { type: 'bytes32' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'transferFrom',
    stateMutability: 'nonpayable',
    inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }],
    outputs: [{ type: 'bool' }],
  },
];

const userGov = mnemonicToAccount(process.env.WALLET_MNEMONIC, { path: "m/44'/60'/0'/0/11" });
const relayer = privateKeyToAccount(process.env.RELAYER_A_PK);
const relayWallet = createWalletClient({ account: relayer, chain, transport: http(RPC) });

const bal = (a) =>
  pub.readContract({ address: LCT, abi: ERC20, functionName: 'balanceOf', args: [a] });
const step = (m) => console.log(`\n▶ ${m}`);
const send = async (label, tx) => {
  const hash = await relayWallet.sendTransaction(tx);
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(
    `  ${r.status === 'success' ? '✓' : '✗'} ${label}  ${hash.slice(0, 18)}…  gas ${r.gasUsed}`,
  );
  if (r.status !== 'success') throw new Error(`${label} reverted`);
  return r;
};

console.log('사용자 지자체지갑 ', userGov.address, ' LCT', String(await bal(userGov.address)));
console.log('릴레이어(idx 2)   ', relayer.address, ' LCT', String(await bal(relayer.address)));
console.log('PB 풀             ', POOL, ' LCT', String(await bal(POOL)));
console.log(
  '사용자 ETH        ',
  String(await pub.getBalance({ address: userGov.address })),
  '(제출에 쓰지 않는다)',
);

// ── Get the user's privacy address (in production, read from pb_accounts) ───
step('사용자 프라이버시 주소 조회');
const bridge = {
  async connect() {
    return { address: userGov.address, chainId: CHAIN_ID };
  },
  async disconnect() {},
  async getAddress() {
    return userGov.address;
  },
  async getChainId() {
    return CHAIN_ID;
  },
  async signMessage(m) {
    return userGov.signMessage({ message: m });
  },
  async signTypedData(t) {
    const d = typeof t === 'string' ? JSON.parse(t) : t;
    const { EIP712Domain, ...types } = d.types ?? {};
    return userGov.signTypedData({
      domain: d.domain,
      types,
      primaryType: d.primaryType,
      message: d.message,
    });
  },
  async sendTransaction() {
    throw new Error('사용자 지갑은 트랜잭션을 제출하지 않는다');
  },
};
const userSdk = await PrivacyBoost.create({
  serverUrl: SERVER,
  appId: APP_ID,
  rpcUrl: RPC,
  chainId: CHAIN_ID,
});
const a = await userSdk.auth.authenticate(bridge, { keySource: { type: 'walletDerived' } });
const auth =
  a?.status === 'mnemonicGenerated' ? await userSdk.keyVault.proceedAfterMnemonic(null, null) : a;
const recipient = auth.privacyAddress;
console.log('  privacyAddress:', recipient.slice(0, 34) + '…');
const before = await userSdk.vault.getBalance(LCT);
console.log('  예치 전 은닉잔액:', String(before.shieldedBalance));

// ── 1) user → relayer (permit + transferFrom) ─────────────────────
step('1) 사용자 지자체지갑 → 릴레이어 (permit + transferFrom)');
const allowance = await pub.readContract({
  address: LCT,
  abi: ERC20,
  functionName: 'allowance',
  args: [userGov.address, relayer.address],
});
if (allowance < AMOUNT) {
  const [nonce, domain] = await Promise.all([
    pub.readContract({ address: LCT, abi: ERC20, functionName: 'nonces', args: [userGov.address] }),
    pub.readContract({ address: LCT, abi: ERC20, functionName: 'eip712Domain' }),
  ]);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const sig = await userGov.signTypedData({
    domain: {
      name: domain[1],
      version: domain[2],
      chainId: Number(domain[3]),
      verifyingContract: domain[4],
    },
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: {
      owner: userGov.address,
      spender: relayer.address,
      value: maxUint256,
      nonce,
      deadline,
    },
  });
  await send('permit (사용자가 서명, 릴레이어가 제출)', {
    to: LCT,
    data: encodeFunctionData({
      abi: ERC20,
      functionName: 'permit',
      args: [
        userGov.address,
        relayer.address,
        maxUint256,
        deadline,
        Number.parseInt(sig.slice(130, 132), 16),
        `0x${sig.slice(2, 66)}`,
        `0x${sig.slice(66, 130)}`,
      ],
    }),
  });
}
await send('transferFrom(user → relayer)', {
  to: LCT,
  data: encodeFunctionData({
    abi: ERC20,
    functionName: 'transferFrom',
    args: [userGov.address, relayer.address, AMOUNT],
  }),
});

// ── 2) build the payload, relayer deposits ────────────────────────
step('2) buildShieldPayload (지갑 없이 생성) + 릴레이어 제출');
const info = await (await fetch(`${SERVER}/api/v1/info`)).json();
const prepared = await buildShieldPayload({
  tokenAddress: LCT,
  amount: AMOUNT,
  recipient,
  tokenId: Number(process.env.TOKEN_ID ?? 1),
  shieldContractAddress: POOL,
  teePublicKey: info.teePublicKey,
  emitApprove: true,
});
console.log('  commitment:', prepared.commitment.slice(0, 26) + '…');
console.log('  calls:', ['approve', 'wrap', 'shield'].filter((k) => prepared[k]).join(' + '));

if (prepared.approve)
  await send('approve(pool)', {
    to: prepared.approve.to,
    data: prepared.approve.data,
    value: BigInt(prepared.approve.value),
  });
const receipt = await send('requestDeposit (릴레이어가 예치자)', {
  to: prepared.shield.to,
  data: prepared.shield.data,
  value: BigInt(prepared.shield.value),
});

// ── 3) finalize ───────────────────────────────────────────────────
step('3) finalizeShield');
const fin = await finalizeShield({
  receipt,
  shieldContract: prepared.finalize.shieldContract,
  commitment: prepared.commitment,
});
console.log(
  '  ',
  JSON.stringify(fin, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 220),
);

// ── 4) verify ─────────────────────────────────────────────────────
step('4) 노트가 사용자에게 귀속됐는가');
for (let i = 0; i < 24; i++) {
  try {
    await userSdk.transactions.poll();
  } catch {}
  const b = await userSdk.vault.getBalance(LCT);
  if (BigInt(b.shieldedBalance) > BigInt(before.shieldedBalance)) {
    console.log(
      `  ✓ 사용자 은닉잔액 ${before.shieldedBalance} → ${b.shieldedBalance}  (${i * 5}s)`,
    );
    break;
  }
  if (i % 4 === 0) console.log(`    ${i * 5}s — 아직 ${b.shieldedBalance}`);
  await new Promise((r) => setTimeout(r, 5000));
}
console.log('\n온체인 LCT');
console.log('  사용자 지자체지갑', String(await bal(userGov.address)));
console.log(
  '  릴레이어         ',
  String(await bal(relayer.address)),
  '(0이어야 정상 — 통과만 한다)',
);
console.log('  PB 풀            ', String(await bal(POOL)));
console.log(
  '  사용자 ETH       ',
  String(await pub.getBalance({ address: userGov.address })),
  '(변화 없어야 정상)',
);
