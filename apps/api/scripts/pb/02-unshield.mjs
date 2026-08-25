import { createWalletClient, createPublicClient, http, defineChain } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
const { PrivacyBoost } =
  await import('/Users/minhyuk/Desktop/ssl/privacy-boost-backend/sdk/packages/privacy-boost-ts/dist/index.node.js');
const RPC = 'http://127.0.0.1:8545',
  SERVER = 'http://127.0.0.1:8080',
  CHAIN_ID = 31337;
const LCT = process.env.ADDR_LCT,
  APP_ID = process.env.APP_ID;
const chain = defineChain({
  id: CHAIN_ID,
  name: 'pb',
  nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const pub = createPublicClient({ chain, transport: http(RPC) });
const acct = mnemonicToAccount(process.env.WALLET_MNEMONIC, { path: "m/44'/60'/0'/0/21" });
const wallet = createWalletClient({ account: acct, chain, transport: http(RPC) });
const bridge = {
  async connect() {
    return { address: acct.address, chainId: CHAIN_ID };
  },
  async disconnect() {},
  async getAddress() {
    return acct.address;
  },
  async getChainId() {
    return CHAIN_ID;
  },
  async signMessage(m) {
    return acct.signMessage({ message: m });
  },
  async signTypedData(t) {
    const d = typeof t === 'string' ? JSON.parse(t) : t;
    const { EIP712Domain, ...types } = d.types ?? {};
    return acct.signTypedData({
      domain: d.domain,
      types,
      primaryType: d.primaryType,
      message: d.message,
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
const sdk = await PrivacyBoost.create({
  serverUrl: SERVER,
  appId: APP_ID,
  rpcUrl: RPC,
  chainId: CHAIN_ID,
});
const r = await sdk.auth.authenticate(bridge, { keySource: { type: 'walletDerived' } });
if (r?.status === 'mnemonicGenerated') await sdk.keyVault.proceedAfterMnemonic(null, null);
try {
  await sdk.transactions.poll();
} catch {}
const b = await sdk.vault.getBalance(LCT);
console.log(
  '가맹점 은닉잔액:',
  b.shieldedBalance,
  'available:',
  b.availableBalance,
  'notes:',
  b.noteCount,
);
const amt = BigInt(process.env.AMT ?? '1000');
console.log(`unshield ${amt} 시도…`);
const out = await sdk.vault.unshield({
  tokenAddress: LCT,
  amount: amt,
  recipient: acct.address,
  onProgress: (p) => console.log('  …', JSON.stringify(p).slice(0, 110)),
});
console.log(
  '결과:',
  JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 220),
);
const bal = await pub.readContract({
  address: LCT,
  abi: [
    {
      type: 'function',
      name: 'balanceOf',
      stateMutability: 'view',
      inputs: [{ type: 'address' }],
      outputs: [{ type: 'uint256' }],
    },
  ],
  functionName: 'balanceOf',
  args: [acct.address],
});
console.log('정산지갑 온체인 LCT:', String(bal));
