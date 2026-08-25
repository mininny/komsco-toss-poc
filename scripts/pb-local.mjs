#!/usr/bin/env node

/**
 * Provision the Chak PoC on the sibling Privacy Boost local development stack.
 *
 * Privacy Boost owns Anvil, its proof worker/indexer, and MSSQL. Chak owns its
 * Postgres database and deploys its application contracts onto PB's Anvil.
 * This script joins the two deployments and writes the ignored `.env.pb` file.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PB_ROOT = resolve(process.env.PB_BACKEND_ROOT ?? join(ROOT, '../privacy-boost-backend'));
const PROFILE_PATH = join(ROOT, '.env.pb');
const PROFILE_NAME = '.env.pb';
const PB_PUBLIC_URL = process.env.PB_SERVER_URL ?? 'http://127.0.0.1:8080';
const PB_ADMIN_URL = process.env.PB_ADMIN_URL ?? 'http://127.0.0.1:9090';
const APP_NAME = 'chak-poc-local';
const APP_ID = 'app_chakpoclocal';
const MNEMONIC = 'test test test test test test test test test test test junk';
const CHAK_DATABASE_URL = 'postgres://chak:chak@127.0.0.1:5433/chak_pb';

const args = new Set(process.argv.slice(2));
const fresh = args.has('--fresh');
const statusOnly = args.has('--status');
const down = args.has('--down');

function die(message) {
  console.error(`\nPB local setup failed: ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(`\n== ${message} ==`);
}

function requirePath(path, description) {
  if (!existsSync(path)) die(`${description} not found: ${path}`);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) die(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0 && !options.allowFailure) {
    if (options.capture) {
      if (result.stdout) process.stderr.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    die(`${command} ${commandArgs.join(' ')} exited with ${result.status}`);
  }
  return options.capture ? (result.stdout ?? '').trim() : result.status;
}

function requireCommands(commands) {
  for (const command of commands) {
    const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
    if (result.error?.code === 'ENOENT') die(`missing prerequisite: ${command}`);
  }
}

function parseEnvFile(path) {
  if (!existsSync(path)) return {};
  const result = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[match[1]] = value;
  }
  return result;
}

function envValue(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@+-]+$/.test(text) ? text : JSON.stringify(text);
}

async function getJson(url, options = {}) {
  try {
    const response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(options.timeout ?? 2_000),
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    return { ok: response.ok, status: response.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

async function rpcChainId(rpcUrl) {
  const response = await getJson(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  });
  return response.ok && response.body?.result ? Number.parseInt(response.body.result, 16) : null;
}

function portIsOpen(port) {
  return new Promise((resolvePort) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
    socket.setTimeout(400);
    socket.once('connect', () => {
      socket.destroy();
      resolvePort(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolvePort(false);
    });
    socket.once('error', () => resolvePort(false));
  });
}

async function requireAppStopped() {
  const existing = parseEnvFile(PROFILE_PATH);
  const apiPort = existing.PORT || '3001';
  for (const [port, service] of [
    [apiPort, 'Chak API'],
    ['5180', 'Vite frontend'],
  ]) {
    if (await portIsOpen(port)) {
      die(`${service} is still running on port ${port}. Stop pb:local:dev with Ctrl-C first.`);
    }
  }
}

async function pbState() {
  const [health, ready, adminHealth, info] = await Promise.all([
    getJson(`${PB_PUBLIC_URL}/health`),
    getJson(`${PB_PUBLIC_URL}/ready`),
    getJson(`${PB_ADMIN_URL}/health`),
    getJson(`${PB_PUBLIC_URL}/api/v1/info`),
  ]);
  const rpcUrl = parseEnvFile(join(PB_ROOT, '.env.local')).RPC_URL ?? 'http://127.0.0.1:8545';
  const chainId = await rpcChainId(rpcUrl);
  return {
    healthy:
      health.ok &&
      ready.ok &&
      ready.body?.ready === true &&
      adminHealth.ok &&
      info.ok &&
      chainId !== null,
    partiallyRunning: health.ok || ready.ok || adminHealth.ok || info.ok || chainId !== null,
    info: info.body,
    rpcUrl,
    chainId,
  };
}

async function ensurePbStack() {
  let state = await pbState();
  if (state.healthy) {
    console.log(`Privacy Boost already ready (chain ${state.chainId}, ${PB_PUBLIC_URL})`);
    return state;
  }
  if (state.partiallyRunning) {
    die(
      'the Privacy Boost stack is only partially healthy. Run `pnpm pb:local:fresh` ' +
        'to replace its local chain/database, or repair it in ../privacy-boost-backend.',
    );
  }
  log('Starting the real Privacy Boost backend, indexer, proof worker, MSSQL, and Anvil');
  run('make', ['dev-up'], { cwd: PB_ROOT });
  state = await pbState();
  if (!state.healthy) die('Privacy Boost dev-up completed but /ready is not healthy');
  return state;
}

async function adminRequest(adminKey, path, options = {}) {
  const response = await getJson(`${PB_ADMIN_URL}${path}`, {
    ...options,
    timeout: 10_000,
    headers: {
      'X-Admin-Key': adminKey,
      'content-type': 'application/json',
      ...(options.headers ?? {}),
    },
  });
  if (!response.ok) {
    throw new Error(
      `${options.method ?? 'GET'} ${path} returned HTTP ${response.status}: ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function provisionApp(adminKey, chainId) {
  const listed = await adminRequest(adminKey, '/api/v1/admin/apps/?limit=1000&offset=0');
  let app = listed.apps?.find((candidate) => candidate.name === APP_NAME);
  if (!app) {
    try {
      app = await adminRequest(adminKey, '/api/v1/admin/apps/', {
        method: 'POST',
        body: JSON.stringify({
          app_id: APP_ID,
          name: APP_NAME,
          description: 'Local Chak PoC using the real Privacy Boost SDK and protocol',
        }),
      });
    } catch (error) {
      // A deterministic ID may survive an interrupted setup even if the list
      // response was stale. Fetch it once before surfacing the original error.
      try {
        app = await adminRequest(adminKey, `/api/v1/admin/apps/${APP_ID}/`);
      } catch {
        throw error;
      }
    }
  }
  await adminRequest(adminKey, `/api/v1/admin/apps/${app.app_id}/auth/app_id_only`, {
    method: 'PUT',
    body: JSON.stringify({ enabled: true, config: {} }),
  });
  await adminRequest(adminKey, `/api/v1/admin/apps/${app.app_id}/chains/${chainId}`, {
    method: 'PUT',
    body: JSON.stringify({
      is_active: true,
      fee_model: 'user_pays',
      protocol_fee_transfer_flat_usd: 0,
      protocol_fee_unshield_bps: 0,
      rate_limit_tx_per_user_per_day: 1000,
    }),
  });
  const chain = await adminRequest(adminKey, `/api/v1/admin/apps/${app.app_id}/chains/${chainId}`);
  if (
    chain.is_active !== true ||
    Number(chain.protocol_fee_transfer_flat_usd) !== 0 ||
    Number(chain.protocol_fee_unshield_bps) !== 0
  ) {
    throw new Error('PB app chain configuration is inactive or has nonzero protocol fees');
  }
  return app.app_id;
}

function cast(args, options = {}) {
  return run('cast', args, { ...options, capture: true });
}

function derive(index) {
  const privateKey = cast(['wallet', 'private-key', MNEMONIC, String(index)])
    .split(/\s+/)
    .at(-1);
  const address = cast(['wallet', 'address', '--private-key', privateKey]).split(/\s+/).at(-1);
  if (!privateKey?.startsWith('0x') || !address?.startsWith('0x'))
    die(`failed to derive Anvil account ${index}`);
  return { privateKey, address };
}

function codeAt(address, rpcUrl) {
  return cast(['code', address, '--rpc-url', rpcUrl], { allowFailure: true });
}

function tokenKey(token) {
  const encoded = cast(['abi-encode', 'f(uint8,address,uint256)', '0', token, '0']);
  return cast(['keccak', encoded]);
}

function registryTokenId(registry, token, rpcUrl) {
  const result = cast(
    ['call', registry, 'idOf(bytes32)(uint16)', tokenKey(token), '--rpc-url', rpcUrl],
    { allowFailure: true },
  );
  return Number.parseInt(result, 10) || 0;
}

function callAddress(address, signature, rpcUrl) {
  return (
    cast(['call', address, signature, '--rpc-url', rpcUrl], { allowFailure: true })
      .split(/\s+/)
      .at(-1) ?? ''
  );
}

function callBool(address, signature, argument, rpcUrl) {
  return (
    cast(['call', address, signature, argument, '--rpc-url', rpcUrl], { allowFailure: true }) ===
    'true'
  );
}

function callUint(address, signature, args, rpcUrl) {
  const first = cast(['call', address, signature, ...args, '--rpc-url', rpcUrl], {
    allowFailure: true,
  }).split(/\s+/)[0];
  try {
    return BigInt(first || '0');
  } catch {
    return 0n;
  }
}

function onchainSeedIsReady(values, actors, rpcUrl) {
  for (let index = 0; index < Number(values.DEMO_USER_COUNT); index += 1) {
    const personal = derive(Number(values.WALLET_INDEX_USER_BASE) + 2 * index).address;
    const gov = derive(Number(values.WALLET_INDEX_USER_BASE) + 2 * index + 1).address;
    if (!callBool(values.ADDR_KYC, 'isValid(address)(bool)', gov, rpcUrl)) return false;
    if (
      callUint(
        values.ADDR_KRW,
        'allowance(address,address)(uint256)',
        [personal, values.ADDR_EXCHANGE],
        rpcUrl,
      ) === 0n
    ) {
      return false;
    }
    if (
      callUint(
        values.ADDR_LCT,
        'allowance(address,address)(uint256)',
        [gov, values.PB_RELAYER_ADDR],
        rpcUrl,
      ) === 0n
    ) {
      return false;
    }
  }
  for (let index = 0; index < Number(values.DEMO_MERCHANT_COUNT); index += 1) {
    const gov = derive(Number(values.WALLET_INDEX_MERCHANT_BASE) + 2 * index + 1).address;
    if (!callBool(values.ADDR_MERCHANT, 'isActive(address)(bool)', gov, rpcUrl)) return false;
    const allowances = [
      [values.ADDR_LCT, values.PB_RELAYER_ADDR],
      [values.ADDR_KRW, values.ADDR_EXCHANGE],
      [values.ADDR_KRW, actors.relayerA.address],
    ];
    for (const [token, spender] of allowances) {
      if (callUint(token, 'allowance(address,address)(uint256)', [gov, spender], rpcUrl) === 0n)
        return false;
    }
  }
  return true;
}

function profileContractsAreReusable(profile, deployment) {
  const required = [
    'ADDR_KRW',
    'ADDR_KYC',
    'ADDR_MERCHANT',
    'ADDR_LCT',
    'ADDR_SUBSIDY',
    'ADDR_EXCHANGE',
  ];
  if (profile.PRIVACY_ADAPTER !== 'pb' || Number(profile.CHAIN_ID) !== deployment.chainId)
    return false;
  if (!required.every((key) => profile[key] && codeAt(profile[key], deployment.rpcUrl) !== '0x'))
    return false;
  const pool = callAddress(profile.ADDR_LCT, 'privacyPool()(address)', deployment.rpcUrl);
  const relayer = callAddress(profile.ADDR_LCT, 'privacyRelayer()(address)', deployment.rpcUrl);
  return (
    pool.toLowerCase() === deployment.pool.toLowerCase() &&
    relayer.toLowerCase() === deployment.relayer.toLowerCase()
  );
}

function deployContracts(profileEnv, rpcUrl) {
  log('Deploying Chak contracts onto the Privacy Boost Anvil chain');
  const result = spawnSync(
    'forge',
    ['script', 'script/Deploy.s.sol:Deploy', '--rpc-url', rpcUrl, '--broadcast', '--slow'],
    {
      cwd: join(ROOT, 'contracts'),
      env: { ...process.env, ...profileEnv },
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  if (result.status !== 0) {
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    die('Chak contract deployment failed');
  }
  const addresses = {};
  for (const key of [
    'ADDR_KRW',
    'ADDR_KYC',
    'ADDR_MERCHANT',
    'ADDR_LCT',
    'ADDR_SUBSIDY',
    'ADDR_EXCHANGE',
  ]) {
    const match = result.stdout.match(new RegExp(`${key}=(0x[0-9a-fA-F]{40})`));
    if (!match) die(`could not extract ${key} from Forge deployment output`);
    addresses[key] = match[1];
    console.log(`${key}=${match[1]}`);
  }
  return addresses;
}

function seedContracts(profileEnv, rpcUrl) {
  log('Seeding on-chain KYC, merchants, mKRW, subsidy budget, and EIP-2612 permits');
  run('forge', ['script', 'script/Seed.s.sol:Seed', '--rpc-url', rpcUrl, '--broadcast', '--slow'], {
    cwd: join(ROOT, 'contracts'),
    env: { ...process.env, ...profileEnv },
  });
}

function ensureTokenRegistered(deployment, lct, ownerPrivateKey) {
  let id = registryTokenId(deployment.tokenRegistry, lct, deployment.rpcUrl);
  if (id === 0) {
    log('Registering LCT in the real Privacy Boost TokenRegistry');
    run(
      'cast',
      [
        'send',
        deployment.tokenRegistry,
        'register(uint8,address,uint256)',
        '0',
        lct,
        '0',
        '--rpc-url',
        deployment.rpcUrl,
        '--private-key',
        ownerPrivateKey,
      ],
      { capture: false },
    );
    id = registryTokenId(deployment.tokenRegistry, lct, deployment.rpcUrl);
  }
  if (id === 0) die('LCT registration did not become visible on-chain');
  return id;
}

function ensureAuditor(deployment, auditor, ownerPrivateKey) {
  if (!callBool(deployment.auditGateway, 'isAuditor(address)(bool)', auditor, deployment.rpcUrl)) {
    log('Registering the Chak auditor in the real PB AuditGateway');
    run('cast', [
      'send',
      deployment.auditGateway,
      'addAuditor(address)',
      auditor,
      '--rpc-url',
      deployment.rpcUrl,
      '--private-key',
      ownerPrivateKey,
    ]);
  }
  if (!callBool(deployment.auditGateway, 'isAuditor(address)(bool)', auditor, deployment.rpcUrl)) {
    die('auditor registration did not become visible on-chain');
  }
}

async function seedThroughAuthenticatedSdk(appEnv) {
  process.stdout.write('Waiting for authenticated PB token discovery and seeding');
  let lastResult;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    lastResult = spawnSync('pnpm', ['--filter', '@chak/api', 'seed'], {
      cwd: ROOT,
      env: appEnv,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 20 * 1024 * 1024,
    });
    if (lastResult.status === 0) {
      console.log(' — ready');
      if (lastResult.stdout) process.stdout.write(lastResult.stdout);
      if (lastResult.stderr) process.stderr.write(lastResult.stderr);
      return;
    }
    process.stdout.write('.');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  }
  console.log('');
  if (lastResult?.stdout) process.stderr.write(lastResult.stdout);
  if (lastResult?.stderr) process.stderr.write(lastResult.stderr);
  die('authenticated SDK seeding did not become ready within 90 seconds');
}

function writeProfile(values) {
  const sections = [
    ['chain', ['RPC_URL', 'CHAIN_ID', 'EXPLORER_URL']],
    [
      'transaction submitters',
      [
        'DEPLOYER_PK',
        'DEPLOYER_ADDR',
        'OPERATOR_PK',
        'OPERATOR_ADDR',
        'RELAYER_A_PK',
        'RELAYER_A_ADDR',
        'RELAYER_B_PK',
        'RELAYER_B_ADDR',
        'PB_RELAYER_PK',
        'PRIVACY_POOL_ADDR',
        'AUDITOR_PK',
        'AUDITOR_ADDR',
      ],
    ],
    [
      'Chak contracts',
      ['ADDR_KRW', 'ADDR_KYC', 'ADDR_MERCHANT', 'ADDR_LCT', 'ADDR_SUBSIDY', 'ADDR_EXCHANGE'],
    ],
    [
      'wallets and local secrets',
      [
        'WALLET_MNEMONIC',
        'WALLET_INDEX_USER_BASE',
        'WALLET_INDEX_MERCHANT_BASE',
        'KEYSTORE_MASTER_KEY',
        'JWT_SECRET',
        'QR_HMAC_SECRET',
      ],
    ],
    [
      'demo fixtures',
      [
        'DEMO_USER_COUNT',
        'DEMO_MERCHANT_COUNT',
        'DEMO_USER_INITIAL_MKRW',
        'DEMO_SUBSIDY_BUDGET',
        'DEMO_REGION_CODE',
      ],
    ],
    [
      'Chak API',
      [
        'PORT',
        'DATABASE_URL',
        'CANCEL_APPROVAL_TIMEOUT_SEC',
        'CANCEL_SOFT_HOLD',
        'PRIVACY_ADAPTER',
        'DISCOUNT_RATE_BPS',
      ],
    ],
    [
      'real Privacy Boost deployment',
      [
        'PB_SERVER_URL',
        'PB_ADMIN_KEY',
        'PB_APP_ID',
        'PB_AUDIT_GATEWAY',
        'PB_TOKEN_REGISTRY',
        'PB_ALLOW_PLAINTEXT',
        'PB_TIMEOUT_MS',
      ],
    ],
    [
      'report assumptions',
      [
        'REPORT_GAS_PRICE_GWEI',
        'REPORT_ETH_KRW',
        'REPORT_OPENBANKING_FEE_KRW',
        'REPORT_FIRMBANKING_FEE_KRW',
      ],
    ],
  ];
  const lines = [
    '# Generated by scripts/pb-local.mjs. Local-only secrets; do not commit.',
    '# Privacy operations use the real sibling PB SDK/server/pool/indexer/worker.',
    '# Demo personas and mKRW fiat on-ramp remain synthetic PoC fixtures.',
  ];
  for (const [title, keys] of sections) {
    lines.push('', `# -- ${title} --`);
    for (const key of keys) lines.push(`${key}=${envValue(values[key] ?? '')}`);
  }
  lines.push('');
  writeFileSync(PROFILE_PATH, lines.join('\n'), { mode: 0o600 });
  chmodSync(PROFILE_PATH, 0o600);
}

function profileValues(existing, deployment, pbEnv, appId, actors, contracts) {
  return {
    RPC_URL: deployment.rpcUrl,
    CHAIN_ID: deployment.chainId,
    EXPLORER_URL: '',
    DEPLOYER_PK: actors.deployer.privateKey,
    DEPLOYER_ADDR: actors.deployer.address,
    OPERATOR_PK: actors.operator.privateKey,
    OPERATOR_ADDR: actors.operator.address,
    RELAYER_A_PK: actors.relayerA.privateKey,
    RELAYER_A_ADDR: actors.relayerA.address,
    RELAYER_B_PK: actors.relayerB.privateKey,
    RELAYER_B_ADDR: actors.relayerB.address,
    PB_RELAYER_PK: pbEnv.RELAY_PRIVATE_KEY,
    PB_RELAYER_ADDR: deployment.relayer,
    PRIVACY_POOL_ADDR: deployment.pool,
    AUDITOR_PK: actors.auditor.privateKey,
    AUDITOR_ADDR: actors.auditor.address,
    ...contracts,
    WALLET_MNEMONIC: MNEMONIC,
    WALLET_INDEX_USER_BASE: 10,
    WALLET_INDEX_MERCHANT_BASE: 20,
    KEYSTORE_MASTER_KEY: existing.KEYSTORE_MASTER_KEY ?? randomBytes(32).toString('hex'),
    JWT_SECRET: existing.JWT_SECRET ?? randomBytes(32).toString('hex'),
    QR_HMAC_SECRET: existing.QR_HMAC_SECRET ?? randomBytes(32).toString('hex'),
    DEMO_USER_COUNT: 5,
    DEMO_MERCHANT_COUNT: 4,
    DEMO_USER_INITIAL_MKRW: 1000000,
    DEMO_SUBSIDY_BUDGET: 10000000,
    DEMO_REGION_CODE: 11110,
    PORT: 3001,
    DATABASE_URL: CHAK_DATABASE_URL,
    CANCEL_APPROVAL_TIMEOUT_SEC: 300,
    CANCEL_SOFT_HOLD: 'true',
    PRIVACY_ADAPTER: 'pb',
    DISCOUNT_RATE_BPS: 1000,
    // Audit log access account — set once, preserved across regeneration.
    PB_SERVER_URL: PB_PUBLIC_URL,
    PB_ADMIN_KEY: pbEnv.SUPERADMIN_KEY,
    PB_APP_ID: appId,
    PB_AUDIT_GATEWAY: deployment.auditGateway,
    PB_TOKEN_REGISTRY: deployment.tokenRegistry,
    PB_ALLOW_PLAINTEXT: 'false',
    PB_TIMEOUT_MS: 180000,
    REPORT_GAS_PRICE_GWEI: '0.001',
    REPORT_ETH_KRW: 4500000,
    REPORT_OPENBANKING_FEE_KRW: 40,
    REPORT_FIRMBANKING_FEE_KRW: 350,
  };
}

async function validateStatus({ requireApi = true } = {}) {
  const profile = parseEnvFile(PROFILE_PATH);
  if (profile.PRIVACY_ADAPTER !== 'pb') die(`${PROFILE_NAME} does not select PRIVACY_ADAPTER=pb`);
  const state = await pbState();
  if (!state.healthy) die('Privacy Boost /ready is not healthy');
  const [authConfig, chainConfig] = await Promise.all([
    adminRequest(profile.PB_ADMIN_KEY, `/api/v1/admin/apps/${profile.PB_APP_ID}/auth`),
    adminRequest(
      profile.PB_ADMIN_KEY,
      `/api/v1/admin/apps/${profile.PB_APP_ID}/chains/${state.chainId}`,
    ),
  ]);
  const appIdAuth = authConfig.configs?.some(
    (entry) => entry.auth_method === 'app_id_only' && entry.enabled === true,
  );
  if (!appIdAuth) die('PB app_id_only auth is not enabled for the rc.6 wallet bootstrap');
  if (
    chainConfig.is_active !== true ||
    Number(chainConfig.protocol_fee_transfer_flat_usd) !== 0 ||
    Number(chainConfig.protocol_fee_unshield_bps) !== 0
  ) {
    die('PB app chain is inactive or its transfer/unshield protocol fees are nonzero');
  }
  const pool = callAddress(profile.ADDR_LCT, 'privacyPool()(address)', state.rpcUrl);
  const relayer = callAddress(profile.ADDR_LCT, 'privacyRelayer()(address)', state.rpcUrl);
  const id = registryTokenId(profile.PB_TOKEN_REGISTRY, profile.ADDR_LCT, state.rpcUrl);
  const auditor = callBool(
    profile.PB_AUDIT_GATEWAY,
    'isAuditor(address)(bool)',
    profile.AUDITOR_ADDR,
    state.rpcUrl,
  );
  if (pool.toLowerCase() !== state.info.poolAddress.toLowerCase())
    die('LCT pool wiring does not match PB');
  if (relayer.toLowerCase() !== state.info.relayAddress.toLowerCase())
    die('LCT relayer wiring does not match PB');
  if (id === 0) die('LCT is not registered in PB TokenRegistry');
  if (!auditor) die('Chak auditor is not registered in PB AuditGateway');

  const api = await getJson(`http://127.0.0.1:${profile.PORT}/health`, { timeout: 4_000 });
  if (requireApi && !api.ok)
    die(`Chak API is not running on port ${profile.PORT}; run pnpm pb:local:dev`);
  if (
    api.ok &&
    (api.body?.ok !== true ||
      api.body?.privacyAdapter !== 'pb' ||
      api.body?.privacy?.adapter !== 'pb' ||
      api.body?.privacy?.ready !== true)
  ) {
    die(`Chak API is running but did not prove real PB readiness: ${JSON.stringify(api.body)}`);
  }

  console.log('\nREAL PRIVACY BOOST STATUS');
  console.log(`  PB server/worker/indexer : ready (${PB_PUBLIC_URL})`);
  console.log(`  Chain                   : ${state.chainId} (${state.rpcUrl})`);
  console.log(`  PB pool                 : ${state.info.poolAddress}`);
  console.log(`  PB relayer              : ${state.info.relayAddress}`);
  console.log(`  Chak LCT token ID       : ${id}`);
  console.log(`  PB auditor registered   : yes`);
  console.log(`  PB app/auth/fees         : active / app_id_only / zero`);
  console.log(
    `  Chak API                : ${api.ok ? `real PB ready (:${profile.PORT})` : 'not started yet'}`,
  );
  console.log(`  Mock privacy fallback   : disabled`);
}

requirePath(PB_ROOT, 'Privacy Boost sibling repository');

if (down) {
  await requireAppStopped();
  log('Stopping the Privacy Boost local infrastructure');
  if (existsSync(join(PB_ROOT, 'scripts/dev_down.sh'))) run('make', ['dev-down'], { cwd: PB_ROOT });
  run('docker', ['compose', '-f', join(ROOT, 'infra/docker-compose.yml'), 'down']);
  console.log(
    '\nStopped PB infrastructure and Chak Postgres. The foreground app should be stopped with Ctrl-C.',
  );
  process.exit(0);
}

requireCommands(['docker', 'forge', 'cast', 'pnpm', 'make']);

if (fresh) {
  await requireAppStopped();
  console.log('Fresh mode replaces the ephemeral PB chain and PB development databases.');
  if (existsSync(join(PB_ROOT, 'scripts/dev_down.sh'))) {
    run('make', ['dev-down'], { cwd: PB_ROOT, allowFailure: true });
  }
}

if (statusOnly) {
  await validateStatus({ requireApi: true });
  process.exit(0);
}

if (!fresh) await requireAppStopped();

const pb = await ensurePbStack();
if (pb.chainId !== pb.info.chainId)
  die(`PB RPC chain ${pb.chainId} != PB server chain ${pb.info.chainId}`);

const pbEnvPath = join(PB_ROOT, '.env.local');
requirePath(pbEnvPath, 'Privacy Boost generated .env.local');
const pbEnv = parseEnvFile(pbEnvPath);
if (!pbEnv.RELAY_PRIVATE_KEY || !pbEnv.SUPERADMIN_KEY) {
  die('PB .env.local is missing RELAY_PRIVATE_KEY or SUPERADMIN_KEY');
}
const relayAddress = cast(['wallet', 'address', '--private-key', pbEnv.RELAY_PRIVATE_KEY])
  .split(/\s+/)
  .at(-1);
if (relayAddress.toLowerCase() !== pb.info.relayAddress.toLowerCase()) {
  die('PB RELAY_PRIVATE_KEY does not match the server-advertised relay address');
}

const deployment = {
  rpcUrl: pb.rpcUrl,
  chainId: pb.chainId,
  pool: pb.info.poolAddress,
  relayer: pb.info.relayAddress,
  tokenRegistry: pb.info.tokenRegistryAddress,
  auditGateway: pb.info.auditGatewayAddress,
};
if (!deployment.tokenRegistry || !deployment.auditGateway) {
  die('PB server info is missing TokenRegistry or AuditGateway addresses');
}

log('Starting Chak Postgres');
run('docker', ['compose', '-f', join(ROOT, 'infra/docker-compose.yml'), 'up', '-d']);

const actors = {
  deployer: derive(0),
  operator: derive(1),
  relayerA: derive(2),
  relayerB: derive(3),
  auditor: derive(5),
};
const existing = parseEnvFile(PROFILE_PATH);
const reusable = !fresh && profileContractsAreReusable(existing, deployment);
const appId = await provisionApp(pbEnv.SUPERADMIN_KEY, deployment.chainId);

let contracts;
if (reusable) {
  console.log('Reusing the verified Chak contract deployment from .env.pb');
  contracts = Object.fromEntries(
    ['ADDR_KRW', 'ADDR_KYC', 'ADDR_MERCHANT', 'ADDR_LCT', 'ADDR_SUBSIDY', 'ADDR_EXCHANGE'].map(
      (key) => [key, existing[key]],
    ),
  );
} else {
  const deployEnv = profileValues(existing, deployment, pbEnv, appId, actors, {
    ADDR_KRW: '',
    ADDR_KYC: '',
    ADDR_MERCHANT: '',
    ADDR_LCT: '',
    ADDR_SUBSIDY: '',
    ADDR_EXCHANGE: '',
  });
  contracts = deployContracts(deployEnv, deployment.rpcUrl);
}

const tokenId = ensureTokenRegistered(deployment, contracts.ADDR_LCT, pbEnv.RELAY_PRIVATE_KEY);
ensureAuditor(deployment, actors.auditor.address, pbEnv.RELAY_PRIVATE_KEY);

const values = profileValues(existing, deployment, pbEnv, appId, actors, contracts);
writeProfile(values);
console.log(`Wrote ${PROFILE_NAME} with mode 0600 and PRIVACY_ADAPTER=pb`);

if (!reusable || !onchainSeedIsReady(values, actors, deployment.rpcUrl)) {
  seedContracts(values, deployment.rpcUrl);
} else {
  console.log('Reusing the verified on-chain KYC, merchant, balance, and permit seed');
}

log(`${reusable ? 'Migrating' : 'Resetting and migrating'} the isolated Chak PB database`);
const appEnv = { ...process.env, ...values, ENV_FILE: PROFILE_NAME };
run('pnpm', ['--filter', '@chak/api', 'migrate'], {
  env: { ...appEnv, ...(reusable ? {} : { RESET_DB: '1' }) },
});

log('Seeding demo identities and registering their real PB accounts');
await seedThroughAuthenticatedSdk(appEnv);

console.log(`\nPB local setup is ready (registered LCT token ID ${tokenId}).`);
console.log('Start the real backend and UI with:');
console.log('  pnpm pb:local:dev');
console.log('Then open:');
console.log('  http://localhost:5180');
console.log('And prove the runtime mode in another terminal with:');
console.log('  pnpm pb:local:status');
await validateStatus({ requireApi: false });
