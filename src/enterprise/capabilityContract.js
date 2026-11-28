'use strict';

// Requirements inventory only. This module accepts no principal, session,
// entitlement, assurance or record data and cannot authorize an operation.
const { PERMISSIONS, CANONICAL_ACCESS_ROLES } = require('../auth/permissions');
const CONTRACT = 'northstar.enterprise.capability-contract.v1';
const AUTHORIZATION = 'not_evaluated';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// A separate version-pinned copy, including empty resources and absent forecast
// entries. Never freeze or mutate the inherited authorization matrix itself.
const FIXED_MATRIX = freeze({
  owner: {
    dashboard: ['read'], leads: ['read', 'create', 'update', 'delete'], calls: ['read', 'create', 'update'],
    calendar: ['read', 'create', 'update', 'delete'], settings: ['read', 'update'], ai: ['read', 'update'],
    integrations: ['read', 'create', 'update', 'delete'], assets: ['read', 'create', 'update'],
    operations: ['read', 'update'], automation: ['read', 'update'], learning: ['read', 'update'],
    forecast: ['read', 'update'], team: ['read', 'create', 'update', 'delete'],
    billing: ['read', 'update'], organization: ['read', 'update', 'delete'],
  },
  admin: {
    dashboard: ['read'], leads: ['read', 'create', 'update', 'delete'], calls: ['read', 'create', 'update'],
    calendar: ['read', 'create', 'update', 'delete'], settings: ['read', 'update'], ai: ['read', 'update'],
    integrations: ['read', 'create', 'update', 'delete'], assets: ['read', 'create', 'update'],
    operations: ['read', 'update'], automation: ['read', 'update'], learning: ['read', 'update'],
    forecast: ['read', 'update'], team: ['read', 'create', 'update', 'delete'],
    billing: ['read'], organization: ['read'],
  },
  member: {
    dashboard: ['read'], leads: ['read', 'create', 'update'], calls: ['read', 'create'],
    calendar: ['read', 'create', 'update'], settings: ['read'], ai: ['read'], integrations: ['read'],
    assets: ['read'], operations: ['read', 'update'], automation: [], learning: [], team: ['read'],
    billing: [], organization: [],
  },
  viewer: {
    dashboard: ['read'], leads: ['read'], calls: ['read'], calendar: ['read'], settings: ['read'],
    ai: ['read'], integrations: ['read'], assets: ['read'], operations: ['read'], automation: [],
    learning: [], team: ['read'], billing: [], organization: [],
  },
});
const ROLES = freeze(['owner', 'admin', 'member', 'viewer']);
const CAPABILITIES = freeze(Object.entries(FIXED_MATRIX.owner).flatMap(([resource, actions]) =>
  actions.map(action => ({ resource, action }))));

class EnterpriseCapabilityError extends Error {
  constructor(code = 'enterprise_capability_invalid') {
    super('Enterprise capability requirements are unavailable. Use an exact supported contract.');
    this.name = 'EnterpriseCapabilityError'; this.code = code;
  }
}
function invalid(code) { throw new EnterpriseCapabilityError(code); }
function own(value, fields) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        Reflect.ownKeys(value).length !== fields.length) return invalid();
    const result = Object.create(null);
    for (const key of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) return invalid();
      result[key] = descriptor.value;
    }
    return result;
  } catch (_error) { return invalid(); }
}
function exactArray(value, expected) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== expected.length + 1 || value.length !== expected.length) return false;
  return expected.every((item, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    return descriptor && descriptor.enumerable && Object.hasOwn(descriptor, 'value') && descriptor.value === item;
  });
}
function assertCompatibility() {
  try {
    if (!exactArray(CANONICAL_ACCESS_ROLES, ROLES)) return invalid();
    const matrix = own(PERMISSIONS, ROLES);
    for (const role of ROLES) {
      const expected = FIXED_MATRIX[role], row = own(matrix[role], Object.keys(expected));
      for (const resource of Object.keys(expected)) if (!exactArray(row[resource], expected[resource])) return invalid();
    }
  } catch (_error) { return invalid('enterprise_capability_matrix_changed'); }
}
function request(raw, fields) {
  assertCompatibility();
  const value = own(raw, ['contract', ...fields]);
  if (value.contract !== CONTRACT) return invalid();
  return value;
}
function capability(raw) {
  const value = own(raw, ['resource', 'action']);
  const matched = CAPABILITIES.find(row => row.resource === value.resource && row.action === value.action);
  if (!matched) return invalid();
  return matched;
}

const CONTEXT_GATES = [
  'current_cookie_session_actor_membership_company', 'active_verified_account', 'fixed_settings_read',
  'current_active_profile', 'fresh_read_only_snapshot', 'current_binding_not_a_reusable_grant',
];
const LOCATION_GATES = [
  'current_cookie_session_actor_membership_company', 'active_verified_account', 'fixed_owner_or_admin',
  'current_active_profile', 'fresh_sql_authority_and_company_scope',
];
const WRITE_GATES = [
  ...LOCATION_GATES, 'fixed_settings_update', 'exact_raw_body_contract', 'current_csrf',
  'completed_onboarding', 'current_internal_subscription_access', 'exact_profile_and_location_pins',
  'valid_current_lifecycle_transition', 'no_historical_record_or_permission_moves',
];
const definitions = [];
function add(method, path, action, permission, scope, roles, gates, effect, sources) {
  definitions.push({ contract: CONTRACT, authorization: AUTHORIZATION, operation: { method, path, action },
    capability: { resource: 'settings', action: permission }, scope, fixedRoles: roles,
    requiredGates: gates, effect, sources });
}
const contextSource = ['src/server.js#createEnterpriseContextRouter', 'src/routes/enterpriseContext.js#createEnterpriseContextRouter',
  'src/enterprise/contextRepository.js#EnterpriseContextRepository', 'src/enterprise/context.js#projectContext'];
