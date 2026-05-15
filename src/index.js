require('dotenv').config();

const express    = require('express');
const cors       = require('cors');
const logger     = require('./config/logger');
const burnsRoute = require('./routes/burns');
const { startCronJobs } = require('./jobs/dailySync');
const { syncAllPrices, syncAllEthPrices } = require('./services/priceService');

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── Request logger middleware ────────────────────────────────────────────────
app.use((req, _res, next) => {
  logger.info(`${req.method} ${req.originalUrl}`);
  next();
});

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/burns', burnsRoute);

app.get('/health', (_req, res) =>
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
);

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  logger.info(`Server listening on port ${PORT}`);

  startCronJobs();

  try {
    await syncAllPrices();
  } catch (err) {
    logger.error(`Initial XEN price sync failed: ${err.message}`);
  }

  try {
    await syncAllEthPrices();
  } catch (err) {
    logger.error(`Initial ETH price sync failed: ${err.message}`);
  }
});

module.exports = app;
