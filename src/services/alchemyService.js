/**
 * alchemyService.js
 *
 * Low-level wrappers for Alchemy JSON-RPC and REST APIs.
 * All requests include retry logic and minimal rate-limiting delays.
 */

const axios  = require('axios');
const logger = require('../config/logger');

// ─── Constants ────────────────────────────────────────────────────────────────

const XEN_CONTRACT  = '0x06450dEe7FD2Fb8E39061434BAbCFC05599a6Fb8';
const ZERO_ADDRESS  = '0x0000000000000000000000000000000000000000';

/**
 * topic0 for the XEN burn-verification event.
 * Every valid burn transaction must contain a log with this topic.
 */
const BURN_TOPIC = '0xcc16f5dbb4873280815c1ee09dbd06736cffcc184412cf7a71a0fdb75d397ca5';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getAlchemyRpcUrl() {
  return `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`;
}

function getAlchemyPricesUrl() {
  return `https://api.g.alchemy.com/prices/v1/${process.env.ALCHEMY_API_KEY}`;
}

/**
 * Generic JSON-RPC call to Alchemy ETH mainnet with retry.
 */
async function rpcCall(method, params, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const { data } = await axios.post(
        getAlchemyRpcUrl(),
        { id: 1, jsonrpc: '2.0', method, params },
        { timeout: 30_000 }
      );

      if (data.error) {
        const detail = data.error.message ?? JSON.stringify(data.error);
        throw new Error(`RPC [${method}] error ${data.error.code ?? ''}: ${detail}`);
      }

      return data.result;
    } catch (err) {
      const isLast = attempt === retries - 1;
      if (isLast) throw err;
      const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
      logger.warn(`[alchemy] ${method} attempt ${attempt + 1} failed: ${detail} – retrying…`);
      await delay(800 * (attempt + 1));
    }
  }
}

// ─── Asset Transfers ──────────────────────────────────────────────────────────

/**
 * Paginate through alchemy_getAssetTransfers for a given params object.
 * Returns flat array of all transfers across all pages.
 */
async function paginateAssetTransfers(baseParams, label) {
  const all = [];
  let pageKey = null;
  let page = 0;

  do {
    const params = { ...baseParams, ...(pageKey && { pageKey }) };
    const result = await rpcCall('alchemy_getAssetTransfers', [params]);

    if (result?.error) {
      throw new Error(result.error.message ?? 'alchemy_getAssetTransfers error');
    }

    const transfers = result?.transfers ?? [];
    all.push(...transfers);
    pageKey = result?.pageKey ?? null;
    page++;

    logger.info(`[alchemy] ${label} page ${page}: ${transfers.length} records (total so far: ${all.length})`);

    if (pageKey) await delay(150);
  } while (pageKey);

  return all;
}

/**
 * Fetch ALL XEN-related transfers/calls from <fromAddress>:
 *  1. ERC-20 Transfer events (standard burn via transfer to 0x0)
 *  2. External (direct) calls FROM user TO XEN contract
 *     (catches burns done via custom contract functions that may not emit Transfer)
 *
 * Results are deduplicated by tx hash.
 *
 * @param {string} fromAddress  Sender address (lower-case)
 * @param {number} fromBlock    Start block (0 = full history)
 * @returns {Promise<Array>}    Flat deduplicated list of transfer objects
 */
async function fetchAllAssetTransfers(fromAddress, fromBlock = 0) {
  const blockHex = `0x${fromBlock.toString(16)}`;

  const baseParams = {
    fromBlock:        blockHex,
    toBlock:          'latest',
    fromAddress,
    toAddress:       ZERO_ADDRESS,
    excludeZeroValue: false,
    withMetadata:     true,
    maxCount:         '0x3e8',
  };

  // ── Query 1: ERC-20 transfers from user for XEN contract ──────────────────
  const erc20Transfers = await paginateAssetTransfers(
    { ...baseParams, contractAddresses: [XEN_CONTRACT], excludeZeroValue: true, category: ['erc20'] },
    'erc20'
  );

  // ── Query 2: External tx calls from user directly to XEN contract ─────────
  const externalTxs = await paginateAssetTransfers(
    { ...baseParams, toAddress: XEN_CONTRACT, category: ['external'] },
    'external'
  );

  // ── Deduplicate by tx hash ─────────────────────────────────────────────────
  const seen = new Set();
  const all  = [];

  for (const t of [...erc20Transfers, ...externalTxs]) {
    const hash = t.hash?.toLowerCase();
    if (hash && !seen.has(hash)) {
      seen.add(hash);
      all.push(t);
    }
  }

  logger.info(
    `[alchemy] fetchAllAssetTransfers done: ${erc20Transfers.length} erc20 + ` +
    `${externalTxs.length} external = ${all.length} unique txs`
  );

  return all;
}


