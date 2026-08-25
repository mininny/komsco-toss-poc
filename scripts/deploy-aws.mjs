#!/usr/bin/env node
/**
 * Chak API → AWS provisioning (App Runner + RDS)
 *
 *   ECR        ← container image
 *   RDS        ← Postgres 16 (public + TLS enforced)
 *   SSM        ← private keys and secrets (SecureString)
 *   App Runner ← binds the three and serves an HTTPS URL (pinned to one instance)
 *
 * Every step is idempotent: rerun the same command after a failure and it skips
 * what already exists.
 *
 *   node scripts/deploy-aws.mjs                     # everything (defaults to .env.devnet-pb)
 *   node scripts/deploy-aws.mjs --only=image,app    # redeploy code only
 *   node scripts/deploy-aws.mjs --web-origin=https://foo.vercel.app
 *   node scripts/deploy-aws.mjs --status
 *   node scripts/deploy-aws.mjs --destroy --confirm
 *
 * Why one instance: the SSE subscriber list, the live log buffer, and login attempt
 * limits all live in process memory, so a second instance splits the feed by
 * whichever instance a user reaches. (Relayer nonces are serialized through a
 * Postgres advisory lock, so scaling out is possible — just pointless for a PoC.)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ─── Configuration ──────────────────────────────────────────────────

/** Accepts both --name=value and --name value, so aws CLI habits work. */
const arg = (name, fallback) => {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  const next = i === -1 ? null : process.argv[i + 1];
  return next && !next.startsWith('--') ? next : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

// Pass --profile via the environment rather than per-call flags — nothing leaks
// through, including the `aws ecr get-login-password` that docker login uses.
const PROFILE = arg('profile', process.env.AWS_PROFILE ?? '');
if (PROFILE) process.env.AWS_PROFILE = PROFILE;

// Tokyo is the default: App Runner does not exist in Seoul (ap-northeast-2), so a
// Seoul default would start every run on a value the preflight below rejects.
// Tokyo is the closest supported region to Korea.
const REGION = arg('region', process.env.AWS_REGION ?? 'ap-northeast-1');
const ENV_FILE = arg('env-file', '.env.devnet-pb');
const PREFIX = arg('prefix', 'chak');
const SSM_PREFIX = `/${PREFIX}/prod`;

const NAMES = {
  ecr: `${PREFIX}-api`,
  dbInstance: `${PREFIX}-poc-db`,
  dbSubnetGroup: `${PREFIX}-poc-db-subnets`,
  dbParamGroup: `${PREFIX}-poc-pg16-ssl`,
  dbSecurityGroup: `${PREFIX}-poc-db-sg`,
  service: `${PREFIX}-api`,
  autoscaling: `${PREFIX}-single-instance`,
  ecrAccessRole: `${PREFIX}-apprunner-ecr-access`,
  instanceRole: `${PREFIX}-apprunner-instance`,
};

const DB_NAME = 'chak';
const DB_USER = 'chak';
const APP_PORT = '3001';

// Public RDS with TLS enforced. verify-full is usable because the CA bundle ships
// inside the image (apps/api/Dockerfile).
const SSL_QUERY = 'sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem';

/** Delivered as SSM SecureStrings; everything else becomes a plain App Runner env var. */
const SECRET_KEYS = new Set([
  'DEPLOYER_PK',
  'OPERATOR_PK',
  'RELAYER_A_PK',
  'RELAYER_B_PK',
  'PB_RELAYER_PK',
  'AUDITOR_PK',
  'WALLET_MNEMONIC',
  'KEYSTORE_MASTER_KEY',
  'JWT_SECRET',
  'QR_HMAC_SECRET',
  'PB_ADMIN_KEY',
  'PB_CLIENT_SECRET',
  'DATABASE_URL',
]);

/** Never passed to the container — local-only, or recomputed for the deployment. */
const SKIP_KEYS = new Set(['PORT', 'DATABASE_URL', 'CORS_ORIGINS', 'NODE_ENV']);

// ─── Utilities ──────────────────────────────────────────────────────

const log = (msg) => console.log(msg);
const step = (msg) => console.log(`\n\x1b[1m▸ ${msg}\x1b[0m`);
const ok = (msg) => console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
const info = (msg) => console.log(`    ${msg}`);
const die = (msg) => {
  console.error(`\n\x1b[31m✗ ${msg}\x1b[0m`);
  process.exit(1);
};

/** AWS CLI call. Lookups allowed to fail pass { soft: true }. */
function aws(args, { soft = false, input } = {}) {
  const r = spawnSync('aws', [...args, '--region', REGION, '--output', 'json'], {
    encoding: 'utf8',
    input,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0) {
    if (soft) return null;
    die(`aws ${args.slice(0, 3).join(' ')} 실패\n${r.stderr?.trim() || r.stdout?.trim()}`);
  }
  const out = r.stdout?.trim();
  if (!out) return {};
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
  if (r.status !== 0) die(`${cmd} ${args.slice(0, 2).join(' ')} 실패 (exit ${r.status})`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** .env parsing, with dotenv's rules for comments, quotes, and blank lines. */
function parseEnvFile(path) {
  if (!existsSync(path)) die(`환경 파일이 없습니다: ${path}`);
  const out = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (v) out[m[1]] = v;
  }
  return out;
}

// ─── Steps ──────────────────────────────────────────────────────────

function preflight() {
  step('사전 점검');
  const id = aws(['sts', 'get-caller-identity'], { soft: true });
  if (!id) {
    die(
      'AWS 자격증명이 없습니다.\n  aws configure sso   또는   aws configure   로 로그인한 뒤 다시 실행하십시오.',
    );
  }
  ok(`AWS 계정 ${id.Account} · ${id.Arn.split('/').pop()} · ${REGION}`);

  // App Runner is region-limited — absent in Seoul (ap-northeast-2), present in
  // Tokyo. Check it here; discovering it after RDS is built is too late.
  if (!aws(['apprunner', 'list-services'], { soft: true })) {
    die(
      `App Runner를 ${REGION}에서 쓸 수 없습니다.\n` +
        '  DB와 API는 같은 리전에 두어야 합니다(쿼리마다 리전 간 왕복이 붙습니다).\n' +
        '  한국에서 가장 가까운 지원 리전은 도쿄입니다: --region ap-northeast-1',
    );
  }
  ok('App Runner 사용 가능');

  if (!flag('status') && !flag('destroy')) {
    const docker = spawnSync('docker', ['info'], { encoding: 'utf8' });
    if (docker.status !== 0) die('Docker가 실행 중이 아닙니다 (Docker Desktop을 켜 주십시오)');
    ok('Docker 실행 중');
  }
  return id.Account;
}

function network() {
  step('네트워크 (기본 VPC)');
  const vpcs = aws(['ec2', 'describe-vpcs', '--filters', 'Name=isDefault,Values=true']);
  const vpc = vpcs.Vpcs?.[0];
  if (!vpc) die('기본 VPC가 없습니다. --vpc-id로 지정하는 경로는 아직 없습니다.');
  ok(`VPC ${vpc.VpcId}`);

  const subnets = aws(['ec2', 'describe-subnets', '--filters', `Name=vpc-id,Values=${vpc.VpcId}`]);
  const subnetIds = subnets.Subnets.map((s) => s.SubnetId);
  if (subnetIds.length < 2) die('서브넷이 2개 미만입니다 — RDS 서브넷 그룹을 만들 수 없습니다.');
  ok(`서브넷 ${subnetIds.length}개`);

  // DB security group, public on 5432. App Runner has no fixed egress IP, so an IP
  // restriction is impossible; enforced TLS plus a 32-byte random password stands
  // in (see the README's 배포 section).
  let sgId = aws(
    [
      'ec2',
      'describe-security-groups',
      '--filters',
      `Name=group-name,Values=${NAMES.dbSecurityGroup}`,
      `Name=vpc-id,Values=${vpc.VpcId}`,
    ],
    { soft: true },
  )?.SecurityGroups?.[0]?.GroupId;

  if (!sgId) {
    sgId = aws([
      'ec2',
      'create-security-group',
      '--group-name',
      NAMES.dbSecurityGroup,
      '--description',
      'Chak PoC Postgres (public, TLS enforced)',
      '--vpc-id',
      vpc.VpcId,
    ]).GroupId;
    aws([
      'ec2',
      'authorize-security-group-ingress',
      '--group-id',
      sgId,
      '--protocol',
      'tcp',
      '--port',
      '5432',
      '--cidr',
      '0.0.0.0/0',
    ]);
    ok(`보안 그룹 생성 ${sgId} (5432 공개)`);
  } else {
    ok(`보안 그룹 ${sgId}`);
  }

  return { vpcId: vpc.VpcId, subnetIds, sgId };
}

async function database({ subnetIds, sgId }) {
  step('RDS Postgres 16');

  // Make the server reject non-TLS connections (rds.force_ssl=1).
  if (
    !aws(['rds', 'describe-db-parameter-groups', '--db-parameter-group-name', NAMES.dbParamGroup], {
      soft: true,
    })
  ) {
    aws([
      'rds',
      'create-db-parameter-group',
      '--db-parameter-group-name',
      NAMES.dbParamGroup,
      '--db-parameter-group-family',
      'postgres16',
      '--description',
      'Chak PoC: force TLS',
    ]);
    aws([
      'rds',
      'modify-db-parameter-group',
      '--db-parameter-group-name',
      NAMES.dbParamGroup,
      '--parameters',
      'ParameterName=rds.force_ssl,ParameterValue=1,ApplyMethod=pending-reboot',
    ]);
    ok('파라미터 그룹 생성 (rds.force_ssl=1)');
  } else {
    ok('파라미터 그룹 확인');
  }

  if (
    !aws(['rds', 'describe-db-subnet-groups', '--db-subnet-group-name', NAMES.dbSubnetGroup], {
      soft: true,
    })
  ) {
    aws([
      'rds',
      'create-db-subnet-group',
      '--db-subnet-group-name',
      NAMES.dbSubnetGroup,
      '--db-subnet-group-description',
      'Chak PoC',
      '--subnet-ids',
      ...subnetIds,
    ]);
    ok('서브넷 그룹 생성');
  } else {
    ok('서브넷 그룹 확인');
  }

  // The master password is generated once and kept in SSM; reruns never rotate it.
  let password = ssmGet(`${SSM_PREFIX}/DB_MASTER_PASSWORD`);
  const fresh = !password;
  if (!password) {
    password = randomBytes(24).toString('base64url');
    ssmPut(`${SSM_PREFIX}/DB_MASTER_PASSWORD`, password, true);
    ok('마스터 비밀번호 생성 → SSM');
  }

  let db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], {
    soft: true,
  })?.DBInstances?.[0];

  if (!db) {
    if (!fresh) info('기존 비밀번호를 재사용해 인스턴스를 다시 만듭니다');

    // The parameter group is the postgres16 family, so the engine must be 16.x.
    // Available versions differ per region, so pick the latest 16.x at runtime
    // instead of pinning one.
    const versions = aws([
      'rds',
      'describe-db-engine-versions',
      '--engine',
      'postgres',
      '--engine-version',
      '16',
      '--query',
      'DBEngineVersions[].EngineVersion',
    ]);
    const engineVersion =
      Array.isArray(versions) && versions.length
        ? versions[versions.length - 1]
        : die('이 리전에서 PostgreSQL 16을 찾지 못했습니다');
    info(`엔진 postgres ${engineVersion}`);

    aws([
      'rds',
      'create-db-instance',
      '--db-instance-identifier',
      NAMES.dbInstance,
      '--db-instance-class',
      'db.t4g.micro',
      '--engine',
      'postgres',
      '--engine-version',
      engineVersion,
      '--allocated-storage',
      '20',
      '--storage-type',
      'gp3',
      '--master-username',
      DB_USER,
      '--master-user-password',
      password,
      '--db-name',
      DB_NAME,
      '--db-subnet-group-name',
      NAMES.dbSubnetGroup,
      '--vpc-security-group-ids',
      sgId,
      '--db-parameter-group-name',
      NAMES.dbParamGroup,
      '--publicly-accessible',
      '--backup-retention-period',
      '7',
      '--no-multi-az',
      '--no-deletion-protection',
      '--no-enable-performance-insights',
    ]);
    ok('인스턴스 생성 요청 (5~10분 소요)');
  } else {
    ok(`인스턴스 ${db.DBInstanceStatus}`);
  }

  // Wait until the instance reports available.
  let waited = 0;
  while (!db || db.DBInstanceStatus !== 'available') {
    await sleep(15_000);
    waited += 15;
    db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], {
      soft: true,
    })?.DBInstances?.[0];
    process.stdout.write(`\r    대기 ${waited}s · 상태 ${db?.DBInstanceStatus ?? '?'}    `);
    if (waited > 1_200) die('RDS가 20분 안에 준비되지 않았습니다');
  }
  process.stdout.write('\r');

  const endpoint = `${db.Endpoint.Address}:${db.Endpoint.Port}`;
  ok(`available · ${endpoint}`);

  const url = `postgres://${DB_USER}:${encodeURIComponent(password)}@${endpoint}/${DB_NAME}?${SSL_QUERY}`;
  ssmPut(`${SSM_PREFIX}/DATABASE_URL`, url, true);
  return { endpoint, url, password };
}

