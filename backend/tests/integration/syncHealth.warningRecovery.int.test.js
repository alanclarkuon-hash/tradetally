const { randomUUID } = require('crypto');
jest.mock('../../src/services/notificationService', () => ({ sendSSENotification: jest.fn() }));
const db = require('../../src/config/database');
const scheduler = require('../../src/services/inAppNotificationScheduler');
let userId, connectionId;
const baseline = Date.parse('2026-01-02T12:00:00Z');

beforeEach(async () => {
  userId = randomUUID();
  await db.query(`INSERT INTO users (id,email,username,password_hash) VALUES ($1,$2,$3,'synthetic')`,
    [userId,userId+'@example.com',userId.slice(0,12)]);
  const {rows:[connection]} = await db.query(`INSERT INTO broker_connections
    (user_id,broker_type,connection_status,auto_sync_enabled) VALUES ($1,'kraken','active',true) RETURNING id`,[userId]);
  connectionId = connection.id;
});
afterEach(async () => { await db.query('DELETE FROM users WHERE id=$1',[userId]); });
afterAll(async () => { await db.pool.end(); });

async function log(status, minute, { outcome, tradesFailed = 0, syncType = 'scheduled', details = {}, forConnection = connectionId } = {}) {
  const {rows:[row]}=await db.query(`INSERT INTO broker_sync_logs
    (user_id,connection_id,sync_type,status,started_at,completed_at,trades_failed,sync_details)
    VALUES ($1,$2,$3,$4,$5,$5,$6,$7) RETURNING id`,
    [userId,forConnection,syncType,status,new Date(baseline+minute*60000),tradesFailed,
      outcome === undefined ? details : {outcome,...details}]);
  return row.id;
}
async function notices(type) {
  return (await db.query('SELECT * FROM notifications WHERE user_id=$1 AND type=$2',[userId,type])).rows;
}
async function incident() {
  return (await db.query(`SELECT * FROM in_app_events WHERE user_id=$1 AND kind='sync_failed'`,[userId])).rows;
}
async function failures() { await log('failed',0); return log('failed',1); }

test('newer warning-only completion prevents an alert about older failures',async()=>{
  await failures(); await log('completed',2,{outcome:'warning'});
  await scheduler.syncHealth(); await scheduler.syncHealth();
  expect(await notices('sync_failed')).toHaveLength(0);
  expect(await incident()).toHaveLength(0);
});

test('warning-only completion resolves an existing misleading alert exactly once',async()=>{
  await failures(); await scheduler.syncHealth();
  expect(await notices('sync_failed')).toEqual([expect.objectContaining({read:false})]);
  await log('completed',2,{outcome:'warning'});
  await scheduler.syncHealth(); await scheduler.syncHealth();
  expect(await notices('sync_failed')).toEqual([expect.objectContaining({read:true,data:expect.objectContaining({resolved:true})})]);
  expect(await incident()).toEqual([expect.objectContaining({resolved_at:expect.any(Date)})]);
  expect(await notices('sync_recovered')).toHaveLength(1);
});

test.each([
  ['failed','warning',0], ['completed','warning',1], ['completed','partial',0],
  ['completed','failed',0], ['completed','blocked',0], ['completed','unknown',0]
])('keeps a genuine incident visible after %s / %s / failed rows %s',async(status,outcome,tradesFailed)=>{
  await failures(); await scheduler.syncHealth();
  await log(status,2,{outcome,tradesFailed}); await scheduler.syncHealth();
  expect(await notices('sync_failed')).toEqual([expect.objectContaining({read:false})]);
  expect(await incident()).toEqual([expect.objectContaining({resolved_at:null})]);
  expect(await notices('sync_recovered')).toHaveLength(0);
});

test('new genuine failures after warning-only recovery open a new incident',async()=>{
  await failures(); await log('completed',2,{outcome:'warning'});
  const firstNewFailure = await log('failed',3); await log('failed',4);
  await scheduler.syncHealth();
  expect(await notices('sync_failed')).toHaveLength(1);
  expect(await incident()).toEqual([expect.objectContaining({event_key:connectionId+':'+firstNewFailure,resolved_at:null})]);
});

test('confirmation polling does not clear an activity-sync failure',async()=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome:'warning',syncType:'ibkr_confirmation'});
  await scheduler.syncHealth();
  expect(await notices('sync_failed')).toEqual([expect.objectContaining({read:false})]);
  expect(await notices('sync_recovered')).toHaveLength(0);
});


