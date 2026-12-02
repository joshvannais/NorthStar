'use strict';

const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const c = require('../enterprise/regionalExplanationContract');
const { EnterpriseRegionalExplanationRepository } = require('../enterprise/regionalExplanationRepository');
const { requireRegionalExplanationBody } = require('../enterprise/regionalExplanationHttpBoundary');
function createEnterpriseRegionalExplanationsRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseRegionalExplanationRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount, requireRole('owner', 'admin'), requirePermission('settings', 'read'),
    requirePermission('organization', 'read'), requirePermission('learning', 'read'), requirePermission('forecast', 'read'));
  router.post('/explanations', requireRegionalExplanationBody, async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new c.EnterpriseRegionalExplanationError(400, 'enterprise_regional_explanations_invalid');
      const input = { organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId,
        actorAccessRole: req.tenantContext.role, authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] };
      const data = await repository.explain(input, req.body);
      return res.json({ success: true, data, requestId: req.requestId || 'unavailable' });
    } catch (error) {
      const safe = c.failure(error);
      return res.status(safe.status).json({ success: false, error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' });
    }
  });
  return router;
}
module.exports = { createEnterpriseRegionalExplanationsRouter };