const ssmGet = (name) =>
  aws(['ssm', 'get-parameter', '--name', name, '--with-decryption'], { soft: true })?.Parameter
    ?.Value ?? null;

function ssmPut(name, value, secure) {
  aws([
    'ssm',
    'put-parameter',
    '--name',
    name,
    '--value',
    value,
    '--overwrite',
    '--type',
    secure ? 'SecureString' : 'String',
  ]);
}

function secrets(env) {
  step('비밀 → SSM Parameter Store');
  let n = 0;
  for (const key of SECRET_KEYS) {
    if (key === 'DATABASE_URL') continue; // already written by the RDS step
    const v = env[key];
    if (!v) continue;
    ssmPut(`${SSM_PREFIX}/${key}`, v, true);
    n++;
  }
  ok(`SecureString ${n}개 (${SSM_PREFIX}/*)`);
}

function iam(accountId) {
  step('IAM 역할');

  const ensureRole = (name, principal, describe) => {
    const existing = aws(['iam', 'get-role', '--role-name', name], { soft: true });
    if (existing) {
      ok(`${name} 확인`);
      return existing.Role.Arn;
    }
    const trust = JSON.stringify({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: principal }, Action: 'sts:AssumeRole' }],
    });
    const r = aws([
      'iam',
      'create-role',
      '--role-name',
      name,
      '--assume-role-policy-document',
      trust,
      '--description',
      describe,
    ]);
    ok(`${name} 생성`);
    return r.Role.Arn;
  };

  // The role App Runner assumes to pull images from ECR.
  // IAM descriptions accept only ASCII/Latin-1 — arrows or Hangul raise ValidationError.
  const ecrRole = ensureRole(
    NAMES.ecrAccessRole,
    'build.apprunner.amazonaws.com',
    'Chak PoC: App Runner pulls container images from ECR',
  );
  aws([
    'iam',
    'attach-role-policy',
    '--role-name',
    NAMES.ecrAccessRole,
    '--policy-arn',
    'arn:aws:iam::aws:policy/service-role/AWSAppRunnerServicePolicyForECRAccess',
  ]);

  // The role the container assumes to read secrets from SSM.
  const instanceRole = ensureRole(
    NAMES.instanceRole,
    'tasks.apprunner.amazonaws.com',
    'Chak PoC: App Runner instance',
  );
  aws([
    'iam',
    'put-role-policy',
    '--role-name',
    NAMES.instanceRole,
    '--policy-name',
    'read-chak-parameters',
    '--policy-document',
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['ssm:GetParameter', 'ssm:GetParameters'],
          Resource: `arn:aws:ssm:${REGION}:${accountId}:parameter${SSM_PREFIX}/*`,
        },
        {
          Effect: 'Allow',
          Action: 'kms:Decrypt',
          Resource: '*',
          Condition: { StringEquals: { 'kms:ViaService': `ssm.${REGION}.amazonaws.com` } },
        },
      ],
    }),
  ]);
  ok('SSM 읽기 권한 부여');

  return { ecrRole, instanceRole };
}