const locationSource = ['src/server.js#createEnterpriseLocationsRouter', 'src/routes/enterpriseLocations.js#createEnterpriseLocationsRouter',
  'src/enterprise/locationRepository.js#EnterpriseLocationRepository', 'migrations/290_enterprise_location_lifecycle_v1.sql#canonical_enterprise_location_v1_authority'];
add('GET', '/api/enterprise/context', null, 'read', 'company_context', ROLES,
  CONTEXT_GATES, 'read_context_snapshot', contextSource);
add('POST', '/api/enterprise/context/resolve', null, 'read', 'legacy_profile_office', ROLES,
  [...CONTEXT_GATES, 'current_csrf', 'exact_legacy_reference_and_current_profile_binding'], 'read_explicit_context_snapshot',
  [...contextSource, 'src/enterprise/context.js#resolveSelection']);
add('POST', '/api/enterprise/context/resolve-canonical', null, 'read', 'canonical_active_location', ROLES,
  [...CONTEXT_GATES, 'current_csrf', 'exact_same_company_active_location_and_current_pin'], 'read_explicit_context_snapshot',
  [...contextSource, 'src/enterprise/canonicalLocationContext.js#resolveCanonicalContext']);
add('GET', '/api/enterprise/locations', null, 'read', 'company_location_catalogue', ['owner', 'admin'],
  [...LOCATION_GATES, 'fixed_settings_read', 'bounded_catalogue'], 'read_location_catalogue', locationSource);
add('GET', '/api/enterprise/locations/:locationId/history', null, 'read', 'company_location_history', ['owner', 'admin'],
  [...LOCATION_GATES, 'fixed_settings_read', 'exact_same_company_location_and_bounded_cursor'], 'read_location_history', locationSource);
const scopes = {
  create: 'company_location_creation', activate: 'company_location_transition', deactivate: 'company_location_transition',
  rename: 'company_location_transition', correct: 'company_location_correction', relocate: 'company_location_relocation',
  transfer: 'company_location_succession',
};
for (const action of ['create', 'activate', 'deactivate', 'rename', 'correct', 'relocate', 'transfer']) {
  const extra = action === 'transfer' ? ['same_company_distinct_active_target_and_exact_target_pin', 'terminal_transferred_source'] :
    action === 'correct' ? ['exact_same_location_historical_revision_pin'] :
      action === 'create' ? ['new_identity_and_explicit_empty_previous_pin'] : [];
  for (const stage of ['preview', 'commit']) add('POST', '/api/enterprise/locations/' + stage, action,
    'update', scopes[action], ['owner', 'admin'], [...WRITE_GATES, ...extra,
      ...(stage === 'commit' ? ['explicit_review_confirmation_and_fresh_recomputation', 'serializable_locked_authority',
        'optimistic_concurrency', 'exact_idempotency_key_body_actor_receipt', 'immutable_history_append_or_identical_recovery'] :
        ['read_only_review_not_confirmation'])], stage === 'commit' ? 'append_location_revision_or_recover_receipt' : 'read_transition_review',
    [...locationSource, 'src/enterprise/locationContract.js#normalize',
      'migrations/290_enterprise_location_lifecycle_v1.sql#canonical_enterprise_location_v1_' + stage]);
}
const OPERATIONS = freeze(definitions);

function operation(raw) {
  const value = own(raw, ['method', 'path', 'action']);
  const matched = OPERATIONS.find(row => row.operation.method === value.method && row.operation.path === value.path && row.operation.action === value.action);
  if (!matched) return invalid();
  return matched;
}
function listOperations(raw) { request(raw, []); return OPERATIONS; }
function describeOperation(raw) { const value = request(raw, ['operation']); return operation(value.operation); }
function matchRequirements(raw) {
  const value = request(raw, ['operation', 'capability', 'scope']), descriptor = operation(value.operation), pair = capability(value.capability);
  if (pair.resource !== descriptor.capability.resource || pair.action !== descriptor.capability.action || value.scope !== descriptor.scope) return invalid();
  return descriptor;
}
function describeFixedRole(raw) {
  const value = request(raw, ['role']);
  if (!ROLES.includes(value.role)) return invalid();
  return freeze({ contract: CONTRACT, authorization: AUTHORIZATION, role: value.role, matrix: FIXED_MATRIX[value.role] });
}
function describeCapability(raw) {
  const value = request(raw, ['capability']), pair = capability(value.capability);
  return freeze({ contract: CONTRACT, authorization: AUTHORIZATION, capability: pair,
    fixedRoles: ROLES.filter(role => FIXED_MATRIX[role][pair.resource]?.includes(pair.action)) });
}

module.exports = { CONTRACT, EnterpriseCapabilityError, listOperations, describeOperation, matchRequirements,
  describeFixedRole, describeCapability };
