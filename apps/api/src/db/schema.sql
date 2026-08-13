-- 지역사랑상품권 토큰화 PoC — 스키마 (spec §9)
--
-- 잔액 테이블을 두지 않는다. 사용자 LCT는 은닉 잔액(privacy), mKRW는 체인에서
-- 직접 읽는다. 오프체인 잔액 원장을 별도로 유지하면 대사 문제를 다시 만들어내는
-- 것이고, 이는 PoC 가설(원장 단일화)과 정면 배치된다.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ─── 주체 ───────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE actor_role AS ENUM ('user','merchant','admin');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE wallet_kind AS ENUM ('personal','gov');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS actors (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          actor_role NOT NULL,
  display_name  text NOT NULL,
  slug          text NOT NULL UNIQUE,
  region_code   int,
  business_code int,
  status        text NOT NULL DEFAULT 'active',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id   uuid NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  kind       wallet_kind NOT NULL,
  address    text NOT NULL UNIQUE,
  hd_path    text NOT NULL,
  enc_key    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_id, kind)
);

CREATE TABLE IF NOT EXISTS provisioning_jobs (
  actor_id   uuid PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  status     text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ─── 데모 접근 통제 ─────────────────────────────────────────────────
-- 시연 URL을 아는 사람이면 누구나 들어오던 것을 계정 뒤로 옮긴다. 여기의 계정은
-- 체인 위의 주체(actors)와는 다른 층이다 — 페르소나 선택·역할 전환은 그대로
-- 두고, 그 앞에 "이 데모를 열 수 있는 사람인가"만 판정한다.
--
-- 비밀번호는 scrypt 해시로만 저장한다 (lib/gate.ts). 평문·가역 암호화는 두지 않는다.
CREATE TABLE IF NOT EXISTS app_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username      text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
-- 대소문자만 다른 아이디는 같은 계정으로 본다 (Kim == kim)
CREATE UNIQUE INDEX IF NOT EXISTS app_users_username_lower
  ON app_users (lower(username));

-- ─── 온체인 트랜잭션 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chain_txs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_key text,
  relayer       text NOT NULL,
  nonce         bigint,
  to_addr       text NOT NULL,
  data          text NOT NULL,
  value         numeric(78,0) NOT NULL DEFAULT 0,
  hash          text,
  raw_tx        text,
  status        text NOT NULL,
  attempts      int  NOT NULL DEFAULT 0,
  gas_used      bigint,
  eff_gas_price numeric(78,0),
  block_number  bigint,
  revert_reason text,
  label         text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE chain_txs ADD COLUMN IF NOT EXISTS operation_key text;
ALTER TABLE chain_txs ADD COLUMN IF NOT EXISTS raw_tx text;
ALTER TABLE chain_txs ADD COLUMN IF NOT EXISTS block_number bigint;
ALTER TABLE chain_txs ADD COLUMN IF NOT EXISTS value numeric(78,0) NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS chain_txs_operation_key
  ON chain_txs (operation_key) WHERE operation_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS chain_txs_relayer_nonce
  ON chain_txs (relayer, nonce) WHERE nonce IS NOT NULL;

-- 서명된 원문을 전송 전에 저장한다. 서버가 broadcast 전/후 어느 지점에서 죽어도
-- 같은 raw transaction을 다시 제출할 수 있고, 가스 교체본의 모든 hash도 추적한다.
CREATE TABLE IF NOT EXISTS chain_tx_attempts (
  id          bigserial PRIMARY KEY,
  chain_tx_id uuid NOT NULL REFERENCES chain_txs(id) ON DELETE CASCADE,
  attempt     int NOT NULL,
  hash        text NOT NULL UNIQUE,
  raw_tx      text NOT NULL,
  sent_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_tx_id, attempt)
);

CREATE TABLE IF NOT EXISTS relayer_nonces (
  relayer    text PRIMARY KEY,
  next_nonce bigint NOT NULL
);

-- ─── 은닉 기장 (Mock PrivacyPort) ───────────────────────────────────
-- 실제 PB 전환 시 이 두 테이블은 PB 인덱서로 대체된다.
CREATE TABLE IF NOT EXISTS shielded_balances (
  owner   text PRIMARY KEY,
  balance numeric(78,0) NOT NULL DEFAULT 0 CHECK (balance >= 0)
);

