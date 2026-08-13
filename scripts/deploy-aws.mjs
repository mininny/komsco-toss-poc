#!/usr/bin/env node
/**
 * Chak API → AWS 프로비저닝 (App Runner + RDS)
 *
 *   ECR ← 컨테이너 이미지
 *   RDS ← Postgres 16 (퍼블릭 + TLS 강제)
 *   SSM ← 개인키·비밀 (SecureString)
 *   App Runner ← 위 셋을 물고 HTTPS 주소를 내주는 서비스 (인스턴스 1대 고정)
 *
 * 모든 단계가 멱등이다. 중간에 실패하면 같은 명령을 다시 실행하면 된다 —
 * 이미 만들어진 것은 건너뛰고 없는 것만 만든다.
 *
 *   node scripts/deploy-aws.mjs                     # 전체 (기본 .env.devnet-pb)
 *   node scripts/deploy-aws.mjs --only=image,app    # 코드만 다시 배포
 *   node scripts/deploy-aws.mjs --web-origin=https://foo.vercel.app
 *   node scripts/deploy-aws.mjs --status
 *   node scripts/deploy-aws.mjs --destroy --confirm
 *
 * 인스턴스를 1대로 고정하는 이유: SSE 구독자 목록·실시간 로그 버퍼·로그인 시도
 * 제한이 프로세스 메모리에 있다. 2대가 되면 사용자가 접속한 인스턴스에 따라
 * 피드가 갈라진다. (릴레이어 논스는 Postgres advisory lock으로 직렬화되므로
 * 다중화 자체가 불가능하진 않지만, PoC에서 얻을 것이 없다.)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ─── 설정 ───────────────────────────────────────────────────────────

/** --name=value 와 --name value 를 모두 받는다 (aws CLI 습관대로 써도 통하도록) */
const arg = (name, fallback) => {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  const next = i === -1 ? null : process.argv[i + 1];
  return next && !next.startsWith('--') ? next : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

// --profile은 환경변수로 넘긴다 — aws CLI 호출마다 인자를 붙이는 것보다 새는 곳이 없다
// (docker login이 쓰는 `aws ecr get-login-password`까지 같은 자격증명을 탄다)
const PROFILE = arg('profile', process.env.AWS_PROFILE ?? '');
if (PROFILE) process.env.AWS_PROFILE = PROFILE;

const REGION = arg('region', process.env.AWS_REGION ?? 'ap-northeast-2');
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

// RDS 퍼블릭 접근 + TLS 강제. 인증서 검증까지 하려면 CA 번들이 필요한데,
// 이미지에 넣어 두었다(apps/api/Dockerfile). 그래서 verify-full을 쓴다.
const SSL_QUERY = 'sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem';

/** SSM SecureString으로 넘길 값. 나머지는 App Runner 평문 환경변수로 들어간다. */
const SECRET_KEYS = new Set([
  'DEPLOYER_PK', 'OPERATOR_PK', 'RELAYER_A_PK', 'RELAYER_B_PK', 'PB_RELAYER_PK',
  'AUDITOR_PK', 'WALLET_MNEMONIC', 'KEYSTORE_MASTER_KEY', 'JWT_SECRET',
  'QR_HMAC_SECRET', 'AUDIT_PASSWORD', 'PB_ADMIN_KEY', 'PB_CLIENT_SECRET',
  'DATABASE_URL',
]);

/** 컨테이너에 넘기지 않는 값 — 로컬 전용이거나 배포 환경에서 다시 계산한다 */
const SKIP_KEYS = new Set(['PORT', 'DATABASE_URL', 'CORS_ORIGINS', 'NODE_ENV']);

// ─── 유틸 ───────────────────────────────────────────────────────────

const log = (msg) => console.log(msg);
const step = (msg) => console.log(`\n\x1b[1m▸ ${msg}\x1b[0m`);
const ok = (msg) => console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
const info = (msg) => console.log(`    ${msg}`);
const die = (msg) => {
  console.error(`\n\x1b[31m✗ ${msg}\x1b[0m`);
  process.exit(1);
};

/** AWS CLI 호출. 실패해도 되는 조회는 { soft: true }로 부른다. */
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

/** .env 파싱 — dotenv와 같은 규칙(주석·따옴표·빈 줄) */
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

// ─── 단계 ───────────────────────────────────────────────────────────

function preflight() {
  step('사전 점검');
  const id = aws(['sts', 'get-caller-identity'], { soft: true });
  if (!id) {
    die('AWS 자격증명이 없습니다.\n  aws configure sso   또는   aws configure   로 로그인한 뒤 다시 실행하세요.');
  }
  ok(`AWS 계정 ${id.Account} · ${id.Arn.split('/').pop()} · ${REGION}`);

  // App Runner는 리전이 제한적이다 — 서울(ap-northeast-2)에는 없고 도쿄에는 있다.
  // RDS를 다 만든 다음에 알게 되면 늦으므로 여기서 먼저 확인한다.
  if (!aws(['apprunner', 'list-services'], { soft: true })) {
    die(`App Runner를 ${REGION}에서 쓸 수 없습니다.\n` +
        '  DB와 API는 같은 리전에 두어야 합니다(쿼리마다 리전 간 왕복이 붙습니다).\n' +
        '  한국에서 가장 가까운 지원 리전은 도쿄입니다: --region ap-northeast-1');
  }
  ok('App Runner 사용 가능');

  if (!flag('status') && !flag('destroy')) {
    const docker = spawnSync('docker', ['info'], { encoding: 'utf8' });
    if (docker.status !== 0) die('Docker가 실행 중이 아닙니다 (Docker Desktop을 켜 주세요)');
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

  // DB 보안 그룹 — 퍼블릭 5432. App Runner는 고정 송신 IP가 없어 IP 제한이 불가능하다.
  // 대신 TLS 강제 + 32바이트 난수 비밀번호로 막는다 (README '배포' 참고).
  let sgId = aws(['ec2', 'describe-security-groups', '--filters',
    `Name=group-name,Values=${NAMES.dbSecurityGroup}`, `Name=vpc-id,Values=${vpc.VpcId}`,
  ], { soft: true })?.SecurityGroups?.[0]?.GroupId;

  if (!sgId) {
    sgId = aws(['ec2', 'create-security-group', '--group-name', NAMES.dbSecurityGroup,
      '--description', 'Chak PoC Postgres (public, TLS enforced)', '--vpc-id', vpc.VpcId,
    ]).GroupId;
    aws(['ec2', 'authorize-security-group-ingress', '--group-id', sgId,
      '--protocol', 'tcp', '--port', '5432', '--cidr', '0.0.0.0/0',
    ]);
    ok(`보안 그룹 생성 ${sgId} (5432 공개)`);
  } else {
    ok(`보안 그룹 ${sgId}`);
  }

  return { vpcId: vpc.VpcId, subnetIds, sgId };
}

async function database({ subnetIds, sgId }) {
  step('RDS Postgres 16');

  // TLS를 쓰지 않는 접속을 서버가 거부하도록 (rds.force_ssl=1)
  if (!aws(['rds', 'describe-db-parameter-groups', '--db-parameter-group-name', NAMES.dbParamGroup], { soft: true })) {
    aws(['rds', 'create-db-parameter-group', '--db-parameter-group-name', NAMES.dbParamGroup,
      '--db-parameter-group-family', 'postgres16', '--description', 'Chak PoC: force TLS',
    ]);
    aws(['rds', 'modify-db-parameter-group', '--db-parameter-group-name', NAMES.dbParamGroup,
      '--parameters', 'ParameterName=rds.force_ssl,ParameterValue=1,ApplyMethod=pending-reboot',
    ]);
    ok('파라미터 그룹 생성 (rds.force_ssl=1)');
  } else {
    ok('파라미터 그룹 확인');
  }

  if (!aws(['rds', 'describe-db-subnet-groups', '--db-subnet-group-name', NAMES.dbSubnetGroup], { soft: true })) {
    aws(['rds', 'create-db-subnet-group', '--db-subnet-group-name', NAMES.dbSubnetGroup,
      '--db-subnet-group-description', 'Chak PoC', '--subnet-ids', ...subnetIds,
    ]);
    ok('서브넷 그룹 생성');
  } else {
    ok('서브넷 그룹 확인');
  }

  // 마스터 비밀번호는 한 번만 만들고 SSM에 남긴다 — 재실행해도 바뀌지 않는다
  let password = ssmGet(`${SSM_PREFIX}/DB_MASTER_PASSWORD`);
  const fresh = !password;
  if (!password) {
    password = randomBytes(24).toString('base64url');
    ssmPut(`${SSM_PREFIX}/DB_MASTER_PASSWORD`, password, true);
    ok('마스터 비밀번호 생성 → SSM');
  }

  let db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], { soft: true })
    ?.DBInstances?.[0];

  if (!db) {
    if (!fresh) info('기존 비밀번호를 재사용해 인스턴스를 다시 만듭니다');

    // 파라미터 그룹이 postgres16 계열이므로 엔진도 16.x여야 한다. 리전마다
    // 제공 버전이 다르므로 박아 두지 않고 그때그때 최신 16.x를 고른다.
    const versions = aws(['rds', 'describe-db-engine-versions',
      '--engine', 'postgres', '--engine-version', '16', '--query',
      'DBEngineVersions[].EngineVersion',
    ]);
    const engineVersion = Array.isArray(versions) && versions.length
      ? versions[versions.length - 1]
      : die('이 리전에서 PostgreSQL 16을 찾지 못했습니다');
    info(`엔진 postgres ${engineVersion}`);

    aws(['rds', 'create-db-instance',
      '--db-instance-identifier', NAMES.dbInstance,
      '--db-instance-class', 'db.t4g.micro',
      '--engine', 'postgres', '--engine-version', engineVersion,
      '--allocated-storage', '20', '--storage-type', 'gp3',
      '--master-username', DB_USER, '--master-user-password', password,
      '--db-name', DB_NAME,
      '--db-subnet-group-name', NAMES.dbSubnetGroup,
      '--vpc-security-group-ids', sgId,
      '--db-parameter-group-name', NAMES.dbParamGroup,
      '--publicly-accessible',
      '--backup-retention-period', '7',
      '--no-multi-az', '--no-deletion-protection',
      '--no-enable-performance-insights',
    ]);
    ok('인스턴스 생성 요청 (5~10분 소요)');
  } else {
    ok(`인스턴스 ${db.DBInstanceStatus}`);
  }

  // available이 될 때까지 기다린다
  let waited = 0;
  while (!db || db.DBInstanceStatus !== 'available') {
    await sleep(15_000);
    waited += 15;
    db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], { soft: true })
      ?.DBInstances?.[0];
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
  aws(['ssm', 'get-parameter', '--name', name, '--with-decryption'], { soft: true })?.Parameter?.Value ?? null;

