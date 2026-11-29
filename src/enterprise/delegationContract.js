'use strict';

const a = require('./assignmentContract'), roles = require('./customRoleContract'), capabilities = require('./capabilityContract'), locations = require('./locationContract');
const CONTRACT = 'northstar.enterprise.delegation-governance.v1';
const REVIEW = 'northstar.enterprise.delegation-review.v1';
const ACTIONS = Object.freeze(['issue', 'approve', 'reject', 'cancel', 'execute']);
class EnterpriseDelegationError extends Error {
  constructor(status, code = 'enterprise_delegation_unavailable') {
    super('Delegated operation is unavailable. Refresh the current authority, exact intent and distinct approvals.');
    this.name = 'EnterpriseDelegationError'; this.status = status; this.code = code;
  }
}
const invalid = () => { throw new EnterpriseDelegationError(400, 'enterprise_delegation_invalid'); };
function checked(work) { try { return work(); } catch (_error) { return invalid(); } }
const own = (value, fields) => checked(() => a.own(value, fields));
const uuid = value => checked(() => a.uuid(value)), pin = (value, empty = false) => checked(() => a.pin(value, empty)), hash = value => checked(() => a.hash(value));
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
function array(raw) {
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype || raw.length < 1 || raw.length > 8 || Reflect.ownKeys(raw).length !== raw.length + 1) return invalid();
  return Array.from({ length: raw.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid(); return descriptor.value;
  });
}
function assignment(raw) { const value = own(raw, ['assignmentId', 'assignmentPin']); return freeze({ assignmentId: uuid(value.assignmentId), assignmentPin: pin(value.assignmentPin) }); }
function person(raw) {
  const value = own(raw, ['actorUserId', 'membershipId', 'assignmentId', 'assignmentPin']);
  return freeze({ actorUserId: uuid(value.actorUserId), membershipId: uuid(value.membershipId), assignmentId: uuid(value.assignmentId), assignmentPin: pin(value.assignmentPin) });
}
function proposal(raw) {
  return checked(() => {
  const value = own(raw, ['issuerAssignment', 'recipient', 'approvers', 'threshold', 'scope', 'operation', 'request', 'expiresAt']);
  const operation = checked(() => capabilities.describeOperation({ contract: capabilities.CONTRACT, operation: value.operation })).operation;
  if (operation.method !== 'POST' || operation.path !== '/api/enterprise/locations/commit') return invalid();
  const request = checked(() => locations.normalize(value.request));
  if (request.action !== operation.action) return invalid();
  const scope = checked(() => a.scope(value.scope));
  const touched = operation.action === 'create' ? null : [request.locationId, ...(operation.action === 'transfer' ? [request.change.target.locationId] : [])].sort();
  if (touched === null ? scope.kind !== 'company' : scope.kind !== 'locations' || JSON.stringify(scope.locationIds) !== JSON.stringify(touched)) return invalid();
  const recipient = person(value.recipient), approvers = array(value.approvers).map(person);
  if (!Number.isSafeInteger(value.threshold) || value.threshold < 1 || value.threshold > approvers.length) return invalid();
  if (approvers.some((row, index) => row.actorUserId === recipient.actorUserId || row.membershipId === recipient.membershipId ||
      (index > 0 && row.actorUserId <= approvers[index - 1].actorUserId)) || new Set(approvers.map(row => row.membershipId)).size !== approvers.length) return invalid();
  return freeze({ issuerAssignment: assignment(value.issuerAssignment), recipient, approvers, threshold: value.threshold, scope, operation, request,
    expiresAt: checked(() => a.expiry(value.expiresAt)) });
  });
}
function normalize(raw, committed = false) {
  return checked(() => {
    const fields = ['contract', 'action', 'delegationId', 'expected', 'proposal', 'reason', 'authorityBinding'];
    const value = own(raw, committed ? [...fields, 'review', 'operationReview'] : fields);
    if (value.contract !== CONTRACT || !ACTIONS.includes(value.action) || (value.action !== 'issue' && value.proposal !== null)) return invalid();
    const result = { contract: CONTRACT, action: value.action, delegationId: uuid(value.delegationId), expected: pin(value.expected, value.action === 'issue'),
      proposal: value.action === 'issue' ? proposal(value.proposal) : null, reason: checked(() => roles.text(value.reason, 2000)), authorityBinding: hash(value.authorityBinding) };
    if (value.action === 'issue' && result.expected.revision !== 0) return invalid();
    if (committed) {
      const review = own(value.review, ['contract', 'digest', 'confirmed']);
      if (review.contract !== REVIEW || review.confirmed !== true) return invalid(); result.review = { contract: REVIEW, digest: hash(review.digest), confirmed: true };
      if (value.action === 'execute') {
        const upstream = own(value.operationReview, ['contract', 'digest', 'confirmed']);
        if (upstream.contract !== locations.REVIEW || upstream.confirmed !== true) return invalid();
        result.operationReview = { contract: locations.REVIEW, digest: hash(upstream.digest), confirmed: true };
      } else { if (value.operationReview !== null) return invalid(); result.operationReview = null; }
    }
    return freeze(result);
  });
}

module.exports = { CONTRACT, REVIEW, ACTIONS, EnterpriseDelegationError, own, uuid, pin, hash, assignment, person, proposal, normalize };
