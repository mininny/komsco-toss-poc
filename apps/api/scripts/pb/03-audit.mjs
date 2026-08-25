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
// Auditor = the AUDITOR key from our .env, the identity the operator console's
// audit view uses.
const acct = mnemonicToAccount(process.env.WALLET_MNEMONIC, { path: "m/44'/60'/0'/0/11" });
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
  appId: process.env.APP_ID,
  rpcUrl: RPC,
  chainId: CHAIN_ID,
});
const r = await sdk.auth.authenticate(bridge, { keySource: { type: 'walletDerived' } });
if (r?.status === 'mnemonicGenerated') await sdk.keyVault.proceedAfterMnemonic(null, null);
const J = (v, n = 600) =>
  JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x))?.slice(0, n);
const target = process.env.TARGET;
try {
  const tx = await sdk.audit.queryTransactions({
    adminKey: process.env.SUPERADMIN_KEY,
    target: { eoaAddress: target },
    auditGatewayAddress: process.env.PB_AUDIT_GATEWAY,
  });
  console.log('감사 — 거래 조회 성공\n', J(tx));
} catch (e) {
  console.log('감사 — 거래 조회 실패:', (e?.message ?? e).slice(0, 300));
}
try {
  const bal = await sdk.audit.queryBalances({
    adminKey: process.env.SUPERADMIN_KEY,
    target: { eoaAddress: target },
    auditGatewayAddress: process.env.PB_AUDIT_GATEWAY,
  });
  console.log('감사 — 잔액 조회 성공\n', J(bal));
} catch (e) {
  console.log('감사 — 잔액 조회 실패:', (e?.message ?? e).slice(0, 300));
}
