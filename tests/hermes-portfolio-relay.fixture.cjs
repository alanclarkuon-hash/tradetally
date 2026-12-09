const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createRelay } = require('../scripts/hermes-portfolio-relay.cjs');

const folder = process.env.HERMES_FIXTURE_TLS_DIR;
const cert = readFileSync(join(folder, 'cert.pem'));
const key = readFileSync(join(folder, 'key.pem'));
const route = '/api/v1/integrations/portfolio/snapshot';
const authorization = 'Bearer hps_v1_' + 'b'.repeat(64);
const servers = [];
const seen = [];

async function listen(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

let port;
let deniedPort;
before(async () => {
  const upstreamPort = await listen(http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url.endsWith('?fixture=large')) {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('x'.repeat(1024 * 1024 + 1));
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'fixture=do-not-forward' })
      .end('{"complete":true,"recordCount":0}');
  }));
  port = await listen(createRelay({ allowedPeer: '127.0.0.1', upstreamPort, key, cert }));
  deniedPort = await listen(createRelay({ allowedPeer: '127.0.0.2', upstreamPort, key, cert }));
});

after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
});

function call(options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1', port, path: route, ca: cert, headers: { authorization }, ...options
    }, res => {
      const chunks = [];
      res.on('data', data => chunks.push(data));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('trusted HTTPS returns the upstream snapshot and strips ambient headers', async () => {
  const path = route + '?accountId=synthetic';
  const response = await call({ path, headers: { authorization, cookie: 'fixture=private', 'x-forwarded-for': 'other' } });
  assert.equal(response.status, 200);
  assert.equal(response.body.complete, true);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(seen[0].url, path);
  assert.equal(seen[0].headers.authorization, authorization);
  assert.equal(seen[0].headers.cookie, undefined);
  assert.equal(seen[0].headers['x-forwarded-for'], undefined);
  await assert.rejects(call({ ca: undefined }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
});

test('peer, path, method and credential restrictions deny before forwarding', async () => {
  const beforeCount = seen.length;
  assert.equal((await call({ port: deniedPort })).status, 403);
  assert.equal((await call({ path: '/api/admin/users' })).status, 404);
  assert.equal((await call({ path: route + '/' })).status, 404);
  assert.equal((await call({ method: 'POST' })).status, 405);
  assert.equal((await call({ headers: { authorization: 'Bearer fixture-jwt' } })).status, 401);
  assert.equal(seen.length, beforeCount);
});

test('an oversized upstream response becomes an explicit failure', async () => {
  const response = await call({ path: route + '?fixture=large' });
  assert.equal(response.status, 502);
  assert.equal(response.body.complete, false);
  assert.equal(response.body.consistent, false);
});
