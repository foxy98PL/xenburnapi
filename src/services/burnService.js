/**
 * burnService.js
 *
 * Flow per address:
 *  1. fetchAllAssetTransfers  → wszystkie ERC-20 transfery z adresu dla XEN (paginacja wewnątrz)
 *  2. Iteracja po tx hashach → eth_getLogs z BURN_TOPIC → filtruj tylko burny
 *  3. Upsert do xen_burns
 *  4. getDailyBurns agreguje po dniach i łączy z cenami
 *
 * Endpoint czeka na wynik synchronicznie.
 */

const supabase = require('../config/supabase');
const logger   = require('../config/logger');
const {
  fetchAllAssetTransfers,
  getVerifiedBurnTxHashes,
  getCurrentBlock,
} = require('./alchemyService');

// ─── Helpers ──────────────────────────────────────────────────────────────────

const normalizeAddress = (addr) => addr.toLowerCase();

/**
 * Converts a hex string (e.g. "0xDE0B6B3A7640000") to a base-10 decimal string.
 * Returns "0" for missing / empty values.
 */
function hexToDecimalStr(hex) {
  if (!hex || hex === '0x' || hex === '0x0') return '0';
  try {
    return BigInt(hex).toString(10);
  } catch {
    return '0';
  }
}

/**
 * Safely converts a raw token amount string (18-decimal integer) to
 * a human-readable decimal string.
 *
 * e.g. "1500000000000000000000" → "1500.0"
 */
function rawToTokens(rawStr) {
  try {
    const raw   = BigInt(rawStr || '0');
    const denom = BigInt(10) ** BigInt(18);
    const whole = raw / denom;
    const frac  = raw % denom;

    if (frac === 0n) return whole.toString();

    // pad fractional part to 18 digits, then strip trailing zeros
    const fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '');
    return `${whole}.${fracStr}`;
  } catch {
    return '0';
  }
}

/**
 * Multiply a raw token amount (18-dec integer string) by a price and return USD float.
 * Uses floating-point arithmetic (sufficient precision for display).
 */
function rawToUsd(rawStr, priceUsd) {
  if (priceUsd == null) return null;
  try {
    const raw   = BigInt(rawStr || '0');
    const denom = BigInt(10) ** BigInt(18);
    // Divide in two steps to keep BigInt as long as possible
    const whole     = Number(raw / denom);
    const remainder = Number(raw % denom);
    const tokens    = whole + remainder / 1e18;
    return tokens * priceUsd;
  } catch {
    return null;
  }
}

// ─── Sync-state helpers ───────────────────────────────────────────────────────

async function getSyncState(address) {
  const { data } = await supabase
    .from('xen_sync_state')
    .select('*')
    .eq('address', normalizeAddress(address))
    .maybeSingle();
  return data ?? null;
}

async function upsertSyncState(address, fields) {
  const { error } = await supabase
    .from('xen_sync_state')
    .upsert(
      { address: normalizeAddress(address), ...fields },
      { onConflict: 'address' }
    );
  if (error) logger.error(`[burnService] sync-state upsert error: ${error.message}`);
}

// ─── Core sync ────────────────────────────────────────────────────────────────

/**
 * Fetch, verify and store all XEN burns from `fromBlock` onward for an address.
 *
 * @param {string} address    Normalized (lower-case) Ethereum address
 * @param {number} fromBlock  Start block (0 for full history)
 */
