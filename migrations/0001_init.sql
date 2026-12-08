-- rgbpp-gateway schema (docs/fable-design.md §10).
--
-- Two hard rules shape this schema:
--   * no network call holds a database lock;
--   * bytes are committed here before they are broadcast.
-- Every persistent key carries `network` so one database can never mix networks.

CREATE TABLE apps (
  id               text PRIMARY KEY,
  name             text NOT NULL,
  api_key_sha256   bytea NOT NULL UNIQUE,
  -- Fee sponsorship policy (§7.5). policy_version bumps on every change.
  policy_version   integer NOT NULL DEFAULT 1,
  sponsor_enabled  boolean NOT NULL DEFAULT true,
  max_fee_per_tx   numeric(39,0) NOT NULL DEFAULT 100000000,
  daily_tx_limit   integer NOT NULL DEFAULT 10000,
  min_required_confirmations integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rgbpp_txs (
  id                     text PRIMARY KEY,               -- ULID
  app_id                 text NOT NULL REFERENCES apps(id),
  network                text NOT NULL,
  kind                   text NOT NULL,
  state                  text NOT NULL,
  version                integer NOT NULL DEFAULT 1,     -- CAS
  resume_state           text,
  sender_btc_address     text NOT NULL,
  commitment             bytea NOT NULL,
  deployment_id          text NOT NULL,
  ckb_virtual_tx         jsonb NOT NULL,                 -- not regenerable
  psbt_unsigned          bytea NOT NULL,
  -- Exact template of the BTC tx this record expects (§5.7).
  btc_template           jsonb NOT NULL,
  build_summary          jsonb NOT NULL,
  btc_txid               text,                            -- mutable (§6.3)
  btc_raw_tx             bytea,                           -- signed, for rebroadcast
  btc_observation        jsonb,
  required_confirmations integer NOT NULL,
  btc_success_confirmations integer NOT NULL,
  ckb_success_confirmations integer NOT NULL,
  sponsor_fee_cap        numeric(39,0) NOT NULL,
  capacity_delta         numeric(39,0) NOT NULL DEFAULT 0,
  btc_max_fee            bigint NOT NULL,
  parent_tx_ids          text[] NOT NULL DEFAULT '{}',
  ckb_tx_hash            text,                            -- latest attempt; fixed once committed
  ckb_observation        jsonb,
  indexer_observation    jsonb,
  settlement             jsonb,
  waiting_for            jsonb,
  action_required        jsonb,
  error                  jsonb,
  expires_at             timestamptz NOT NULL,
  watch_until            timestamptz,
  watch_btc_height       integer,
  next_check_at          timestamptz NOT NULL DEFAULT now(),
  lease_until            timestamptz,
  check_failures         integer NOT NULL DEFAULT 0,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- A commitment names one CKB transition. Rebuilding the same intent after a cancel
-- or expiry yields the same commitment, so uniqueness holds among live records only;
-- an abandoned record stops watching once a live one owns its commitment.
CREATE UNIQUE INDEX rgbpp_txs_commitment_live ON rgbpp_txs (network, commitment)
  WHERE state NOT IN ('cancelled', 'expired', 'conflicted', 'failed');
CREATE INDEX rgbpp_txs_commitment ON rgbpp_txs (network, commitment);

CREATE INDEX rgbpp_txs_due ON rgbpp_txs (next_check_at) WHERE state NOT IN ('failed');
CREATE INDEX rgbpp_txs_app_created ON rgbpp_txs (app_id, created_at DESC, id DESC);
CREATE INDEX rgbpp_txs_sender ON rgbpp_txs (network, sender_btc_address, created_at DESC);
CREATE INDEX rgbpp_txs_btc_txid ON rgbpp_txs (network, btc_txid);

CREATE TABLE idempotency_keys (
  app_id          text NOT NULL,
  route           text NOT NULL,
  key             text NOT NULL,
  request_sha256  bytea NOT NULL,
  tx_id           text NOT NULL REFERENCES rgbpp_txs(id),
  status_code     integer NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, route, key)
);

-- One row per RGB++ input of the virtual tx.
CREATE TABLE rgbpp_tx_inputs (
  tx_id          text NOT NULL REFERENCES rgbpp_txs(id),
  idx            integer NOT NULL,
  ckb_out_point  text NOT NULL,                  -- 0x<hash>:<index>
  btc_outpoint   text NOT NULL,                  -- txid:vout
  type_hash      text,
  amount         numeric(39,0),
  capacity       numeric(39,0) NOT NULL,
  carried        boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tx_id, idx)
);

