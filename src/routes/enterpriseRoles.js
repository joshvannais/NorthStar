'use strict';

const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const { EnterpriseCustomRoleRepository, failure } = require('../enterprise/customRoleRepository');
const { EnterpriseCustomRoleError, uuid, catalogue } = require('../enterprise/customRoleContract');
const { requireCustomRoleBody } = require('../enterprise/customRoleHttpBoundary');

function createEnterpriseRolesRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseCustomRoleRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount, requireRole('owner', 'admin'));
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
      if (req.originalUrl.includes('?')) throw new EnterpriseCustomRoleError(400);
      const supportedRequirements = catalogue(), data = await repository.read(actor(req));
      return res.json({ success: true, data: { ...data, supportedRequirements }, requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  router.get('/:roleId/history', requirePermission('organization', 'read'), async (req, res) => {
    try {
      const roleId = uuid(req.params.roleId), url = new URL(req.originalUrl, 'http://local.invalid'), entries = [...url.searchParams.entries()];
      if (entries.length > 1 || (entries.length && (entries[0][0] !== 'beforeRevision' || !/^[1-9][0-9]*$/.test(entries[0][1]) || !Number.isSafeInteger(Number(entries[0][1])) || Number(entries[0][1]) > 2147483647))) throw new EnterpriseCustomRoleError(400);
      return res.json({ success: true, data: await repository.read(actor(req), roleId, 'history', entries.length ? Number(entries[0][1]) : null), requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  // Core permission administration intentionally has no premium subscription gate.
  router.post('/preview', requireCustomRoleBody, requireRole('owner'), requirePermission('organization', 'update'), async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new EnterpriseCustomRoleError(400);
      return res.json({ success: true, data: await repository.preview(actor(req), req.body), requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/commit', requireCustomRoleBody, requireRole('owner'), requirePermission('organization', 'update'), async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new EnterpriseCustomRoleError(400);
      const keys = req.rawHeaders.filter((_value, index) => index % 2 === 0).filter(name => name.toLowerCase() === 'idempotency-key');
      if (keys.length !== 1) throw new EnterpriseCustomRoleError(400);
      const data = await repository.commit(actor(req), req.body, req.headers['idempotency-key']);
      return res.status(data.replayed ? 200 : 201).json({ success: true, data, requestId: req.requestId || 'unavailable' });
    } catch (error) { return fail(req, res, error); }
  });
  return router;
}

module.exports = { createEnterpriseRolesRouter };
