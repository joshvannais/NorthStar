'use strict';
const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const c = require('../enterprise/assuranceContract');
const { createAssuranceAdapterRegistry, isAssuranceAdapterRegistry } = require('../enterprise/assuranceAdapter');
const { EnterpriseAssuranceRepository, failure } = require('../enterprise/assuranceRepository');
const { requireAssuranceBody } = require('../enterprise/assuranceHttpBoundary');
function createEnterpriseAssuranceRouter() {
  const router = express.Router(), empty = createAssuranceAdapterRegistry();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount, requirePermission('settings', 'read'));
  const actor = req => ({ organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId, actorAccessRole: req.tenantContext.role, authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] });
  const repository = req => {
    const registry = req.app.locals.enterpriseAssuranceAdapters || empty;
    if (!isAssuranceAdapterRegistry(registry)) throw new c.EnterpriseAssuranceError(503);
    return new EnterpriseAssuranceRepository(null, registry);
  };
  const fail = (req, res, error) => { const safe = failure(error); return res.status(safe.status).json({ success: false, error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' }); };
  const respond = (req, res, data, status = 200) => res.status(status).json({ success: true, data, requestId: req.requestId || 'unavailable' });
  const noQuery = req => { if (req.originalUrl.includes('?')) throw new c.EnterpriseAssuranceError(400); };
  const key = (req, required) => {
    const count = req.rawHeaders.filter((_value, index) => index % 2 === 0).filter(name => name.toLowerCase() === 'idempotency-key').length;
    if (count !== (required ? 1 : 0)) throw new c.EnterpriseAssuranceError(400); return required ? c.uuid(req.headers['idempotency-key']) : null;
  };
  router.get('/session', async (req, res) => { try { noQuery(req); return respond(req, res, await repository(req).read(actor(req))); } catch (error) { return fail(req, res, error); } });
  router.get('/policy', requireRole('owner', 'admin'), requirePermission('organization', 'read'), async (req, res) => { try { noQuery(req); return respond(req, res, await repository(req).read(actor(req), 'policy')); } catch (error) { return fail(req, res, error); } });
  router.get('/policy/history', requireRole('owner', 'admin'), requirePermission('organization', 'read'), async (req, res) => {
    try {
      const parameters = new URL(req.originalUrl, 'http://local.invalid').searchParams, keys = [...parameters.keys()], cursor = parameters.get('beforeRevision');
      if (keys.some(name => name !== 'beforeRevision') || keys.length > 1 || (keys.length && (!/^[1-9][0-9]{0,9}$/.test(cursor) || Number(cursor) > 2147483647))) throw new c.EnterpriseAssuranceError(400);
      return respond(req, res, await repository(req).read(actor(req), 'policy_history', keys.length ? Number(cursor) : null));
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/policy/preview', requireRole('owner'), requirePermission('organization', 'update'), requireAssuranceBody, async (req, res) => { try { noQuery(req); key(req, false); return respond(req, res, await repository(req).policyPreview(actor(req), req.body)); } catch (error) { return fail(req, res, error); } });
  router.post('/policy/commit', requireRole('owner'), requirePermission('organization', 'update'), requireAssuranceBody, async (req, res) => { try { noQuery(req); const data = await repository(req).policyCommit(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); } });
  router.post('/challenge', requireAssuranceBody, async (req, res) => { try { noQuery(req); const data = await repository(req).challenge(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); } });
  router.post('/complete', requireAssuranceBody, async (req, res) => { try { noQuery(req); const data = await repository(req).complete(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); } });
  router.post('/execute/preview', requireRole('owner', 'admin'), requireAssuranceBody, async (req, res) => { try { noQuery(req); key(req, false); return respond(req, res, await repository(req).usePreview(actor(req), req.body)); } catch (error) { return fail(req, res, error); } });
  router.post('/execute/commit', requireRole('owner', 'admin'), requireAssuranceBody, async (req, res) => { try { noQuery(req); const data = await repository(req).execute(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); } });
  return router;
}
module.exports = { createEnterpriseAssuranceRouter };