function image(accountId) {
  step('컨테이너 이미지 → ECR');
  const registry = `${accountId}.dkr.ecr.${REGION}.amazonaws.com`;
  const repo = `${registry}/${NAMES.ecr}`;

  if (!aws(['ecr', 'describe-repositories', '--repository-names', NAMES.ecr], { soft: true })) {
    aws([
      'ecr',
      'create-repository',
      '--repository-name',
      NAMES.ecr,
      '--image-scanning-configuration',
      'scanOnPush=true',
    ]);
    ok('ECR 저장소 생성');
  } else {
    ok('ECR 저장소 확인');
  }

  const pw = execFileSync('aws', ['ecr', 'get-login-password', '--region', REGION], {
    encoding: 'utf8',
  }).trim();
  const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry], {
    input: pw,
    encoding: 'utf8',
  });
  if (login.status !== 0) die(`docker login 실패\n${login.stderr}`);
  ok('ECR 로그인');

  let sha = 'nogit';
  try {
    sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    /* deploying from outside a git repo still works */
  }
  const tag = `${sha}-${Date.now().toString(36)}`;

  // App Runner takes x86_64 images. On Apple Silicon this cross-builds under QEMU,
  // so the first build takes minutes; later ones mostly hit the layer cache.
  info('docker buildx --platform linux/amd64 (첫 빌드는 3~6분)');
  sh('docker', [
    'buildx',
    'build',
    '--platform',
    'linux/amd64',
    '-f',
    'apps/api/Dockerfile',
    '-t',
    `${repo}:${tag}`,
    '-t',
    `${repo}:latest`,
    '--push',
    '.',
  ]);
  ok(`푸시 완료 ${NAMES.ecr}:${tag}`);
  return `${repo}:${tag}`;
}

