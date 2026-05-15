-- Migration 002: add gas fee column to xen_burns + ETH price table
-- Run in Supabase SQL Editor

ALTER TABLE xen_burns
  ADD COLUMN IF NOT EXISTS gas_fee_wei TEXT;

-- Daily ETH prices (same structure as xen_prices)
CREATE TABLE IF NOT EXISTS eth_prices (
  date        DATE    PRIMARY KEY,
  price_usd   NUMERIC NOT NULL,
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);