async function syncBurnsForAddress(address, fromBlock = 0) {
  logger.info(`[burnService] Starting sync for ${address} from block ${fromBlock}`);

  // ── Step 1: pobierz wszystkie transfery naraz (paginacja wewnątrz) ───────
  const allTransfers = await fetchAllAssetTransfers(address, fromBlock);

  if (!allTransfers.length) {
    logger.info(`[burnService] No transfers found for ${address}`);
    return 0;
  }

  logger.info(`[burnService] ${allTransfers.length} transfers found, verifying burns via receipts…`);

  // ── Step 2: sprawdź które tx zawierają BURN_TOPIC via receipt ────────────
  const txHashes    = allTransfers.map((t) => t.hash);
  const verifiedMap = await getVerifiedBurnTxHashes(txHashes);

  logger.info(`[burnService] ${verifiedMap.size} / ${allTransfers.length} transactions contain burn event`);

  const verifiedTransfers = allTransfers.filter((t) =>
    verifiedMap.has(t.hash.toLowerCase())
  );

  if (!verifiedTransfers.length) {
    logger.info(`[burnService] No verified burns for ${address}`);
    return 0;
  }

  // ── Step 3: upsert do bazy ───────────────────────────────────────────────
  const rows = verifiedTransfers.map((t) => ({
    tx_hash:         t.hash.toLowerCase(),
    from_address:    address,
    block_number:    parseInt(t.blockNum, 16),
    block_timestamp: t.metadata?.blockTimestamp ?? null,
    tokens_burned:   hexToDecimalStr(t.rawContract?.value),
    gas_fee_wei:     verifiedMap.get(t.hash.toLowerCase()) ?? '0',
    log_index:       null,
  }));

  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const { error } = await supabase
      .from('xen_burns')
      .upsert(rows.slice(i, i + BATCH), { onConflict: 'tx_hash,from_address' });
    if (error) logger.error(`[burnService] upsert error: ${error.message}`);
  }

  logger.info(`[burnService] Saved ${rows.length} verified burns for ${address}`);
  return rows.length;
}

// ─── Public sync API ──────────────────────────────────────────────────────────

/**
 * Synchronizacja dla adresu – czeka na wynik (await).
 * Inkrementalna: od ostatnio zsynchronizowanego bloku + 1.
 * Pierwsze wywołanie: pełna historia od bloku 0.
 *
 * @param {string} address
 * @returns {Promise<{ saved: number, last_synced_block: number }>}
 */
async function syncAddress(address) {
  const normalAddr = normalizeAddress(address);
  const state      = await getSyncState(normalAddr);
  // XEN contract deployed ~8 Oct 2022 ≈ block 15_700_000 — no point scanning earlier
  const XEN_GENESIS_BLOCK = 15_711_458;
  const fromBlock = state?.last_synced_block > 0 ? state.last_synced_block + 1 : XEN_GENESIS_BLOCK;

  const saved = await syncBurnsForAddress(normalAddr, fromBlock);

  const currentBlock = await getCurrentBlock();
  await upsertSyncState(normalAddr, {
    last_synced_block: currentBlock,
    last_synced_at:    new Date().toISOString(),
    is_syncing:        false,
  });

  return { saved, last_synced_block: currentBlock };
}

// ─── Aggregation helpers ──────────────────────────────────────────────────────

/**
 * Fetch XEN price map { "YYYY-MM-DD": number } for a date range.
 */
async function fetchPriceMap(dates) {
  if (!dates.length) return {};
  const sorted = [...dates].sort();
  const rows = await fetchAllRows((from, to) =>
    supabase
      .from('xen_prices')
      .select('date, price_usd')
      .gte('date', sorted[0])
      .lte('date', sorted[sorted.length - 1])
      .range(from, to)
  );
  const map = {};
  for (const p of rows) map[p.date] = parseFloat(p.price_usd);
  return map;
}

/**
 * Fetch ETH price map { "YYYY-MM-DD": number } for a date range.
 */
async function fetchEthPriceMap(dates) {
  if (!dates.length) return {};
  const sorted = [...dates].sort();
  const rows = await fetchAllRows((from, to) =>
    supabase
      .from('eth_prices')
      .select('date, price_usd')
      .gte('date', sorted[0])
      .lte('date', sorted[sorted.length - 1])
      .range(from, to)
  );
  const map = {};
  for (const p of rows) map[p.date] = parseFloat(p.price_usd);
  return map;
}

/**
 * Fetch ALL rows from a Supabase query builder, paginating in chunks of 1000.
 * Pass a function that receives (from, to) and returns a Supabase query.
 */
