'use strict';
const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const c = require('../enterprise/recoveryContract');
const { EnterpriseRecoveryRepository, failure } = require('../enterprise/recoveryRepository');
const { requireRecoveryBody } = require('../enterprise/recoveryHttpBoundary');
function createEnterpriseRecoveryRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseRecoveryRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount);
  const actor = req => ({ organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId, actorAccessRole: req.tenantContext.role, authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] });
  const fail = (req, res, error) => { const safe = failure(error); return res.status(safe.status).json({ success: false, error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' }); };
  const respond = (req, res, data, status = 200) => res.status(status).json({ success: true, data, requestId: req.requestId || 'unavailable' });
  const noQuery = req => { if (req.originalUrl.includes('?')) throw new c.EnterpriseRecoveryError(400); };
  // Own-session presentation only. The ID already belongs to this exact
  // authenticated request; it never authorizes a selected session or mutation.
  const ownSessionProjection = (req, data) => data.subject.userId === req.tenantContext.userId
    ? { ...data, actingSessionId: req.authSession.id } : data;
  const key = (req, required) => {
    const count = req.rawHeaders.filter((_value, index) => index % 2 === 0).filter(name => name.toLowerCase() === 'idempotency-key').length;
    if (count !== (required ? 1 : 0)) throw new c.EnterpriseRecoveryError(400); return required ? c.uuid(req.headers['idempotency-key']) : null;
  };
  router.get('/mine', requirePermission('settings', 'read'), async (req, res) => {
    try { noQuery(req); return respond(req, res, ownSessionProjection(req, await repository.read(actor(req), req.tenantContext.userId))); } catch (error) { return fail(req, res, error); }
  });
  router.get('/subjects/:userId', requireRole('owner', 'admin'), requirePermission('organization', 'read'), async (req, res) => {
    try { noQuery(req); return respond(req, res, ownSessionProjection(req, await repository.read(actor(req), c.uuid(req.params.userId)))); } catch (error) { return fail(req, res, error); }
  });
  router.get('/subjects/:userId/history', async (req, res) => {
    try {
      const parameters = new URL(req.originalUrl, 'http://local.invalid').searchParams, keys = [...parameters.keys()], value = parameters.get('beforeRevision');
      if (keys.length > 1 || keys.some(name => name !== 'beforeRevision') || (keys.length && (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 2147483647))) throw new c.EnterpriseRecoveryError(400);
      return respond(req, res, await repository.read(actor(req), c.uuid(req.params.userId), 'history', keys.length ? Number(value) : null));
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/preview', requireRecoveryBody, requirePermission('settings', 'read'), async (req, res) => {
    try { noQuery(req); key(req, false); return respond(req, res, await repository.preview(actor(req), req.body)); } catch (error) { return fail(req, res, error); }
  });
  router.post('/commit', requireRecoveryBody, requirePermission('settings', 'read'), async (req, res) => {
    try { noQuery(req); const data = await repository.commit(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); }
  });
  return router;
}
module.exports = { createEnterpriseRecoveryRouter };
