const { randomUUID, createHash } = require('node:crypto');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const request = require('supertest');
const { app } = require('../../src/server');
const db = require('../../src/config/database');
const { readSnapshot } = require('../../src/services/portfolioIntegration');
const { sourceFills } = require('../../src/services/planningLedger');

const endpoint = '/api/v1/integrations/portfolio/snapshot';
const token = 'hps_v1_' + 'a'.repeat(64);
const ownerId = randomUUID();
const isa = randomUUID();
const usd = randomUUID();
const denied = randomUUID();
const isaConnection = randomUUID();
const usdConnection = randomUUID();
const plan = randomUUID();
const trade = randomUUID();
const grant = {
  ownerId, accountIds: [isa, usd], maxAgeSeconds: 3600,
  expiresAt: '2099-01-01T00:00:00Z',
  tokenSha256: createHash('sha256').update(token).digest('hex')
};
const isaPositions = [{ instrument: { ticker: 'FIXTURE_US_EQ' }, quantity: '1.234567890123456789',
  walletImpact: { currency: 'GBP', totalCost: '3.703703670370370367' } }];
const usdPositions = [{ symbol: 'FIXTURE', instrumentType: 'stock', currency: 'USD',
  positionId: 'fixture-lot', lotCount: 1, quantity: 2, totalCost: 9 }];
const get = (path = endpoint) => request(app).get(path).set('Authorization', 'Bearer ' + token);
const setPositions = (connection, positions) => db.query(
  'UPDATE broker_portfolio_snapshots SET positions=$2 WHERE connection_id=$1', [connection, JSON.stringify(positions)]
);
let folder;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'hermes-snapshot-fixture-'));
  process.env.HERMES_PORTFOLIO_GRANT_FILE = join(folder, 'grant.json');
  await writeFile(process.env.HERMES_PORTFOLIO_GRANT_FILE, JSON.stringify(grant));
  await db.query("INSERT INTO users(id,email,username,password_hash,is_active) VALUES($1,$2,$3,'synthetic',true)",
    [ownerId, 'fixture-' + ownerId + '@example.invalid', 'fixture-' + ownerId]);
  for (const [id, broker, identifier] of [[isa, 'trading212', 'fixture-isa'], [usd, 'etoro', 'fixture-usd'], [denied, 'etoro', 'fixture-denied']]) {
    await db.query(
      "INSERT INTO user_accounts(id,user_id,account_name,broker,account_identifier,initial_balance_date,currency) VALUES($1,$2,$3,$4,$3,'2025-01-01','USD')",
      [id, ownerId, identifier, broker]);
  }
  for (const [id, broker, identifier, positions] of [
    [isaConnection, 'trading212', 'fixture-isa', isaPositions], [usdConnection, 'etoro', 'fixture-usd', usdPositions]
  ]) {
    await db.query(
      "INSERT INTO broker_connections(id,user_id,broker_type,connection_status,last_sync_status,auto_sync_enabled) VALUES($1,$2,$3,'active','success',false)",
      [id, ownerId, broker]);
    await db.query(
      'INSERT INTO broker_portfolio_snapshots(user_id,broker_type,account_identifier,connection_id,positions,synced_at) VALUES($1,$2,$3,$4,$5,NOW())',
      [ownerId, broker, identifier, id, JSON.stringify(positions)]);
  }
  const execution = { action: 'buy', type: 'entry', price: 4.5, quantity: 2,
    datetime: '2025-01-02T10:00:00Z', etoro_position_id: 'fixture-lot' };
  const { rows: [tradeRow] } = await db.query(
    "INSERT INTO trades(id,user_id,symbol,side,quantity,entry_price,trade_date,entry_time,instrument_type,broker,account_identifier,broker_connection_id,executions,updated_at)" +
    " VALUES($1,$2,'FIXTURE','long',2,4.5,'2025-01-02','2025-01-02T10:00:00Z','stock','etoro','fixture-usd',$3,$4,'2025-01-02T10:00:00Z') RETURNING *",
    [trade, ownerId, usdConnection, JSON.stringify([execution])]);
  const definition = { accountId: usd, currency: 'USD', stopPrice: 4,
    entries: [{ key: 'entry' }], exits: [{ key: 'target', price: 5 }] };
  await db.query("INSERT INTO trade_plans(id,user_id,definition,status) VALUES($1,$2,$3,'entered')", [plan, ownerId, definition]);
  const [fill] = sourceFills(tradeRow);
  await db.query(
    "INSERT INTO trade_plan_allocations(user_id,plan_id,trade_id,source_key,stage_key,action,quantity,source_snapshot) VALUES($1,$2,$3,$4,'entry','entry',$5,$6)",
    [ownerId, plan, trade, fill.key, fill.quantity, fill]);
});

afterAll(async () => {
  delete process.env.HERMES_PORTFOLIO_GRANT_FILE;
  try {
    await db.query('DELETE FROM users WHERE id=$1', [ownerId]);
  } finally {
    await db.pool.end();
    if (folder) await rm(folder, { recursive: true, force: true });
  }
});

