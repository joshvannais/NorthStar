'use strict';

const read = require('./regionalReadContract');
const CONTRACT = 'northstar.enterprise.regional-explanations.v1';
// Two independently bounded 3B reads: at most 400 processed source rows, not
// an expanded 3B page or a sum across overlapping regions/periods.
const MAX_LEARNING = 2, MAX_DRILLDOWNS = 4;
class EnterpriseRegionalExplanationError extends Error {
  constructor(status = 503, code = 'enterprise_regional_explanations_unavailable') {
    super('Regional explanations are unavailable. Refresh the exact current sources.');
    this.name = 'EnterpriseRegionalExplanationError'; this.status = status; this.code = code;
  }
}
function invalid() { throw new EnterpriseRegionalExplanationError(400, 'enterprise_regional_explanations_invalid'); }
function normalize(raw) {
  try {
    const value = read.own(raw, ['contract', 'left', 'right', 'learningEstimates', 'forecast', 'drilldowns']);
    if (value.contract !== CONTRACT || value.forecast !== 'current_paid_journey') return invalid();
    const left = read.normalize(value.left), right = read.normalize(value.right);
    const organizationId = left.regions[0].reference.organizationId;
    if (right.regions[0].reference.organizationId !== organizationId) return invalid();
    const typed = (rawRow, kind, withPin) => {
      const row = read.own(rawRow, withPin ? ['reference', 'pin'] : ['reference']);
      const reference = read.own(row.reference, ['kind', 'organizationId', 'id']);
      if (reference.kind !== kind || reference.organizationId !== organizationId) return invalid();
      const result = { reference: { kind, organizationId: read.uuid(reference.organizationId), id: read.uuid(reference.id) } };
      if (withPin) result.pin = read.pin(row.pin);
      return result;
    };
    const learningEstimates = read.array(value.learningEstimates, MAX_LEARNING).map(row => typed(row, 'estimate_identity', false));
    const drilldowns = read.array(value.drilldowns, MAX_DRILLDOWNS).map(row => typed(row, 'location_identity', true));
    for (const rows of [learningEstimates, drilldowns]) if (rows.some((row, index) => index && row.reference.id <= rows[index - 1].reference.id)) return invalid();
    return read.freeze({ contract: CONTRACT, left, right, learningEstimates, forecast: value.forecast, drilldowns });
  } catch (_error) { return invalid(); }
}
function failure(error) {
  if (error instanceof EnterpriseRegionalExplanationError) return error;
  const status = Number.isInteger(error?.status) && [400, 403, 404, 409].includes(error.status) ? error.status :
    error?.code === '42501' ? 403 : error?.code === 'P0002' ? 404 : ['40001', '40P01', '55P03'].includes(error?.code) ? 409 : 503;
  return new EnterpriseRegionalExplanationError(status, status === 409 ? 'enterprise_regional_explanations_changed' : undefined);
}
function operations() {
  return read.freeze([{ method: 'POST', path: '/api/enterprise/regional/explanations', fixedRoles: ['owner', 'admin'],
    permissions: ['organization:read', 'settings:read', 'learning:read', 'forecast:read'], currentCookieCsrfRequired: true,
    readOnlyMeaning: 'business_auth_and_private_source_rows', inheritedRequestAuditAppends: true,
    grantsAccess: false, forecastCalculationInvoked: false }]);
}
module.exports = { CONTRACT, MAX_LEARNING, MAX_DRILLDOWNS, EnterpriseRegionalExplanationError, invalid, normalize, failure, operations };
