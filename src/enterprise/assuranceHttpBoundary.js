'use strict';
const express = require('express');
const { parseUnambiguousJson, contentTypeAllowed, contentEncodingAllowed, rawRequestPath } = require('../scheduling/recommendationHttpBoundary');
const { securityHeaders } = require('../middleware/security');
const validated = new WeakSet(), PATH = /^\/api\/enterprise\/assurance\/(?:policy\/(?:preview|commit)|challenge|complete|execute\/(?:preview|commit))\/?$/i;
const parser = express.raw({ limit: 65536, inflate: false, type: () => true });
const denied = (res, status) => res.status(status).json({ success: false, error: { code: 'enterprise_assurance_body_invalid', message: 'Assurance request is unavailable. Refresh the exact current session and policy.' } });
function assuranceBodyBoundary(req, res, next) {
  if (req.method !== 'POST' || !PATH.test(rawRequestPath(req))) return next();
  return securityHeaders(req, res, () => {
    res.set('Cache-Control', 'no-store'); res.vary('Cookie');
    if (!contentTypeAllowed(req) || !contentEncodingAllowed(req)) return denied(res, 415);
    return parser(req, res, error => {
      if (error) return denied(res, error.type === 'entity.too.large' ? 413 : 400);
      try {
        if (!Buffer.isBuffer(req.body)) return denied(res, 400);
        req.body = parseUnambiguousJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(req.body)); validated.add(req); return next();
      } catch (_error) { return denied(res, 400); }
    });
  });
}
const requireAssuranceBody = (req, res, next) => validated.has(req) ? next() : denied(res, 503);
module.exports = { assuranceBodyBoundary, requireAssuranceBody };
