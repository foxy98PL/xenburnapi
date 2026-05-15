-- ============================================================
-- XEN Burn Tracker – Supabase schema
-- Run this in Supabase SQL editor (Dashboard → SQL Editor)
-- ============================================================

-- 1. Daily XEN token prices (UTC date, 1 row per day)
CREATE TABLE IF NOT EXISTS xen_prices (
  date        DATE    PRIMARY KEY,
  price_usd   NUMERIC NOT NULL,
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Verified burn transactions
--    tokens_burned is stored as the raw wei-integer string to avoid JS float precision loss
CREATE TABLE IF NOT EXISTS xen_burns (
  id              BIGSERIAL   PRIMARY KEY,
  tx_hash         TEXT        NOT NULL,
  from_address    TEXT        NOT NULL,
  block_number    BIGINT      NOT NULL,
  block_timestamp TIMESTAMPTZ,
  tokens_burned   TEXT        NOT NULL,  -- raw amount as decimal string (18 decimals)
  log_index       INTEGER,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (tx_hash, from_address)
);

CREATE INDEX IF NOT EXISTS idx_xen_burns_from_address    ON xen_burns (from_address);
CREATE INDEX IF NOT EXISTS idx_xen_burns_block_timestamp ON xen_burns (block_timestamp);
CREATE INDEX IF NOT EXISTS idx_xen_burns_block_number    ON xen_burns (block_number);

-- 3. Per-address sync state (for incremental updates and status tracking)
CREATE TABLE IF NOT EXISTS xen_sync_state (
  address             TEXT  PRIMARY KEY,
  last_synced_block   BIGINT        DEFAULT 0,
  last_synced_at      TIMESTAMPTZ,
  is_syncing          BOOLEAN       DEFAULT FALSE,
  created_at          TIMESTAMPTZ   DEFAULT NOW()
);
