/**
 * Configuration values for tests.
 *
 * config.ts checks its required env vars on load and throws when they are missing
 * (that is the point), so unit-testing anything that depends on it means filling
 * them in first. dotenv never overwrites values that are already set, so these win
 * over a developer's .env — local and CI run on the same values.
 *
 * All fake. None of these keys reach anything.
 */
const FAKE_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const FAKE_ADDR = '0x0000000000000000000000000000000000000001';

const defaults: Record<string, string> = {
  RPC_URL: 'http://127.0.0.1:8545',
  CHAIN_ID: '31337',
  DEPLOYER_PK: FAKE_PK,
  OPERATOR_PK: FAKE_PK,
  RELAYER_A_PK: FAKE_PK,
  RELAYER_B_PK: FAKE_PK,
  PB_RELAYER_PK: FAKE_PK,
  AUDITOR_PK: FAKE_PK,
  ADDR_KRW: FAKE_ADDR,
  ADDR_KYC: FAKE_ADDR,
  ADDR_MERCHANT: FAKE_ADDR,
  ADDR_LCT: FAKE_ADDR,
  ADDR_SUBSIDY: FAKE_ADDR,
  ADDR_EXCHANGE: FAKE_ADDR,
  PRIVACY_POOL_ADDR: FAKE_ADDR,
  AUDITOR_ADDR: FAKE_ADDR,
  OPERATOR_ADDR: FAKE_ADDR,
  WALLET_MNEMONIC: 'test test test test test test test test test test test junk',
  // chain/keystore.ts requires 32-byte hex — the import only passes with the right shape.
  KEYSTORE_MASTER_KEY: '00'.repeat(32),
  DATABASE_URL: 'postgres://chak:chak@127.0.0.1:5432/chak_test',
  JWT_SECRET: 'test-jwt-secret-not-a-real-one',
  QR_HMAC_SECRET: 'test-qr-hmac-secret-not-a-real-one',
};

for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}
