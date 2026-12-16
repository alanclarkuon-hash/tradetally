const { parseReportDateRange } = require('../utils/reportDateRange');
const db = require('../config/database');
const finnhub = require('../utils/finnhub');
const alphaVantage = require('../utils/alphaVantage');
const historicalPriceCache = require('../utils/historicalPriceCache');
const historyProvider = require('./holdingsHistoryProvider');
const HoldingsService = require('./holdingsService');
const NotificationService = require('./notificationService');
const { priceCacheKey, usablePriceRow } = require('../utils/priceCacheIdentity');
const DcaReminderService = require('./dcaReminderService');
const TierService = require('./tierService');
const { calculateTimeWeightedReturn } = require('./retirementCalculator');

const UNSORTED_ACCOUNT = '__unsorted__';
const DEFAULT_BENCHMARK = 'SPY';
const DEFAULT_PERIOD = '6M';
// How close (in calendar days) the earliest cached candle must be to the requested
// start before we treat a price range as having full leading-edge coverage.
const LEADING_COVERAGE_BUFFER_DAYS = 7;
// How long a symbol stays on the "no daily candles" skip list before the nightly
// backfill re-checks it (in case it later lists / becomes available).
const PRICE_UNAVAILABLE_RECHECK_DAYS = 30;
// A cached quote newer than this is considered "fresh". Older (or missing)
// quotes are still shown to the user, but the position is flagged stale and a
// background refresh is triggered so the UI can stream in the new price.
const PRICE_FRESH_MS = 10 * 60 * 1000;
// Symbols currently being fetched in the background. Shared across all
// concurrent requests so the overview/positions/rebalance endpoints (which all
// fire at once on page load) don't each kick off duplicate Finnhub calls for
// the same symbol.
const inFlightPriceSymbols = new Set();
// The investments page requests overview, positions, rebalance, and alerts in
// parallel. These endpoints all derive from the same position snapshot, so a
// per-process single-flight latch prevents duplicate DB scans and quote work.
const inFlightPortfolioComputations = new Map();
const historyRefreshAfter = new Map();
const incompleteHistory = new Set();
const historySymbolLanes = new Map();
const HISTORY_RETRY_MS = 15 * 60 * 1000;
function historyKey(symbol, startDate, endDate, userId) {
  return `history:${userId}:${symbol}:${startDate}:${endDate}`;
}

function coalescePortfolio(key, compute) {
  const existing = inFlightPortfolioComputations.get(key);
  if (existing) return existing;
  const promise = Promise.resolve()
    .then(compute)
    .finally(() => inFlightPortfolioComputations.delete(key));
  inFlightPortfolioComputations.set(key, promise);
  return promise;
}
const DEFAULT_PREFERENCES = {
  defaultBenchmarkSymbol: DEFAULT_BENCHMARK,
  driftThresholdPercent: 5,
  drawdownThresholdPercent: 10,
  alertsEnabled: true
};

async function notificationsTableExists() {
  const result = await db.query(
    `SELECT EXISTS (
       SELECT FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = 'notifications'
     ) AS exists`
  );

  return result.rows[0]?.exists === true;
}

async function portfolioTargetsTableExists() {
  const result = await db.query(
    `SELECT EXISTS (
       SELECT FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = 'portfolio_targets'
     ) AS exists`
  );

  return result.rows[0]?.exists === true;
}

function round(value, decimals = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return null;
  }

  const factor = 10 ** decimals;
  return Math.round(Number(value) * factor) / factor;
}

function roundNullable(value, decimals = 2) {
  return value === null || value === undefined ? null : round(value, decimals);
}

function normalizeAccounts(accounts) {
  if (!accounts) return [];

  const rawValues = Array.isArray(accounts) ? accounts : String(accounts).split(',');
  return rawValues
    .map(value => String(value).trim())
    .filter(Boolean);
}

function normalizeSymbol(symbol) {
  return String(symbol || DEFAULT_BENCHMARK).trim().toUpperCase();
}

function parseBoolean(value, fallback = true) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  return String(value).toLowerCase() === 'true';
}

function getPeriodRange(period = DEFAULT_PERIOD) {
  const end = new Date();
  const start = new Date(end);
  const normalized = String(period || DEFAULT_PERIOD).toUpperCase();
  const dynamicDayMatch = normalized.match(/^(\d+)D_INTERNAL$/);

  if (dynamicDayMatch) {
    const days = Math.max(1, parseInt(dynamicDayMatch[1], 10) || 1);
    start.setDate(start.getDate() - (days - 1));
    return {
      period: normalized,
      startDate: start.toISOString().split('T')[0],
      endDate: end.toISOString().split('T')[0]
    };
  }

  switch (normalized) {
    case '1M':
      start.setMonth(start.getMonth() - 1);
      break;
    case '3M':
      start.setMonth(start.getMonth() - 3);
      break;
    case '5Y':
      start.setFullYear(start.getFullYear() - 5);
      break;
    case '10Y':
      start.setFullYear(start.getFullYear() - 10);
      break;
    case '1Y':
      start.setFullYear(start.getFullYear() - 1);
      break;
    case 'ALL':
    case 'MAX':
      // No fixed lookback — reach far enough back that the series naturally starts
      // at the first date a holding is both owned and priced (i.e. inception).
      start.setFullYear(start.getFullYear() - 25);
      break;
    case 'YTD':
      start.setMonth(0, 1);
      start.setHours(0, 0, 0, 0);
      break;
    case '6M':
    default:
      start.setMonth(start.getMonth() - 6);
      break;
  }

  return {
    period: normalized,
    startDate: start.toISOString().split('T')[0],
    endDate: end.toISOString().split('T')[0]
  };
}

function buildAccountFilter(column, accounts, values, startingParamIndex) {
  if (!accounts || accounts.length === 0) {
    return {
      clause: '',
      nextParamIndex: startingParamIndex
    };
  }

  const concreteAccounts = accounts.filter(account => account !== UNSORTED_ACCOUNT);
  const includeUnsorted = accounts.includes(UNSORTED_ACCOUNT);
  const conditions = [];
  let paramIndex = startingParamIndex;

  if (concreteAccounts.length > 0) {
    const placeholders = concreteAccounts.map(() => `$${paramIndex++}`).join(',');
    conditions.push(`${column} IN (${placeholders})`);
    values.push(...concreteAccounts);
  }

  if (includeUnsorted) {
    conditions.push(`(${column} IS NULL OR ${column} = '')`);
  }

  if (conditions.length === 0) {
    return {
      clause: '',
      nextParamIndex: paramIndex
    };
  }

  return {
    clause: ` AND (${conditions.join(' OR ')})`,
    nextParamIndex: paramIndex
  };
}

function annualizeReturn(totalReturnDecimal, observationCount) {
  if (!Number.isFinite(totalReturnDecimal) || observationCount <= 1) {
    return 0;
  }

  const years = observationCount / 252;
  if (years <= 0 || 1 + totalReturnDecimal <= 0) {
    return 0;
  }

  return (1 + totalReturnDecimal) ** (1 / years) - 1;
}

function calculateAnnualizedVolatility(returns) {
  if (!returns || returns.length < 2) {
    return 0;
  }

  const avg = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + ((value - avg) ** 2), 0) / (returns.length - 1);
  return Math.sqrt(variance) * Math.sqrt(252);
}

function calculateBeta(portfolioReturns, benchmarkReturns) {
  if (!portfolioReturns || !benchmarkReturns || portfolioReturns.length !== benchmarkReturns.length || portfolioReturns.length < 2) {
    return 0;
  }

  const benchmarkMean = benchmarkReturns.reduce((sum, value) => sum + value, 0) / benchmarkReturns.length;
  const portfolioMean = portfolioReturns.reduce((sum, value) => sum + value, 0) / portfolioReturns.length;

  let covariance = 0;
  let variance = 0;

  for (let index = 0; index < portfolioReturns.length; index += 1) {
    covariance += (portfolioReturns[index] - portfolioMean) * (benchmarkReturns[index] - benchmarkMean);
    variance += (benchmarkReturns[index] - benchmarkMean) ** 2;
  }

  if (variance === 0) {
    return 0;
  }

  return covariance / variance;
}

function calculateMaxDrawdown(values) {
  if (!values || values.length === 0) {
    return 0;
  }

  let peak = values[0];
  let maxDrawdown = 0;

  for (const value of values) {
    if (value > peak) {
      peak = value;
    }

    if (peak <= 0) {
      continue;
    }

    const drawdown = (peak - value) / peak;
    if (drawdown > maxDrawdown) {
      maxDrawdown = drawdown;
    }
  }

  return maxDrawdown;
}

class PortfolioService {
  static async getPreferences(userId) {
    const result = await db.query(
      `SELECT *
       FROM portfolio_preferences
       WHERE user_id = $1
       LIMIT 1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return {
        ...DEFAULT_PREFERENCES
      };
    }

    const row = result.rows[0];
    return {
      defaultBenchmarkSymbol: row.default_benchmark_symbol || DEFAULT_PREFERENCES.defaultBenchmarkSymbol,
      driftThresholdPercent: Number.isFinite(parseFloat(row.drift_threshold_percent))
        ? parseFloat(row.drift_threshold_percent) : DEFAULT_PREFERENCES.driftThresholdPercent,
      drawdownThresholdPercent: Number.isFinite(parseFloat(row.drawdown_threshold_percent))
        ? parseFloat(row.drawdown_threshold_percent) : DEFAULT_PREFERENCES.drawdownThresholdPercent,
      alertsEnabled: row.alerts_enabled ?? DEFAULT_PREFERENCES.alertsEnabled
    };
  }

  static async updatePreferences(userId, data) {
    const payload = {
      defaultBenchmarkSymbol: normalizeSymbol(data.defaultBenchmarkSymbol || DEFAULT_PREFERENCES.defaultBenchmarkSymbol),
      driftThresholdPercent: Number.isFinite(Number(data.driftThresholdPercent))
        ? Number(data.driftThresholdPercent)
        : DEFAULT_PREFERENCES.driftThresholdPercent,
      drawdownThresholdPercent: Number.isFinite(Number(data.drawdownThresholdPercent))
        ? Number(data.drawdownThresholdPercent)
        : DEFAULT_PREFERENCES.drawdownThresholdPercent,
      alertsEnabled: parseBoolean(data.alertsEnabled, DEFAULT_PREFERENCES.alertsEnabled)
    };

    const result = await db.query(
      `INSERT INTO portfolio_preferences (
         user_id,
         default_benchmark_symbol,
         drift_threshold_percent,
         drawdown_threshold_percent,
         alerts_enabled
       )
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET
         default_benchmark_symbol = EXCLUDED.default_benchmark_symbol,
         drift_threshold_percent = EXCLUDED.drift_threshold_percent,
         drawdown_threshold_percent = EXCLUDED.drawdown_threshold_percent,
         alerts_enabled = EXCLUDED.alerts_enabled,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        userId,
        payload.defaultBenchmarkSymbol,
        payload.driftThresholdPercent,
        payload.drawdownThresholdPercent,
        payload.alertsEnabled
      ]
    );