function autoScalingArn() {
  const list = aws(
    [
      'apprunner',
      'list-auto-scaling-configurations',
      '--auto-scaling-configuration-name',
      NAMES.autoscaling,
    ],
    { soft: true },
  );
  const hit = list?.AutoScalingConfigurationSummaryList?.find((c) => c.Status !== 'inactive');
  if (hit) return hit.AutoScalingConfigurationArn;

  const r = aws([
    'apprunner',
    'create-auto-scaling-configuration',
    '--auto-scaling-configuration-name',
    NAMES.autoscaling,
    '--max-concurrency',
    '100',
    '--min-size',
    '1',
    '--max-size',
    '1',
  ]);
  ok('오토스케일링 구성 생성 (1대 고정)');
  return r.AutoScalingConfiguration.AutoScalingConfigurationArn;
}

async function appRunner({ accountId, imageUri, roles, env, webOrigin }) {
  step('App Runner 서비스');

  const plain = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_KEYS.has(k) || SKIP_KEYS.has(k)) continue;
    plain[k] = v;
  }
  plain.PORT = APP_PORT;
  plain.NODE_ENV = 'production';
  plain.CORS_ORIGINS = webOrigin;

  const secretRefs = {};
  for (const key of SECRET_KEYS) {
    if (key !== 'DATABASE_URL' && !env[key]) continue;
    secretRefs[key] = `arn:aws:ssm:${REGION}:${accountId}:parameter${SSM_PREFIX}/${key}`;
  }

  const sourceConfiguration = {
    AuthenticationConfiguration: { AccessRoleArn: roles.ecrRole },
    AutoDeploymentsEnabled: false,
    ImageRepository: {
      ImageIdentifier: imageUri,
      ImageRepositoryType: 'ECR',
      ImageConfiguration: {
        Port: APP_PORT,
        RuntimeEnvironmentVariables: plain,
        RuntimeEnvironmentSecrets: secretRefs,
      },
    },
  };

  const existing = findService();
  if (existing) {
    aws([
      'apprunner',
      'update-service',
      '--service-arn',
      existing.ServiceArn,
      '--source-configuration',
      JSON.stringify(sourceConfiguration),
      '--instance-configuration',
      JSON.stringify({
        Cpu: '1024',
        Memory: '2048',
        InstanceRoleArn: roles.instanceRole,
      }),
    ]);
    ok('기존 서비스 업데이트');
  } else {
    aws([
      'apprunner',
      'create-service',
      '--service-name',
      NAMES.service,
      '--source-configuration',
      JSON.stringify(sourceConfiguration),
      '--instance-configuration',
      JSON.stringify({
        Cpu: '1024',
        Memory: '2048',
        InstanceRoleArn: roles.instanceRole,
      }),
      '--auto-scaling-configuration-arn',
      autoScalingArn(),
      // An HTTP /health check restarts the container every time RPC or the DB
      // wobbles. Only check that the port is up; application health is something a
      // human reads off /health.
      '--health-check-configuration',
      JSON.stringify({
        Protocol: 'TCP',
        Interval: 10,
        Timeout: 5,
        HealthyThreshold: 1,
        UnhealthyThreshold: 5,
      }),
      '--network-configuration',
      JSON.stringify({
        EgressConfiguration: { EgressType: 'DEFAULT' },
        IngressConfiguration: { IsPubliclyAccessible: true },
      }),
    ]);
    ok('서비스 생성 요청');
  }

  let svc = null;
  let waited = 0;
  while (!svc || svc.Status === 'OPERATION_IN_PROGRESS') {
    await sleep(15_000);
    waited += 15;
    svc = findService();
    process.stdout.write(`\r    대기 ${waited}s · 상태 ${svc?.Status ?? '?'}    `);
    if (waited > 900) die('App Runner 배포가 15분 안에 끝나지 않았습니다');
  }
  process.stdout.write('\r');

  if (svc.Status !== 'RUNNING') {
    die(
      `서비스 상태 ${svc.Status} — 로그: aws apprunner list-operations --service-arn ${svc.ServiceArn}`,
    );
  }
  ok(`RUNNING · https://${svc.ServiceUrl}`);
  return `https://${svc.ServiceUrl}`;
}

