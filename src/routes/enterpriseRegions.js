'use strict';

const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const { EnterpriseRegionRepository, failure } = require('../enterprise/regionRepository');
const { EnterpriseRegionError, uuid } = require('../enterprise/regionContract');
const { requireRegionBody } = require('../enterprise/regionHttpBoundary');

function createEnterpriseRegionsRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseRegionRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount, requireRole('owner', 'admin'), requirePermission('settings', 'read'));
  function actor(req) {
    return { organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId,
      actorAccessRole: req.tenantContext.role, authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] };
  }
  function fail(req, res, error) {
    const safe = failure(error);
    return res.status(safe.status).json({ success: false, error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' });
  }
  router.get('/', requirePermission('organization', 'read'), async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new EnterpriseRegionError(400);
      return res.json({ success: true, data: await repository.read(actor(req)), requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  router.get('/:regionId/history', requirePermission('organization', 'read'), async (req, res) => {
    try {
      const regionId = uuid(req.params.regionId), entries = [...new URL(req.originalUrl, 'http://local.invalid').searchParams.entries()];
      if (entries.length > 1 || (entries.length && (entries[0][0] !== 'beforeRevision' || !/^[1-9][0-9]*$/.test(entries[0][1]) ||
          !Number.isSafeInteger(Number(entries[0][1])) || Number(entries[0][1]) > 2147483647))) throw new EnterpriseRegionError(400);
      return res.json({ success: true, data: await repository.read(actor(req), regionId, 'history', entries.length ? Number(entries[0][1]) : null), requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/preview', requireRegionBody, requireRole('owner'), requirePermission('organization', 'update'), async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new EnterpriseRegionError(400);
      return res.json({ success: true, data: await repository.preview(actor(req), req.body), requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/commit', requireRegionBody, requireRole('owner'), requirePermission('organization', 'update'), async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new EnterpriseRegionError(400);
      const keys = req.rawHeaders.filter((_value, index) => index % 2 === 0).filter(name => name.toLowerCase() === 'idempotency-key');
      if (keys.length !== 1) throw new EnterpriseRegionError(400);
      const data = await repository.commit(actor(req), req.body, req.headers['idempotency-key']);
      return res.status(data.replayed ? 200 : 201).json({ success: true, data, requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  return router;
}

module.exports = { createEnterpriseRegionsRouter };
