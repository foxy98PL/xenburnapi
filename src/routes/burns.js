/**
 * burns.js
 */

const path   = require('path');
const { Router } = require('express');
const logger     = require('../config/logger');
const { syncAddress, getWalletStats, getGlobalStats, getDayBurns } = require('../services/burnService');

const router = Router();

const ETH_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
function isValidAddress(addr) {
  return typeof addr === 'string' && ETH_ADDRESS_RE.test(addr);
}

// ─── Batch-init state (in-memory, single server) ─────────────────────────────
const initState = {
  running:     false,
  total:       0,
  processed:   0,
  errors:      0,
  startedAt:   null,
  finishedAt:  null,
  currentAddr: null,
};

/**
 * POST /burns/init
 * Starts a background batch sync for every address in test.json.
 * Returns 409 if already running.
 */
router.post('/init', (req, res) => {
  if (initState.running) {
    return res.status(409).json({
      error:     'Init already running',
      progress:  `${initState.processed} / ${initState.total}`,
      startedAt: initState.startedAt,
    });
  }

  let wallets;
  try {
    const raw = require(path.resolve(__dirname, '../../test.json'));
    wallets = raw.rows
      .map((r) => r.wallet_address?.toLowerCase())
      .filter((a) => a && ETH_ADDRESS_RE.test(a));
  } catch (err) {
    return res.status(500).json({ error: `Cannot read test.json: ${err.message}` });
  }

  // Reset state and kick off background processing
  Object.assign(initState, {
    running:    true,
    total:      wallets.length,
    processed:  0,
    errors:     0,
    startedAt:  new Date().toISOString(),
    finishedAt: null,
    currentAddr: null,
  });

  res.status(202).json({
    message:  'Batch init started',
    total:    wallets.length,
    statusAt: '/burns/init/status',
  });

  // Run in background — don't await in request handler
  (async () => {
    logger.info(`[init] Starting batch sync for ${wallets.length} addresses`);
    for (const addr of wallets) {
      initState.currentAddr = addr;
      try {
        await syncAddress(addr);
      } catch (err) {
        initState.errors++;
        logger.error(`[init] Failed to sync ${addr}: ${err.message}`);
      }
      initState.processed++;
      if (initState.processed % 10 === 0) {
        logger.info(`[init] Progress: ${initState.processed} / ${initState.total} (${initState.errors} errors)`);
      }
    }
    initState.running     = false;
    initState.finishedAt  = new Date().toISOString();
    initState.currentAddr = null;
    logger.info(`[init] Batch sync complete. ${initState.processed} processed, ${initState.errors} errors`);
  })().catch((err) => {
    initState.running = false;
    logger.error(`[init] Unexpected batch error: ${err.message}`);
  });
});

/**
 * GET /burns/init/status
 * Returns current batch-init progress.
 */
router.get('/init/status', (_req, res) => {
  res.json({
    ...initState,
    progress_pct: initState.total > 0
      ? Math.round((initState.processed / initState.total) * 100)
      : 0,
  });
});

// GET /burns/daily?address=0x...
// Syncuje inkrementalnie i zwraca statystyki portfela (totals + daily breakdown).
router.get('/daily', async (req, res) => {
  const { address } = req.query;

  if (!isValidAddress(address)) {
    return res.status(400).json({ error: 'Wymagany prawidłowy adres Ethereum (query param: address)' });
  }

  const normalAddr = address.toLowerCase();

  try {
    const { saved, last_synced_block } = await syncAddress(normalAddr);
    const stats = await getWalletStats(normalAddr);

    return res.json({
      last_synced_block,
      new_burns_found: saved,
      ...stats,
    });
  } catch (err) {
    logger.error(`[GET /burns/daily] ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /burns/day?date=YYYY-MM-DD
 * Returns all individual burns for a specific day with USD/ETH enrichment.
 */
router.get('/day', async (req, res) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Wymagany parametr date w formacie YYYY-MM-DD' });
  }
  try {
    const result = await getDayBurns(date);
    return res.json(result);
  } catch (err) {
    logger.error(`[GET /burns/day] ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /burns/stats
 * Global aggregated statistics across all synced wallets.
 */
router.get('/stats', async (_req, res) => {
  try {
    const stats = await getGlobalStats();
    return res.json(stats);
  } catch (err) {
    logger.error(`[GET /burns/stats] ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
