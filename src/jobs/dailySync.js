/**
 * dailySync.js
 *
 * Cron job that runs every day at 01:00 UTC:
 *  1. Fetches yesterday's XEN closing price and stores it.
 *  2. Runs an incremental burn sync for every address that has been synced before.
 */

const cron     = require('node-cron');
const supabase = require('../config/supabase');
const logger   = require('../config/logger');
const { syncLatestPrice, syncLatestEthPrice } = require('../services/priceService');
const { syncNewBurnsForAddress } = require('../services/burnService');

async function runDailySync() {
  logger.info(`[cron] Daily sync started: ${new Date().toISOString()}`);

  // 1 ─ Prices ──────────────────────────────────────────────────────────────
  try {
    await syncLatestPrice();
    logger.info('[cron] XEN price sync done.');
  } catch (err) {
    logger.error(`[cron] XEN price sync failed: ${err.message}`);
  }

  try {
    await syncLatestEthPrice();
    logger.info('[cron] ETH price sync done.');
  } catch (err) {
    logger.error(`[cron] ETH price sync failed: ${err.message}`);
  }

  // 2 ─ Burns for all known addresses ───────────────────────────────────────
  const { data: syncStates, error } = await supabase
    .from('xen_sync_state')
    .select('address')
    .eq('is_syncing', false);

  if (error) {
    logger.error(`[cron] Failed to load sync states: ${error.message}`);
    return;
  }

  for (const { address } of syncStates ?? []) {
    try {
      logger.info(`[cron] Incremental burn sync for ${address}`);
      await syncNewBurnsForAddress(address);
    } catch (err) {
      logger.error(`[cron] Burn sync failed for ${address}: ${err.message}`);
    }
  }

  logger.info(`[cron] Daily sync complete: ${new Date().toISOString()}`);
}

/**
 * Register the cron schedule.
 * Schedule: "0 1 * * *"  →  01:00 UTC every day.
 */
function startCronJobs() {
  cron.schedule('0 1 * * *', runDailySync, { timezone: 'UTC' });
  logger.info('[cron] Jobs scheduled (daily at 01:00 UTC).');
}

module.exports = { startCronJobs, runDailySync };
