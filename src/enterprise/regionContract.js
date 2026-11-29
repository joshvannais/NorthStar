'use strict';

const roles = require('./customRoleContract');
const CONTRACT = 'northstar.enterprise.region-definitions.v1';
const REVIEW = 'northstar.enterprise.region-review.v1';
const AUTHORITY = 'northstar.enterprise.region-authority.v1';
const OVERLAP = 'allow_same_company';
const MAX_LOCATIONS = 128; // A request bound, never a commercial allowance.
const ACTIONS = Object.freeze(['create', 'revise', 'activate', 'deactivate', 'revoke']);

class EnterpriseRegionError extends Error {
  constructor(status, code = 'enterprise_region_unavailable') {
    super('Region administration is unavailable. Refresh the current company and review its exact location mapping.');
    this.name = 'EnterpriseRegionError'; this.status = status; this.code = code;
  }
}
const invalid = () => { throw new EnterpriseRegionError(400, 'enterprise_region_invalid'); };
function checked(work) { try { return work(); } catch (_error) { return invalid(); } }
const own = (value, fields) => checked(() => roles.own(value, fields));
const uuid = value => checked(() => roles.uuid(value));
const hash = value => checked(() => roles.hash(value));
const pin = (value, empty = false) => checked(() => roles.pin(value, empty));
function text(value, maximum) {
  return checked(() => {
    const result = roles.text(value, maximum);
    if (result.trim() !== result) return invalid();
    return result;
  });
}
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function definition(raw) {
  const value = own(raw, ['name', 'overlapRule', 'locations']);
  if (value.overlapRule !== OVERLAP || !Array.isArray(value.locations) ||
      Object.getPrototypeOf(value.locations) !== Array.prototype || value.locations.length > MAX_LOCATIONS ||
      Reflect.ownKeys(value.locations).length !== value.locations.length + 1) return invalid();
  const locations = Array.from({ length: value.locations.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value.locations, String(index));
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
    const row = own(descriptor.value, ['locationId', 'pin']);
    return { locationId: uuid(row.locationId), pin: pin(row.pin) };
  });
  if (locations.some((row, index) => index > 0 && row.locationId <= locations[index - 1].locationId)) return invalid();
  return freeze({ name: text(value.name, 160), overlapRule: OVERLAP, locations });
}
function normalize(raw, committed = false) {
  const fields = ['contract', 'action', 'regionId', 'expected', 'definition', 'reason', 'authorityBinding'];
  const value = own(raw, committed ? [...fields, 'review'] : fields);
  if (value.contract !== CONTRACT || !ACTIONS.includes(value.action)) return invalid();
  const content = ['create', 'revise'].includes(value.action) ? definition(value.definition) : null;
  if (content === null && value.definition !== null) return invalid();
  const result = { contract: CONTRACT, action: value.action, regionId: uuid(value.regionId),
    expected: pin(value.expected, value.action === 'create'), definition: content,
    reason: text(value.reason, 2000), authorityBinding: hash(value.authorityBinding) };
  if (value.action === 'create' && result.expected.revision !== 0) return invalid();
  if (committed) {
    const review = own(value.review, ['contract', 'digest', 'confirmed']);
    if (review.contract !== REVIEW || review.confirmed !== true) return invalid();
    result.review = { contract: REVIEW, digest: hash(review.digest), confirmed: true };
  }
  return freeze(result);
}
function administrationOperations() {
  const read = Object.freeze([{ resource: 'organization', action: 'read' }, { resource: 'settings', action: 'read' }].map(Object.freeze));
  const write = Object.freeze([{ resource: 'organization', action: 'update' }, { resource: 'settings', action: 'read' }].map(Object.freeze));
  return Object.freeze([
    Object.freeze({ method: 'GET', path: '/api/enterprise/regions', permissions: read, fixedRoles: Object.freeze(['owner', 'admin']) }),
    Object.freeze({ method: 'GET', path: '/api/enterprise/regions/:regionId/history', permissions: read, fixedRoles: Object.freeze(['owner', 'admin']) }),
    ...['preview', 'commit'].map(stage => Object.freeze({ method: 'POST', path: '/api/enterprise/regions/' + stage,
      actions: ACTIONS, permissions: write, fixedRoles: Object.freeze(['owner']) })),
  ]);
}

// This new closed administration contract does not extend capability-contract.v1,
// assignment scopes or the generic organization/location identity declaration.
module.exports = { CONTRACT, REVIEW, AUTHORITY, OVERLAP, MAX_LOCATIONS, ACTIONS, EnterpriseRegionError,
  own, uuid, hash, pin, text, definition, normalize, administrationOperations };
