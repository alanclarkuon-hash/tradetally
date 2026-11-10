const express = require('express');
const { readFile } = require('node:fs/promises');
const { createHash, timingSafeEqual } = require('node:crypto');
const db = require('../../config/database');
const { readSnapshot } = require('../../services/portfolioIntegration');

const router = express.Router();
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TOKEN = /^Bearer (hps_v1_[a-f0-9]{64})$/;
const PATH = '/api/v1/integrations/portfolio/snapshot';
const MAX_RESPONSE_BYTES = 1024 * 1024;

function fail(res, status, code, requestedAccounts = []) {
  return res.status(status).json({
    schemaVersion: '1', snapshotId: null, snapshotVersion: null, retrievedAt: new Date().toISOString(),
    requestedAccounts, coveredAccounts: [], accountCoverage: [], recordCount: 0,
    complete: false, consistent: false, errors: [{ code }], omittedRecords: [], positions: []
  });
}

async function loadGrant() {
  if (!process.env.HERMES_PORTFOLIO_GRANT_FILE) return null;
  const grant = JSON.parse(await readFile(process.env.HERMES_PORTFOLIO_GRANT_FILE, 'utf8'));
  if (typeof grant.ownerId !== 'string' || !UUID.test(grant.ownerId) ||
      typeof grant.tokenSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(grant.tokenSha256) ||
      !Array.isArray(grant.accountIds) || grant.accountIds.length < 1 || grant.accountIds.length > 20 ||
      !grant.accountIds.every(id => typeof id === 'string' && UUID.test(id)) ||
      new Set(grant.accountIds).size !== grant.accountIds.length ||
      !Number.isInteger(grant.maxAgeSeconds) || grant.maxAgeSeconds < 60 || grant.maxAgeSeconds > 604800 ||
      typeof grant.expiresAt !== 'string' || !grant.expiresAt.endsWith('Z') ||
      !Number.isFinite(Date.parse(grant.expiresAt))) return null;
  return grant;
}

router.all(PATH, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return fail(res.set('Allow', 'GET'), 405, 'method_not_allowed');
  const token = TOKEN.exec(req.get('Authorization') || '')?.[1];
  if (!token) return fail(res, 401, 'credential_required');
  let grant;
  try {
    grant = await loadGrant();
  } catch {
    return fail(res, 503, 'integration_unavailable');
  }
  if (!grant) return fail(res, 503, 'integration_unavailable');
  if (Date.parse(grant.expiresAt) <= Date.now() ||
      !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(grant.tokenSha256, 'hex'))) {
    return fail(res, 401, 'credential_invalid_or_expired');
  }

  const queryKeys = Object.keys(req.query);
  const supplied = req.query.accountId;
  const accountIds = supplied === undefined ? grant.accountIds : Array.isArray(supplied) ? supplied : [supplied];
  if (queryKeys.some(key => key !== 'accountId') || !accountIds.length || accountIds.length > 20 ||
      !accountIds.every(id => typeof id === 'string' && UUID.test(id)) ||
      new Set(accountIds).size !== accountIds.length) return fail(res, 400, 'invalid_account_request');
  if (!accountIds.every(id => grant.accountIds.includes(id))) return fail(res, 403, 'account_scope_denied');

  try {
    const snapshot = await readSnapshot(db, grant, accountIds);
    if (snapshot.denied) return fail(res, 403, 'account_scope_denied');
    if (snapshot.oversized) return fail(res, 503, 'snapshot_too_large', accountIds);
    const json = JSON.stringify(snapshot);
    if (Buffer.byteLength(json) > MAX_RESPONSE_BYTES) return fail(res, 503, 'snapshot_too_large', accountIds);
    return res.type('application/json').send(json);
  } catch {
    // Broker payloads, SQL errors and credentials never enter the response/log.
    return fail(res, 503, 'snapshot_unavailable', accountIds);
  }
});

function mountPortfolioIntegration(app) {
  app.use((req, res, next) => {
    if (req.path === PATH) return router(req, res, next);
    const dedicatedBearer = /^Bearer\s+hps_v1_/i.test(req.get('Authorization') || '');
    const dedicatedKey = /^hps_v1_/i.test(req.get('X-API-Key') || '');
    if (dedicatedBearer || dedicatedKey) {
      return fail(res.set('Cache-Control', 'private, no-store'), 403, 'credential_scope_denied');
    }
    next();
  });
}

module.exports = { mountPortfolioIntegration };
