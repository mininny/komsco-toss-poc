#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = resolve(ROOT, '.env.pb');

if (!existsSync(ENV_FILE)) {
  console.error('Missing .env.pb. Run `pnpm pb:local:setup` first.');
  process.exit(1);
}

const profile = {};
for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
  const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (!match) continue;
  let value = match[2];
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  profile[match[1]] = value;
}

if (profile.PRIVACY_ADAPTER !== 'pb') {
  console.error('Refusing to start: .env.pb does not contain PRIVACY_ADAPTER=pb.');
  process.exit(1);
}
for (const key of [
  'PB_SERVER_URL',
  'PB_APP_ID',
  'PB_ADMIN_KEY',
  'PB_AUDIT_GATEWAY',
  'PRIVACY_POOL_ADDR',
]) {
  if (!profile[key]) {
    console.error(`Refusing to start: .env.pb is missing ${key}.`);
    process.exit(1);
  }
}

try {
  const ready = await fetch(`${profile.PB_SERVER_URL}/ready`, {
    signal: AbortSignal.timeout(3_000),
  });
  const body = await ready.json();
  if (!ready.ok || body.ready !== true) throw new Error(JSON.stringify(body));
} catch (error) {
  console.error(`Privacy Boost is not ready: ${error.message}`);
  console.error('Run `pnpm pb:local:setup` (or `pnpm pb:local:fresh`) first.');
  process.exit(1);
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

const apiPort = profile.PORT || '3001';
for (const [port, service] of [
  [apiPort, 'Chak API'],
  ['5180', 'Vite frontend'],
]) {
  if (await portIsOpen(port)) {
    console.error(`${service} port ${port} is already in use.`);
    console.error('Stop the older `pnpm dev` process, then run `pnpm pb:local:dev` again.');
    process.exit(1);
  }
}
console.log('Starting Chak in REAL Privacy Boost mode (mock fallback disabled)');
console.log(`  UI:     http://localhost:5180`);
console.log(`  API:    http://localhost:${apiPort}`);
console.log(`  Verify: pnpm pb:local:status`);
console.log('');

const child = spawn(
  'pnpm',
  ['--parallel', '--filter', '@chak/api', '--filter', '@chak/web', 'dev'],
  {
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...profile,
      ENV_FILE: '.env.pb',
      API_TARGET: `http://127.0.0.1:${apiPort}`,
    },
  },
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('error', (error) => {
  console.error(`Could not start pnpm: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
