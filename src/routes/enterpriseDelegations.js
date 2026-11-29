'use strict';
const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const c = require('../enterprise/delegationContract');
const { EnterpriseDelegationRepository, failure } = require('../enterprise/delegationRepository');
const { requireDelegationBody } = require('../enterprise/delegationHttpBoundary');
function createEnterpriseDelegationsRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseDelegationRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount, requireRole('owner', 'admin'), requirePermission('settings', 'read'));
  const actor = req => ({ organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId, actorAccessRole: req.tenantContext.role,
    authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] });
  const fail = (req, res, error) => { const safe = failure(error); return res.status(safe.status).json({ success: false, error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' }); };
  const respond = (req, res, data, status = 200) => res.status(status).json({ success: true, data, requestId: req.requestId || 'unavailable' });
  const noQuery = req => { if (req.originalUrl.includes('?')) throw new c.EnterpriseDelegationError(400); };
  const key = (req, required) => {
    const count = req.rawHeaders.filter((_value, index) => index % 2 === 0).filter(name => name.toLowerCase() === 'idempotency-key').length;
    if (count !== (required ? 1 : 0)) throw new c.EnterpriseDelegationError(400); return required ? c.uuid(req.headers['idempotency-key']) : null;
  };
  router.get('/', requireRole('owner'), requirePermission('organization', 'read'), async (req, res) => {
    try { noQuery(req); return respond(req, res, await repository.read(actor(req), null, 'all')); } catch (error) { return fail(req, res, error); }
  });
  router.get('/mine', async (req, res) => {
    try { noQuery(req); return respond(req, res, await repository.read(actor(req))); } catch (error) { return fail(req, res, error); }
  });
  router.get('/:delegationId/history', async (req, res) => {
    try {
      const parameters = new URL(req.originalUrl, 'http://local.invalid').searchParams, keys = [...parameters.keys()], cursor = parameters.get('beforeRevision');
      if (keys.some(name => name !== 'beforeRevision') || keys.length > 1 || (keys.length && (!/^[1-9][0-9]{0,9}$/.test(cursor) || Number(cursor) > 2147483647))) throw new c.EnterpriseDelegationError(400);
      return respond(req, res, await repository.read(actor(req), c.uuid(req.params.delegationId), 'history', keys.length ? Number(cursor) : null));
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/preview', requireDelegationBody, async (req, res) => {
    try { noQuery(req); key(req, false); return respond(req, res, await repository.preview(actor(req), req.body)); } catch (error) { return fail(req, res, error); }
  });
  router.post('/commit', requireDelegationBody, async (req, res) => {
    try { noQuery(req); const data = await repository.commit(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); }
  });
  return router;
}
module.exports = { createEnterpriseDelegationsRouter };
