'use strict';

const capabilities = require('./capabilityContract');
const roles = require('./customRoleContract');
const locations = require('./locationContract');
const CONTRACT = 'northstar.enterprise.assignment-lifecycle.v1';
const REVIEW = 'northstar.enterprise.assignment-review.v1';
const AUTHORITY = 'northstar.enterprise.assignment-authority.v1';
const USE = 'northstar.enterprise.assignment-use.v1';
const RESULT = 'northstar.enterprise.assignment-use-result.v1';
const ACTIONS = Object.freeze(['grant', 'revoke']);
class EnterpriseAssignmentError extends Error {
  constructor(status, code = 'enterprise_assignment_unavailable') {
    super('Scoped assignment is unavailable. Refresh the current account and review its exact scope.');
    this.name = 'EnterpriseAssignmentError'; this.status = status; this.code = code;
  }
}
const invalid = () => { throw new EnterpriseAssignmentError(400, 'enterprise_assignment_invalid'); };
function checked(work) { try { return work(); } catch (_error) { return invalid(); } }
const own = (value, fields) => checked(() => roles.own(value, fields));
const uuid = value => checked(() => roles.uuid(value));
const hash = value => checked(() => roles.hash(value));
const pin = (value, empty = false) => checked(() => roles.pin(value, empty));
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
function array(value, maximum) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 1 || value.length > maximum ||
      Reflect.ownKeys(value).length !== value.length + 1) return invalid();
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
    return descriptor.value;
  });
}
function scope(raw) {
  return checked(() => {
    const kind = raw && Object.getOwnPropertyDescriptor(raw, 'kind')?.value;
    if (!['company', 'locations'].includes(kind)) return invalid();
    if (kind === 'company') { own(raw, ['kind']); return Object.freeze({ kind: 'company' }); }
    const value = own(raw, ['kind', 'locationIds']), ids = array(value.locationIds, 32).map(uuid);
    if (ids.some((id, index) => index > 0 && id <= ids[index - 1])) return invalid();
    return freeze({ kind: 'locations', locationIds: ids });
  });
}
function expiry(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return invalid();
  return value;
}
function requirements(raw) {
  return checked(() => roles.definition({ name: 'Explicit assignment references', capabilityContract: capabilities.CONTRACT, requirements: raw }).requirements);
}
function indexFor(operation) {
  return capabilities.listOperations({ contract: capabilities.CONTRACT }).findIndex(row => row.operation.method === operation.method && row.operation.path === operation.path && row.operation.action === operation.action);
}
function scopedRequirements(rows, bounded) {
  if (bounded.kind === 'locations' && rows.some(row => { const index = indexFor(row.operation); return index !== 4 && index < 7; })) return invalid();
  return rows;
}
function grant(raw) {
  const value = own(raw, ['actorUserId', 'membershipId', 'roleId', 'rolePin', 'requirements', 'scope', 'expiresAt']);
  const bounded = scope(value.scope);
  return freeze({ actorUserId: uuid(value.actorUserId), membershipId: uuid(value.membershipId), roleId: uuid(value.roleId), rolePin: pin(value.rolePin),
    requirements: scopedRequirements(requirements(value.requirements), bounded), scope: bounded, expiresAt: expiry(value.expiresAt) });
}
function normalize(raw, committed = false) {
  const fields = ['contract', 'action', 'assignmentId', 'expected', 'grant', 'reason', 'authorityBinding'];
  const value = own(raw, committed ? [...fields, 'review'] : fields);
  if (value.contract !== CONTRACT || !ACTIONS.includes(value.action)) return invalid();
  if (value.action === 'revoke' && value.grant !== null) return invalid();
  const result = { contract: CONTRACT, action: value.action, assignmentId: uuid(value.assignmentId), expected: pin(value.expected, value.action === 'grant'),
    grant: value.action === 'grant' ? grant(value.grant) : null, reason: checked(() => roles.text(value.reason, 2000)), authorityBinding: hash(value.authorityBinding) };
  if (value.action === 'grant' && result.expected.revision !== 0) return invalid();
  if (committed) {
    const review = own(value.review, ['contract', 'digest', 'confirmed']);
    if (review.contract !== REVIEW || review.confirmed !== true) return invalid();
    result.review = { contract: REVIEW, digest: hash(review.digest), confirmed: true };
  }
  return freeze(result);
}
// Detach only plain JSON data; a direct module caller cannot execute a getter or
// smuggle a prototype/symbol/sparse array through an existing context envelope.
function jsonData(raw, state = { nodes: 0 }, depth = 0) {
  if (++state.nodes > 5000 || depth > 24) return invalid();
  if (raw === null || typeof raw === 'boolean' || typeof raw === 'string') {
    if (typeof raw === 'string' && !raw.isWellFormed()) return invalid(); return raw;
  }
  if (typeof raw === 'number') { if (!Number.isFinite(raw)) return invalid(); return raw; }
  if (!raw || typeof raw !== 'object' || !(Array.isArray(raw) ? Object.getPrototypeOf(raw) === Array.prototype : [Object.prototype, null].includes(Object.getPrototypeOf(raw)))) return invalid();
  if (Array.isArray(raw)) {
    if (raw.length > 1000 || Reflect.ownKeys(raw).length !== raw.length + 1) return invalid();
    return Array.from({ length: raw.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
      return jsonData(descriptor.value, state, depth + 1);
    });
  }
  if (Reflect.ownKeys(raw).some(key => typeof key !== 'string')) return invalid();
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
    result[key] = jsonData(descriptor.value, state, depth + 1);
  }
  return result;
}
function normalizeUse(raw) {
  const value = own(raw, ['contract', 'assignmentId', 'expected', 'authorityBinding', 'scope', 'operation', 'request']);
  if (value.contract !== USE) return invalid();
  const descriptor = checked(() => capabilities.describeOperation({ contract: capabilities.CONTRACT, operation: value.operation }));
  const bounded = scope(value.scope), index = indexFor(descriptor.operation);
  scopedRequirements([descriptor], bounded);
  let request;
  if (index === 0 || index === 3) { if (value.request !== null) return invalid(); request = null; }
  else if (index === 1 || index === 2) {
    const body = own(value.request, ['contract', 'binding', 'location']); hash(body.binding);
    if (body.contract !== (index === 1 ? 'northstar.enterprise.context.v1' : locations.CANONICAL_CONTEXT)) return invalid();
    request = jsonData(value.request);
  } else if (index === 4) {
    const body = own(value.request, ['locationId', 'beforeRevision']);
    if (body.beforeRevision !== null && (!Number.isSafeInteger(body.beforeRevision) || body.beforeRevision < 1 || body.beforeRevision > 2147483647)) return invalid();
    request = { locationId: uuid(body.locationId), beforeRevision: body.beforeRevision };
  } else {
    request = checked(() => locations.normalize(value.request, descriptor.operation.path.endsWith('/commit')));
    if (request.action !== descriptor.operation.action) return invalid();
  }
  if (bounded.kind === 'locations') {
    if (!bounded.locationIds.includes(request.locationId)) return invalid();
    if (descriptor.operation.action === 'transfer' && !bounded.locationIds.includes(request.change.target.locationId)) return invalid();
  }
  return freeze({ contract: USE, assignmentId: uuid(value.assignmentId), expected: pin(value.expected), authorityBinding: hash(value.authorityBinding),
    scope: bounded, operation: descriptor.operation, request });
}

module.exports = { CONTRACT, REVIEW, AUTHORITY, USE, RESULT, ACTIONS, EnterpriseAssignmentError, own, uuid, hash, pin,
  scope, expiry, requirements, scopedRequirements, grant, normalize, normalizeUse, indexFor };