    const row = result.rows[0];
    return {
      defaultBenchmarkSymbol: row.default_benchmark_symbol,
      driftThresholdPercent: parseFloat(row.drift_threshold_percent),
      drawdownThresholdPercent: parseFloat(row.drawdown_threshold_percent),
      alertsEnabled: row.alerts_enabled
    };
  }

  static async getOverview(userId, options = {}) {
    const positions = await this.getPositions(userId, options);
    const totals = this._buildTotals(positions);
    const allocation = positions.map(position => ({
      symbol: position.symbol,
      value: round(position.currentValue || 0),
      percent: round(position.allocationPercent || 0)
    }));

    return {
      positionCount: positions.length,
      totalValue: round(totals.totalValue),
      totalCostBasis: round(totals.totalCostBasis),
      unrealizedPnL: round(totals.unrealizedPnL),
      unrealizedPnLPercent: round(totals.unrealizedPnLPercent),
      totalDividends: round(totals.totalDividends),
      totalReturn: round(totals.totalReturn),
      totalReturnPercent: round(totals.totalReturnPercent),
      targetCoveragePercent: round(totals.targetCoveragePercent),
      priceStalePositionCount: positions.filter(position => position.priceStale).length,
      allocation
    };
  }

  static async getRetirementAccountBreakdown(userId) {
    const result = await db.query(
      `WITH trade_executions AS (
         SELECT
           t.account_identifier,
           t.symbol,
           t.broker,
           COALESCE(
             (
               SELECT SUM(
                 CASE
                   WHEN exec->>'entryPrice' IS NOT NULL
                     OR exec->>'exitPrice' IS NOT NULL
                     OR exec->>'entryTime' IS NOT NULL
                   THEN
                     CASE
                       WHEN exec->>'exitPrice' IS NULL THEN
                         CASE
                           WHEN t.side = 'long' THEN (exec->>'quantity')::numeric
                           ELSE -(exec->>'quantity')::numeric
                         END
                       ELSE 0
                     END
                   WHEN COALESCE(exec->>'action', exec->>'side', '') IN ('buy', 'long')
                     THEN (exec->>'quantity')::numeric
                   WHEN COALESCE(exec->>'action', exec->>'side', '') IN ('sell', 'short')
                     THEN -(exec->>'quantity')::numeric
                   ELSE 0
                 END
               )
               FROM jsonb_array_elements(COALESCE(t.executions, '[]'::jsonb)) AS exec
               WHERE exec->>'quantity' IS NOT NULL
             ),
             t.quantity
           ) AS net_position
         FROM trades t
         WHERE t.user_id = $1
           AND t.exit_price IS NULL
           AND t.side = 'long'
       ),
       eligible_trade_positions AS (
         SELECT
           COALESCE(NULLIF(account_identifier, ''), '${UNSORTED_ACCOUNT}') AS account_identifier,
           symbol,
           STRING_AGG(DISTINCT broker, ', ') AS brokers
         FROM trade_executions
         GROUP BY account_identifier, symbol
         HAVING COALESCE(SUM(net_position), 0) > 0
       ),
       source_rows AS (
         SELECT
           COALESCE(NULLIF(l.account_identifier, ''), '${UNSORTED_ACCOUNT}') AS account_identifier,
           CASE
             WHEN l.source = 'plaid' THEN 'plaid_holdings'
             ELSE 'manual_holdings'
           END AS source,
           COUNT(l.id)::integer AS record_count,
           NULL::text AS brokers
         FROM investment_lots l
         JOIN investment_holdings h
           ON h.id = l.holding_id
          AND h.user_id = l.user_id
         WHERE l.user_id = $1
           AND l.shares > 0
         GROUP BY
           COALESCE(NULLIF(l.account_identifier, ''), '${UNSORTED_ACCOUNT}'),
           CASE WHEN l.source = 'plaid' THEN 'plaid_holdings' ELSE 'manual_holdings' END

         UNION ALL

         SELECT
           account_identifier,
           'open_long_positions' AS source,
           COUNT(*)::integer AS record_count,
           STRING_AGG(DISTINCT brokers, ', ') AS brokers
         FROM eligible_trade_positions
         GROUP BY account_identifier
       ),
       account_sources AS (
         SELECT
           account_identifier,
           ARRAY_AGG(DISTINCT source ORDER BY source) AS sources,
           SUM(record_count)::integer AS source_record_count,
           STRING_AGG(DISTINCT brokers, ', ') FILTER (WHERE brokers IS NOT NULL) AS trade_brokers
         FROM source_rows
         GROUP BY account_identifier
       )
       SELECT
         sources.account_identifier,
         managed.account_name,
         COALESCE(managed.broker, sources.trade_brokers) AS broker,
         sources.sources,
         sources.source_record_count
       FROM account_sources sources
       LEFT JOIN LATERAL (
         SELECT ua.account_name, ua.broker
         FROM user_accounts ua
         WHERE ua.user_id = $1
           AND sources.account_identifier != '${UNSORTED_ACCOUNT}'
           AND NULLIF(ua.account_identifier, '') = sources.account_identifier
         ORDER BY ua.is_primary DESC, ua.created_at ASC
         LIMIT 1
       ) managed ON TRUE
       ORDER BY
         CASE WHEN sources.account_identifier = '${UNSORTED_ACCOUNT}' THEN 1 ELSE 0 END,
         COALESCE(managed.account_name, sources.account_identifier)`,
      [userId]
    );

    return result.rows.map(row => ({
      account_identifier: row.account_identifier,
      account_name: row.account_name || null,
      broker: row.broker || null,
      sources: row.sources || [],
      source_record_count: Number(row.source_record_count) || 0
    }));
  }

  static async getPositions(userId, options = {}) {
    const accounts = normalizeAccounts(options.accounts);
    const key = `positions:${userId}:${JSON.stringify(accounts)}`;
    return coalescePortfolio(key, () => this._getPositions(userId, options));
  }

  static async _getPositions(userId, options = {}) {
    const accounts = normalizeAccounts(options.accounts);
    const [manualPositions, tradePositions, tradeDividendsBySymbol] = await Promise.all([
      this._getManualPositions(userId, accounts),
      this._getTradePositions(userId, accounts),
      accounts.length === 0 ? this._getTradeDividendsBySymbol(userId) : Promise.resolve({})
    ]);

    const mergedPositions = this._mergePositions(manualPositions, tradePositions, tradeDividendsBySymbol);
    await this._applyCurrentPrices(userId, mergedPositions);

    const totals = this._buildTotals(mergedPositions);

    // Targets are keyed by symbol (portfolio_targets), so they apply to any
    // position regardless of whether it came from a manual holding or open
    // trades. The symbol-keyed value is authoritative; fall back to a legacy
    // value carried on the holding row only when no symbol target exists.
    const targetsBySymbol = await this._getTargetsBySymbol(userId);

    const positions = mergedPositions.map(position => ({
      ...position,
      currentValue: roundNullable(position.currentValue),
      currentPrice: roundNullable(position.currentPrice, 4),
      totalCostBasis: round(position.totalCostBasis || 0),
      averageCostBasis: roundNullable(position.averageCostBasis, 4),
      totalDividendsReceived: round(position.totalDividendsReceived || 0),
      dividendYieldOnCost: roundNullable(position.dividendYieldOnCost, 2),
      unrealizedPnL: roundNullable(position.unrealizedPnL),
      unrealizedPnLPercent: roundNullable(position.unrealizedPnLPercent),
      allocationPercent: roundNullable(
        totals.totalValue > 0 && position.currentValue !== null
          ? (position.currentValue / totals.totalValue) * 100
          : 0
      ),
      targetAllocationPercent: roundNullable(
        targetsBySymbol.has(position.symbol)
          ? targetsBySymbol.get(position.symbol)
          : position.targetAllocationPercent,
        2
      )
    }));

    positions.sort((left, right) => {
      const rightValue = right.currentValue || 0;
      const leftValue = left.currentValue || 0;

      if (rightValue !== leftValue) {
        return rightValue - leftValue;
      }

      return left.symbol.localeCompare(right.symbol);
    });

    return positions;
  }

  static async getRebalancePlan(userId, options = {}) {
    const positions = await this.getPositions(userId, options);
    const preferences = await this.getPreferences(userId);
    const totalValue = positions.reduce((sum, position) => sum + (position.currentValue || 0), 0);
    const targetPositions = positions.filter(position => position.targetAllocationPercent !== null && position.targetAllocationPercent !== undefined);
    const rawTargetPercent = targetPositions.reduce((sum, position) => sum + (position.targetAllocationPercent || 0), 0);

    // Only combine complete, disjoint mandates. Shared symbols have one saved
    // target and cannot reliably be attributed to either account.
    const accounts = new Map();
    for (const row of positions) {
      if (row.accountIdentifiers?.length !== 1 || row.currentValue == null) continue;
      const id = row.accountIdentifiers[0];
      const group = accounts.get(id) || { value: 0, target: 0 };
      group.value += row.currentValue;
      group.target += row.targetAllocationPercent || 0;
      accounts.set(id, group);
    }
    const mandates = [...accounts.values()].filter(group => group.target > 0);
    const combined = mandates.length > 1 && positions.every(row =>
      row.accountIdentifiers?.length === 1 && row.currentValue != null
    ) && mandates.every(group => group.value > 0 && Math.abs(group.target - 100) < 0.01);

    const rebalancePositions = positions.map(position => {
      const actualPercent = totalValue > 0 && position.currentValue !== null
        ? (position.currentValue / totalValue) * 100
        : 0;

      let normalizedTargetPercent = null;
      let driftPercent = null;
      let targetValue = null;
      let valueDelta = null;
      let shareDelta = null;
      let action = 'hold';

      if (position.targetAllocationPercent !== null && position.targetAllocationPercent !== undefined && rawTargetPercent > 0) {
        const mandate = combined && accounts.get(position.accountIdentifiers[0]);
        targetValue = mandate
          ? mandate.value * position.targetAllocationPercent / 100
          : totalValue * position.targetAllocationPercent / rawTargetPercent;
        normalizedTargetPercent = totalValue > 0
          ? 100 * targetValue / totalValue
          : 100 * position.targetAllocationPercent / rawTargetPercent;
        valueDelta = targetValue - (position.currentValue || 0);
        driftPercent = actualPercent - normalizedTargetPercent;

        if (position.currentPrice && position.currentPrice > 0) {
          shareDelta = valueDelta / position.currentPrice;
        }

        if (valueDelta > 0.01) {
          action = 'buy';
        } else if (valueDelta < -0.01) {
          action = 'sell';
        }
      }

      return {
        ...position,
        actualAllocationPercent: round(actualPercent),
        normalizedTargetPercent: roundNullable(normalizedTargetPercent),
        driftPercent: roundNullable(driftPercent),
        targetValue: roundNullable(targetValue),
        valueDelta: roundNullable(valueDelta),
        shareDelta: roundNullable(shareDelta, 4),
        action
      };
    });

    rebalancePositions.sort((left, right) => {
      return Math.abs(right.driftPercent || 0) - Math.abs(left.driftPercent || 0);
    });

    const targetedValue = rebalancePositions
      .filter(position => position.normalizedTargetPercent !== null)
      .reduce((sum, position) => sum + (position.currentValue || 0), 0);

    return {
      totalValue: round(totalValue),
      targetCoveragePercent: round(totalValue > 0 ? (targetedValue / totalValue) * 100 : 0),
      targetTotalPercent: combined ? 100 : round(rawTargetPercent),
      account_weighted_targets: combined,
      driftThresholdPercent: preferences.driftThresholdPercent,
      positions: rebalancePositions
    };
  }

  static async getPerformance(userId, options = {}) {
    const accounts = normalizeAccounts(options.accounts);
    const explicit_range = parseReportDateRange(options);
    const resolved_range = explicit_range || getPeriodRange(options.period);
    const key = `performance:${userId}:${JSON.stringify({
      resolved_range,
      accounts,
      benchmark: options.benchmark ? normalizeSymbol(options.benchmark) : 'default',
      period: String(options.period || DEFAULT_PERIOD).toUpperCase(),
      waitForHistory: options.waitForHistory === true
    })}`;
    return coalescePortfolio(key, () => this._getPerformance(userId, options));
  }

  static async _getPerformance(userId, options = {}) {
    const preferences = await this.getPreferences(userId);
    const benchmark = normalizeSymbol(options.benchmark || preferences.defaultBenchmarkSymbol);
    const accounts = normalizeAccounts(options.accounts);
    const explicit_range = parseReportDateRange(options);
    const { period, startDate, endDate } = explicit_range
      ? { period: options.period || 'custom', startDate: explicit_range.start_date, endDate: explicit_range.end_date }
      : getPeriodRange(options.period);
    const components = (await this._getPositionComponents(userId, accounts))
      .filter(c => !c.effectiveDate || c.effectiveDate <= endDate);
    const symbols = [...new Set(components.map(component => component.symbol))];
    const cryptoSymbols = new Set(components.filter(c => c.instrumentType === 'crypto').map(c => c.symbol));
    const historyStarts = new Map(symbols.map(symbol => {
      const first = components.filter(c => c.symbol === symbol).map(c => c.effectiveDate || startDate).sort()[0];
      return [symbol, first > startDate ? first : startDate];
    }));
    const trackedHistoryKey = symbol => {
      const ticker = symbol.startsWith('crypto:') ? symbol.slice(7) : symbol;
      return historyKey(symbol, symbol === benchmark ? startDate : (historyStarts.get(ticker) || startDate), endDate, userId);
    };
    const trackedHistorySymbols = [benchmark, ...symbols.map(s => priceCacheKey(s, cryptoSymbols.has(s) ? 'crypto' : 'stock'))];
    const historyRequestedAt = Date.now();

    // The series can never begin before the first holding, so there's no point
    // fetching price history earlier than that. This keeps deep windows (ALL/MAX)
    // bounded to the actual holding period instead of pulling decades of candles.
    const fetchStartDate = this._boundedFetchStart(startDate, components);

    const [benchmarkCandles, priceSeriesMap] = await Promise.all([
      this._getDailySeries(benchmark, startDate, endDate, userId, { background: options.waitForHistory !== true }),
      this._getPriceSeriesMap(symbols, startDate, endDate, userId, { background: options.waitForHistory !== true,
        cryptoSymbols, historyStarts })
    ]);

    // Partial baskets and missing sessions cannot support return comparisons.
    const {missingRanges}=require('./holdingsHistoryProvider');
    const calendarService=require('./exchangeCalendar');
    let metricCoverageIncomplete=components.length===0||components.some(c=>c.effectiveDate>startDate||!['stock','crypto'].includes(c.instrumentType||'stock'));
    const benchmarkCalendar=await calendarService.resolve(benchmark);
    metricCoverageIncomplete ||= missingRanges(benchmarkCandles,startDate,endDate,false,benchmarkCalendar).length>0;
    for(const symbol of symbols){
      const crypto=cryptoSymbols.has(symbol),calendar=crypto?null:await calendarService.resolve(symbol);
      metricCoverageIncomplete ||= missingRanges(priceSeriesMap.get(symbol)||[],startDate,endDate,crypto,calendar).length>0;
    }

    const canonicalDates = (benchmarkCandles.length > 0
      ? benchmarkCandles.map(candle => this._toDateString(candle.time))
      : this._buildDateUnion(priceSeriesMap))
      .filter(date => date >= startDate && date <= endDate);

    const priceIndexMap = new Map();
    for (const [symbol, candles] of priceSeriesMap.entries()) {
      priceIndexMap.set(symbol, this._buildSeriesIndex(candles));
    }

    const benchmarkIndex = this._buildSeriesIndex(benchmarkCandles);

    const series = [];
    let portfolioIndexLevel = 100;
    let firstBenchmarkClose = null;
    let previousBenchmarkIndex = null;
    let previousValues = null;
    let portfolioStarted = false;

    for (const date of canonicalDates) {
      const currentValues = new Map();
      let portfolioValue = 0;

      for (const component of components) {
        if (component.effectiveDate > date) {
          continue;
        }

        const candleValue = this._getIndexedClose(priceIndexMap.get(component.symbol), date);
        if (candleValue === null) {
          continue;
        }

        const value = component.shares * candleValue * component.valueMultiplier;
        currentValues.set(component, value);
        portfolioValue += value;
      }

      const benchmarkClose = this._getIndexedClose(benchmarkIndex, date);

      // Start the series once we have at least one priced position and a benchmark
      // close. The benchmark is anchored at this SAME observation so portfolio and
      // benchmark indices both begin at 100 on the same date — otherwise a benchmark
      // whose price history predates the first holding would be measured over a longer
      // window than the portfolio, overstating its return.
      if (!portfolioStarted) {
        if (currentValues.size === 0 || benchmarkClose === null) {
          continue;
        }
        portfolioStarted = true;
        firstBenchmarkClose = benchmarkClose;
      }

      // Time-weighted daily return: only positions held (and priced) on BOTH the
      // previous and current observation contribute to the day's return. Newly
      // added positions and newly available price feeds are folded into the base
      // without being booked as a gain, so contributions/late price history are
      // not mistaken for investment performance.
      let portfolioDailyReturn = null;
      if (previousValues !== null) {
        let baseValue = 0;
        let endValue = 0;
        for (const [component, value] of currentValues.entries()) {
          if (previousValues.has(component)) {
            baseValue += previousValues.get(component);
            endValue += value;
          }
        }
        if (baseValue > 0) {
          portfolioDailyReturn = (endValue - baseValue) / baseValue;
          portfolioIndexLevel *= 1 + portfolioDailyReturn;
        }
      }

      const portfolioIndex = portfolioIndexLevel;
      const benchmarkIndexed = benchmarkClose !== null && firstBenchmarkClose !== null
        ? (benchmarkClose / firstBenchmarkClose) * 100
        : null;
      const portfolioReturnPercent = portfolioIndex - 100;
      const benchmarkReturnPercent = benchmarkIndexed !== null ? benchmarkIndexed - 100 : null;

      const entry = {
        date,
        portfolioValue: round(portfolioValue),
        benchmarkValue: roundNullable(benchmarkClose),
        portfolioIndex: round(portfolioIndex),
        benchmarkIndex: roundNullable(benchmarkIndexed),
        portfolioReturnPercent: round(portfolioReturnPercent),
        benchmarkReturnPercent: roundNullable(benchmarkReturnPercent),
        relativeReturnPercent: benchmarkReturnPercent !== null
          ? roundNullable(portfolioReturnPercent - benchmarkReturnPercent)
          : null
      };

      if (portfolioDailyReturn !== null && Number.isFinite(portfolioDailyReturn)) {
        entry.portfolioDailyReturn = portfolioDailyReturn;
      }

      if (previousBenchmarkIndex !== null && previousBenchmarkIndex > 0 && benchmarkIndexed !== null) {
        entry.benchmarkDailyReturn = (benchmarkIndexed - previousBenchmarkIndex) / previousBenchmarkIndex;
      }

      previousBenchmarkIndex = benchmarkIndexed;
      previousValues = currentValues;
      series.push(entry);
    }

    const portfolioReturns = series
      .map(point => point.portfolioDailyReturn)
      .filter(value => Number.isFinite(value));
    const benchmarkReturns = series
      .map(point => point.benchmarkDailyReturn)
      .filter(value => Number.isFinite(value));

    const alignedReturnsLength = Math.min(portfolioReturns.length, benchmarkReturns.length);
    const alignedPortfolioReturns = portfolioReturns.slice(-alignedReturnsLength);
    const alignedBenchmarkReturns = benchmarkReturns.slice(-alignedReturnsLength);

    const totalReturnDecimal = series.length > 0
      ? (series[series.length - 1].portfolioIndex / 100) - 1
      : 0;
    const benchmarkReturnDecimal = series.length > 0
      ? (series[series.length - 1].benchmarkIndex / 100) - 1
      : 0;
    const annualizedReturn = annualizeReturn(totalReturnDecimal, series.length);
    const benchmarkAnnualizedReturn = annualizeReturn(benchmarkReturnDecimal, series.length);
    const volatility = calculateAnnualizedVolatility(portfolioReturns);
    const benchmarkVolatility = calculateAnnualizedVolatility(benchmarkReturns);
    const sharpeRatio = volatility > 0 ? annualizedReturn / volatility : 0;
    const beta = calculateBeta(alignedPortfolioReturns, alignedBenchmarkReturns);
    const alpha = annualizedReturn - (beta * benchmarkAnnualizedReturn);
    const maxDrawdown = calculateMaxDrawdown(series.map(point => point.portfolioIndex));

    return {
      period,
      startDate,
      endDate,
      benchmark,
      historyUpdating: trackedHistorySymbols.some(symbol =>
        inFlightPortfolioComputations.has(trackedHistoryKey(symbol)) ||
        (historyRefreshAfter.get(trackedHistoryKey(symbol)) || 0) - HISTORY_RETRY_MS >= historyRequestedAt),
      historyMissingSymbols: symbols.filter(symbol => !(priceSeriesMap.get(symbol)?.length)),
      historyIncomplete: metricCoverageIncomplete || trackedHistorySymbols.some(symbol => incompleteHistory.has(trackedHistoryKey(symbol))),
      metricsAvailable: !metricCoverageIncomplete,
      metrics: {
        totalReturnPercent: metricCoverageIncomplete ? null : round(totalReturnDecimal * 100),
        benchmarkReturnPercent: metricCoverageIncomplete ? null : round(benchmarkReturnDecimal * 100),
        annualizedReturnPercent: metricCoverageIncomplete ? null : round(annualizedReturn * 100),
        benchmarkAnnualizedReturnPercent: metricCoverageIncomplete ? null : round(benchmarkAnnualizedReturn * 100),
        volatilityPercent: metricCoverageIncomplete ? null : round(volatility * 100),
        benchmarkVolatilityPercent: metricCoverageIncomplete ? null : round(benchmarkVolatility * 100),
        sharpeRatio: metricCoverageIncomplete ? null : round(sharpeRatio, 3),
        beta: metricCoverageIncomplete ? null : round(beta, 3),
        alphaPercent: metricCoverageIncomplete ? null : round(alpha * 100),
        maxDrawdownPercent: metricCoverageIncomplete ? null : round(maxDrawdown * 100)
      },
      series: metricCoverageIncomplete ? [] : series
    };
  }

  /**
   * Build retirement-planning return assumptions from the user's currently
   * tracked portfolio. Returns are time-weighted so newly added lots are
   * treated as external cash flows instead of investment gains.
   */
  static async getHistoricalReturnScenarios(userId, options = {}) {
    const accounts = normalizeAccounts(options.accounts);
    const [positions, components] = await Promise.all([
      this.getPositions(userId, { accounts }),
      this._getPositionComponents(userId, accounts)
    ]);
    const totalPortfolioValue = positions.reduce(
      (sum, position) => sum + Math.max(0, Number(position.currentValue) || 0),
      0
    );

    if (totalPortfolioValue <= 0 || components.length === 0) {
      return [];
    }

    const longestRange = getPeriodRange('10Y');
    const symbols = [...new Set(components.map(component => component.symbol))];
    const [priceSeriesMap, dividends] = await Promise.all([
      this._getPriceSeriesMap(
        symbols,
        longestRange.startDate,
        longestRange.endDate,
        userId,
        { allowFullHistory: true }
      ),
      this._getRecordedDividendsForRange(
        userId,
        accounts,
        longestRange.startDate,
        longestRange.endDate
      )
    ]);
    const scenarios = [];

    for (const periodYears of [1, 5, 10]) {
      const range = getPeriodRange(`${periodYears}Y`);
      const requestedDays = Math.max(
        1,
        (new Date(`${range.endDate}T00:00:00.000Z`) - new Date(`${range.startDate}T00:00:00.000Z`))
          / 86_400_000
      );
      const expectedTradingDays = Math.max(1, Math.floor(requestedDays * (5 / 7)));
      const qualifyingSymbols = new Set();
      const seriesBySymbol = {};

      for (const [symbol, candles] of priceSeriesMap.entries()) {
        const normalized = (candles || [])
          .map(candle => ({
            date: this._normalizeDateValue(candle.time),
            close: Number(candle.close)
          }))
          .filter(candle => (
            candle.date >= range.startDate
            && candle.date <= range.endDate
            && Number.isFinite(candle.close)
            && candle.close > 0
          ))
          .sort((left, right) => left.date.localeCompare(right.date));

        if (normalized.length < 2) continue;
        const symbolCoveredDays = (
          new Date(`${normalized[normalized.length - 1].date}T00:00:00.000Z`)
          - new Date(`${normalized[0].date}T00:00:00.000Z`)
        ) / 86_400_000;
        const symbolTimeCoverage = (symbolCoveredDays / requestedDays) * 100;
        const symbolObservationCoverage = (normalized.length / expectedTradingDays) * 100;
        if (Math.min(symbolTimeCoverage, symbolObservationCoverage) < 80) continue;

        qualifyingSymbols.add(symbol);
        seriesBySymbol[symbol] = normalized;
      }

      const coveredPortfolioValue = positions
        .filter(position => qualifyingSymbols.has(position.symbol))
        .reduce((sum, position) => sum + Math.max(0, Number(position.currentValue) || 0), 0);
      const valueCoveragePercent = (coveredPortfolioValue / totalPortfolioValue) * 100;
      if (valueCoveragePercent < 80) continue;

      const coveredComponents = components
        .filter(component => qualifyingSymbols.has(component.symbol))
        .map(component => ({
          symbol: component.symbol,
          shares: component.shares,
          value_multiplier: component.valueMultiplier,
          effective_date: component.effectiveDate
        }));
      const coveredDividends = dividends.filter(dividend => (
        qualifyingSymbols.has(dividend.symbol)
        && dividend.payment_date >= range.startDate
        && dividend.payment_date <= range.endDate
      ));
      const performance = calculateTimeWeightedReturn({
        components: coveredComponents,
        price_series_by_symbol: seriesBySymbol,
        dividends: coveredDividends,
        start_date: range.startDate,
        end_date: range.endDate
      });

      if (!performance) continue;
      const coveredDays = (
        new Date(`${performance.data_end}T00:00:00.000Z`)
        - new Date(`${performance.data_start}T00:00:00.000Z`)
      ) / 86_400_000;
      const timeCoveragePercent = Math.min(100, (coveredDays / requestedDays) * 100);
      const observationCoveragePercent = Math.min(
        100,
        (performance.observation_count / expectedTradingDays) * 100
      );
      const effectiveTimeCoveragePercent = Math.min(
        timeCoveragePercent,
        observationCoveragePercent
      );
      if (effectiveTimeCoveragePercent < 80) continue;

      scenarios.push({
        key: `historical_${periodYears}y`,
        label: `Historical ${periodYears}-year`,
        source: 'historical',
        period_years: periodYears,
        annual_return_percent: performance.annual_return_percent,
        total_return_percent: performance.total_return_percent,
        data_start: performance.data_start,
        data_end: performance.data_end,
        observation_count: performance.observation_count,
        time_coverage_percent: round(effectiveTimeCoveragePercent),
        portfolio_value_coverage_percent: round(Math.min(100, valueCoveragePercent)),
        includes_recorded_dividends: coveredDividends.length > 0
      });
    }

    return scenarios;
  }

  static async getAlertSummary(userId, options = {}) {
    const preferences = await this.getPreferences(userId);
    const [rebalance, performance, recentAlerts] = await Promise.all([
      this.getRebalancePlan(userId, options),
      this.getPerformance(userId, { ...options, period: '6M' }),
      this._getRecentPortfolioAlerts(userId)
    ]);

    const activeConditions = [];

    for (const position of rebalance.positions) {
      if (position.driftPercent === null || Math.abs(position.driftPercent) < preferences.driftThresholdPercent) {
        continue;
      }

      activeConditions.push({
        category: 'allocation_drift',
        symbol: position.symbol,
        message: `${position.symbol} is ${Math.abs(position.driftPercent).toFixed(2)}% ${position.driftPercent > 0 ? 'above' : 'below'} target.`,
        driftPercent: round(position.driftPercent),
        targetAllocationPercent: roundNullable(position.normalizedTargetPercent),
        actualAllocationPercent: roundNullable(position.actualAllocationPercent),
        thresholdPercent: round(preferences.driftThresholdPercent),
        action: position.action
      });
    }

    if (!performance.historyUpdating && !performance.historyIncomplete && !performance.historyMissingSymbols?.length && performance.metrics.maxDrawdownPercent >= preferences.drawdownThresholdPercent) {
      activeConditions.push({
        category: 'drawdown',
        symbol: 'Portfolio',
        message: `Drawdown is ${performance.metrics.maxDrawdownPercent.toFixed(2)}% over the last 6 months.`,
        maxDrawdownPercent: round(performance.metrics.maxDrawdownPercent),
        thresholdPercent: round(preferences.drawdownThresholdPercent)
      });
    }

    return {
      alertsEnabled: preferences.alertsEnabled,
      driftThresholdPercent: round(preferences.driftThresholdPercent),
      drawdownThresholdPercent: round(preferences.drawdownThresholdPercent),
      activeConditions,
      recentAlerts,
      lastEvaluatedAt: new Date().toISOString()
    };
  }

  static async createDailySnapshotsForUser(userId, snapshotDate = null) {
    const effectiveDate = snapshotDate || new Date().toISOString().split('T')[0];
    const accountsResult = await db.query(
      `SELECT account_identifier
       FROM user_accounts
       WHERE user_id = $1
         AND account_identifier IS NOT NULL
         AND account_identifier != ''
       ORDER BY is_primary DESC, account_name ASC`,
      [userId]
    );

    const snapshots = [];
    const allAccountsOverview = await this.getOverview(userId, {});
    await this._upsertSnapshotRow(userId, null, effectiveDate, allAccountsOverview);
    snapshots.push({ accountIdentifier: null, snapshotDate: effectiveDate });

    for (const row of accountsResult.rows) {
      const accountIdentifier = row.account_identifier;
      const overview = await this.getOverview(userId, { accounts: accountIdentifier });
      await this._upsertSnapshotRow(userId, accountIdentifier, effectiveDate, overview);
      snapshots.push({ accountIdentifier, snapshotDate: effectiveDate });
    }

    try {
      await DcaReminderService.evaluateDueReminder(userId, { referenceDate: effectiveDate });
    } catch (error) {
      console.warn('[PORTFOLIO] Daily DCA reminder evaluation failed:', error.message);
    }

    return {
      userId,
      snapshotDate: effectiveDate,
      snapshotsCreated: snapshots.length,
      snapshots
    };
  }

  static async createDailySnapshotsForAllUsers(snapshotDate = null) {
    const effectiveDate = snapshotDate || new Date().toISOString().split('T')[0];
    const usersResult = await db.query(
      `SELECT id
       FROM users
       ORDER BY created_at ASC`,
    );

    // Portfolio is a Pro feature: only snapshot users who are currently Pro
    // (every user counts as Pro when billing is disabled).
    const proUserIds = new Set(await TierService.filterProUserIds(usersResult.rows.map(row => row.id)));

    const results = [];
    for (const row of usersResult.rows.filter(r => proUserIds.has(String(r.id)))) {
      try {
        results.push(await this.createDailySnapshotsForUser(row.id, effectiveDate));
      } catch (error) {
        results.push({
          userId: row.id,
          snapshotDate: effectiveDate,
          error: error.message
        });
      }
    }

    return {
      snapshotDate: effectiveDate,
      usersProcessed: results.length,
      results
    };
  }

  static async backfillSnapshotsForUser(userId, options = {}) {
    const days = Math.max(1, Math.min(Number(options.days) || 365, 3650));
    const endDate = new Date();
    const startDate = new Date(endDate);
    startDate.setDate(startDate.getDate() - (days - 1));

    const accountsResult = await db.query(
      `SELECT account_identifier
       FROM user_accounts
       WHERE user_id = $1
         AND account_identifier IS NOT NULL
         AND account_identifier != ''
       ORDER BY is_primary DESC, account_name ASC`,
      [userId]
    );

    const snapshotsCreated = [];
    const accountIdentifiers = [null, ...accountsResult.rows.map(row => row.account_identifier)];

    for (const accountIdentifier of accountIdentifiers) {
      const performance = await this.getPerformance(userId, {
        accounts: accountIdentifier || undefined,
        period: `${days}D_INTERNAL`,
        waitForHistory: true
      });
      if (performance.historyUpdating || performance.historyIncomplete) continue;
      const currentOverview = await this.getOverview(userId, {
        accounts: accountIdentifier || undefined
      });

      const latestPoint = performance.series[performance.series.length - 1];
      if (!latestPoint || !latestPoint.portfolioIndex || !currentOverview.totalValue) {
        continue;
      }

      const latestIndex = latestPoint.portfolioIndex;
      const currentValue = currentOverview.totalValue;

      for (const point of performance.series) {
        if (!point.date || !point.portfolioIndex) {
          continue;
        }

        const inferredValue = latestIndex > 0
          ? (currentValue * point.portfolioIndex) / latestIndex
          : currentValue;

        await this._upsertSnapshotRow(userId, accountIdentifier, point.date, {
          totalValue: inferredValue,
          totalCostBasis: currentOverview.totalCostBasis,
          positionCount: currentOverview.positionCount
        });

        snapshotsCreated.push({
          accountIdentifier,
          snapshotDate: point.date
        });
      }
    }

    return {
      userId,
      days,
      snapshotsCreated: snapshotsCreated.length
    };
  }

  static async evaluateAlerts(userId, options = {}) {
    const preferences = await this.getPreferences(userId);
    const alerts = [];

    try {
      const dcaAlert = await DcaReminderService.evaluateDueReminder(userId);
      if (dcaAlert) {
        alerts.push(dcaAlert);
      }
    } catch (error) {
      console.warn('[PORTFOLIO] DCA reminder evaluation failed:', error.message);
    }

    if (!preferences.alertsEnabled) {
      return alerts;
    }

    const [rebalance, performance] = await Promise.all([
      this.getRebalancePlan(userId, options),
      this.getPerformance(userId, { ...options, period: '6M' })
    ]);

    for (const position of rebalance.positions) {
      if (position.driftPercent === null || Math.abs(position.driftPercent) < preferences.driftThresholdPercent) {
        continue;
      }

      const direction = position.driftPercent > 0 ? 'above' : 'below';
      const message = `${position.symbol} drifted ${Math.abs(position.driftPercent).toFixed(2)}% ${direction} target allocation.`;
      const alertKey = `drift:${position.symbol}:${preferences.driftThresholdPercent}`;
      const created = await this._createPortfolioAlert(userId, alertKey, position.symbol, message, {
        alert_key: alertKey,
        category: 'allocation_drift',
        drift_percent: position.driftPercent,
        target_allocation_percent: position.normalizedTargetPercent,
        actual_allocation_percent: position.actualAllocationPercent
      });

      if (created) {
        alerts.push(created);
      }
    }

    if (!performance.historyUpdating && !performance.historyIncomplete && !performance.historyMissingSymbols?.length && performance.metrics.maxDrawdownPercent >= preferences.drawdownThresholdPercent) {
      const alertKey = `drawdown:${preferences.drawdownThresholdPercent}`;
      const message = `Portfolio drawdown reached ${performance.metrics.maxDrawdownPercent.toFixed(2)}% over the last 6 months.`;
      const created = await this._createPortfolioAlert(userId, alertKey, 'Portfolio', message, {
        alert_key: alertKey,
        category: 'drawdown',
        max_drawdown_percent: performance.metrics.maxDrawdownPercent,
        threshold_percent: preferences.drawdownThresholdPercent
      });

      if (created) {
        alerts.push(created);
      }
    }

    return alerts;
  }

  static async _createPortfolioAlert(userId, alertKey, symbol, message, metadata) {
    if (await notificationsTableExists()) {
      const existing = await db.query(
        `SELECT id
         FROM notifications
         WHERE user_id = $1
           AND type = 'portfolio_alert'
           AND data->>'alert_key' = $2
           AND created_at > NOW() - INTERVAL '1 day'
         LIMIT 1`,
        [userId, alertKey]
      );

      if (existing.rows.length > 0) {
        return null;
      }
    }

    const payload = {
      symbol,
      message,
      ...metadata
    };

    await NotificationService.sendSSENotification(userId, {
      type: 'portfolio_alert',
      data: payload,
      timestamp: new Date().toISOString()
    });
    await NotificationService.saveNotification(userId, 'portfolio_alert', payload);

    return payload;
  }

  static async _getRecentPortfolioAlerts(userId, limit = 5) {
    if (!await notificationsTableExists()) {
      return [];
    }

    const result = await db.query(
      `SELECT
         id,
         read,
         created_at,
         COALESCE(data->>'category', 'portfolio') AS category,
         COALESCE(data->>'symbol', 'Portfolio') AS symbol,
         COALESCE(data->>'message', 'Portfolio alert') AS message,
         data->>'drift_percent' AS drift_percent,
         data->>'max_drawdown_percent' AS max_drawdown_percent,
         data->>'threshold_percent' AS threshold_percent
       FROM notifications
       WHERE user_id = $1
         AND type = 'portfolio_alert'
       ORDER BY created_at DESC
       LIMIT $2`,
      [userId, limit]
    );

    return result.rows.map(row => ({
      id: row.id,
      isRead: row.read === true,
      createdAt: row.created_at,
      category: row.category,
      symbol: row.symbol,
      message: row.message,
      driftPercent: row.drift_percent !== null ? parseFloat(row.drift_percent) : null,
      maxDrawdownPercent: row.max_drawdown_percent !== null ? parseFloat(row.max_drawdown_percent) : null,
      thresholdPercent: row.threshold_percent !== null ? parseFloat(row.threshold_percent) : null
    }));
  }

  static async _upsertSnapshotRow(userId, accountIdentifier, snapshotDate, overview) {
    const normalizedAccount = accountIdentifier || null;
    const params = [
      userId,
      snapshotDate,
      round(overview.totalValue || 0) || 0,
      round(overview.totalCostBasis || 0) || 0,
      parseInt(overview.positionCount || 0, 10) || 0
    ];

    if (normalizedAccount === null) {
      await db.query(
        `INSERT INTO portfolio_snapshots (
           user_id,
           account_identifier,
           snapshot_date,
           portfolio_value,
           cost_basis,
           position_count,
           updated_at
         )
         VALUES ($1, NULL, $2, $3, $4, $5, CURRENT_TIMESTAMP)
         ON CONFLICT (user_id, snapshot_date) WHERE account_identifier IS NULL
         DO UPDATE SET
           portfolio_value = EXCLUDED.portfolio_value,
           cost_basis = EXCLUDED.cost_basis,
           position_count = EXCLUDED.position_count,
           updated_at = CURRENT_TIMESTAMP`,
        params
      );
      return;
    }

    await db.query(
      `INSERT INTO portfolio_snapshots (
         user_id,
         account_identifier,
         snapshot_date,
         portfolio_value,
         cost_basis,
         position_count,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, account_identifier, snapshot_date) WHERE account_identifier IS NOT NULL
       DO UPDATE SET
         portfolio_value = EXCLUDED.portfolio_value,
         cost_basis = EXCLUDED.cost_basis,
         position_count = EXCLUDED.position_count,
         updated_at = CURRENT_TIMESTAMP`,
      [userId, normalizedAccount, snapshotDate, params[2], params[3], params[4]]
    );
  }

  static async _getTradeDividendsBySymbol(userId) {
    const result = await db.query(
      `SELECT
         symbol,
         COALESCE(SUM(total_amount), 0) AS total_amount,
         MAX(payment_date) AS last_dividend_date
       FROM trade_dividends
       WHERE user_id = $1
       GROUP BY symbol`,
      [userId]
    );

    return result.rows.reduce((accumulator, row) => {
      accumulator[row.symbol] = {
        totalAmount: parseFloat(row.total_amount) || 0,
        lastDividendDate: row.last_dividend_date || null
      };
      return accumulator;
    }, {});
  }

  static async _getTargetsBySymbol(userId) {
    const map = new Map();
    if (!await portfolioTargetsTableExists()) {
      return map;
    }
    const result = await db.query(
      'SELECT symbol, target_allocation_percent FROM portfolio_targets WHERE user_id = $1',
      [userId]
    );
    for (const row of result.rows) {
      map.set(
        row.symbol,
        row.target_allocation_percent !== null ? parseFloat(row.target_allocation_percent) : null
      );
    }
    return map;
  }

  // Upsert (or clear, when percent is null/empty) the target allocation for a
  // symbol. Works for any position the user can see, not just manual holdings.
  static async setTarget(userId, symbol, targetAllocationPercent) {
    const normalizedSymbol = String(symbol || '').trim();
    if (!normalizedSymbol) {
      throw new Error('Symbol is required');
    }

    let percent = null;
    if (targetAllocationPercent !== null && targetAllocationPercent !== undefined && targetAllocationPercent !== '') {
      percent = parseFloat(targetAllocationPercent);
      if (Number.isNaN(percent) || percent < 0 || percent > 100) {
        throw new Error('Target allocation must be between 0 and 100');
      }
    }

    if (percent === null) {
      await db.query(
        'DELETE FROM portfolio_targets WHERE user_id = $1 AND symbol = $2',
        [userId, normalizedSymbol]
      );
    } else {
      await db.query(
        `INSERT INTO portfolio_targets (user_id, symbol, target_allocation_percent)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, symbol)
         DO UPDATE SET target_allocation_percent = EXCLUDED.target_allocation_percent, updated_at = NOW()`,
        [userId, normalizedSymbol, percent]
      );
    }

    // Keep the legacy holding column in sync so the holding detail view stays
    // consistent. No-op when the user has no holding row for this symbol.
    await db.query(
      'UPDATE investment_holdings SET target_allocation_percent = $3, updated_at = NOW() WHERE user_id = $1 AND symbol = $2',
      [userId, normalizedSymbol, percent]
    );

    return { symbol: normalizedSymbol, targetAllocationPercent: percent };
  }

  static async _getManualPositions(userId, accounts) {
    const params = [userId];
    const { clause } = buildAccountFilter('l.account_identifier', accounts, params, 2);
    const query = `
      SELECT
        h.id AS holding_id,
        h.symbol,
        h.notes,
        h.sector,
        h.target_allocation_percent,
        h.total_dividends_received,
        h.dividend_yield_on_cost,
        h.last_dividend_date,
        COALESCE(SUM(l.shares), 0) AS total_shares,
        COALESCE(SUM(l.total_cost), 0) AS total_cost_basis,
        CASE
          WHEN COALESCE(SUM(l.shares), 0) > 0 THEN COALESCE(SUM(l.total_cost), 0) / SUM(l.shares)
          ELSE NULL
        END AS average_cost_basis,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT l.account_identifier), NULL) AS account_identifiers,
        COUNT(l.id) AS lot_count,
        MIN(l.purchase_date) AS opened_at,
        BOOL_OR(l.source = 'plaid') AS has_plaid_lots
      FROM investment_holdings h
      JOIN investment_lots l
        ON l.holding_id = h.id
       AND l.user_id = h.user_id
      WHERE h.user_id = $1
      ${clause}
      GROUP BY
        h.id,
        h.symbol,
        h.notes,
        h.sector,
        h.target_allocation_percent,
        h.total_dividends_received,
        h.dividend_yield_on_cost,
        h.last_dividend_date
      HAVING COALESCE(SUM(l.shares), 0) > 0
    `;

    const result = await db.query(query, params);
    return result.rows.map(row => ({
      symbol: row.symbol,
      holdingId: row.holding_id,
      source: 'investment',
      notes: row.notes,
      sector: row.sector,
      targetAllocationPercent: row.target_allocation_percent !== null ? parseFloat(row.target_allocation_percent) : null,
      totalShares: parseFloat(row.total_shares) || 0,
      totalCostBasis: parseFloat(row.total_cost_basis) || 0,
      averageCostBasis: row.average_cost_basis !== null ? parseFloat(row.average_cost_basis) : null,
      totalDividendsReceived: parseFloat(row.total_dividends_received) || 0,
      dividendYieldOnCost: row.dividend_yield_on_cost !== null ? parseFloat(row.dividend_yield_on_cost) : null,
      lastDividendDate: row.last_dividend_date || null,
      accountIdentifiers: row.account_identifiers || [],
      lotCount: parseInt(row.lot_count, 10) || 0,
      openedAt: row.opened_at,
      hasPlaidLots: Boolean(row.has_plaid_lots)
    }));
  }

  static async _getTradePositions(userId, accounts) {
    const snapshots = (await db.query(`SELECT * FROM broker_portfolio_snapshots
      WHERE user_id=$1 AND broker_type IN ('trading212','etoro','okx','kraken','ig')`, [userId])).rows;
    const params = [userId];
    const { clause } = buildAccountFilter('t.account_identifier', accounts, params, 2);
    const query = `
      WITH trade_executions AS (
        SELECT
          t.id AS trade_id,
          t.symbol,
          t.side,
          t.quantity AS trade_quantity,
          t.entry_price,
          t.entry_time,
          t.account_identifier,
          t.broker,
          t.executions,
          t.instrument_type,
          t.contract_size,
          t.point_value,
          CASE
            WHEN t.instrument_type = 'future' THEN COALESCE(t.point_value, 1)
            WHEN t.instrument_type = 'option' THEN COALESCE(t.contract_size, 100)
            ELSE 1
          END AS cost_multiplier,
          COALESCE(
            (
              SELECT SUM(
                CASE
                  WHEN exec->>'entryPrice' IS NOT NULL OR exec->>'exitPrice' IS NOT NULL OR exec->>'entryTime' IS NOT NULL THEN
                    CASE
                      WHEN exec->>'exitPrice' IS NULL THEN
                        CASE WHEN t.side = 'long' THEN (exec->>'quantity')::numeric ELSE -(exec->>'quantity')::numeric END
                      ELSE 0
                    END
                  WHEN COALESCE(exec->>'action', exec->>'side', '') IN ('buy', 'long') THEN (exec->>'quantity')::numeric
                  WHEN COALESCE(exec->>'action', exec->>'side', '') IN ('sell', 'short') THEN -(exec->>'quantity')::numeric
                  ELSE 0
                END
              )
              FROM jsonb_array_elements(COALESCE(t.executions, '[]'::jsonb)) AS exec
              WHERE exec->>'quantity' IS NOT NULL
            ),
            t.quantity
          ) AS net_position
        FROM trades t
        WHERE t.user_id = $1
          AND t.exit_price IS NULL
          AND t.side = 'long'
          AND NOT EXISTS(SELECT 1 FROM broker_portfolio_snapshots bs
            WHERE bs.user_id=t.user_id AND bs.broker_type=t.broker
              AND bs.account_identifier=t.account_identifier)
          ${clause}
      )
      SELECT
        symbol,
        COALESCE(SUM(net_position), 0) AS total_shares,
        COALESCE(SUM(net_position * COALESCE(entry_price, 0) * cost_multiplier), 0) AS total_cost_basis,
        CASE
          WHEN COALESCE(SUM(net_position), 0) > 0 THEN COALESCE(SUM(net_position * COALESCE(entry_price, 0) * cost_multiplier), 0) / SUM(net_position)
          ELSE NULL
        END AS average_cost_basis,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT account_identifier), NULL) AS account_identifiers,
        STRING_AGG(DISTINCT broker, ', ') AS brokers,
        COUNT(*) AS trade_count,
        MIN(entry_time) AS opened_at,
        instrument_type,
        MAX(contract_size) AS contract_size,
        MAX(point_value) AS point_value
      FROM trade_executions
      GROUP BY symbol, instrument_type
      HAVING COALESCE(SUM(net_position), 0) > 0
    `;

    const result = await db.query(query, params);
    const derived = result.rows.map(row => ({
      symbol: row.symbol,
      holdingId: null,
      source: 'trades',
      notes: null,
      sector: null,
      targetAllocationPercent: null,
      totalShares: parseFloat(row.total_shares) || 0,
      totalCostBasis: parseFloat(row.total_cost_basis) || 0,
      averageCostBasis: row.average_cost_basis !== null ? parseFloat(row.average_cost_basis) : null,
      totalDividendsReceived: 0,
      dividendYieldOnCost: null,
      lastDividendDate: null,
      accountIdentifiers: row.account_identifiers || [],
      lotCount: parseInt(row.trade_count, 10) || 0,
      openedAt: row.opened_at,
      brokers: row.brokers,
      instrumentType: row.instrument_type || 'stock',
      contractSize: row.contract_size !== null ? parseFloat(row.contract_size) : null,
      pointValue: row.point_value !== null ? parseFloat(row.point_value) : null
    }));
    return [...derived, ...await require('./brokerSync/portfolioSnapshot').snapshotPositions(snapshots, accounts)];
  }

  static _mergePositions(manualPositions, tradePositions, tradeDividendsBySymbol) {
    const bySymbol = new Map();

    const upsert = (position) => {
      const identity = `${position.instrumentType || 'stock'}:${position.symbol}`;
      const existing = bySymbol.get(identity);
      if (!existing) {
        bySymbol.set(identity, {
          ...position,
          accountIdentifiers: [...new Set(position.accountIdentifiers || [])],
          instrumentType: position.instrumentType || 'stock',
          contractSize: position.contractSize || null,
          pointValue: position.pointValue || null
        });
        return;
      }

      // Preserve the sum of broker valuations when the same asset is held
      // at multiple brokers. A component without a dated quote requires the
      // normal market-price fallback for the whole combined position.
      const existingQuoteDate = Date.parse(existing.brokerPriceAsOf);
      const incomingQuoteDate = Date.parse(position.brokerPriceAsOf);
      if (Number.isFinite(existing.brokerCurrentPrice) && Number.isFinite(position.brokerCurrentPrice) &&
          Number.isFinite(existingQuoteDate) && Number.isFinite(incomingQuoteDate) &&
          existing.totalShares + position.totalShares > 0) {
        existing.brokerCurrentPrice = (existing.totalShares * existing.brokerCurrentPrice +
          position.totalShares * position.brokerCurrentPrice) / (existing.totalShares + position.totalShares);
        // Freshness reflects the oldest component of a blended valuation.
        existing.brokerPriceAsOf = new Date(Math.min(existingQuoteDate, incomingQuoteDate)).toISOString();
      } else {
        existing.brokerCurrentPrice = null;
        existing.brokerPriceAsOf = null;
      }
      existing.totalShares += position.totalShares;
      existing.totalCostBasis += position.totalCostBasis;
      existing.averageCostBasis = existing.totalShares > 0
        ? existing.totalCostBasis / existing.totalShares
        : null;
      existing.totalDividendsReceived += position.totalDividendsReceived || 0;
      existing.dividendYieldOnCost = existing.totalCostBasis > 0
        ? (existing.totalDividendsReceived / existing.totalCostBasis) * 100
        : null;
      existing.accountIdentifiers = [...new Set([...(existing.accountIdentifiers || []), ...(position.accountIdentifiers || [])])];
      existing.sourceSymbols = [...new Set([...(existing.sourceSymbols || [existing.symbol]), ...(position.sourceSymbols || [position.symbol])])];
      if (position.name) existing.name = position.name;
      existing.lotCount += position.lotCount || 0;
      existing.openedAt = [existing.openedAt, position.openedAt].filter(Boolean).sort()[0] || existing.openedAt;
      existing.source = existing.source === position.source ? existing.source : 'mixed';
      existing.brokers = [existing.brokers, position.brokers].filter(Boolean).join(', ') || null;
      existing.includesOpenTrades = existing.includesOpenTrades || position.source === 'trades';
      existing.hasPlaidLots = existing.hasPlaidLots || Boolean(position.hasPlaidLots);

      if (!existing.holdingId && position.holdingId) {
        existing.holdingId = position.holdingId;
      }
      if (!existing.sector && position.sector) {
        existing.sector = position.sector;
      }
      if (existing.targetAllocationPercent === null && position.targetAllocationPercent !== null) {
        existing.targetAllocationPercent = position.targetAllocationPercent;
      }
    };

    for (const manualPosition of manualPositions) {
      upsert({
        ...manualPosition,
        includesOpenTrades: false
      });
    }

    for (const tradePosition of tradePositions) {
      const dividendRows = [...new Set([tradePosition.symbol, ...(tradePosition.sourceSymbols || [])])]
        .map(symbol => tradeDividendsBySymbol[symbol]).filter(Boolean);
      const dividendData = dividendRows.length ? {
        totalAmount: dividendRows.reduce((sum, row) => sum + row.totalAmount, 0),
        lastDividendDate: dividendRows.map(row => row.lastDividendDate).filter(Boolean).sort().at(-1)
      } : null;
      upsert({
        ...tradePosition,
        totalDividendsReceived: (tradePosition.totalDividendsReceived || 0) + (dividendData?.totalAmount || 0),
        lastDividendDate: dividendData?.lastDividendDate || tradePosition.lastDividendDate,
        dividendYieldOnCost: tradePosition.totalCostBasis > 0 && dividendData?.totalAmount
          ? (dividendData.totalAmount / tradePosition.totalCostBasis) * 100
          : tradePosition.dividendYieldOnCost,
        includesOpenTrades: true
      });
    }

    return Array.from(bySymbol.values());
  }

  // Applies cached prices to positions WITHOUT blocking on the market-data
  // API. We read whatever is already in price_monitoring (regardless of age)
  // so the page can render immediately, flag any position whose quote is
  // missing or stale, and kick off a non-blocking background refresh for those
  // symbols. The frontend polls afterward to stream in the updated prices.
  // This is what keeps the Holdings tab fast even for large portfolios that
  // would otherwise serialize behind Finnhub's rate limit.
  static async _applyCurrentPrices(userId, positions) {
    if (!positions || positions.length === 0) {
      return;
    }

    const symbols = [...new Set(positions.flatMap(position => [position.symbol, priceCacheKey(position.symbol, position.instrumentType)]))];
    const cacheResult = await db.query(
      `SELECT symbol, current_price, last_updated, data_source, quote_session, timestamp_kind
       FROM price_monitoring
       WHERE symbol = ANY($1)`,
      [symbols]
    );

    const now = Date.now();
    const cachedPrices = new Map();
    for (const row of cacheResult.rows) {
      const price = parseFloat(row.current_price);
      cachedPrices.set(row.symbol, {
        ...row,
        price: Number.isFinite(price) ? price : null,
        updatedAt: row.last_updated ? new Date(row.last_updated) : null
      });
    }

    const symbolsNeedingRefresh = new Set();

    for (const position of positions) {
      const key = priceCacheKey(position.symbol, position.instrumentType);
      const row = cachedPrices.get(key) || cachedPrices.get(position.symbol);
      const cached = usablePriceRow(row, position.instrumentType) ? row : null;
      const brokerDate = position.brokerPriceAsOf ? new Date(position.brokerPriceAsOf) : null;
      // CFD snapshots represent invested equity per unit, not an underlying quote.
      const brokerEquity = position.instrumentType === 'cfd' || position.valuationKind==='broker_position';
      const useBroker = Number.isFinite(position.brokerCurrentPrice) &&
        Number.isFinite(brokerDate?.getTime()) &&
        (brokerEquity || !cached?.updatedAt || cached.updatedAt < brokerDate);
      const currentPrice = useBroker ? position.brokerCurrentPrice : (!brokerEquity && cached && cached.price !== null ? cached.price : null);
      const priceDate = useBroker ? brokerDate : (brokerEquity ? null : cached?.updatedAt);
      const ageMs = priceDate ? now - priceDate.getTime() : Infinity;
      const priceStale = currentPrice === null || ageMs > PRICE_FRESH_MS;

      if (priceStale && !brokerEquity) {
        symbolsNeedingRefresh.add(key);
      }

      const valueMultiplier = position.source === 'trades'
        ? (position.instrumentType === 'future'
          ? (position.pointValue || 1)
          : (position.instrumentType === 'option'
            ? (position.contractSize || 100)
            : 1))
        : 1;

      position.currentPrice = currentPrice;
      position.currentValue = currentPrice !== null
        ? position.totalShares * currentPrice * valueMultiplier
        : null;
      position.unrealizedPnL = position.currentValue !== null
        ? position.currentValue - position.totalCostBasis
        : null;
      position.unrealizedPnLPercent = position.currentValue !== null && position.totalCostBasis > 0
        ? (position.unrealizedPnL / position.totalCostBasis) * 100
        : null;
      position.dividendYieldOnCost = position.totalCostBasis > 0 && position.totalDividendsReceived > 0
        ? (position.totalDividendsReceived / position.totalCostBasis) * 100
        : position.dividendYieldOnCost;
      position.priceAsOf = priceDate ? priceDate.toISOString() : null;
      position.quoteSession = useBroker || brokerEquity ? null : cached?.quote_session || null;
      position.quoteTimestampKind=useBroker?(position.valuationTimestampKind||'observed'):cached?.timestamp_kind||'observed';
      position.quoteSource = useBroker ? (position.valuationSource||`Broker snapshot (${position.brokers || 'unknown'})`) : (brokerEquity ? null : cached?.data_source || null);
      position.priceStale = priceStale;
    }

    // Fire-and-forget: refresh stale/missing quotes in the background and let
    // the client poll for the results. Intentionally NOT awaited.
    if (symbolsNeedingRefresh.size > 0) {
      this._refreshPricesInBackground([...symbolsNeedingRefresh]);
    }
  }

  // Fetches fresh quotes for the given symbols off the request path and writes
  // them to price_monitoring. Deduplicated via inFlightPriceSymbols so the
  // several endpoints that load on the Holdings tab don't fetch the same
  // symbol multiple times concurrently. Chunked to respect the API rate limit.
  static _refreshPricesInBackground(symbols) {
    const toFetch = symbols.filter(symbol => !inFlightPriceSymbols.has(symbol));
    if (toFetch.length === 0) {
      return;
    }

    toFetch.forEach(symbol => inFlightPriceSymbols.add(symbol));

    // Detach from the caller so the HTTP response returns immediately.
    (async () => {
      // Lazy require avoids a circular dependency at module load time.
      const priceMonitoringService = require('./priceMonitoringService');
      const chunkSize = finnhub.maxCallsPerSecond || 1;

      try {
        for (let i = 0; i < toFetch.length; i += chunkSize) {
          const chunk = toFetch.slice(i, i + chunkSize);
          if (i > 0) {
            await new Promise(resolve => setTimeout(resolve, 1050));
          }
          await Promise.allSettled(
            chunk.map(key => priceMonitoringService.updateSymbolPrice(
              key.startsWith('crypto:') ? key.slice(7) : key,
              key.startsWith('crypto:') ? 'crypto' : 'stock'))
          );
        }
      } catch (error) {
        console.error(`[PORTFOLIO] Background price refresh failed: ${error.message}`);
      } finally {
        toFetch.forEach(symbol => inFlightPriceSymbols.delete(symbol));
      }
    })();
  }

  static _buildTotals(positions) {
    const totals = positions.reduce((accumulator, position) => {
      accumulator.totalValue += position.currentValue || 0;
      accumulator.totalCostBasis += position.totalCostBasis || 0;
      accumulator.totalDividends += position.totalDividendsReceived || 0;
      if (position.targetAllocationPercent !== null && position.targetAllocationPercent !== undefined) {
        accumulator.targetedValue += position.currentValue || 0;
      }
      return accumulator;
    }, {
      totalValue: 0,
      totalCostBasis: 0,
      totalDividends: 0,
      targetedValue: 0
    });

    totals.unrealizedPnL = totals.totalValue - totals.totalCostBasis;
    totals.unrealizedPnLPercent = totals.totalCostBasis > 0
      ? (totals.unrealizedPnL / totals.totalCostBasis) * 100
      : 0;
    totals.totalReturn = totals.unrealizedPnL + totals.totalDividends;
    totals.totalReturnPercent = totals.totalCostBasis > 0
      ? (totals.totalReturn / totals.totalCostBasis) * 100
      : 0;
    totals.targetCoveragePercent = totals.totalValue > 0
      ? (totals.targetedValue / totals.totalValue) * 100
      : 0;

    return totals;
  }

  static async _getPositionComponents(userId, accounts) {
    const [lotComponents, tradeComponents] = await Promise.all([
      this._getLotComponents(userId, accounts),
      this._getOpenTradeComponents(userId, accounts)
    ]);

    return [...lotComponents, ...tradeComponents].sort((left, right) => {
      return this._normalizeDateValue(left.effectiveDate).localeCompare(
        this._normalizeDateValue(right.effectiveDate)
      );
    });
  }

  static async _getRecordedDividendsForRange(userId, accounts, startDate, endDate) {
    const params = [userId, startDate, endDate];
    let accountClause = '';

    if (accounts.length > 0) {
      const filter = buildAccountFilter('l.account_identifier', accounts, params, 4);
      accountClause = `
        AND EXISTS (
          SELECT 1
          FROM investment_lots l
          WHERE l.holding_id = d.holding_id
            AND l.user_id = d.user_id
            ${filter.clause}
        )`;
    }

    const result = await db.query(
      `SELECT
         d.symbol,
         d.payment_date,
         d.total_amount
       FROM investment_dividends d
       WHERE d.user_id = $1
         AND d.payment_date BETWEEN $2 AND $3
         ${accountClause}
       ORDER BY d.payment_date ASC`,
      params
    );

    return result.rows.map(row => ({
      symbol: row.symbol,
      payment_date: this._normalizeDateValue(row.payment_date),
      total_amount: Number(row.total_amount) || 0
    }));
  }

  static async _getLotComponents(userId, accounts) {
    const params = [userId];
    const { clause } = buildAccountFilter('l.account_identifier', accounts, params, 2);
    const result = await db.query(
      `SELECT
         h.symbol,
         l.shares,
         l.purchase_date
       FROM investment_lots l
       JOIN investment_holdings h
         ON h.id = l.holding_id
       WHERE l.user_id = $1
       ${clause}`,
      params
    );

    return result.rows.map(row => ({
      symbol: row.symbol,
      shares: parseFloat(row.shares) || 0,
      effectiveDate: this._normalizeDateValue(row.purchase_date),
      valueMultiplier: 1
    }));
  }

  static async _getOpenTradeComponents(userId, accounts) {
    // Use the same authoritative broker snapshots as the displayed holdings.
    // Superseded trade rows must not resurrect renamed or delisted positions.
    const positions = await this._getTradePositions(userId, accounts);
    return positions.filter(p => p.totalShares > 0).map(p => ({
      symbol: p.symbol,
      instrumentType: p.instrumentType || 'stock',
      accountIdentifiers: p.accountIdentifiers || [],
      shares: p.totalShares,
      effectiveDate: this._normalizeDateValue(p.openedAt),
      valueMultiplier: p.instrumentType === 'future' ? (p.pointValue || 1)
        : p.instrumentType === 'option' ? (p.contractSize || 100) : 1
    }));
  }

  static async _getPriceSeriesMap(symbols, startDate, endDate, userId, options) {
    const entries = await Promise.all(
      symbols.map(async symbol => {
        const candles = await this._getDailySeries(symbol, options?.historyStarts?.get(symbol) || startDate, endDate, userId, { ...options,
          instrumentType: options?.cryptoSymbols?.has(symbol) ? 'crypto' : 'stock' });
        return [symbol, candles];
      })
    );

    return new Map(entries);
  }

  static async _getDailySeries(symbol, startDate, endDate, userId, { background = false, instrumentType = 'stock', maintenance = false } = {}) {
    // Separate coin prices from identically named equities (for example SUI).
    symbol = priceCacheKey(symbol, instrumentType);
    const key = historyKey(symbol, startDate, endDate, userId);
    let cachedCandles = await historicalPriceCache.getRange(symbol, startDate, endDate);
    // Reuse already-downloaded split-aware USD series. Reconstructed/proxy
    // portfolio totals are never prices; only dated instrument closes qualify.
    const rawKey = require('./cryptoHistoryIdentity').nativeKey(instrumentType === 'crypto' ? symbol.slice(7) + '-USD' : symbol);
    const rawSeries = (await db.query('SELECT payload FROM portfolio_reconstruction_prices WHERE symbol=$1', [rawKey])).rows[0]?.payload;
    if (rawSeries?.currency && Array.isArray(rawSeries.prices) && (instrumentType!=='crypto'||require('./cryptoHistoryIdentity').usableNative(symbol,rawSeries))) {
      const known = new Set(cachedCandles.map(c => c.time));
      const proxies = new Set(rawSeries.proxyDates || []);
      const candidates = rawSeries.prices.filter(p => p.date >= startDate && p.date <= endDate && !proxies.has(p.date) && p.close > 0).map(p => {
        const ratio = instrumentType === 'crypto' ? 1 : (rawSeries.splits || []).filter(s => s.date > p.date).reduce((n,s) => n * s.ratio, 1);
        const close = p.close / ratio;
        return { time: Date.parse(p.date)/1000, close, open: close, high: close, low: close, volume: 0,currency:rawSeries.currency };
      }).filter(c => Number.isFinite(c.close) && c.close > 0 && !known.has(c.time));
      const reusable=await require('../utils/dailyPriceCurrency').toUsd(candidates);
      if (reusable.length) {
        await historicalPriceCache.insertCandles(symbol, reusable, instrumentType==='crypto'&&require('./cryptoHistoryIdentity').coin(symbol)?'reconstruction_cache:sky':'reconstruction_cache');
        cachedCandles = [...cachedCandles, ...reusable].sort((a,b) => a.time-b.time);
      }
    }
    if (instrumentType === 'crypto' && !require('./cryptoHistoryIdentity').coin(symbol)) {
      // Earlier coin monitoring stored unprefixed rows; accept only verified
      // CoinGecko history, never a same-ticker stock quote.
      const legacy = await db.query(`SELECT price_date, close FROM historical_prices
        WHERE symbol=$1 AND data_source='coingecko' AND price_date BETWEEN $2 AND $3 AND is_final`, [symbol.slice(7), startDate, endDate]);
      const known = new Set(cachedCandles.map(c => c.time));
      const reusable = legacy.rows.map(r => ({time: Date.parse(r.price_date)/1000, close: Number(r.close), open: Number(r.close), high: Number(r.close), low: Number(r.close), volume:0})).filter(c => !known.has(c.time));
      if (reusable.length) await historicalPriceCache.insertCandles(symbol, reusable, 'coingecko');
      cachedCandles = [...cachedCandles, ...reusable].sort((a,b)=>a.time-b.time);
    }
    const calendar = instrumentType === 'crypto' ? null : await require('./exchangeCalendar').resolve(symbol,{from:startDate,to:endDate});
    // A candle count cannot distinguish real session gaps from market closures.
    // Only require dates on which this instrument's exchange actually traded.
    if (!historyProvider.missingRanges(cachedCandles, startDate, endDate, instrumentType === 'crypto', calendar).length) {
      incompleteHistory.delete(key);
      return cachedCandles;
    }

    incompleteHistory.add(key);
    while (incompleteHistory.size > 256) incompleteHistory.delete(incompleteHistory.values().next().value);
    if (background) {
      if (!inFlightPortfolioComputations.has(key) && Date.now() >= (historyRefreshAfter.get(key) || 0)) {
        // Missing provider history must never hold a page response open. Keep
        // each exact range single-flight; failed/partial downloads cool down.
        coalescePortfolio(key, () => this._fetchDailySeries(symbol, startDate, endDate, userId, cachedCandles, instrumentType))
          .catch(() => cachedCandles)
          .finally(() => {
            historyRefreshAfter.set(key, Date.now() + HISTORY_RETRY_MS);
            while (historyRefreshAfter.size > 256) historyRefreshAfter.delete(historyRefreshAfter.keys().next().value);
          });
      }
      return cachedCandles;
    }
    if (maintenance && !require('./historyProviderRetry').begin(['shared',key],cachedCandles)) return cachedCandles;
    return coalescePortfolio(key, () => this._fetchDailySeries(symbol, startDate, endDate, userId, cachedCandles, instrumentType));
  }

  static async _fetchDailySeries(symbol, startDate, endDate, userId, cachedCandles = [], instrumentType = 'stock') {
    const previous = historySymbolLanes.get(symbol) || Promise.resolve();
    const request = previous.catch(() => {}).then(async () => {
      const latest = await historicalPriceCache.getRange(symbol, startDate, endDate);
      const known = new Map([...cachedCandles, ...latest].map(c => [c.time, c]));
      return this._downloadDailySeries(symbol, startDate, endDate, userId, [...known.values()], instrumentType);
    });
    historySymbolLanes.set(symbol, request);
    try { return await request; }
    finally { if (historySymbolLanes.get(symbol) === request) historySymbolLanes.delete(symbol); }
  }

  static async _downloadDailySeries(symbol, startDate, endDate, userId, cachedCandles = [], instrumentType = 'stock') {
    const crypto = instrumentType === 'crypto';
    const ticker = crypto ? symbol.slice(7) : symbol;
    const merged = new Map(cachedCandles.map(c => [c.time, c]));
    const calendar = crypto ? null : await require('./exchangeCalendar').resolve(ticker, {allowLookup:true,userId,from:startDate,to:endDate});
    const persist = async (candles, source) => {
      const identity=require('./cryptoHistoryIdentity');
      if(crypto&&!identity.sourceAllowed(symbol,source))return;
      if(crypto)candles=identity.dated(symbol,candles);
      const normalized=await require('../utils/dailyPriceCurrency').toUsd(candles,crypto||calendar==='US'?'USD':null);
      const fresh = normalized.filter(c => !merged.has(c.time));
      await historicalPriceCache.insertCandles(symbol, fresh, source,{currency:'USD'});
      for (const c of fresh) merged.set(c.time, c);
    };
    const ranges = () => historyProvider.missingRanges([...merged.values()], startDate, endDate, crypto, calendar);
    if (ranges().length) await require('./brokerHistoryProviders').fetch({
      userId, symbol: ticker, instrumentType, ranges, onPrices: (candles,broker)=>persist(candles,'broker:'+broker)
    });
    if (crypto) {
      for (const range of ranges()) {
        try { await persist(await historyProvider.crypto(ticker, range.from, range.to), 'coingecko'); }
        catch { break; } // Shared client enforces cooldown and the persistent API budget.
      }
      if(require('./cryptoHistoryIdentity').yahooListing(ticker))for(const range of ranges()) {
        try{await persist(await historyProvider.yahooCrypto(ticker,range.from,range.to),'yahoo:coin-id='+require('./cryptoHistoryIdentity').yahooListing(ticker).coinGeckoId);}catch{/* An unverified ticker or unit remains a gap. */}
      }
      return [...merged.values()].sort((a, b) => a.time - b.time);
    }

    // Alpha's compact endpoint has no date bounds; only use it on an empty
    // cache. Range-capable providers fill partial caches without re-fetching them.
    if (ranges().length && !merged.size && alphaVantage.isConfigured()) {
      try {
        const candles = await alphaVantage.getDailyData(symbol, 'compact');
        await persist(candles, 'alphaVantage');
        if (!ranges().length) return [...merged.values()].filter(candle => {
          const date = this._toDateString(candle.time);
          return date >= startDate && date <= endDate;
        });
      } catch (error) {
        // Fall through to configured market data provider.
      }
    }

    try {
      for (const range of ranges()) {
        const from = Date.parse(range.from) / 1000;
        const to = Date.parse(range.to) / 1000 + 86399;
        const candles = await finnhub.getStockCandles(symbol, 'D', from, to, userId);
        await persist(candles, finnhub.providerName || 'finnhub');
      }
    } catch (error) {
      // Missing primary-provider coverage is filled through Yahoo below.
    }
    for (const range of ranges()) {
      try { await persist(await historyProvider.yahoo(ticker, range.from, range.to), 'yahoo'); }
      catch { break; }
    }
    if (ranges().length) {
      try {
        const cached=(await db.query('SELECT payload FROM portfolio_reconstruction_prices WHERE symbol=$1',[ticker])).rows[0]?.payload;
        const provider=require('./stockAnalysisHistory');
        for (const range of ranges()) {
          const result=await provider.verified(ticker,range.from,range.to,cached);
          // Shared cache follows the existing split-adjusted daily-close basis.
          await persist(result.candles,result.source);
        }
      } catch { /* Public range or verified native basis unavailable: retain gap. */ }
    }
    return [...merged.values()].filter(c => c.time >= Date.parse(startDate)/1000 && c.time < Date.parse(endDate)/1000+86400).sort((a,b) => a.time-b.time);
  }

  /**
   * Fetch [startDate, endDate] from a ranged provider (Finnhub first, Alpha Vantage as
   * a fallback) and persist it. Tracks the provider's earliest available date so a
   * symbol whose history starts after the requested range isn't refetched endlessly.
   */
  static async _backfillRange(symbol, startDate, endDate, userId, options = {}) {
    const attemptKey = `${symbol.toUpperCase()}|${startDate}|${endDate}`;
    if (!this._backfillAttempts) {
      this._backfillAttempts = new Set();
    }
    if (this._backfillAttempts.has(attemptKey)) {
      return;
    }
    this._backfillAttempts.add(attemptKey);

    const { candles } = await this._fetchRangeFromProvider(
      symbol,
      startDate,
      endDate,
      userId,
      options
    );

    if (candles.length > 0) {
      await historicalPriceCache.insertCandles(symbol, candles, finnhub.providerName || 'finnhub');
      const earliest = candles.map(candle => this._toDateString(candle.time)).sort()[0];
      // Earliest delivered candle materially later than asked-for start => that's the
      // provider's limit; remember it so wider windows don't refetch the missing front.
      if (earliest > this._addCalendarDays(startDate, LEADING_COVERAGE_BUFFER_DAYS)) {
        this._setProviderEarliest(symbol, earliest);
      }
    } else {
      this._setProviderEarliest(symbol, startDate);
    }
  }

  /**
   * Fetch daily candles for [startDate, endDate] from a ranged provider (Finnhub
   * first, Alpha Vantage 'compact' as a fallback). Returns { candles, unavailable }
   * without persisting — callers decide whether/how to cache. `unavailable` is true
   * only when a provider explicitly reported no data exists (not a transient/rate-limit
   * error), so callers can mark dead symbols without suppressing real ones on a blip.
   * userId may be null for jobs.
   */
  static async _fetchRangeFromProvider(symbol, startDate, endDate, userId, options = {}) {
    const {
      allowAlphaVantageFallback = true,
      allowFullHistory = false
    } = options;
    const noDataPattern = /no candle data|no data available|not found|invalid (api call|symbol)|symbol not/i;
    let candles = [];
    let sawNoDataSignal = false;

    try {
      for (const range of ranges()) {
        const from = Date.parse(range.from) / 1000;
        const to = Date.parse(range.to) / 1000 + 86399;
        const candles = await finnhub.getStockCandles(symbol, 'D', from, to, userId);
        await persist(candles, finnhub.providerName || 'finnhub');
      }
    } catch (error) {
      // Missing primary-provider coverage is filled through Yahoo below.
    }
    for (const range of ranges()) {
      try { await persist(await historyProvider.yahoo(ticker, range.from, range.to), 'yahoo'); }
      catch { break; }
    }
    return [...merged.values()].filter(c => c.time >= Date.parse(startDate)/1000 && c.time < Date.parse(endDate)/1000+86400).sort((a,b) => a.time-b.time);
  }

  static _buildDateUnion(priceSeriesMap) {
    const dates = new Set();
    for (const candles of priceSeriesMap.values()) {
      for (const candle of candles) {
        dates.add(this._toDateString(candle.time));
      }
    }
    return [...dates].sort();
  }

  static _buildSeriesIndex(candles) {
    const sorted = [...candles].sort((left, right) => left.time - right.time);
    return {
      candles: sorted,
      pointer: 0,
      lastClose: null
    };
  }

  static _getIndexedClose(indexedSeries, date) {
    if (!indexedSeries) {
      return null;
    }

    const targetTime = new Date(`${date}T00:00:00.000Z`).getTime() / 1000;
    while (indexedSeries.pointer < indexedSeries.candles.length && indexedSeries.candles[indexedSeries.pointer].time <= targetTime) {
      indexedSeries.lastClose = indexedSeries.candles[indexedSeries.pointer].close;
      indexedSeries.pointer += 1;
    }

    return indexedSeries.lastClose;
  }

  static _normalizeDateValue(value) {
    if (!value) {
      return '';
    }

    if (value instanceof Date) {
      return value.toISOString().split('T')[0];
    }

    if (typeof value === 'number') {
      return this._toDateString(value);
    }

    if (typeof value === 'string') {
      return value.includes('T') ? value.split('T')[0] : value;
    }

    return String(value);
  }

  static _toDateString(unixTime) {
    return new Date(unixTime * 1000).toISOString().split('T')[0];
  }
  static async _isRangeCovered(symbol, startDate, endDate, cachedCandles) {
    if (!cachedCandles || cachedCandles.length === 0) {
      return false;
    }
    if (!(await historicalPriceCache.hasRange(symbol, startDate, endDate))) {
      return false;
    }

    const earliestCached = this._toDateString(cachedCandles[0].time);
    const providerEarliest = this._getProviderEarliest(symbol);
    const effectiveStart = providerEarliest && providerEarliest > startDate
      ? providerEarliest
      : startDate;

    return earliestCached <= this._addCalendarDays(effectiveStart, LEADING_COVERAGE_BUFFER_DAYS);
  }
  static _boundedFetchStart(startDate, components) {
    if (!components || components.length === 0) {
      return startDate;
    }
    const earliest = components.reduce((min, component) => {
      const eff = this._normalizeDateValue(component.effectiveDate);
      return eff && eff < min ? eff : min;
    }, this._normalizeDateValue(components[0].effectiveDate));
    if (!earliest) {
      return startDate;
    }
    const bounded = this._addCalendarDays(earliest, -LEADING_COVERAGE_BUFFER_DAYS);
    return bounded > startDate ? bounded : startDate;
  }
  static async refreshHeldSymbolHistory(referenceDate = null) {
    const endDate = referenceDate || new Date().toISOString().split('T')[0];

    // Only equities have daily candles. Options/futures/crypto/forex symbols would
    // just fail every provider call (and burn rate limit), so exclude them.
    // Grouped per user so the nightly pre-warm only covers Pro users' symbols
    // (portfolio is a Pro feature; everyone counts when billing is disabled).
    const result = await db.query(
      `SELECT symbol, user_id, MIN(eff) AS earliest
         FROM (
           SELECT h.symbol AS symbol, h.user_id AS user_id, l.purchase_date AS eff
             FROM investment_lots l
             JOIN investment_holdings h ON h.id = l.holding_id
           UNION ALL
           SELECT t.symbol AS symbol, t.user_id AS user_id, t.entry_time AS eff
             FROM trades t
            WHERE t.exit_price IS NULL AND t.side = 'long'
              AND COALESCE(t.instrument_type, 'stock') = 'stock'
         ) s
        WHERE symbol IS NOT NULL AND eff IS NOT NULL
        GROUP BY symbol, user_id`
    );
    const proUserIds = new Set(await TierService.filterProUserIds(result.rows.map(row => row.user_id)));
    const proRows = result.rows.filter(row => proUserIds.has(String(row.user_id)));

    const need = new Map();
    // Equity tickers are short and alphanumeric (e.g. AAPL, BRK.B). Skip anything with
    // spaces/slashes/colons or long option-contract strings — those are mislabeled
    // options/forex/crypto with no daily stock candles, so fetching them just wastes
    // provider calls every night.
    const isLikelyEquityTicker = (key) => /^[A-Z0-9][A-Z0-9.\-]{0,7}$/.test(key);
    const addNeed = (symbol, dateStr) => {
      const key = normalizeSymbol(symbol);
      if (!key || !dateStr || !isLikelyEquityTicker(key)) {
        return;
      }
      const previous = need.get(key);
      if (!previous || dateStr < previous) {
        need.set(key, dateStr);
      }
    };

    proRows.forEach(row => addNeed(row.symbol, this._normalizeDateValue(row.earliest)));

    // Benchmarks must reach back to the earliest holding so the series can be anchored.
    const globalEarliest = [...need.values()].sort()[0] || null;
    if (globalEarliest) {
      const benchRows = await db.query(
        `SELECT DISTINCT default_benchmark_symbol AS symbol, user_id
           FROM portfolio_preferences
          WHERE default_benchmark_symbol IS NOT NULL`
      );
      addNeed(DEFAULT_BENCHMARK, globalEarliest);
      benchRows.rows
        .filter(row => proUserIds.has(String(row.user_id)))
        .forEach(row => addNeed(row.symbol, globalEarliest));
    }

    // Symbols already confirmed to have no candles (within the re-check window) are
    // skipped without touching any provider.
    const unavailable = await historicalPriceCache.getUnavailableSymbols(PRICE_UNAVAILABLE_RECHECK_DAYS);

    const summary = { symbols: need.size, backfilled: 0, cached: 0, skipped: 0, failed: 0 };
    for (const [symbol, earliest] of need.entries()) {
      try {
        const startDate = this._addCalendarDays(earliest, -LEADING_COVERAGE_BUFFER_DAYS);
        const existing = await historicalPriceCache.getRange(symbol, startDate, endDate);
        const calendar=await require('./exchangeCalendar').resolve(symbol,{from:startDate,to:endDate});
        const covered=!historyProvider.missingRanges(existing,startDate,endDate,false,calendar).length;
        if (covered) {
          summary.cached += 1;
          continue;
        }
        if (unavailable.has(symbol)) {
          summary.skipped += 1;
          continue;
        }
        // Share finalized, USD-normalized prices and per-symbol concurrency with
        // the checkpointed history worker; never write native foreign prices as USD.
        const candles=await this._getDailySeries(symbol,startDate,endDate,null,{instrumentType:'stock'});
        if (candles.length > 0) {
          await historicalPriceCache.clearUnavailable(symbol);
          summary.backfilled += 1;
        } else {
          summary.failed += 1;
        }
      } catch (error) {
        summary.failed += 1;
        console.error(`[PRICE-HISTORY] Backfill failed for ${symbol}:`, error.message);
      }
    }

    return summary;
  }
  static _getProviderEarliest(symbol) {
    return this._providerEarliest ? (this._providerEarliest.get(symbol.toUpperCase()) || null) : null;
  }
  static _setProviderEarliest(symbol, dateStr) {
    if (!this._providerEarliest) {
      this._providerEarliest = new Map();
    }
    const key = symbol.toUpperCase();
    const previous = this._providerEarliest.get(key);
    if (!previous || dateStr < previous) {
      this._providerEarliest.set(key, dateStr);
    }
  }
  static _addCalendarDays(dateStr, days) {
    const date = new Date(`${dateStr}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().split('T')[0];
  }

}

module.exports = PortfolioService;