test('returns separate same-symbol holdings, decimal basis, and only verified plan fields', async () => {
  const { body } = await get().expect(200).expect('Cache-Control', 'private, no-store');
  expect(body).toMatchObject({ schemaVersion: '1', complete: true, consistent: true, recordCount: 2 });
  expect(body.snapshotId).toBe(body.snapshotVersion);
  expect(new Set(body.coveredAccounts)).toEqual(new Set([isa, usd]));
  expect(new Set(body.positions.map(row => row.positionId)).size).toBe(2);
  expect(body.positions.find(row => row.accountId === isa)).toMatchObject({
    symbol: 'FIXTURE', market: 'US', currency: 'GBP', openQuantity: '1.234567890123456789', entryPrice: '3',
    plan: null, missingReasons: { plan: 'no_verified_open_allocation' }
  });
  expect(body.positions.find(row => row.accountId === usd)).toMatchObject({
    symbol: 'FIXTURE', market: null, currency: 'USD', openQuantity: '2', entryPrice: '4.5',
    plan: { planId: plan, planVersion: 1, stops: [{ price: '4' }], targets: [{ price: '5' }], invalidationRules: [{ kind: 'stop_invalidation_level', price: '4' }] }
  });
  const subset = await get(endpoint + '?accountId=' + isa).expect(200);
  expect(subset.body.positions.map(row => row.accountId)).toEqual([isa]);
});

test('rejects mixed and unapproved reads, writes, admin, alternate routes and pagination', async () => {
  await get(endpoint + '?accountId=' + denied).expect(403);
  await get(endpoint + '?accountId=' + isa + '&accountId=' + denied).expect(403);
  await get(endpoint + '?cursor=next').expect(400);
  await get(endpoint + '/').expect(403);
  await request(app).get(endpoint).expect(401);
  await get('/api/admin/users').expect(403);
  await get('/api/trades').expect(403);
  await request(app).patch('/api/trade-plans/' + plan).set('Authorization', 'Bearer ' + token).send({}).expect(403);
  await request(app).post('/api/trades').set('X-API-Key', token).send({}).expect(403);
  await request(app).head(endpoint).set('Authorization', 'Bearer ' + token).expect(405);
  await request(app).post(endpoint).set('Authorization', 'Bearer ' + token).expect(405);
  const { rows: [row] } = await db.query('SELECT version FROM trade_plans WHERE id=$1', [plan]);
  expect(row.version).toBe(1);
});

test('distinguishes confirmed empty, incomplete records, active sync and retrieval failure', async () => {
  const path = endpoint + '?accountId=' + isa;
  await setPositions(isaConnection, []);
  try {
    let { body } = await get(path).expect(200);
    expect(body).toMatchObject({ complete: true, consistent: true, recordCount: 0,
      accountCoverage: [{ status: 'confirmed_empty' }] });
    await setPositions(isaConnection, [...isaPositions, ...isaPositions, {}]);
    ({ body } = await get(path).expect(200));
    expect(body).toMatchObject({ complete: false, consistent: false, recordCount: 1,
      accountCoverage: [{ status: 'partial' }],
      omittedRecords: [{ reason: 'duplicate_position_identity' }, { reason: 'invalid_position_identity_or_quantity' }] });
    await setPositions(isaConnection, []);
    const { rows: [sync] } = await db.query(
      "INSERT INTO broker_sync_logs(connection_id,user_id,sync_type,status) VALUES($1,$2,'manual','importing') RETURNING id",
      [isaConnection, ownerId]);
    try {
      ({ body } = await get(path).expect(200));
      expect(body).toMatchObject({ complete: false, consistent: false, recordCount: 0,
        accountCoverage: [{ status: 'unavailable', reason: 'broker_sync_in_progress' }] });
    } finally {
      await db.query('DELETE FROM broker_sync_logs WHERE id=$1', [sync.id]);
    }
    const fail = jest.spyOn(db, 'withTransaction').mockRejectedValueOnce(new Error('internal fixture diagnostic'));
    try {
      const response = await get(path).expect(503);
      expect(response.body).toMatchObject({ complete: false, consistent: false, snapshotId: null,
        errors: [{ code: 'snapshot_unavailable' }] });
      expect(response.text).not.toContain('internal fixture diagnostic');
    } finally {
      fail.mockRestore();
    }
  } finally {
    await setPositions(isaConnection, isaPositions);
  }
});

test('position and plan edits during retrieval appear together only on the next read', async () => {
  let changed = false;
  const intercepted = {
    withTransaction: callback => db.withTransaction(client => callback({
      query: async (sql, params) => {
        const result = await client.query(sql, params);
        if (!changed && sql.includes('FROM user_accounts a')) {
          changed = true;
          await db.withTransaction(async writer => {
            await writer.query('UPDATE broker_portfolio_snapshots SET positions=$2 WHERE connection_id=$1',
              [usdConnection, JSON.stringify([{ ...usdPositions[0], quantity: 3, totalCost: 15 }])]);
            await writer.query("UPDATE trade_plans SET definition=jsonb_set(definition,'{stopPrice}','3'),version=2 WHERE id=$1", [plan]);
          });
        }
        return result;
      }
    }))
  };
  try {
    const first = await readSnapshot(intercepted, grant, [usd]);
    const second = await readSnapshot(db, grant, [usd]);
    expect(changed).toBe(true);
    expect(first.positions[0]).toMatchObject({ openQuantity: '2', plan: { planVersion: 1, stops: [{ price: '4' }] } });
    expect(second.positions[0]).toMatchObject({ openQuantity: '3', plan: { planVersion: 2, stops: [{ price: '3' }] } });
    expect(first.snapshotVersion).not.toBe(second.snapshotVersion);
  } finally {
    await setPositions(usdConnection, usdPositions);
    await db.query("UPDATE trade_plans SET definition=jsonb_set(definition,'{stopPrice}','4'),version=1 WHERE id=$1", [plan]);
  }
});
