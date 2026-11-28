'use strict';

const contract = require('../../src/enterprise/capabilityContract');
const { PERMISSIONS, CANONICAL_ACCESS_ROLES, hasPermission } = require('../../src/auth/permissions');
const { CONTRACT, EnterpriseCapabilityError } = contract;
const envelope = operation => ({ contract: CONTRACT, operation });
const read = { method: 'GET', path: '/api/enterprise/context', action: null };
const write = { method: 'POST', path: '/api/enterprise/locations/commit', action: 'transfer' };
const original = JSON.stringify(PERMISSIONS);
const valid = () => envelope({ ...read });
function denied(fn, code = 'enterprise_capability_invalid') {
  expect(fn).toThrow(EnterpriseCapabilityError);
  try { fn(); } catch (error) { expect(error.code).toBe(code); }
}
const expected = [
  ['GET', '/api/enterprise/context', null, 'read', 'company_context'],
  ['POST', '/api/enterprise/context/resolve', null, 'read', 'legacy_profile_office'],
  ['POST', '/api/enterprise/context/resolve-canonical', null, 'read', 'canonical_active_location'],
  ['GET', '/api/enterprise/locations', null, 'read', 'company_location_catalogue'],
  ['GET', '/api/enterprise/locations/:locationId/history', null, 'read', 'company_location_history'],
];
for (const [action, scope] of [
  ['create', 'company_location_creation'], ['activate', 'company_location_transition'],
  ['deactivate', 'company_location_transition'], ['rename', 'company_location_transition'],
  ['correct', 'company_location_correction'], ['relocate', 'company_location_relocation'],
  ['transfer', 'company_location_succession'],
]) for (const stage of ['preview', 'commit']) expected.push(['POST', '/api/enterprise/locations/' + stage, action, 'update', scope]);

