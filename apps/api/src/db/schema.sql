-- Local currency voucher tokenization PoC — schema (spec §9)
--
-- There is no balance table. User LCT comes from the shielded balance (privacy) and
-- mKRW is read straight from the chain. A separate off-chain balance ledger would
-- recreate the reconciliation problem and contradict the PoC's premise of one ledger.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ─── Actors ─────────────────────────────────────────────────────────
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

-- ─── Demo access control ────────────────────────────────────────────
-- Puts an account in front of a demo that anyone with the URL could previously
-- enter. These accounts are a separate layer from on-chain actors — persona
-- selection and role switching stay as they are; this only decides who may open
-- the demo at all.
--
-- Passwords are stored only as scrypt hashes (lib/gate.ts). No plaintext, no
-- reversible encryption.
--
-- is_admin adds a second boundary inside the gate. Previously anyone past the gate
-- could POST /auth/login {personaId:"admin"} and receive an operator session, which
-- opened other people's shielded transactions, force recovery and minting. Persona
-- switching is unchanged, but the operator persona is granted only to accounts
-- carrying this flag.
CREATE TABLE IF NOT EXISTS app_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username      text NOT NULL,
  password_hash text NOT NULL,
  is_admin      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false;
-- Usernames differing only in case are the same account (Kim == kim)
CREATE UNIQUE INDEX IF NOT EXISTS app_users_username_lower
  ON app_users (lower(username));

-- ─── On-chain transactions ──────────────────────────────────────────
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

-- The signed raw transaction is stored before it is sent, so a server that dies
-- either side of broadcast can resubmit the identical raw transaction. Every hash
-- from a fee-bumped replacement is tracked too.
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

-- ─── Shielded ledger (Mock PrivacyPort) ─────────────────────────────
-- Switching to real PB replaces these two tables with the PB indexer.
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

-- ─── Asset flows ────────────────────────────────────────────────────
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
  -- Where the won land. 'settlement' keeps them at 가맹점 지갑, where a refund can
  -- still reach them (cancel.resolveBranch S3). 'payout' moves the sale inside the
  -- pool first and does the swap at 출금 지갑, so the won arrive already withdrawn.
  destination  text   NOT NULL DEFAULT 'settlement',
  -- The pool transfer 가맹점 지갑 → 출금 지갑 that opens a 'payout' redemption
  send_ref     text,
  unshield_ref text,
  unshield_amount bigint,
  chain_tx_id  uuid REFERENCES chain_txs(id),
  failure_code text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS unshield_amount bigint;

ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS send_ref text;
ALTER TABLE redemptions ADD COLUMN IF NOT EXISTS destination text NOT NULL DEFAULT 'settlement';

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

-- ─── Cancellation (spec §5) ─────────────────────────────────────────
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
-- For soft-hold calculation (spec §5.4, D6)
-- The partial index's status list must match OPEN_CANCEL_STATUSES in domain/cancel.ts.
-- Any omission leaves the condition outside the index predicate and silently falls
-- back to a sequential scan (awaiting_funds was missing).
--
-- CREATE ... IF NOT EXISTS cannot alter an existing index, so changing the predicate
-- means renaming it and dropping the old name. Both statements are no-ops from the
-- second boot onward.
DROP INDEX IF EXISTS cancel_pending_by_merchant;
CREATE INDEX IF NOT EXISTS cancel_open_by_merchant
  ON cancel_requests (merchant_id)
  WHERE status IN ('pending_approval','approved','awaiting_funds','executing','post_shield');

-- ─── Ancillary ──────────────────────────────────────────────────────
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
