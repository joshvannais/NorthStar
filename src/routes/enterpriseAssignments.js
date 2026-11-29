'use strict';

const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const c = require('../enterprise/assignmentContract');
const { EnterpriseAssignmentRepository, failure } = require('../enterprise/assignmentRepository');
const { requireAssignmentBody } = require('../enterprise/assignmentHttpBoundary');
function createEnterpriseAssignmentsRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseAssignmentRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount);
  const actor = req => ({ organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId,
    actorAccessRole: req.tenantContext.role, authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] });
  const fail = (req, res, error) => { const safe = failure(error); return res.status(safe.status).json({ success: false,
    error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' }); };
  const respond = (req, res, data, status = 200) => res.status(status).json({ success: true, data, requestId: req.requestId || 'unavailable' });
  const key = (req, required) => {
    const count = req.rawHeaders.filter((_value, index) => index % 2 === 0).filter(name => name.toLowerCase() === 'idempotency-key').length;
    if (count !== (required ? 1 : 0)) throw new c.EnterpriseAssignmentError(400);
    return required ? c.uuid(req.headers['idempotency-key']) : null;
  };
  const noQuery = req => { if (req.originalUrl.includes('?')) throw new c.EnterpriseAssignmentError(400); };
  router.get('/', requireRole('owner', 'admin'), requirePermission('organization', 'read'), async (req, res) => {
    try { noQuery(req); return respond(req, res, await repository.read(actor(req))); } catch (error) { return fail(req, res, error); }
  });
  router.get('/mine', requirePermission('settings', 'read'), async (req, res) => {
    try { noQuery(req); return respond(req, res, await repository.read(actor(req), null, 'mine')); } catch (error) { return fail(req, res, error); }
  });
  router.get('/:assignmentId/history', async (req, res) => {
    try {
      const assignmentId = c.uuid(req.params.assignmentId), parameters = new URL(req.originalUrl, 'http://local.invalid').searchParams;
      const keys = [...parameters.keys()], cursor = parameters.get('beforeRevision');
      if (keys.some(name => name !== 'beforeRevision') || keys.length > 1 || (keys.length && (!/^[1-9][0-9]{0,9}$/.test(cursor) || Number(cursor) > 2147483647))) throw new c.EnterpriseAssignmentError(400);
      return respond(req, res, await repository.read(actor(req), assignmentId, 'history', keys.length ? Number(cursor) : null));
    } catch (error) { return fail(req, res, error); }
  });
  router.post('/preview', requireAssignmentBody, requireRole('owner'), requirePermission('organization', 'update'), async (req, res) => {
    try { noQuery(req); key(req, false); return respond(req, res, await repository.preview(actor(req), req.body)); } catch (error) { return fail(req, res, error); }
  });
  router.post('/commit', requireAssignmentBody, requireRole('owner'), requirePermission('organization', 'update'), async (req, res) => {
    try { noQuery(req); const data = await repository.commit(actor(req), req.body, key(req, true)); return respond(req, res, data, data.replayed ? 200 : 201); } catch (error) { return fail(req, res, error); }
  });
  router.post('/use', requireAssignmentBody, async (req, res) => {
    try {
      noQuery(req); const body = c.normalizeUse(req.body), committing = body.operation.path === '/api/enterprise/locations/commit';
      const data = await repository.use(actor(req), body, key(req, committing)); return respond(req, res, data, committing && !data.replayed ? 201 : 200);
    } catch (error) { return fail(req, res, error); }
  });
  return router;
}
module.exports = { createEnterpriseAssignmentsRouter };