function findService() {
  const list = aws(['apprunner', 'list-services'], { soft: true });
  return list?.ServiceSummaryList?.find((s) => s.ServiceName === NAMES.service) ?? null;
}

// ─── Status and teardown ────────────────────────────────────────────

function status() {
  step('현재 상태');
  const svc = findService();
  if (svc) {
    const d = aws(['apprunner', 'describe-service', '--service-arn', svc.ServiceArn]).Service;
    ok(`App Runner ${d.Status} · https://${d.ServiceUrl}`);
    info(`이미지 ${d.SourceConfiguration.ImageRepository.ImageIdentifier.split('/').pop()}`);
    info(
      `CORS_ORIGINS ${d.SourceConfiguration.ImageRepository.ImageConfiguration.RuntimeEnvironmentVariables?.CORS_ORIGINS ?? '(없음)'}`,
    );
  } else {
    info('App Runner 서비스 없음');
  }
  const db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], {
    soft: true,
  })?.DBInstances?.[0];
  if (db) ok(`RDS ${db.DBInstanceStatus} · ${db.Endpoint?.Address}:${db.Endpoint?.Port}`);
  else info('RDS 인스턴스 없음');
}

async function destroy() {
  if (!flag('confirm')) {
    die('--destroy는 --confirm과 함께 실행해야 합니다. RDS 데이터가 모두 사라집니다.');
  }
  step('철거');
  const svc = findService();
  if (svc) {
    aws(['apprunner', 'delete-service', '--service-arn', svc.ServiceArn]);
    ok('App Runner 삭제 요청');
  }
  const db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], {
    soft: true,
  });
  if (db) {
    aws([
      'rds',
      'delete-db-instance',
      '--db-instance-identifier',
      NAMES.dbInstance,
      '--skip-final-snapshot',
      '--delete-automated-backups',
    ]);
    ok('RDS 삭제 요청');
  }
  info('ECR 저장소·SSM 파라미터·IAM 역할은 남깁니다 (재배포 시 재사용).');
  info(`완전히 지우려면: aws ecr delete-repository --repository-name ${NAMES.ecr} --force`);
}

