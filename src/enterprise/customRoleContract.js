'use strict';

const capabilities = require('./capabilityContract');
const CONTRACT = 'northstar.enterprise.custom-role-lifecycle.v1';
const REVIEW = 'northstar.enterprise.custom-role-review.v1';
const AUTHORITY = 'northstar.enterprise.custom-role-authority.v1';
const ACTIONS = Object.freeze(['create', 'revise', 'review', 'activate', 'revoke']);
const BASE_FIELDS = ['contract', 'action', 'roleId', 'expected', 'definition', 'reason', 'authorityBinding'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const RESERVED = Object.freeze(['owner', 'admin', 'member', 'viewer']);

class EnterpriseCustomRoleError extends Error {
  constructor(status, code = 'enterprise_custom_role_unavailable') {
    super('Role definition administration is unavailable. Refresh and review the current definition again.');
    this.name = 'EnterpriseCustomRoleError'; this.status = status; this.code = code;
  }
}
function invalid() { throw new EnterpriseCustomRoleError(400, 'enterprise_custom_role_invalid'); }
function own(value, fields) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== fields.length) return invalid();
    const result = Object.create(null);
    for (const key of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
      result[key] = descriptor.value;
    }
    return result;
  } catch (_error) { return invalid(); }
}
function uuid(value) { if (typeof value !== 'string' || value.length !== 36 || !UUID.test(value)) return invalid(); return value; }
function hash(value) { if (typeof value !== 'string' || value.length !== 64 || !HASH.test(value)) return invalid(); return value; }
function text(value, maximum) {
  if (typeof value !== 'string' || !value.isWellFormed() || [...value].length < 1 || [...value].length > maximum ||
      Buffer.byteLength(value, 'utf8') > maximum * 4 || /^ | $/.test(value) || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(value)) return invalid();
  return value;
}
function pin(raw, empty = false) {
  const value = own(raw, ['id', 'revision', 'digest']);
  if (empty && value.id === null && value.revision === 0 && value.digest === null) return Object.freeze({ id: null, revision: 0, digest: null });
  if (!Number.isSafeInteger(value.revision) || value.revision < 1 || value.revision > 2147483647) return invalid();
  return Object.freeze({ id: uuid(value.id), revision: value.revision, digest: hash(value.digest) });
}
function catalogue() {
  return Object.freeze(capabilities.listOperations({ contract: capabilities.CONTRACT }).map(row => Object.freeze({
    operation: row.operation, capability: row.capability, scope: row.scope,
  })));
}
function definition(raw) {
  const value = own(raw, ['name', 'capabilityContract', 'requirements']), name = text(value.name, 160);
  if (name.trim() !== name || RESERVED.includes(name.normalize('NFKC').trim().toLowerCase()) || value.capabilityContract !== capabilities.CONTRACT ||
      !Array.isArray(value.requirements) || Object.getPrototypeOf(value.requirements) !== Array.prototype ||
      value.requirements.length < 1 || value.requirements.length > 19 || Reflect.ownKeys(value.requirements).length !== value.requirements.length + 1) return invalid();
  const available = catalogue(), result = []; let previous = -1;
  for (let index = 0; index < value.requirements.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value.requirements, String(index));
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
    const row = own(descriptor.value, ['operation', 'capability', 'scope']); let matched;
    try { matched = capabilities.matchRequirements({ contract: capabilities.CONTRACT, ...row }); } catch (_error) { return invalid(); }
    const order = available.findIndex(item => item.operation.method === matched.operation.method && item.operation.path === matched.operation.path && item.operation.action === matched.operation.action);
    // One canonical order; no duplicate, alias or ambiguous list normalization.
    if (order <= previous) return invalid(); previous = order;
    result.push(available[order]);
  }
  return Object.freeze({ name, capabilityContract: capabilities.CONTRACT, requirements: Object.freeze(result) });
}
function normalize(raw, committed = false) {
  const value = own(raw, committed ? [...BASE_FIELDS, 'review'] : BASE_FIELDS);
  if (value.contract !== CONTRACT || !ACTIONS.includes(value.action)) return invalid();
  const content = ['create', 'revise'].includes(value.action) ? definition(value.definition) : null;
  if (content === null && value.definition !== null) return invalid();
  const result = { contract: CONTRACT, action: value.action, roleId: uuid(value.roleId), expected: pin(value.expected, value.action === 'create'),
    definition: content, reason: text(value.reason, 2000), authorityBinding: hash(value.authorityBinding) };
  if (value.action === 'create' && result.expected.revision !== 0) return invalid();
  if (committed) {
    const review = own(value.review, ['contract', 'digest', 'confirmed']);
    if (review.contract !== REVIEW || review.confirmed !== true) return invalid();
    result.review = Object.freeze({ contract: REVIEW, digest: hash(review.digest), confirmed: true });
  }
  return Object.freeze(result);
}

// This separate administration surface deliberately does not modify or extend
// capability-contract.v1. These operations cannot appear inside a definition.
function administrationOperations() {
  return Object.freeze([
    Object.freeze({ method: 'GET', path: '/api/enterprise/roles', capability: Object.freeze({ resource: 'organization', action: 'read' }), fixedRoles: Object.freeze(['owner', 'admin']) }),
    Object.freeze({ method: 'GET', path: '/api/enterprise/roles/:roleId/history', capability: Object.freeze({ resource: 'organization', action: 'read' }), fixedRoles: Object.freeze(['owner', 'admin']) }),
    ...['preview', 'commit'].map(stage => Object.freeze({ method: 'POST', path: '/api/enterprise/roles/' + stage,
      actions: ACTIONS, capability: Object.freeze({ resource: 'organization', action: 'update' }), fixedRoles: Object.freeze(['owner']) })),
  ]);
}

module.exports = { CONTRACT, REVIEW, AUTHORITY, ACTIONS, EnterpriseCustomRoleError, own, uuid, hash, pin, text,
  catalogue, definition, normalize, administrationOperations };