test.each([
  {latest_window_retrieved:false}, {manual_review_count:1}, {pending_reconciliation_count:1},
  {retryable_window:{start_date:'2026-01-01',end_date:'2026-01-02'}},
  {reconciliation_required:true}
])('incomplete warning details %j cannot recover an incident',async details=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome:'warning',details}); await scheduler.syncHealth();
  expect(await notices('sync_failed')).toEqual([expect.objectContaining({read:false})]);
  expect(await notices('sync_recovered')).toHaveLength(0);
});

test('download awaiting initial reconciliation cannot recover an incident',async()=>{
  await failures(); await scheduler.syncHealth();
  await db.query(`UPDATE broker_connections SET broker_metadata='{"import_pending_review":true}'::jsonb WHERE id=$1`,[connectionId]);
  await log('completed',2,{outcome:'warning'}); await scheduler.syncHealth();
  expect(await notices('sync_failed')).toEqual([expect.objectContaining({read:false})]);
  expect(await notices('sync_recovered')).toHaveLength(0);
});

test('replaces a stale incident with new genuine failures in the same scan',async()=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome:'warning'});
  const firstNewFailure=await log('failed',3); await log('failed',4);
  await scheduler.syncHealth();
  const active=(await incident()).filter(row=>row.resolved_at===null);
  expect(active).toEqual([expect.objectContaining({event_key:connectionId+':'+firstNewFailure})]);
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(1);
});

test('warning recovery preserves broker evidence and warns about remaining coverage',async()=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome:'warning',details:{warnings:['Synthetic historic price coverage is unavailable.']}});
  const source=async()=> (await db.query('SELECT * FROM broker_sync_logs WHERE connection_id=$1 ORDER BY id',[connectionId])).rows;
  const before=await source(); await scheduler.syncHealth(); await scheduler.syncHealth();
  expect(await source()).toEqual(before);
  expect(await notices('sync_recovered')).toEqual([expect.objectContaining({data:expect.objectContaining({message:expect.stringContaining('with warnings')})})]);
});


test('recovery on one connection cannot clear another connection failure',async()=>{
  await failures(); await scheduler.syncHealth();
  const {rows:[other]}=await db.query(`INSERT INTO broker_connections(user_id,broker_type,connection_status,auto_sync_enabled)
    VALUES ($1,'okx','active',true) RETURNING id`,[userId]);
  await log('failed',0,{forConnection:other.id}); await log('failed',1,{forConnection:other.id});
  await scheduler.syncHealth(); await log('completed',2,{outcome:'warning'});
  await scheduler.syncHealth();
  expect((await incident()).filter(row=>row.resolved_at===null)).toEqual([
    expect.objectContaining({event_key:expect.stringContaining(other.id+':')})]);
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(1);
});

test.each(['success',undefined])('legacy/clean completion %s still recovers',async outcome=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome}); await scheduler.syncHealth();
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(0);
  expect(await notices('sync_recovered')).toHaveLength(1);
});

test('manual warning-only activity sync can recover a scheduled incident',async()=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome:'warning',syncType:'manual'}); await scheduler.syncHealth();
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(0);
  expect(await notices('sync_recovered')).toHaveLength(1);
});

test('concurrent scans recover once and retain a newer real incident',async()=>{
  await failures(); await scheduler.syncHealth(); await log('completed',2,{outcome:'warning'});
  await log('failed',3); await log('failed',4);
  await Promise.all([scheduler.syncHealth(),scheduler.syncHealth(),scheduler.syncHealth()]);
  expect(await notices('sync_failed')).toHaveLength(2);
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(1);
  expect(await notices('sync_recovered')).toHaveLength(1);
});


test.each(['expired','revoked','error'])('current %s connection cannot announce recovery',async status=>{
  await failures(); await scheduler.syncHealth(); await log('completed',2,{outcome:'warning'});
  await db.query('UPDATE broker_connections SET connection_status=$1 WHERE id=$2',[status,connectionId]);
  await scheduler.syncHealth();
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(1);
  expect(await notices('sync_recovered')).toHaveLength(0);
});

test.each(['IMPORT_ROWS_SKIPPED','NONEMPTY_REPORT_NOT_IMPORTED','IBKR_BACKFILL_RETRY_PENDING','IBKR_BACKFILL_RETRY_EXHAUSTED'])
('actionable %s import warning cannot announce recovery',async code=>{
  await failures(); await scheduler.syncHealth();
  await log('completed',2,{outcome:'warning',details:{warning_details:[{code}]}});
  await scheduler.syncHealth();
  expect((await notices('sync_failed')).filter(row=>!row.read)).toHaveLength(1);
  expect(await notices('sync_recovered')).toHaveLength(0);
});