// ─── Run ────────────────────────────────────────────────────────────

const only = arg('only', '');
const wants = (name) => !only || only.split(',').includes(name);

/**
 * Points the account CLI (pnpm users) at RDS.
 *
 * The container URL names a CA path that exists only inside the image, and
 * downgrading to sslmode=require does not help: node-postgres treats require as an
 * alias for verify-full (pg-connection-string 2.14) and still fails verification.
 * So fetch the CA bundle locally and point at that copy.
 */
if (flag('print-db-url')) {
  const url = ssmGet(`${SSM_PREFIX}/DATABASE_URL`);
  if (!url) die('SSM에 DATABASE_URL이 없습니다 — 먼저 --only=db 로 RDS를 만드십시오');

  const ca = join(ROOT, '.rds-ca.pem');
  if (!existsSync(ca)) {
    const r = spawnSync('curl', [
      '-fsSL',
      '-o',
      ca,
      'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem',
    ]);
    if (r.status !== 0) die('RDS CA 번들을 받지 못했습니다 (네트워크 확인)');
  }
  console.log(`${url.replace(/\?.*$/, '')}?sslmode=verify-full&sslrootcert=${ca}`);
  process.exit(0);
}

const accountId = preflight();

if (flag('status')) {
  status();
  process.exit(0);
}
if (flag('destroy')) {
  await destroy();
  process.exit(0);
}

