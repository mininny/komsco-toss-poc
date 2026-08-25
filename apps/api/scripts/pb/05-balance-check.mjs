import { createWalletClient, http, defineChain } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
const { PrivacyBoost } =
  await import('/Users/minhyuk/Desktop/ssl/privacy-boost-backend/sdk/packages/privacy-boost-ts/dist/index.node.js');
const RPC = 'http://127.0.0.1:8545',
  SERVER = 'http://127.0.0.1:8080',
  CHAIN_ID = 31337;
const chain = defineChain({
  id: CHAIN_ID,
  name: 'pb',
  nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const acct = mnemonicToAccount(process.env.WALLET_MNEMONIC, {
  path: `m/44'/60'/0'/0/${process.env.IDX ?? 11}`,
});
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
    });
  },
};
const sdk = await PrivacyBoost.create({
  serverUrl: SERVER,
  appId: process.env.APP_ID,
  rpcUrl: RPC,
  chainId: CHAIN_ID,
});
const r = await sdk.auth.authenticate(bridge, { keySource: { type: 'walletDerived' } });
if (r?.status === 'mnemonicGenerated') await sdk.keyVault.proceedAfterMnemonic(null, null);
try {
  await sdk.transactions.poll();
} catch (e) {
  console.log('poll:', String(e?.message).slice(0, 80));
}
const b = await sdk.vault.getBalance(process.env.ADDR_LCT);
console.log(
  '은닉잔액:',
  String(b.shieldedBalance),
  '| available:',
  String(b.availableBalance),
  '| notes:',
  b.noteCount,
);
try {
  const h = await sdk.transactions.fetchHistory({ limit: 5 });
  const rows = (h?.data ?? h ?? []).slice(0, 5);
  console.log('최근 내역:');
  for (const t of rows)
    console.log(
      '  ',
      JSON.stringify(t, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 150),
    );
} catch (e) {
  console.log('history:', String(e?.message).slice(0, 100));
}
