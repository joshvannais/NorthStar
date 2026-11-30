'use strict';

const express = require('express');
const { requireSession, requireVerifiedAccount, requireRole } = require('../auth/middleware');
const { requirePermission } = require('../auth/permissions');
const { EnterpriseRegionalReadRepository, failure } = require('../enterprise/regionalReadRepository');
const { EnterpriseRegionalReadError } = require('../enterprise/regionalReadContract');
const { requireRegionalReadBody } = require('../enterprise/regionalReadHttpBoundary');
function createEnterpriseRegionalReadModelRouter(options = {}) {
  const router = express.Router(), repository = options.repository || new EnterpriseRegionalReadRepository();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });
  router.use(requireSession, requireVerifiedAccount, requireRole('owner', 'admin'), requirePermission('settings', 'read'), requirePermission('organization', 'read'));
  router.post('/read-model', requireRegionalReadBody, async (req, res) => {
    try {
      if (req.originalUrl.includes('?')) throw new EnterpriseRegionalReadError(400, 'enterprise_regional_read_invalid');
      const input = { organizationId: req.tenantContext.organizationId, actorUserId: req.tenantContext.userId,
        actorAccessRole: req.tenantContext.role, authSessionId: req.authSession.id, csrfToken: req.headers['x-csrf-token'] };
      const data = await repository.read(input, req.body);
      return res.json({ success: true, data, requestId: req.requestId || 'unavailable' });
    } catch (error) {
      const safe = failure(error);
      return res.status(safe.status).json({ success: false, error: { code: safe.code, message: safe.message }, requestId: req.requestId || 'unavailable' });
    }
  });
  return router;
}
module.exports = { createEnterpriseRegionalReadModelRouter };
