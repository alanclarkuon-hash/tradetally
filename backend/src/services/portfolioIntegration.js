const { createHash, randomUUID } = require('node:crypto');
const { currentSymbol, normalizeTicker } = require('./brokerSync/trading212Instruments');
const { definitionForManagement } = require('./planningManagementRows');
const { sourceFills } = require('./planningLedger');
const brokerFills = require('./planBrokerFills');

const MAX_POSITIONS = 500;
const MAX_LINKS = 2000;
const SUPPORTED_BROKERS = new Set(['trading212', 'etoro']);

function decimal(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(\d{1,36})(?:\.(\d{1,36}))?(?:e([+-]?\d{1,2}))?$/i.exec(String(value));
  if (!match) return null;
  const digits = match[1] + (match[2] || '');
  const point = match[1].length + Number(match[3] || 0);
  if (point < -36 || point > 36) return null;
  const padded = point <= 0 ? '0.' + '0'.repeat(-point) + digits
    : point >= digits.length ? digits.padEnd(point, '0') : digits.slice(0, point) + '.' + digits.slice(point);
  return padded.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function entryPrice(cost, quantity) {
  if (cost === null || quantity === null || quantity === '0') return null;
  const [c, cf = ''] = cost.split('.');
  const [q, qf = ''] = quantity.split('.');
  const numerator = BigInt(c + cf) * 10n ** BigInt(qf.length + 12);
  const denominator = BigInt(q + qf) * 10n ** BigInt(cf.length);
  const units = (numerator * 2n + denominator) / (denominator * 2n);
  const digits = String(units).padStart(13, '0');
  const price = decimal(digits.slice(0, -12) + '.' + digits.slice(-12));
  return price === '0' && cost !== '0' ? null : price;
}

function timestamp(value) {
  const date = value == null ? null : new Date(value);
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizePosition(account, row) {
  const raw = row.position;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const t212 = account.broker === 'trading212';
  const ticker = raw.instrument?.ticker;
  const symbol = t212 ? currentSymbol(raw.instrument) : raw.symbol;
  const instrument = t212 ? 'stock' : raw.instrumentType || null;
  const quantity = decimal(row.open_quantity);
  if (typeof symbol !== 'string' || !symbol.trim() || quantity === '0') return null;
  if (t212 && (typeof ticker !== 'string' || !ticker)) return null;

  // eToro saves a symbol-level aggregate. Its first lot ID is not its identity.
  const key = t212 ? ticker : [symbol, instrument];
  const id = createHash('sha256').update(JSON.stringify([account.id, account.broker, key])).digest('hex');
  const currencyCode = t212 ? raw.walletImpact?.currency : raw.currency;
  const currency = /^[A-Z]{3}$/.test(currencyCode || '') ? currencyCode : null;
  const market = t212 && /_US_EQ$/i.test(ticker) ? 'US'
    : t212 && (/_GB_EQ$/i.test(ticker) || /l_EQ$/.test(ticker)) ? 'GB' : null;
  const supportsBasis = instrument === 'stock' || instrument === 'crypto';
  const cost = decimal(row.remaining_cost);
  const price = supportsBasis && currency ? entryPrice(cost, quantity) : null;
  const missingReasons = {};
  if (!instrument) missingReasons.instrument = 'instrument_not_recorded';
  if (!market) missingReasons.market = 'market_not_recorded';
  if (!currency) missingReasons.currency = 'currency_not_recorded';
  if (quantity === null) missingReasons.openQuantity = 'quantity_unavailable';
  if (price === null) missingReasons.entryPrice = supportsBasis ? 'remaining_cost_basis_unavailable' : 'instrument_basis_unsupported';

  return {
    sourceSymbol: t212 ? normalizeTicker(ticker) : symbol,
    brokerPositionId: raw.positionId,
    lotCount: raw.lotCount,
    position: {
      accountId: account.id, positionId: id, symbol, instrument, market, currency,
      openQuantity: quantity, quantityUnit: instrument === 'stock' ? 'shares' : instrument === 'crypto' ? 'asset_units' : null,
      entryPrice: price, entryPriceBasis: price === null ? null : 'broker_remaining_cost_per_unit',
      positionDataAt: timestamp(account.synced_at),
      plan: null, plans: [], missingReasons
    }
  };
}

function recordedPlan(link, accountId, allowedAccounts) {
  const plan = link.plan;
  const definition = definitionForManagement(plan);
  if ((definition.instrument && definition.instrument !== link.trade.instrument_type) ||
      (definition.direction && definition.direction !== link.trade.side)) return null;
  const accountIds = new Set([
    definition.accountId, ...(definition.accountIds || []),
    ...definition.entries.map(row => row.accountId), ...definition.exits.map(row => row.accountId)
  ].filter(Boolean));
  if (!accountIds.has(accountId) || [...accountIds].some(id => !allowedAccounts.has(id))) return null;
  const entry = definition.entries.find(row => row.key === link.stage_key);
  if (!entry || (entry.accountId || definition.accountId) !== accountId) return null;

  const targets = definition.exits.filter(row => (row.accountId || definition.accountId) === accountId).map(row => {
    const managed = plan.management?.exit?.[row.key] || {};
    const price = decimal(Object.hasOwn(managed, 'price') ? managed.price : row.price);
    return {
      key: row.key, price, quantity: decimal(Object.hasOwn(managed, 'units') ? managed.units : row.units),
      percent: decimal(Object.hasOwn(managed, 'percent') ? managed.percent : row.percent),
      missingReasons: price === null ? { price: 'target_price_not_recorded' } : {}
    };
  });
  const stopPrice = decimal(definition.stopPrice);
  const strategy = link.strategy || null;
  const missingReasons = {};
  if (stopPrice === null) missingReasons.invalidationRules = 'invalidation_level_not_recorded';
  if (stopPrice === null) missingReasons.stops = 'stop_not_recorded';
  if (!strategy) missingReasons.strategy = 'playbook_not_recorded';
  if (!targets.length) missingReasons.targets = 'targets_not_recorded';
  return {
    planId: plan.id, planVersion: plan.version, planUpdatedAt: timestamp(plan.updated_at),
    strategy, currency: definition.currency || null,
    stops: stopPrice === null ? null : [{ price: stopPrice }],
    targets: targets.length ? targets : null,
    invalidationRules: stopPrice === null ? null : [{ kind: 'stop_invalidation_level', price: stopPrice }],
    missingReasons
  };
}

function validEntry(link, account, groups) {
  const trade = link.trade;
  if (link.source_snapshot?.brokerExecution) {
    const group = groups.byKey.get(link.source_key);
    if (!group?.valid || group.fill.action !== 'entry' || group.fill.fingerprint !== link.source_snapshot.fingerprint) return false;
    const stillOpen = group.parts.filter(part => !part.detached && groups.openTradeIds.has(part.tradeId));
    // A partially allocated original fill with both closed and open portions
    // cannot establish which part of that allocation still belongs to the holding.
    return stillOpen.length > 0 &&
      (stillOpen.length === group.parts.length || Number(link.quantity) === group.quantity);
  }
  if (trade.exit_time || !trade.updated_at || new Date(trade.updated_at) > new Date(account.synced_at)) return false;
  return sourceFills(trade).some(fill => fill.action === 'entry' && fill.key === link.source_key &&
    fill.fingerprint === link.source_snapshot?.fingerprint);
}

function attachPlans(entries, links, account, allowedAccounts, groups) {
  for (const link of links) {
    const trade = link.trade;
    const candidates = entries.filter(row => row.sourceSymbol === trade.symbol &&
      row.position.instrument === (trade.instrument_type || 'stock'));
    if (candidates.length !== 1) continue;
    const row = candidates[0];
    if (account.broker === 'etoro') {
      const brokerIds = trade.executions?.map(fill => String(fill.etoro_position_id)) || [];
      if (!brokerIds.some(id => id !== 'undefined' && id !== 'null')) continue;
      if (Number(row.lotCount || 1) === 1 && !brokerIds.includes(String(row.brokerPositionId))) continue;
    }
    if (!validEntry(link, account, groups)) {
      row.position.missingReasons.plan = 'allocation_evidence_unverified';
      continue;
    }
    const plan = recordedPlan(link, account.id, allowedAccounts);
    if (plan && !row.position.plans.some(item => item.planId === plan.planId)) row.position.plans.push(plan);
    else if (!plan) row.position.missingReasons.plan = 'plan_scope_or_stage_unverified';
  }

  for (const { position } of entries) {
    if (position.plans.length === 1) {
      position.plan = position.plans[0];
      delete position.missingReasons.plan;
    } else if (position.plans.length > 1) {
      position.missingReasons.plan = 'multiple_recorded_plans';
    } else {
      position.missingReasons.plan ||= 'no_verified_open_allocation';
    }
  }
}

async function readSnapshot(db, grant, accountIds) {
  return db.withTransaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const { rows: accounts } = await client.query(
      "SELECT a.id,a.broker,a.account_identifier,s.synced_at,s.connection_id,c.last_sync_status,c.connection_status," +
      " EXISTS(SELECT 1 FROM broker_sync_logs l WHERE l.connection_id=c.id AND l.user_id=a.user_id" +
      " AND l.status IN ('started','fetching','parsing','importing') AND l.completed_at IS NULL) AS sync_in_progress," +
      " CASE WHEN jsonb_typeof(s.positions)='array' THEN jsonb_array_length(s.positions) END AS position_count" +
      " FROM user_accounts a JOIN users u ON u.id=a.user_id AND u.is_active" +
      " LEFT JOIN broker_portfolio_snapshots s ON s.user_id=a.user_id AND s.broker_type=a.broker AND s.account_identifier=a.account_identifier" +
      " LEFT JOIN broker_connections c ON c.id=s.connection_id AND c.user_id=a.user_id AND c.broker_type=a.broker" +
      " WHERE a.user_id=$1 AND a.id=ANY($2::uuid[]) AND NOT a.is_archived" +
      " AND NOT EXISTS (SELECT 1 FROM user_accounts other WHERE other.user_id=a.user_id AND other.broker=a.broker" +
      " AND other.account_identifier=a.account_identifier AND other.id<>a.id) ORDER BY a.id",
      [grant.ownerId, accountIds]
    );
    if (accounts.length !== accountIds.length) return { denied: true };
    const identities = new Set(accounts.map(account => JSON.stringify([account.broker, account.account_identifier])));
    if (identities.size !== accounts.length) return { denied: true };
    if (accounts.reduce((sum, a) => sum + (a.position_count || 0), 0) > MAX_POSITIONS) return { oversized: true };

    const positions = [];
    const coverage = [];
    const omittedRecords = [];
    let consistent = true;
    for (const account of accounts) {
      const item = { accountId: account.id, positionDataAt: timestamp(account.synced_at), status: 'unavailable', reason: null, recordCount: 0 };
      coverage.push(item);
      if (!SUPPORTED_BROKERS.has(account.broker)) {
        item.reason = 'broker_unsupported';
        continue;
      }
      if (!item.positionDataAt || account.position_count === null) {
        item.reason = 'broker_snapshot_unavailable';
        continue;
      }
      if (account.connection_status !== 'active' || account.last_sync_status !== 'success') {
        item.reason = 'broker_sync_unverified';
      }
      if (account.sync_in_progress) {
        item.reason = 'broker_sync_in_progress';
        consistent = false;
      }
      const age = Date.now() - new Date(account.synced_at);
      if (age < 0 || age > grant.maxAgeSeconds * 1000) item.reason ||= 'broker_snapshot_stale';

      const params = [grant.ownerId, account.broker, account.account_identifier, account.connection_id];
      const { rows } = await client.query(
        "SELECT p.value AS position, p.value->>'quantity' AS open_quantity," +
        " CASE WHEN s.broker_type='trading212' THEN p.value#>>'{walletImpact,totalCost}' ELSE p.value->>'totalCost' END AS remaining_cost" +
        " FROM broker_portfolio_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.positions) WITH ORDINALITY p(value, ordinal)" +
        " WHERE s.user_id=$1 AND s.broker_type=$2 AND s.account_identifier=$3 AND s.connection_id=$4 ORDER BY p.ordinal",
        params
      );
      if (rows.length !== account.position_count) {
        item.reason = 'broker_snapshot_identity_unverified';
        consistent = false;
        continue;
      }
      const entries = [];
      const ids = new Set();
      for (const row of rows) {
        const normalized = normalizePosition(account, row);
        if (!normalized || ids.has(normalized.position.positionId)) {
          omittedRecords.push({ accountId: account.id, reason: normalized ? 'duplicate_position_identity' : 'invalid_position_identity_or_quantity' });
          item.reason ||= 'broker_snapshot_incomplete';
          consistent = false;
          continue;
        }
        ids.add(normalized.position.positionId);
        entries.push(normalized);
        if (normalized.position.openQuantity === null) item.reason ||= 'position_quantity_unavailable';
      }

      if (entries.length) {
        const symbols = [...new Set(entries.map(row => row.sourceSymbol))];
        const { rows: links } = await client.query(
          "SELECT l.source_key,l.source_snapshot,l.stage_key,l.quantity,to_jsonb(t) AS trade," +
          " jsonb_build_object('id',p.id,'version',p.version,'updated_at',p.updated_at,'definition',p.definition,'management',p.management) AS plan," +
          " b.name AS strategy FROM trade_plan_allocations l JOIN trades t ON t.id=l.trade_id AND t.user_id=l.user_id" +
          " JOIN trade_plans p ON p.id=l.plan_id AND p.user_id=l.user_id" +
          " LEFT JOIN playbooks b ON b.id=p.playbook_id AND b.user_id=p.user_id" +
          " WHERE l.user_id=$1 AND t.broker=$2 AND t.account_identifier=$3 AND t.broker_connection_id=$4 AND NOT COALESCE(t.is_simulated,false)" +
          " AND l.action='entry' AND p.status IN ('watching','ready','entered','under_review','reviewed')" +
          " AND t.symbol=ANY($5::text[]) ORDER BY l.id LIMIT $6",
          [...params, symbols, MAX_LINKS + 1]
        );
        if (links.length > MAX_LINKS) return { oversized: true };
        const groups = { byKey: new Map(), openTradeIds: new Set() };
        if (account.broker === 'trading212' && links.some(link => link.source_snapshot?.brokerExecution)) {
          const original = await brokerFills.loadGroups(client, grant.ownerId, account.account_identifier, null, false);
          const connectionTrades = new Set(original.sourceTrades.filter(trade =>
            trade.broker_connection_id === account.connection_id).map(trade => trade.id));
          for (const group of original) {
            if (group.parts.every(part => connectionTrades.has(part.tradeId))) groups.byKey.set(group.key, group);
          }
          groups.openTradeIds = new Set(original.sourceTrades.filter(trade =>
            trade.broker_connection_id === account.connection_id && !trade.exit_time &&
            trade.updated_at && new Date(trade.updated_at) <= new Date(account.synced_at)).map(trade => trade.id));
        }
        attachPlans(entries, links, account, new Set(grant.accountIds), groups);
      }

      positions.push(...entries.map(row => row.position));
      item.recordCount = entries.length;
      item.status = item.reason ? (entries.length ? 'partial' : 'unavailable') : entries.length ? 'complete' : 'confirmed_empty';
    }
    const id = randomUUID();
    return {
      schemaVersion: '1', snapshotId: id, snapshotVersion: id, retrievedAt: new Date().toISOString(),
      requestedAccounts: accountIds,
      coveredAccounts: coverage.filter(item => ['complete', 'confirmed_empty'].includes(item.status)).map(item => item.accountId),
      accountCoverage: coverage, recordCount: positions.length, complete: consistent && coverage.every(item => !item.reason),
      consistent, errors: coverage.filter(item => item.reason).map(item => ({ accountId: item.accountId, code: item.reason })),
      omittedRecords, positions
    };
  });
}

module.exports = { readSnapshot, decimal, entryPrice };