// ─── eth_getLogs ──────────────────────────────────────────────────────────────

/**
 * Verify burn transactions by fetching each receipt individually and checking
 * whether any log in the receipt has topics[0] === BURN_TOPIC.
 *
 * This avoids eth_getLogs block-range limits (Free tier: max 10 blocks).
 *
 * @param {string[]} txHashes  List of tx hashes to verify
 * @returns {Promise<Map<string, string>>}  Map of lower-cased hash → gas_fee_wei string
 */
async function getVerifiedBurnTxHashes(txHashes) {
  if (!txHashes.length) return new Map();

  const verified = new Map(); // hash -> gas_fee_wei

  for (let i = 0; i < txHashes.length; i++) {
    const hash = txHashes[i];

    // log progress every 10 receipts
    if (i % 10 === 0) {
      logger.info(`[alchemy] verifying receipts: ${i} / ${txHashes.length} (found ${verified.size} burns so far)`);
    }

    try {
      const receipt = await rpcCall('eth_getTransactionReceipt', [hash]);

      if (!receipt) continue;

      const hasSkipTopic = (receipt.logs ?? []).some(
        (log) => log.topics?.[0]?.toLowerCase() === '0x1449c6dd7851abc30abf37f57715f492010519147cc2652fbc38202c18a6ee90'
      );

      if (hasSkipTopic) {
        logger.info(`[alchemy] skipping tx ${hash}: skip topic 0x1449c6dd… found`);
        continue;
      }

      // gas fee in wei = gasUsed × effectiveGasPrice (EIP-1559) or gasPrice (legacy)
      let gasFeeWei = '0';
      try {
        const gasUsed  = BigInt(receipt.gasUsed  ?? '0x0');
        const gasPrice = BigInt(receipt.effectiveGasPrice ?? receipt.gasPrice ?? '0x0');
        gasFeeWei = (gasUsed * gasPrice).toString();
      } catch {}

      verified.set(hash.toLowerCase(), gasFeeWei);
    } catch (err) {
      logger.error(`[alchemy] getTransactionReceipt failed for ${hash}: ${err.message}`);
    }
  }

  logger.info(`[alchemy] verified ${verified.size} / ${txHashes.length} burns via receipts`);
  return verified;
}

// ─── Block number ─────────────────────────────────────────────────────────────

/** Returns the current block number as a plain integer. */
async function getCurrentBlock() {
  const hex = await rpcCall('eth_blockNumber', []);
  return parseInt(hex, 16);
}

// ─── Token prices ─────────────────────────────────────────────────────────────

/**
 * Fetch historical daily prices from Alchemy Prices API.
 *
 * @param {string} startISO  ISO-8601 string (e.g. "2022-10-08T00:00:00Z")
 * @param {string} endISO    ISO-8601 string
 * @returns {{ data: Array<{ timestamp: string, value: string }> }}
 */
async function getHistoricalPrices(startISO, endISO) {
  // Alchemy Prices API requires Unix timestamps in seconds sent as POST JSON body
  const startTime = Math.floor(new Date(startISO).getTime() / 1000);
  const endTime   = Math.floor(new Date(endISO).getTime() / 1000);

  const { data } = await axios.post(
    `${getAlchemyPricesUrl()}/tokens/historical`,
    {
      address:   XEN_CONTRACT,
      network:   'eth-mainnet',
      startTime,
      endTime,
      interval:  '1d',
    },
    { timeout: 30_000 }
  );
  return data;
}

/**
 * Fetch historical daily ETH prices from Alchemy Prices API.
 * Uses the native ETH symbol instead of a contract address.
 *
 * @param {string} startISO  ISO-8601 string (e.g. "2022-10-08T00:00:00Z")
 * @param {string} endISO    ISO-8601 string
 * @returns {{ data: Array<{ timestamp: string, value: string }> }}
 */
async function getHistoricalEthPrices(startISO, endISO) {
  const startTime = Math.floor(new Date(startISO).getTime() / 1000);
  const endTime   = Math.floor(new Date(endISO).getTime() / 1000);

  const { data } = await axios.post(
    `${getAlchemyPricesUrl()}/tokens/historical`,
    {
      symbol:    'ETH',
      startTime,
      endTime,
      interval:  '1d',
    },
    { timeout: 30_000 }
  );
  return data;
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  fetchAllAssetTransfers,
  getVerifiedBurnTxHashes,
  getCurrentBlock,
  getHistoricalPrices,
  getHistoricalEthPrices,
  XEN_CONTRACT,
};