function ssmPut(name, value, secure) {
  aws(['ssm', 'put-parameter', '--name', name, '--value', value, '--overwrite',
    '--type', secure ? 'SecureString' : 'String',
  ]);
}

function secrets(env) {
  step('비밀 → SSM Parameter Store');
  let n = 0;
  for (const key of SECRET_KEYS) {
    if (key === 'DATABASE_URL') continue; // RDS 단계에서 이미 넣었다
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
    const r = aws(['iam', 'create-role', '--role-name', name,
      '--assume-role-policy-document', trust, '--description', describe,
    ]);
    ok(`${name} 생성`);
    return r.Role.Arn;
  };

  // App Runner가 ECR에서 이미지를 당겨올 때 쓰는 역할.
  // IAM description은 ASCII/Latin-1만 받는다 — 화살표·한글을 넣으면 ValidationError가 난다.
  const ecrRole = ensureRole(NAMES.ecrAccessRole, 'build.apprunner.amazonaws.com',
    'Chak PoC: App Runner pulls container images from ECR');
  aws(['iam', 'attach-role-policy', '--role-name', NAMES.ecrAccessRole,
    '--policy-arn', 'arn:aws:iam::aws:policy/service-role/AWSAppRunnerServicePolicyForECRAccess',
  ]);

  // 컨테이너가 SSM에서 비밀을 읽을 때 쓰는 역할
  const instanceRole = ensureRole(NAMES.instanceRole, 'tasks.apprunner.amazonaws.com', 'Chak PoC: App Runner instance');
  aws(['iam', 'put-role-policy', '--role-name', NAMES.instanceRole,
    '--policy-name', 'read-chak-parameters',
    '--policy-document', JSON.stringify({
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
    aws(['ecr', 'create-repository', '--repository-name', NAMES.ecr,
      '--image-scanning-configuration', 'scanOnPush=true',
    ]);
    ok('ECR 저장소 생성');
  } else {
    ok('ECR 저장소 확인');
  }

  const pw = execFileSync('aws', ['ecr', 'get-login-password', '--region', REGION], { encoding: 'utf8' }).trim();
  const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry], {
    input: pw, encoding: 'utf8',
  });
  if (login.status !== 0) die(`docker login 실패\n${login.stderr}`);
  ok('ECR 로그인');

  let sha = 'nogit';
  try {
    sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch { /* git 저장소가 아니어도 배포는 된다 */ }
  const tag = `${sha}-${Date.now().toString(36)}`;

  // App Runner는 x86_64 이미지를 받는다. Apple Silicon에서는 교차 빌드가 되므로
  // 첫 빌드는 몇 분 걸린다(QEMU). 이후에는 레이어 캐시가 대부분을 덮는다.
  info('docker buildx --platform linux/amd64 (첫 빌드는 3~6분)');
  sh('docker', ['buildx', 'build', '--platform', 'linux/amd64',
    '-f', 'apps/api/Dockerfile',
    '-t', `${repo}:${tag}`, '-t', `${repo}:latest`,
    '--push', '.',
  ]);
  ok(`푸시 완료 ${NAMES.ecr}:${tag}`);
  return `${repo}:${tag}`;
}

function autoScalingArn() {
  const list = aws(['apprunner', 'list-auto-scaling-configurations',
    '--auto-scaling-configuration-name', NAMES.autoscaling,
  ], { soft: true });
  const hit = list?.AutoScalingConfigurationSummaryList?.find((c) => c.Status !== 'inactive');
  if (hit) return hit.AutoScalingConfigurationArn;

  const r = aws(['apprunner', 'create-auto-scaling-configuration',
    '--auto-scaling-configuration-name', NAMES.autoscaling,
    '--max-concurrency', '100', '--min-size', '1', '--max-size', '1',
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
    aws(['apprunner', 'update-service', '--service-arn', existing.ServiceArn,
      '--source-configuration', JSON.stringify(sourceConfiguration),
      '--instance-configuration', JSON.stringify({
        Cpu: '1024', Memory: '2048', InstanceRoleArn: roles.instanceRole,
      }),
    ]);
    ok('기존 서비스 업데이트');
  } else {
    aws(['apprunner', 'create-service',
      '--service-name', NAMES.service,
      '--source-configuration', JSON.stringify(sourceConfiguration),
      '--instance-configuration', JSON.stringify({
        Cpu: '1024', Memory: '2048', InstanceRoleArn: roles.instanceRole,
      }),
      '--auto-scaling-configuration-arn', autoScalingArn(),
      // 헬스체크를 HTTP /health로 두면 RPC·DB가 잠깐 흔들릴 때 컨테이너가 재시작된다.
      // 포트가 살아 있는지만 본다 — 애플리케이션 상태는 /health로 사람이 확인한다.
      '--health-check-configuration', JSON.stringify({
        Protocol: 'TCP', Interval: 10, Timeout: 5, HealthyThreshold: 1, UnhealthyThreshold: 5,
      }),
      '--network-configuration', JSON.stringify({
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
    die(`서비스 상태 ${svc.Status} — 로그: aws apprunner list-operations --service-arn ${svc.ServiceArn}`);
  }
  ok(`RUNNING · https://${svc.ServiceUrl}`);
  return `https://${svc.ServiceUrl}`;
}

function findService() {
  const list = aws(['apprunner', 'list-services'], { soft: true });
  return list?.ServiceSummaryList?.find((s) => s.ServiceName === NAMES.service) ?? null;
}

// ─── 상태 · 철거 ────────────────────────────────────────────────────

function status() {
  step('현재 상태');
  const svc = findService();
  if (svc) {
    const d = aws(['apprunner', 'describe-service', '--service-arn', svc.ServiceArn]).Service;
    ok(`App Runner ${d.Status} · https://${d.ServiceUrl}`);
    info(`이미지 ${d.SourceConfiguration.ImageRepository.ImageIdentifier.split('/').pop()}`);
    info(`CORS_ORIGINS ${d.SourceConfiguration.ImageRepository.ImageConfiguration.RuntimeEnvironmentVariables?.CORS_ORIGINS ?? '(없음)'}`);
  } else {
    info('App Runner 서비스 없음');
  }
  const db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], { soft: true })
    ?.DBInstances?.[0];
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
  const db = aws(['rds', 'describe-db-instances', '--db-instance-identifier', NAMES.dbInstance], { soft: true });
  if (db) {
    aws(['rds', 'delete-db-instance', '--db-instance-identifier', NAMES.dbInstance,
      '--skip-final-snapshot', '--delete-automated-backups',
    ]);
    ok('RDS 삭제 요청');
  }
  info('ECR 저장소·SSM 파라미터·IAM 역할은 남깁니다 (재배포 시 재사용).');
  info(`완전히 지우려면: aws ecr delete-repository --repository-name ${NAMES.ecr} --force`);
}

// ─── 실행 ───────────────────────────────────────────────────────────

const only = arg('only', '');
const wants = (name) => !only || only.split(',').includes(name);

/**
 * 계정 관리 CLI(pnpm users)가 RDS를 가리킬 때 쓴다.
 *
 * 컨테이너용 URL은 이미지 안의 CA 경로를 가리키므로 로컬에서는 쓸 수 없다.
 * 그렇다고 sslmode=require로 낮출 수도 없다 — node-postgres는 require를
 * verify-full의 별칭으로 취급해서(pg-connection-string 2.14) 검증에 실패한다.
 * 그래서 CA 번들을 로컬에 받아 두고 그 경로를 넣어 준다.
 */
if (flag('print-db-url')) {
  const url = ssmGet(`${SSM_PREFIX}/DATABASE_URL`);
  if (!url) die('SSM에 DATABASE_URL이 없습니다 — 먼저 --only=db 로 RDS를 만드세요');

  const ca = join(ROOT, '.rds-ca.pem');
  if (!existsSync(ca)) {
    const r = spawnSync('curl', [
      '-fsSL', '-o', ca, 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem',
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
  die('--web-origin=https://<프로젝트>.vercel.app 이 필요합니다.\n' +
      '  프런트를 아직 배포하지 않았다면 --only=network,db,secrets,iam,image 로 먼저 인프라만 만드세요.');
}

const net = wants('db') ? network() : null;
const db = wants('db') ? await database(net) : null;
if (wants('secrets')) secrets(env);
const roles = wants('iam') || wants('app') ? iam(accountId) : null;

let imageUri = null;
if (wants('image')) {
  imageUri = image(accountId);
} else if (wants('app')) {
  // 이미지를 다시 만들지 않는 실행(--only=app)에서는 지금 배포된 것을 그대로 쓰고,
  // 서비스가 아직 없으면 ECR에 올라와 있는 최신 이미지를 집는다.
  const svc = findService();
  if (svc) {
    imageUri = aws(['apprunner', 'describe-service', '--service-arn', svc.ServiceArn])
      .Service.SourceConfiguration.ImageRepository.ImageIdentifier;
  } else {
    const repo = `${accountId}.dkr.ecr.${REGION}.amazonaws.com/${NAMES.ecr}`;
    const found = aws(['ecr', 'describe-images', '--repository-name', NAMES.ecr,
      '--image-ids', 'imageTag=latest',
    ], { soft: true });
    if (!found) die(`ECR에 이미지가 없습니다 — 먼저 --only=image 로 올리세요`);
    imageUri = `${repo}:latest`;
    info(`ECR의 latest 이미지를 사용합니다`);
  }
}

let url = null;
if (wants('app')) url = await appRunner({ accountId, imageUri, roles, env, webOrigin });

log('\n\x1b[1m완료\x1b[0m');
if (db) {
  log(`  DB       ${db.endpoint}`);
  log(`           마스터 비밀번호: aws ssm get-parameter --name ${SSM_PREFIX}/DB_MASTER_PASSWORD --with-decryption --region ${REGION} --query Parameter.Value --output text`);
}
if (url) {
  log(`  API      ${url}`);
  log(`  헬스     curl ${url}/health`);
  log(`\n  다음: Vercel 환경변수 VITE_API_URL=${url} 로 프런트를 배포하세요.`);
}
