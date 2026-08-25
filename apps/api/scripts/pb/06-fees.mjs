import { createWalletClient, http, defineChain } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
const { PrivacyBoost } = await import('@sunnyside-io/privacy-boost');
const RPC = process.env.RPC_URL,
  SERVER = process.env.PB_SERVER_URL,
  CHAIN_ID = Number(process.env.CHAIN_ID);
const chain = defineChain({
  id: CHAIN_ID,
  name: 'toss',
  nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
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
    });
  },
};
const sdk = await PrivacyBoost.create({
  serverUrl: SERVER,
  appId: process.env.PB_APP_ID,
  rpcUrl: RPC,
  chainId: CHAIN_ID,
});
const r = await sdk.auth.authenticate(bridge, { keySource: { type: 'walletDerived' } });
if (r?.status === 'mnemonicGenerated') await sdk.keyVault.proceedAfterMnemonic(null, null);
const fees = await sdk.vault.getFees(process.env.ADDR_LCT);
console.log(
  '인덱서가 보고하는 수수료(tokenId 2):',
  JSON.stringify(fees, (k, v) => (typeof v === 'bigint' ? String(v) : v)),
);
