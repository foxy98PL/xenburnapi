/**
 * priceService.js
 *
 * Fetches and stores historical daily XEN token prices via Alchemy Prices API.
 *
 * Strategy:
 *  - On first run, iterate from XEN's launch date to yesterday in 90-day chunks
 *    (Alchemy limits the window per request).
 *  - On daily cron, only fetch the last 2 days to fill in the latest close price.
 */

const supabase = require('../config/supabase');
const logger   = require('../config/logger');
const { getHistoricalPrices, getHistoricalEthPrices } = require('./alchemyService');

// XEN Crypto first deployed on Ethereum mainnet: 2022-10-08
const XEN_LAUNCH_DATE = '2022-10-08';

// Alchemy price API: safe window per request (days)
const PRICE_CHUNK_DAYS = 90;

// ─── Helpers ──────────────────────────────────────────────────────────────────

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns "YYYY-MM-DD" for any Date object (UTC). */
function toDateStr(d) {
  return d.toISOString().split('T')[0];
}

/** Returns yesterday's UTC date as a "YYYY-MM-DD" string. */
function yesterday() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 1);
  return toDateStr(d);
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

/**
 * Returns the most recent price date already stored, or null.
 * @returns {Promise<string|null>}  "YYYY-MM-DD" or null
 */
async function getLastStoredPriceDate() {
  const { data, error } = await supabase
    .from('xen_prices')
    .select('date')
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    logger.error(`[priceService] getLastStoredPriceDate error: ${error.message}`);
    return null;
  }
  return data?.date ?? null;
}

// ─── Core fetch + store ───────────────────────────────────────────────────────

/**
 * Fetch Alchemy price data for one time window and upsert into xen_prices.
 * Silently skips if the API returns no data for the window.
 *
 * @param {string} startISO  e.g. "2022-10-08T00:00:00Z"
 * @param {string} endISO    e.g. "2023-01-06T00:00:00Z"
 */
async function fetchAndStorePriceWindow(startISO, endISO) {
  let response;
  try {
    response = await getHistoricalPrices(startISO, endISO);
  } catch (err) {
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    logger.error(`[priceService] Alchemy price fetch failed (${startISO} → ${endISO}): ${detail}`);
    return;
  }

  const prices = response?.data ?? [];
  if (!prices.length) return;

  const rows = prices.map((p) => ({
    date:       p.timestamp.split('T')[0],
    price_usd:  parseFloat(p.value),
    updated_at: new Date().toISOString(),
  }));

  const { error } = await supabase
    .from('xen_prices')
    .upsert(rows, { onConflict: 'date' });

  if (error) {
    logger.error(`[priceService] upsert error: ${error.message}`);
  } else {
    logger.info(`[priceService] stored ${rows.length} price rows (${rows[0].date} → ${rows[rows.length - 1].date})`);;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Full historical sync: fetch all missing prices from launch date to yesterday.
 * Called once on server startup (fast-exits if already up to date).
 */
async function syncAllPrices() {
  const lastDate = await getLastStoredPriceDate();

  // Start from the day after the last stored date, or from launch
  let start = new Date(lastDate ? `${lastDate}T00:00:00Z` : `${XEN_LAUNCH_DATE}T00:00:00Z`);
  if (lastDate) start.setUTCDate(start.getUTCDate() + 1);

  const end = new Date(`${yesterday()}T00:00:00Z`);

  if (start > end) {
    logger.info('[priceService] Prices already up to date.');
    return;
  }

  logger.info(`[priceService] Syncing prices from ${toDateStr(start)} to ${toDateStr(end)}…`);

  // Iterate in 90-day chunks
  let cursor = new Date(start);
  while (cursor <= end) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + PRICE_CHUNK_DAYS);
    if (chunkEnd > end) chunkEnd.setTime(end.getTime());

    await fetchAndStorePriceWindow(cursor.toISOString(), chunkEnd.toISOString());

    cursor = new Date(chunkEnd);
    cursor.setUTCDate(cursor.getUTCDate() + 1);

    await delay(300); // avoid rate-limiting
  }

  logger.info('[priceService] Full price sync complete.');
}

/**
 * Incremental sync: fetch only the last 2 days.
 * Called by the nightly cron job to capture the previous day's closing price.
 */
async function syncLatestPrice() {
  const twoDaysAgo = new Date();
  twoDaysAgo.setUTCDate(twoDaysAgo.getUTCDate() - 2);

  const startISO = twoDaysAgo.toISOString();
  const endISO   = new Date().toISOString();

  logger.info('[priceService] Syncing latest price window…');
  await fetchAndStorePriceWindow(startISO, endISO);
}

// ─── ETH price sync ───────────────────────────────────────────────────────────

async function getLastStoredEthPriceDate() {
  const { data, error } = await supabase
    .from('eth_prices')
    .select('date')
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    logger.error(`[priceService] getLastStoredEthPriceDate error: ${error.message}`);
    return null;
  }
  return data?.date ?? null;
}

async function fetchAndStoreEthPriceWindow(startISO, endISO) {
  let response;
  try {
    response = await getHistoricalEthPrices(startISO, endISO);
  } catch (err) {
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    logger.error(`[priceService] ETH price fetch failed (${startISO} → ${endISO}): ${detail}`);
    return;
  }

  const prices = response?.data ?? [];
  if (!prices.length) return;

  const rows = prices.map((p) => ({
    date:       p.timestamp.split('T')[0],
    price_usd:  parseFloat(p.value),
    updated_at: new Date().toISOString(),
  }));

  const { error } = await supabase
    .from('eth_prices')
    .upsert(rows, { onConflict: 'date' });

  if (error) {
    logger.error(`[priceService] eth_prices upsert error: ${error.message}`);
  } else {
    logger.info(`[priceService] stored ${rows.length} ETH price rows (${rows[0].date} → ${rows[rows.length - 1].date})`);
  }
}

/**
 * Full historical ETH price sync from XEN launch date to yesterday.
 */
async function syncAllEthPrices() {
  const lastDate = await getLastStoredEthPriceDate();

  let start = new Date(lastDate ? `${lastDate}T00:00:00Z` : `${XEN_LAUNCH_DATE}T00:00:00Z`);
  if (lastDate) start.setUTCDate(start.getUTCDate() + 1);

  const end = new Date(`${yesterday()}T00:00:00Z`);

  if (start > end) {
    logger.info('[priceService] ETH prices already up to date.');
    return;
  }

  logger.info(`[priceService] Syncing ETH prices from ${toDateStr(start)} to ${toDateStr(end)}…`);

  let cursor = new Date(start);
  while (cursor <= end) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + PRICE_CHUNK_DAYS);
    if (chunkEnd > end) chunkEnd.setTime(end.getTime());

    await fetchAndStoreEthPriceWindow(cursor.toISOString(), chunkEnd.toISOString());

    cursor = new Date(chunkEnd);
    cursor.setUTCDate(cursor.getUTCDate() + 1);

    await delay(300);
  }

  logger.info('[priceService] Full ETH price sync complete.');
}

/**
 * Incremental ETH price sync: fetch only the last 2 days.
 */
async function syncLatestEthPrice() {
  const twoDaysAgo = new Date();
  twoDaysAgo.setUTCDate(twoDaysAgo.getUTCDate() - 2);

  const startISO = twoDaysAgo.toISOString();
  const endISO   = new Date().toISOString();

  logger.info('[priceService] Syncing latest ETH price window…');
  await fetchAndStoreEthPriceWindow(startISO, endISO);
}

module.exports = { syncAllPrices, syncLatestPrice, syncAllEthPrices, syncLatestEthPrice };