-- CKB output index -> BTC vout, many-to-one allowed. Also the local overlay source (§5.3).
CREATE TABLE rgbpp_tx_outputs (
  tx_id          text NOT NULL REFERENCES rgbpp_txs(id),
  idx            integer NOT NULL,
  btc_vout       integer,
  btc_address    text,
  lock_kind      text NOT NULL,
  type_hash      text,
  type_script    jsonb,
  amount         numeric(39,0),
  capacity       numeric(39,0) NOT NULL,
  data           text NOT NULL,
  carried        boolean NOT NULL DEFAULT false,
  change         boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tx_id, idx)
);
CREATE INDEX rgbpp_tx_outputs_addr ON rgbpp_tx_outputs (btc_address);

-- All reservations, all roles (§5.9). `active` lives here, not on the parent row.
-- Exclusive within one app; across apps the chain decides (§5.9).
CREATE TABLE reservations (
  network     text NOT NULL,
  chain       text NOT NULL CHECK (chain IN ('btc', 'ckb')),
  outpoint    text NOT NULL,
  role        text NOT NULL CHECK (role IN ('seal', 'fee_utxo', 'rgbpp_cell', 'paymaster_cell')),
  app_id      text NOT NULL,
  tx_id       text NOT NULL REFERENCES rgbpp_txs(id),
  active      boolean NOT NULL DEFAULT true,
  expires_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz
);
CREATE UNIQUE INDEX reservations_active ON reservations (app_id, network, chain, outpoint) WHERE active;
CREATE INDEX reservations_tx ON reservations (tx_id);
CREATE INDEX reservations_outpoint ON reservations (network, chain, outpoint) WHERE active;

-- Every finalisation attempt, never overwritten (§6.4).
CREATE TABLE ckb_attempts (
  tx_id                 text NOT NULL REFERENCES rgbpp_txs(id),
  seq                   integer NOT NULL,
  ckb_tx_hash           text NOT NULL,
  raw_tx                jsonb NOT NULL,          -- signed, complete; written before sending
  btc_txid              text NOT NULL,
  spv_client_out_point  text NOT NULL,
  paymaster_cells       text[] NOT NULL,
  fee                   numeric(39,0) NOT NULL,
  fee_rate              numeric(39,0) NOT NULL,
  status                text NOT NULL,           -- created | sent | send_unknown | pending | committed | rejected | dead
  reject_reason         text,
  sent_at               timestamptz,
  observed_at           timestamptz,
  block_number          bigint,
  block_hash            text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tx_id, seq),
  UNIQUE (ckb_tx_hash)
);

CREATE TABLE paymaster_cells (
  network          text NOT NULL,
  out_point        text NOT NULL,
  capacity         numeric(39,0) NOT NULL,
  state            text NOT NULL CHECK (state IN ('free', 'leased', 'pending', 'spent', 'quarantined')),
  leased_by        text,                       -- rgbpp_txs.id
  leased_attempt   integer,
  lease_expires_at timestamptz,
  origin_tx        text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network, out_point)
);
CREATE INDEX paymaster_cells_free ON paymaster_cells (network, state);

CREATE TABLE paymaster_ledger (
  app_id          text NOT NULL,
  tx_id           text PRIMARY KEY REFERENCES rgbpp_txs(id),
  policy_version  integer NOT NULL,
  period          date NOT NULL,
  fee_cap         numeric(39,0) NOT NULL,
  reserved        boolean NOT NULL DEFAULT true,   -- still holds budget
  settled_fee     numeric(39,0),
  capacity_delta  numeric(39,0) NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  settled_at      timestamptz
);
CREATE INDEX paymaster_ledger_period ON paymaster_ledger (app_id, period);

-- Append-only state log; the source for events, webhooks and SSE.
CREATE TABLE tx_events (
  tx_id       text NOT NULL REFERENCES rgbpp_txs(id),
  seq         integer NOT NULL,
  from_state  text,
  to_state    text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tx_id, seq)
);

-- Funding-tx facts are immutable once confirmed and safe to cache long-term (§5.6 check 4).
CREATE TABLE btc_funding_cache (
  network     text NOT NULL,
  txid        text NOT NULL,
  commitment  text,             -- null: no RGB++ commitment
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network, txid)
);