CREATE TABLE IF NOT EXISTS shielded_entries (
  id        bigserial PRIMARY KEY,
  ref       text NOT NULL UNIQUE,
  kind      text NOT NULL,
  from_addr text,
  to_addr   text,
  amount    numeric(78,0) NOT NULL,
  memo      jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shielded_entries_from ON shielded_entries (from_addr);
CREATE INDEX IF NOT EXISTS shielded_entries_to   ON shielded_entries (to_addr);

-- ─── Privacy Boost production adapter ─────────────────────────────
-- Recovery material is AES-GCM encrypted by the application keystore. The
-- operation journal is deliberately separate from domain state so ambiguous
-- PB submissions can be recovered without blindly submitting a second spend.
CREATE TABLE IF NOT EXISTS pb_accounts (
  owner             text PRIMARY KEY,
  recovery_secret   jsonb NOT NULL,
  privacy_address   text UNIQUE,
  mpk               text,
  account_id        text UNIQUE,
  status            text NOT NULL DEFAULT 'active',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pb_operations (
  operation_key text PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('shield','send','unshield')),
  from_addr     text,
  to_addr       text,
  amount        numeric(78,0) NOT NULL CHECK (amount > 0),
  memo          jsonb,
  status        text NOT NULL,
  request_id    text,
  tx_hash       text,
  prepared      jsonb,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pb_operations_request
  ON pb_operations (kind, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pb_operations_owner
  ON pb_operations (from_addr, to_addr, created_at DESC);

-- ─── 자산 흐름 ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS charges (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id       uuid NOT NULL REFERENCES actors(id),
  gross_amount   bigint NOT NULL CHECK (gross_amount > 0),
  payer_amount   bigint NOT NULL,
  subsidy_amount bigint NOT NULL,
  status         text   NOT NULL,
  onchain_ref    text   NOT NULL UNIQUE,
  chain_tx_id    uuid REFERENCES chain_txs(id),
  shield_ref     text,
  failure_code   text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (payer_amount + subsidy_amount = gross_amount)
);

CREATE TABLE IF NOT EXISTS qr_codes (
  nonce       text PRIMARY KEY,
  merchant_id uuid NOT NULL REFERENCES actors(id),
  amount      bigint,
  expires_at  timestamptz,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES actors(id),
  merchant_id      uuid NOT NULL REFERENCES actors(id),
  amount           bigint NOT NULL CHECK (amount > 0),
  cancelled_amount bigint NOT NULL DEFAULT 0,
  status           text   NOT NULL,
  qr_nonce         text   UNIQUE REFERENCES qr_codes(nonce),
  pb_ref           text,
  preconfirmed_at  timestamptz,
  completed_at     timestamptz,
  failure_code     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (cancelled_amount <= amount)
);
CREATE INDEX IF NOT EXISTS payments_user ON payments (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_merchant ON payments (merchant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS redemptions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id  uuid NOT NULL REFERENCES actors(id),
  amount       bigint NOT NULL CHECK (amount > 0),
  status       text   NOT NULL,
  onchain_ref  text   NOT NULL UNIQUE,
  unshield_ref text,
  unshield_amount bigint,
  chain_tx_id  uuid REFERENCES chain_txs(id),
  failure_code text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS unshield_amount bigint;

CREATE TABLE IF NOT EXISTS withdrawals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES actors(id),
  amount      bigint NOT NULL CHECK (amount > 0),
  status      text   NOT NULL,
  chain_tx_id uuid REFERENCES chain_txs(id),
  failure_code text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ─── 취소 (spec §5) ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cancel_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id   uuid NOT NULL REFERENCES payments(id),
  user_id      uuid NOT NULL REFERENCES actors(id),
  merchant_id  uuid NOT NULL REFERENCES actors(id),
  amount       bigint NOT NULL CHECK (amount > 0),
  status       text   NOT NULL,
  branch       text,
  reason       text,
  onchain_ref  text NOT NULL UNIQUE,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  approved_at  timestamptz,
  decided_by   uuid REFERENCES actors(id),
  pb_ref       text,
  chain_tx_id  uuid REFERENCES chain_txs(id),
  retry_count  int NOT NULL DEFAULT 0,
  failure_code text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- 소프트 홀드 계산용 (spec §5.4, D6)
CREATE INDEX IF NOT EXISTS cancel_pending_by_merchant
  ON cancel_requests (merchant_id)
  WHERE status IN ('pending_approval','approved','executing','post_shield');

-- ─── 부가 ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS idempotency_keys (
  caller_id     text NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  status        text NOT NULL,
  response_json jsonb,
  lease_token   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (caller_id, key)
);
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS lease_token text;

CREATE TABLE IF NOT EXISTS state_events (
  id          bigserial PRIMARY KEY,
  entity_type text NOT NULL,
  entity_id   uuid NOT NULL,
  from_status text,
  to_status   text NOT NULL,
  actor_id    uuid,
  meta        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS state_events_entity ON state_events (entity_type, entity_id);

CREATE TABLE IF NOT EXISTS outbox (
  id           bigserial PRIMARY KEY,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE TABLE IF NOT EXISTS audit_reads (
  id         bigserial PRIMARY KEY,
  auditor    text NOT NULL,
  target     text,
  range_from timestamptz,
  range_to   timestamptz,
  onchain_tx text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS recovery_jobs (
  operation_key   text PRIMARY KEY,
  from_addr       text NOT NULL,
  to_addr         text NOT NULL,
  amount          bigint NOT NULL CHECK (amount > 0),
  reason          text NOT NULL,
  unshield_amount bigint NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'created',
  chain_tx_id     uuid REFERENCES chain_txs(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS latency_samples (
  id         bigserial PRIMARY KEY,
  kind       text NOT NULL,
  ms         int  NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS latency_kind ON latency_samples (kind);
