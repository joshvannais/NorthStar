'use strict';
const roles = require('./customRoleContract'), assignments = require('./assignmentContract');
const CONTRACT = 'northstar.enterprise.access-recovery.v1', REVIEW = 'northstar.enterprise.access-recovery-review.v1';
const ACTIONS = Object.freeze(['revoke_sessions', 'revoke_membership', 'restore_membership', 'recover_assignment']);
class EnterpriseRecoveryError extends Error {
  constructor(status, code = 'enterprise_recovery_unavailable') {
    super('Access recovery is unavailable. Refresh the exact current session, subject and review.');
    this.name = 'EnterpriseRecoveryError'; this.status = status; this.code = code;
  }
}
const invalid = () => { throw new EnterpriseRecoveryError(400, 'enterprise_recovery_invalid'); };
function checked(work) { try { return work(); } catch (_error) { return invalid(); } }
const own = (value, fields) => checked(() => roles.own(value, fields));
const uuid = value => checked(() => roles.uuid(value));
const hash = value => checked(() => roles.hash(value));
const pin = (value, empty = false) => checked(() => roles.pin(value, empty));
const expiry = value => checked(() => assignments.expiry(value));
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
function sessionIds(value, required) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > 32 ||
      value.length < (required ? 1 : 0) || (!required && value.length !== 0) || Reflect.ownKeys(value).length !== value.length + 1) return invalid();
  const result = Array.from({ length: value.length }, (_, index) => {
    const field = Object.getOwnPropertyDescriptor(value, String(index));
    if (!field || !field.enumerable || !Object.hasOwn(field, 'value')) return invalid();
    return uuid(field.value);
  });
  if (result.some((id, index) => index > 0 && id <= result[index - 1])) return invalid(); return result;
}
function source(value, action) {
  if (action === 'restore_membership') { const row = own(value, ['kind', 'pin']); if (row.kind !== 'membership_revocation') return invalid(); return { kind: row.kind, pin: pin(row.pin) }; }
  if (action === 'recover_assignment') {
    const row = own(value, ['kind', 'assignmentId', 'expected', 'replacementAssignmentId', 'expiresAt']);
    if (row.kind !== 'assignment' || row.assignmentId === row.replacementAssignmentId) return invalid();
    return { kind: row.kind, assignmentId: uuid(row.assignmentId), expected: pin(row.expected), replacementAssignmentId: uuid(row.replacementAssignmentId), expiresAt: expiry(row.expiresAt) };
  }
  if (value !== null) return invalid(); return null;
}
function review(value, contract) {
  const row = own(value, ['contract', 'digest', 'confirmed']); if (row.contract !== contract || row.confirmed !== true) return invalid();
  return { contract, digest: hash(row.digest), confirmed: true };
}
function normalize(raw, committed = false) {
  const fields = ['contract', 'action', 'subjectUserId', 'subjectMembershipId', 'subjectPin', 'expected', 'sessionIds', 'source', 'reason', 'authorityBinding', 'reviewExpiresAt'];
  const row = own(raw, committed ? [...fields, 'review', 'assignmentReview'] : fields);
  if (row.contract !== CONTRACT || !ACTIONS.includes(row.action)) return invalid();
  const reason = checked(() => roles.text(row.reason, 2000));
  const value = { contract: CONTRACT, action: row.action, subjectUserId: uuid(row.subjectUserId), subjectMembershipId: uuid(row.subjectMembershipId), subjectPin: hash(row.subjectPin),
    expected: pin(row.expected, true), sessionIds: sessionIds(row.sessionIds, row.action === 'revoke_sessions'), source: source(row.source, row.action), reason,
    authorityBinding: hash(row.authorityBinding), reviewExpiresAt: expiry(row.reviewExpiresAt) };
  if (committed) {
    value.review = review(row.review, REVIEW);
    if (row.action === 'recover_assignment') value.assignmentReview = review(row.assignmentReview, assignments.REVIEW);
    else { if (row.assignmentReview !== null) return invalid(); value.assignmentReview = null; }
  }
  return freeze(value);
}
module.exports = { CONTRACT, REVIEW, ACTIONS, EnterpriseRecoveryError, own, uuid, hash, pin, expiry, normalize };
