const http = require('node:http');
const https = require('node:https');
const { readFileSync } = require('node:fs');
const { isIPv4 } = require('node:net');

const SNAPSHOT_PATH = '/api/v1/integrations/portfolio/snapshot';
const MAX_BYTES = 1024 * 1024;

function createRelay({ allowedPeer, upstreamPort, key, cert }) {
  if (!isIPv4(allowedPeer) || !Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error('Invalid relay scope');
  }
  return https.createServer({ key, cert, minVersion: 'TLSv1.2', requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', 'application/json');
    function fail(status, code) {
      res.writeHead(status).end(JSON.stringify({
        schemaVersion: '1', snapshotId: null, snapshotVersion: null, retrievedAt: new Date().toISOString(),
        requestedAccounts: [], coveredAccounts: [], accountCoverage: [], recordCount: 0,
        complete: false, consistent: false, errors: [{ code }], omittedRecords: [], positions: []
      }));
    }
    if (req.socket.remoteAddress !== allowedPeer) return fail(403, 'relay_peer_denied');
    if (req.url.split('?', 1)[0] !== SNAPSHOT_PATH || req.url.length > 2048) return fail(404, 'relay_route_denied');
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return fail(405, 'method_not_allowed');
    }
    if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
      return fail(400, 'relay_body_denied');
    }
    const authorization = req.headers.authorization;
    if (!/^Bearer hps_v1_[a-f0-9]{64}$/.test(authorization || '')) return fail(401, 'credential_required');

    const upstream = http.get({
      hostname: '127.0.0.1', port: upstreamPort, path: req.url,
      headers: { authorization, accept: 'application/json' }, signal: AbortSignal.timeout(20000)
    }, response => {
      if (![200, 400, 401, 403, 503].includes(response.statusCode) ||
          !/^application\/json(?:;|$)/i.test(response.headers['content-type'] || '')) {
        response.destroy();
        return fail(502, 'relay_upstream_unavailable');
      }
      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) response.destroy();
        else chunks.push(chunk);
      });
      response.once('close', () => {
        if (res.destroyed || res.writableEnded) return;
        if (!response.complete || size > MAX_BYTES) return fail(502, 'relay_upstream_unavailable');
        res.writeHead(response.statusCode).end(Buffer.concat(chunks, size));
      });
    });
    upstream.on('error', () => {
      if (!res.destroyed && !res.writableEnded) fail(502, 'relay_upstream_unavailable');
    });
    res.once('close', () => upstream.destroy());
  });
}

if (require.main === module) {
  try {
    const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    if (!isIPv4(config.bindAddress) || config.bindAddress === '0.0.0.0' ||
        !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      throw new Error('Invalid bind address or port');
    }
    const server = createRelay({
      allowedPeer: config.allowedPeer,
      upstreamPort: config.upstreamPort,
      key: readFileSync(config.keyFile),
      cert: readFileSync(config.certFile)
    });
    server.on('error', () => {
      process.stderr.write('Snapshot relay could not listen.\n');
      process.exitCode = 1;
    });
    server.listen(config.port, config.bindAddress);
  } catch {
    process.stderr.write('Snapshot relay configuration is invalid.\n');
    process.exitCode = 1;
  }
}

module.exports = { createRelay };
