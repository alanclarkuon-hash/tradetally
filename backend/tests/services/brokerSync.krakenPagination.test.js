jest.mock('axios', () => ({post: jest.fn()}));
jest.mock('../../src/config/database', () => ({connect: jest.fn(), query: jest.fn()}));
const service = require('../../src/services/brokerSync/krakenService');
const rows = (start, length) => Object.fromEntries(Array.from({length}, (_, i) => [`synthetic-${start+i}`, {time: start+i+1, amount: '1'}]));
afterEach(() => jest.restoreAllMocks());

test.each(['trades', 'ledger'])('%s follows cursors with non-total/changing/null counts and fixed bounds', async field => {
  const path = field === 'trades' ? '/0/private/TradesHistory' : '/0/private/Ledgers';
  const spy = jest.spyOn(service, 'read')
    .mockResolvedValueOnce({[field]: rows(0, 50), count: 250000, cursor: {next: 'opaque-one'}})
    .mockResolvedValueOnce({[field]: rows(50, 50), count: null, cursor: {next: 'opaque-two'}})
    .mockResolvedValueOnce({[field]: {}, count: 100, cursor: {next: null}});
  expect(Object.keys(await service.history({}, path, field, 200, 10))).toHaveLength(100);
  expect(spy.mock.calls.map(call => call[2].cursor)).toEqual([undefined, 'opaque-one', 'opaque-two']);
  for (const call of spy.mock.calls) {
    expect(call[2]).toMatchObject({type: 'all', start: '10', end: '200', with_cursor: 'true'});
    expect(call[2]).not.toHaveProperty('ofs');
  }
});

test.each([0, 1, 50])('terminal page of %i rows completes without trusting a count', async length => {
  jest.spyOn(service, 'read').mockResolvedValue({ledger: rows(0, length), count: null});
  expect(Object.keys(await service.history({}, '/0/private/Ledgers', 'ledger', 200))).toHaveLength(length);
  expect(service.read).toHaveBeenCalledTimes(1);
});

test.each([[], 'token', 3, {next: ''}, {next: 3}, {next: {}}, {next: []}])('rejects malformed cursor %j', async cursor => {
  jest.spyOn(service, 'read').mockResolvedValue({ledger: rows(0, 1), count: 1, cursor});
  await expect(service.history({}, '/0/private/Ledgers', 'ledger', 200)).rejects.toThrow(/cursor/i);
});

test('rejects a cursor cycle even if each page has unique identities', async () => {
  jest.spyOn(service, 'read').mockResolvedValueOnce({ledger: rows(0, 1), cursor: {next: 'one'}})
    .mockResolvedValueOnce({ledger: rows(1, 1), cursor: {next: 'two'}})
    .mockResolvedValueOnce({ledger: rows(2, 1), cursor: {next: 'one'}});
  await expect(service.history({}, '/0/private/Ledgers', 'ledger', 200)).rejects.toThrow(/cursor/i);
});

test('rejects an empty page that claims another cursor', async () => {
  jest.spyOn(service, 'read').mockResolvedValue({ledger: {}, cursor: {next: 'one'}});
  await expect(service.history({}, '/0/private/Ledgers', 'ledger', 200)).rejects.toThrow(/empty|incomplete/i);
});

test.each([false, true])('repeated identities fail (changed=%s)', async changed => {
  jest.spyOn(service, 'read').mockResolvedValueOnce({ledger: rows(0, 1), cursor: {next: 'one'}})
    .mockResolvedValueOnce({ledger: {'synthetic-0': {time: 1, amount: changed ? '2' : '1'}}});
  await expect(service.history({}, '/0/private/Ledgers', 'ledger', 200)).rejects.toThrow(changed ? /conflicting/ : /repeated/);
});

test.each([null, [], 'invalid', {a: null}, {a: {time: null}}, {a: {time: 'bad'}}])('rejects invalid page rows %j', async ledger => {
  jest.spyOn(service, 'read').mockResolvedValue({ledger});
  await expect(service.history({}, '/0/private/Ledgers', 'ledger', 200)).rejects.toThrow(/invalid|incomplete/i);
});
const dbForPagination = require('../../src/config/database');
const permissionsForPagination = ['query-funds','query-open-trades','query-closed-trades','query-ledger'];
test('failed ledger continuation never reconciles or replaces the previous snapshot', async () => {
  const info = {iban:'synthetic-pagination-owner',permissions:permissionsForPagination};
  const connection = {userId:'owner',id:'connection',externalAccountId:service.keyInfo(info).accountId};
  dbForPagination.query.mockResolvedValue({rows:[{payload:{reconciled:true,historyDownloaded:true,historyEnd:100,trades:{},ledger:{}}}]});
  jest.spyOn(service,'read').mockImplementation(async (c,path,params) => {
    if(path.endsWith('GetApiKeyInfo'))return info;
    if(path.endsWith('BalanceEx'))return {};
    if(path.endsWith('Allocations'))return {items:[]};
    if(path.endsWith('OpenPositions'))return {};
    if(path.endsWith('TradesHistory'))return {trades:{},count:0};
    if(!params.cursor)return {ledger:rows(0,1),cursor:{next:'one'}};
    throw Error('Synthetic provider read failure');
  });
  await expect(service.syncTrades(connection)).rejects.toThrow('Synthetic provider read failure');
  expect(dbForPagination.query).toHaveBeenCalledTimes(1);
  expect(dbForPagination.query.mock.calls[0][0]).toMatch(/^SELECT payload/);
});