const env = parseEnvFile(join(ROOT, ENV_FILE));
ok(`설정 ${ENV_FILE} (${Object.keys(env).length}개 키)`);

const webOrigin = arg('web-origin', process.env.WEB_ORIGIN ?? '');
if (!webOrigin && wants('app')) {
  die(
    '--web-origin=https://<프로젝트>.vercel.app 이 필요합니다.\n' +
      '  프런트를 아직 배포하지 않았다면 --only=network,db,secrets,iam,image 로 먼저 인프라만 만드십시오.',
  );
}

const net = wants('db') ? network() : null;
const db = wants('db') ? await database(net) : null;
if (wants('secrets')) secrets(env);
const roles = wants('iam') || wants('app') ? iam(accountId) : null;

let imageUri = null;
if (wants('image')) {
  imageUri = image(accountId);
} else if (wants('app')) {
  // Runs that skip the build (--only=app) reuse whatever is deployed, falling back
  // to ECR's latest tag when no service exists yet.
  const svc = findService();
  if (svc) {
    imageUri = aws(['apprunner', 'describe-service', '--service-arn', svc.ServiceArn]).Service
      .SourceConfiguration.ImageRepository.ImageIdentifier;
  } else {
    const repo = `${accountId}.dkr.ecr.${REGION}.amazonaws.com/${NAMES.ecr}`;
    const found = aws(
      ['ecr', 'describe-images', '--repository-name', NAMES.ecr, '--image-ids', 'imageTag=latest'],
      { soft: true },
    );
    if (!found) die(`ECR에 이미지가 없습니다 — 먼저 --only=image 로 올리십시오`);
    imageUri = `${repo}:latest`;
    info(`ECR의 latest 이미지를 사용합니다`);
  }
}

let url = null;
if (wants('app')) url = await appRunner({ accountId, imageUri, roles, env, webOrigin });

log('\n\x1b[1m완료\x1b[0m');
if (db) {
  log(`  DB       ${db.endpoint}`);
  log(
    `           마스터 비밀번호: aws ssm get-parameter --name ${SSM_PREFIX}/DB_MASTER_PASSWORD --with-decryption --region ${REGION} --query Parameter.Value --output text`,
  );
}
if (url) {
  log(`  API      ${url}`);
  log(`  헬스     curl ${url}/health`);
  log(`\n  다음: Vercel 환경변수 VITE_API_URL=${url} 로 프런트를 배포하십시오.`);
}