async function fetchAllRows(queryFn) {
  const PAGE = 1000;
  const all  = [];
  let   from = 0;

  while (true) {
    const { data, error } = await queryFn(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    if (!data?.length) break;
    all.push(...data);
    if (data.length < PAGE) break;
    from += PAGE;
  }

  return all;
}

/**
 * Build a sorted daily array from a dailyMap.
 * Entries with date === null are placed last.
 */
function buildDailyArray(dailyMap, ethPriceMap = {}, includeTransactions = false) {
  return Object.values(dailyMap)
    .sort((a, b) => {
      if (a.date === null) return 1;
      if (b.date === null) return -1;
      return a.date.localeCompare(b.date);
    })
    .map((d) => {
      const rawStr     = d.tokens_burned_raw.toString();
      const feeStr     = (d.gas_fee_wei ?? 0n).toString();
      const priceUsd   = d.price_usd;
      const ethPriceUsd = d.date ? (ethPriceMap[d.date] ?? null) : null;
      const entry = {
        date:              d.date,
        tx_count:          d.tx_count,
        tokens_burned:     rawToTokens(rawStr),
        tokens_burned_raw: rawStr,
        gas_fee_eth:       rawToTokens(feeStr),
        gas_fee_usd:       rawToUsd(feeStr, ethPriceUsd),
        eth_price_usd:     ethPriceUsd,
        price_usd:         priceUsd,
        usd_value:         rawToUsd(rawStr, priceUsd),
      };
      if (includeTransactions) {
        entry.transactions = (d.transactions ?? []).map((tx) => ({
          ...tx,
          gas_fee_usd: rawToUsd(tx.gas_fee_wei ?? '0', ethPriceUsd),
          usd_value:   rawToUsd(tx.tokens_burned_raw, priceUsd),
        }));
      }
      return entry;
    });
}

// ─── Per-wallet stats ─────────────────────────────────────────────────────────

/**
 * Full statistics for a single wallet:
 * {
 *   address:             string,
 *   total_tx_count:      number,
 *   total_tokens_burned: string,       // human-readable XEN
 *   total_tokens_burned_raw: string,   // exact integer
 *   total_usd_value:     number|null,
 *   daily: Array<{
 *     date, tx_count, tokens_burned, tokens_burned_raw,
 *     price_usd, usd_value,
 *     transactions: Array<{ tx_hash, block_timestamp, tokens_burned, tokens_burned_raw, usd_value }>
 *   }>
 * }
 */
async function getWalletStats(address) {
  const normalAddr = normalizeAddress(address);

  const burns = await fetchAllRows((from, to) =>
    supabase
      .from('xen_burns')
      .select('block_timestamp, tokens_burned, gas_fee_wei, tx_hash')
      .eq('from_address', normalAddr)
      .order('block_timestamp', { ascending: true })
      .range(from, to)
  ).catch((err) => { throw new Error(`[burnService] getWalletStats DB error: ${err.message}`); });

  if (!burns?.length) {
    return {
      address:                 normalAddr,
      total_tx_count:          0,
      total_tokens_burned:     '0',
      total_tokens_burned_raw: '0',
      total_usd_value:         null,
      daily:                   [],
    };
  }

  const dates       = [...new Set(burns.map((b) => b.block_timestamp?.split('T')[0]).filter(Boolean))];
  const priceMap    = await fetchPriceMap(dates);
  const ethPriceMap = await fetchEthPriceMap(dates);

  const dailyMap  = {};
  let totalRaw     = 0n;
  let totalFeeWei  = 0n;

  for (const burn of burns) {
    const date    = burn.block_timestamp?.split('T')[0] ?? null;
    const key     = date ?? 'unknown';
    const rawStr  = burn.tokens_burned || '0';
    const feeStr  = burn.gas_fee_wei   || '0';
    let   raw     = 0n;
    let   fee     = 0n;
    try { raw = BigInt(rawStr); } catch {}
    try { fee = BigInt(feeStr); } catch {}

    totalRaw    += raw;
    totalFeeWei += fee;

    if (!dailyMap[key]) {
      dailyMap[key] = {
        date,
        tx_count:          0,
        tokens_burned_raw: 0n,
        gas_fee_wei:       0n,
        price_usd:         date ? (priceMap[date] ?? null) : null,
        transactions:      [],
      };
    }
    dailyMap[key].tokens_burned_raw += raw;
    dailyMap[key].gas_fee_wei       += fee;
    dailyMap[key].tx_count++;
    dailyMap[key].transactions.push({
      tx_hash:           burn.tx_hash,
      block_timestamp:   burn.block_timestamp,
      tokens_burned:     rawToTokens(rawStr),
      tokens_burned_raw: rawStr,
      gas_fee_eth:       rawToTokens(feeStr),
    });
  }

  const daily        = buildDailyArray(dailyMap, ethPriceMap, true);
  const totalRawStr  = totalRaw.toString();
  const totalUsd     = daily.reduce((sum, d) => sum + (d.usd_value ?? 0), 0);
  const totalFeeUsd  = daily.reduce((sum, d) => sum + (d.gas_fee_usd ?? 0), 0);

  return {
    address:                 normalAddr,
    total_tx_count:          burns.length,
    total_tokens_burned:     rawToTokens(totalRawStr),
    total_tokens_burned_raw: totalRawStr,
    total_usd_value:         Math.round(totalUsd * 1e6) / 1e6,
    total_gas_fee_eth:       rawToTokens(totalFeeWei.toString()),
    total_gas_fee_usd:       Math.round(totalFeeUsd * 1e6) / 1e6,
    daily,
  };
}

// ─── Global stats ─────────────────────────────────────────────────────────────

/**
 * Aggregated statistics across ALL wallets:
 * {
 *   total_wallets:           number,
 *   total_tx_count:          number,
 *   total_tokens_burned:     string,       // human-readable XEN
 *   total_tokens_burned_raw: string,       // exact integer
 *   total_usd_value:         number|null,
 *   daily: Array<{ date, tx_count, tokens_burned, tokens_burned_raw, price_usd, usd_value }>,
 *   top_burners: Array<{ address, tx_count, tokens_burned, tokens_burned_raw, usd_value }>
 * }
 */
async function getGlobalStats() {
  const burns = await fetchAllRows((from, to) =>
    supabase
      .from('xen_burns')
      .select('from_address, block_timestamp, tokens_burned, gas_fee_wei')
      .range(from, to)
  ).catch((err) => { throw new Error(`[burnService] getGlobalStats DB error: ${err.message}`); });

  if (!burns?.length) {
    return {
      total_wallets: 0, total_tx_count: 0,
      total_tokens_burned: '0', total_tokens_burned_raw: '0',
      total_usd_value: null, daily: [], top_burners: [],
    };
  }

  const dates       = [...new Set(burns.map((b) => b.block_timestamp?.split('T')[0]).filter(Boolean))];
  const priceMap    = await fetchPriceMap(dates);
  const ethPriceMap = await fetchEthPriceMap(dates);

  const dailyMap  = {};
  const walletMap = {};
  let   globalRaw    = 0n;
  let   globalFeeWei = 0n;

  for (const burn of burns) {
    const date    = burn.block_timestamp?.split('T')[0] ?? null;
    const key     = date ?? 'unknown';
    const rawStr  = burn.tokens_burned || '0';
    const feeStr  = burn.gas_fee_wei   || '0';
    let   raw     = 0n;
    let   fee     = 0n;
    try { raw = BigInt(rawStr); } catch {}
    try { fee = BigInt(feeStr); } catch {}

    globalRaw    += raw;
    globalFeeWei += fee;

    // ── daily ──
    if (!dailyMap[key]) {
      dailyMap[key] = {
        date,
        tx_count:          0,
        tokens_burned_raw: 0n,
        gas_fee_wei:       0n,
        price_usd:         date ? (priceMap[date] ?? null) : null,
      };
    }
    dailyMap[key].tokens_burned_raw += raw;
    dailyMap[key].gas_fee_wei       += fee;
    dailyMap[key].tx_count++;

    // ── per-wallet ──
    const addr = burn.from_address;
    if (!walletMap[addr]) {
      walletMap[addr] = { address: addr, tx_count: 0, tokens_burned_raw: 0n, gas_fee_wei: 0n, usd_raw: 0 };
    }
    walletMap[addr].tokens_burned_raw += raw;
    walletMap[addr].gas_fee_wei       += fee;
    walletMap[addr].tx_count++;
    // accumulate USD using the price on the burn's day (most accurate)
    const dayPrice = date ? (priceMap[date] ?? null) : null;
    if (dayPrice != null) {
      const whole     = Number(raw / BigInt(10) ** 18n);
      const remainder = Number(raw % BigInt(10) ** 18n);
      walletMap[addr].usd_raw += (whole + remainder / 1e18) * dayPrice;
    }
  }

  const daily = buildDailyArray(dailyMap, ethPriceMap, false);

  const top_burners = Object.values(walletMap)
    .sort((a, b) => (b.tokens_burned_raw > a.tokens_burned_raw ? 1 : -1))
    .slice(0, 50)
    .map((w) => {
      const rawStr = w.tokens_burned_raw.toString();
      return {
        address:           w.address,
        tx_count:          w.tx_count,
        tokens_burned:     rawToTokens(rawStr),
        tokens_burned_raw: rawStr,
        gas_fee_eth:       rawToTokens(w.gas_fee_wei.toString()),
        usd_value:         w.usd_raw > 0 ? Math.round(w.usd_raw * 1e6) / 1e6 : null,
      };
    });

  const globalRawStr = globalRaw.toString();
  const totalUsd     = daily.reduce((sum, d) => sum + (d.usd_value ?? 0), 0);
  const totalFeeUsd  = daily.reduce((sum, d) => sum + (d.gas_fee_usd ?? 0), 0);

  return {
    total_wallets:           Object.keys(walletMap).length,
    total_tx_count:          burns.length,
    total_tokens_burned:     rawToTokens(globalRawStr),
    total_tokens_burned_raw: globalRawStr,
    total_usd_value:         Math.round(totalUsd * 1e6) / 1e6,
    total_gas_fee_eth:       rawToTokens(globalFeeWei.toString()),
    total_gas_fee_usd:       Math.round(totalFeeUsd * 1e6) / 1e6,
    daily,
    top_burners,
  };
}

// ─── getDayBurns ──────────────────────────────────────────────────────────────

/**
 * Returns all individual burns for a specific UTC date (YYYY-MM-DD),
 * enriched with XEN price and ETH price for that day.
 * Result is sorted descending by tokens_burned.
 */
async function getDayBurns(date) {
  const dayStart = `${date}T00:00:00.000Z`;
  const dayEnd   = `${date}T23:59:59.999Z`;

  const burns = await fetchAllRows((from, to) =>
    supabase
      .from('xen_burns')
      .select('from_address, tx_hash, block_timestamp, tokens_burned, gas_fee_wei')
      .gte('block_timestamp', dayStart)
      .lte('block_timestamp', dayEnd)
      .range(from, to)
  );

  if (!burns?.length) return { date, burns: [], xen_price_usd: null, eth_price_usd: null };

  const priceMap    = await fetchPriceMap([date]);
  const ethPriceMap = await fetchEthPriceMap([date]);
  const xenPrice    = priceMap[date]    ?? null;
  const ethPrice    = ethPriceMap[date] ?? null;

  const result = burns.map((b) => {
    const rawStr   = b.tokens_burned || '0';
    const feeStr   = b.gas_fee_wei   || '0';
    const tokens   = rawToTokens(rawStr);
    const feeEth   = rawToTokens(feeStr);
    const usd      = xenPrice != null ? rawToUsd(rawStr, xenPrice) : null;
    const feeUsd   = ethPrice != null ? rawToUsd(feeStr, ethPrice) : null;
    return {
      address:       b.from_address,
      tx_hash:       b.tx_hash,
      timestamp:     b.block_timestamp,
      tokens_burned: tokens,
      usd_value:     usd != null ? Math.round(usd * 1e4) / 1e4 : null,
      gas_fee_eth:   feeEth,
      gas_fee_usd:   feeUsd != null ? Math.round(feeUsd * 1e6) / 1e6 : null,
    };
  }).sort((a, b) => {
    try { return BigInt(b.tokens_burned.replace('.', '')) > BigInt(a.tokens_burned.replace('.', '')) ? 1 : -1; }
    catch { return 0; }
  });

  return { date, xen_price_usd: xenPrice, eth_price_usd: ethPrice, burns: result };
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  getSyncState,
  syncAddress,
  syncNewBurnsForAddress: syncAddress,   // alias używany przez cron
  getWalletStats,
  getGlobalStats,
  getDayBurns,
};