describe('Mission29 2A exact non-authorizing capability requirements', () => {
  afterEach(() => { expect(PERMISSIONS).toEqual(JSON.parse(original)); });
  test('the complete initial enterprise catalogue contains exactly 19 logical operations over seven canonical route patterns', () => {
    const rows = contract.listOperations({ contract: CONTRACT });
    expect(rows.map(row => [row.operation.method, row.operation.path, row.operation.action, row.capability.action, row.scope])).toEqual(expected);
    expect(new Set(rows.map(row => row.operation.method + ' ' + row.operation.path)).size).toBe(7);
    expect(rows.every(row => row.authorization === 'not_evaluated' && !Object.hasOwn(row, 'allowed'))).toBe(true);
  });
  test.each(expected)('%s %s %s maps an exact capability and scope without evaluating authority', (method, path, action, permission, scope) => {
    const operation = { method, path, action }, row = contract.describeOperation(envelope(operation));
    expect(contract.matchRequirements({ ...envelope(operation), capability: { resource: 'settings', action: permission }, scope })).toBe(row);
    expect(row.capability).toEqual({ resource: 'settings', action: permission }); expect(row.scope).toBe(scope);
    expect(row.authorization).toBe('not_evaluated'); expect(row.requiredGates).toContain('current_cookie_session_actor_membership_company');
    expect(row.sources.length).toBeGreaterThan(2);
  });
  test('static settings.read vocabulary does not remove the separate owner/admin location-router requirement', () => {
    expect(contract.describeCapability({ contract: CONTRACT, capability: { resource: 'settings', action: 'read' } }).fixedRoles).toEqual(CANONICAL_ACCESS_ROLES);
    expect(contract.describeOperation(envelope(read)).fixedRoles).toEqual(CANONICAL_ACCESS_ROLES);
    const catalogue = contract.describeOperation(envelope({ method: 'GET', path: '/api/enterprise/locations', action: null }));
    expect(catalogue.fixedRoles).toEqual(['owner', 'admin']); expect(catalogue.requiredGates).toContain('fixed_owner_or_admin');
    expect(hasPermission('member', 'settings', 'read')).toBe(true); expect(hasPermission('viewer', 'settings', 'update')).toBe(false);
  });
  test.each(['resolve', 'resolve-canonical'])('read-only POST %s retains current CSRF while GET discovery does not require it', suffix => {
    expect(contract.describeOperation(envelope({ method: 'POST', path: '/api/enterprise/context/' + suffix, action: null })).requiredGates).toContain('current_csrf');
    expect(contract.describeOperation(envelope(read)).requiredGates).not.toContain('current_csrf');
  });
  test('all existing role/resource/action entries including empty and absent entries are preserved without freezing inherited arrays', () => {
    expect(Object.isFrozen(PERMISSIONS)).toBe(false); expect(Object.isFrozen(PERMISSIONS.owner.settings)).toBe(false);
    for (const role of CANONICAL_ACCESS_ROLES) {
      const row = contract.describeFixedRole({ contract: CONTRACT, role });
      expect(row.authorization).toBe('not_evaluated'); expect(row.matrix).toEqual(PERMISSIONS[role]); expect(row.matrix).not.toBe(PERMISSIONS[role]);
      for (const [resource, actions] of Object.entries(row.matrix)) for (const action of actions) {
        const pair = contract.describeCapability({ contract: CONTRACT, capability: { resource, action } });
        expect(pair.fixedRoles.includes(role)).toBe(true); expect(hasPermission(role, resource, action)).toBe(true);
      }
    }
    expect(contract.describeFixedRole({ contract: CONTRACT, role: 'member' }).matrix.automation).toEqual([]);
    expect(Object.hasOwn(contract.describeFixedRole({ contract: CONTRACT, role: 'member' }).matrix, 'forecast')).toBe(false);
    expect(contract.describeCapability({ contract: CONTRACT, capability: { resource: 'organization', action: 'delete' } }).fixedRoles).toEqual(['owner']);
    expect(contract.describeCapability({ contract: CONTRACT, capability: { resource: 'billing', action: 'update' } }).fixedRoles).toEqual(['owner']);
  });
  test('write requirements retain preview/confirmation, fresh recomputation, CAS, idempotency and immutable history boundaries', () => {
    const commit = contract.describeOperation(envelope(write));
    for (const gate of ['current_csrf', 'completed_onboarding', 'current_internal_subscription_access',
      'explicit_review_confirmation_and_fresh_recomputation', 'serializable_locked_authority', 'optimistic_concurrency',
      'exact_idempotency_key_body_actor_receipt', 'immutable_history_append_or_identical_recovery',
      'same_company_distinct_active_target_and_exact_target_pin', 'terminal_transferred_source', 'no_historical_record_or_permission_moves']) expect(commit.requiredGates).toContain(gate);
    const preview = contract.describeOperation(envelope({ ...write, path: '/api/enterprise/locations/preview' }));
    expect(preview.effect).toBe('read_transition_review'); expect(preview.requiredGates).toContain('read_only_review_not_confirmation');
    expect(preview.requiredGates).not.toContain('immutable_history_append_or_identical_recovery');
    const correction = contract.describeOperation(envelope({ ...write, action: 'correct' }));
    expect(correction.requiredGates).toContain('exact_same_location_historical_revision_pin');
    const creation = contract.describeOperation(envelope({ ...write, action: 'create' }));
    expect(creation.requiredGates).toContain('new_identity_and_explicit_empty_previous_pin');
  });
  test('deeply immutable results cannot alter another caller or the server matrix', () => {
    const row = contract.describeOperation(envelope(write)), all = contract.listOperations({ contract: CONTRACT });
    expect(() => { row.fixedRoles.push('viewer'); }).toThrow(TypeError);
    expect(() => { row.requiredGates.length = 0; }).toThrow(TypeError);
    expect(() => { row.operation.action = 'delete'; }).toThrow(TypeError);
    expect(() => { all.pop(); }).toThrow(TypeError);
    expect(() => { contract.describeFixedRole({ contract: CONTRACT, role: 'viewer' }).matrix.settings.push('update'); }).toThrow(TypeError);
    expect(contract.describeOperation(envelope(write)).fixedRoles).toEqual(['owner', 'admin']);
  });
  test('request mutation after lookup cannot change the immutable descriptor', () => {
    const raw = valid(), row = contract.describeOperation(raw); raw.operation.path = '/api/v1/forecast/runs'; raw.contract = '*';
    expect(row.operation).toEqual(read); expect(row.contract).toBe(CONTRACT);
  });
  test('ordinary and null-prototype exact data records work without aliases', () => {
    const raw = Object.assign(Object.create(null), { contract: CONTRACT, operation: Object.assign(Object.create(null), read) });
    expect(contract.describeOperation(raw).operation).toEqual(read);
  });
  test.each([undefined, null, false, 0, '', [], new String(CONTRACT), new Date(), Object.create({ contract: CONTRACT, operation: read })])('invalid envelope %p denies', raw => denied(() => contract.describeOperation(raw)));
  test.each([undefined, null, '*', 'v1', 'northstar.enterprise.capability-contract.v2', CONTRACT + ' ', CONTRACT.toUpperCase(), { version: CONTRACT }])('version %p denies', version => denied(() => contract.describeOperation({ ...valid(), contract: version })));
  test.each(['principal', 'actor', 'session', 'scope', 'entitlement', 'assurance', 'allowed', 'role'])('caller-supplied %s cannot become a grant', key => denied(() => contract.describeOperation({ ...valid(), [key]: 'owner' })));
  test.each([
    { method: 'get' }, { method: '*' }, { method: ' GET' }, { method: 'POST' }, { method: ['GET'] },
    { path: '/api/enterprise/context/' }, { path: '/API/enterprise/context' }, { path: '/api/enterprise/context?scope=all' },
    { path: '/api/enterprise/*' }, { path: '/api/enterprise/%63ontext' }, { path: '/api/enterprise/context#x' },
    { path: '/api/v1/public/enterprise' }, { path: 'canonical_enterprise_location_v1_read' },
    { action: undefined }, { action: '' }, { action: '*' }, { action: 'read' }, { action: ['create', 'transfer'] },
  ])('non-exact operation component %p denies', patch => denied(() => contract.describeOperation(envelope({ ...read, ...patch }))));
  test.each(['create ', 'CREATE', 'delete', '*', 'relocation', 'transfer-company', null, undefined])('non-exact lifecycle action %p denies', action => denied(() => contract.describeOperation(envelope({ ...write, action }))));
  test.each(['method', 'path', 'action'])('omitted operation %s denies', field => {
    const raw = { ...read }; delete raw[field]; denied(() => contract.describeOperation(envelope(raw)));
  });
  test('extra and symbol operation fields deny', () => {
    denied(() => contract.describeOperation(envelope({ ...read, locationId: 'foreign' })));
    denied(() => contract.describeOperation(envelope({ ...read, [Symbol('hidden')]: 'owner' })));
  });
  test('accessor and nonenumerable records deny without invoking a getter', () => {
    let called = 0;
    for (const field of ['contract', 'operation']) {
      const raw = valid(); Object.defineProperty(raw, field, { enumerable: true, get() { called++; return field === 'contract' ? CONTRACT : read; } });
      denied(() => contract.describeOperation(raw));
    }
    const raw = valid(); Object.defineProperty(raw.operation, 'method', { enumerable: false, value: 'GET' });
    denied(() => contract.describeOperation(raw)); expect(called).toBe(0);
    denied(() => contract.describeOperation(new Proxy({}, { getPrototypeOf() { throw new Error('untrusted'); } })));
  });
  test.each(['Owner', 'owner ', '*', 'manager', 'franchise-owner', 'region-admin', 'enterprise-admin', 'toString', '__proto__', null, undefined, ['owner', 'admin']])('unknown/fuzzy/ambiguous role %p denies', role => denied(() => contract.describeFixedRole({ contract: CONTRACT, role })));
  test.each([
    { resource: 'Settings', action: 'read' }, { resource: '*', action: 'read' }, { resource: 'settings', action: '*' },
    { resource: 'settings', action: 'write' }, { resource: 'organization', action: 'create' }, { resource: 'enterprise', action: 'read' },
    { resource: 'settings:read', action: null }, { resource: 'toString', action: 'read' },
    { resource: ['settings'], action: 'read' }, { resource: 'settings', action: ['read'] },
  ])('unknown exact vocabulary pair %p denies', capability => denied(() => contract.describeCapability({ contract: CONTRACT, capability })));
  test.each([null, undefined, {}, { resource: 'settings' }, { resource: 'settings', action: 'read', role: 'owner' }])('malformed pair %p denies', capability => denied(() => contract.describeCapability({ contract: CONTRACT, capability })));
  test.each([
    { capability: { resource: 'organization', action: 'delete' } },
    { capability: { resource: 'settings', action: 'update' } },
    { scope: '*' }, { scope: undefined }, { scope: null }, { scope: 'Company_context' },
    { scope: 'canonical_active_location' }, { scope: { companyId: 'current' } },
  ])('known capability or scope cannot be substituted into a different operation %p', patch => {
    denied(() => contract.matchRequirements({ ...valid(), capability: { resource: 'settings', action: 'read' }, scope: 'company_context', ...patch }));
  });
  test('known non-enterprise capability does not invent an accepted enterprise operation', () => {
    expect(contract.describeCapability({ contract: CONTRACT, capability: { resource: 'forecast', action: 'read' } }).fixedRoles).toEqual(['owner', 'admin']);
    denied(() => contract.describeOperation(envelope({ method: 'GET', path: '/api/v1/forecast/runs', action: null })));
  });
  test.each(['automation_view', 'automation_run_approve', 'customer_financial.accounting.export', 'customer_financial.collection.action'])('earlier specialized capability %s is not aliased into an enterprise settings grant', action => {
    denied(() => contract.describeCapability({ contract: CONTRACT, capability: { resource: 'settings', action } }));
    denied(() => contract.describeOperation(envelope({ ...write, action })));
  });
  test.each(['expanded-action', 'changed-action', 'extra-resource', 'removed-resource', 'reordered-actions'])('inherited fixed-matrix drift %s fails closed until the versioned contract is reconciled', mode => {
    const old = PERMISSIONS.viewer.settings, ownerLeads = PERMISSIONS.owner.leads;
    try {
      if (mode === 'expanded-action') PERMISSIONS.viewer.settings = ['read', 'update'];
      if (mode === 'changed-action') PERMISSIONS.viewer.settings = ['update'];
      if (mode === 'extra-resource') PERMISSIONS.viewer.forecast = [];
      if (mode === 'removed-resource') delete PERMISSIONS.viewer.settings;
      if (mode === 'reordered-actions') PERMISSIONS.owner.leads = [...ownerLeads].reverse();
      denied(() => contract.describeOperation(valid()), 'enterprise_capability_matrix_changed');
      denied(() => contract.listOperations({ contract: CONTRACT }), 'enterprise_capability_matrix_changed');
    } finally { PERMISSIONS.viewer.settings = old; delete PERMISSIONS.viewer.forecast; PERMISSIONS.owner.leads = ownerLeads; }
  });
});
