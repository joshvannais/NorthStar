'use strict';

const crypto = require('node:crypto');
const c = require('../../src/enterprise/customRoleContract');
const accepted = require('../../src/enterprise/capabilityContract');
const clone = value => JSON.parse(JSON.stringify(value));
const previous = () => ({ id: crypto.randomUUID(), revision: 3, digest: 'b'.repeat(64) });
const definition = () => ({ name: 'Fictional dispatch review', capabilityContract: accepted.CONTRACT, requirements: clone(c.catalogue().slice(0, 3)) });
const request = (action = 'create') => ({ contract: c.CONTRACT, action, roleId: crypto.randomUUID(), expected: action === 'create' ? { id: null, revision: 0, digest: null } : previous(),
  definition: ['create', 'revise'].includes(action) ? definition() : null, reason: 'Explicit local definition review', authorityBinding: 'a'.repeat(64) });
function denied(fn) { expect(fn).toThrow(c.EnterpriseCustomRoleError); }

describe('Mission29 2B strict versioned non-authorizing custom-role definition contract', () => {
  test('the new administration contract remains separate from accepted capability v1 and cannot be a role requirement', () => {
    expect(c.CONTRACT).toBe('northstar.enterprise.custom-role-lifecycle.v1');
    const before = accepted.listOperations({ contract: accepted.CONTRACT }); expect(before).toHaveLength(19);
    expect(c.catalogue()).toEqual(before.map(({ operation, capability, scope }) => ({ operation, capability, scope })));
    const management = c.administrationOperations(); expect(management).toHaveLength(4);
    expect(management[0].capability).toEqual({ resource: 'organization', action: 'read' });
    expect(management[2].capability).toEqual({ resource: 'organization', action: 'update' }); expect(management[2].fixedRoles).toEqual(['owner']);
    const raw = definition(); raw.requirements = [{ operation: { method: 'POST', path: '/api/enterprise/roles/commit', action: 'activate' }, capability: { resource: 'organization', action: 'update' }, scope: 'company_role_definition' }];
    denied(() => c.definition(raw)); expect(accepted.listOperations({ contract: accepted.CONTRACT })).toBe(before);
  });
  test.each(c.ACTIONS)('%s has exact own fields and a versioned current-authority/head pin', action => {
    const raw = request(action), normalized = c.normalize(raw); expect(normalized.action).toBe(action); expect(normalized.authorityBinding).toBe('a'.repeat(64));
    expect(normalized.expected).toEqual(raw.expected); expect(Object.isFrozen(normalized)).toBe(true);
    const confirmed = c.normalize({ ...raw, review: { contract: c.REVIEW, digest: 'c'.repeat(64), confirmed: true } }, true);
    expect(confirmed.review.confirmed).toBe(true); expect(Object.isFrozen(confirmed.review)).toBe(true);
  });
  test.each(Array.from({ length: 19 }, (_, index) => index))('exact requirement index%s remains a bounded source mapping', index => {
    const value = definition(); value.requirements = [clone(c.catalogue()[index])]; const result = c.definition(value);
    expect(result.requirements).toEqual(value.requirements); expect(Object.isFrozen(result.requirements[0])).toBe(true);
  });
  test('all19 ordered requirements are allowed, without creating assignments or effective permissions', () => {
    const value = definition(); value.requirements = clone(c.catalogue()); const result = c.definition(value);
    expect(result.requirements).toHaveLength(19); expect(Object.keys(result)).toEqual(['name', 'capabilityContract', 'requirements']);
    expect(Object.hasOwn(result, 'actorUserId')).toBe(false); expect(Object.hasOwn(result, 'grantsAccess')).toBe(false);
  });
  test('normalized content is immutable and detached from caller mutations', () => {
    const raw = request(), value = c.normalize(raw); raw.definition.name = 'Changed'; raw.definition.requirements[0].scope = '*'; raw.expected.revision = 2;
    expect(value.definition.name).toBe('Fictional dispatch review'); expect(value.definition.requirements[0].scope).toBe('company_context'); expect(value.expected.revision).toBe(0);
    expect(() => { value.definition.requirements.push({}); }).toThrow(TypeError); expect(() => { value.definition.requirements[0].operation.path = '*'; }).toThrow(TypeError);
  });
  test.each([null, undefined, [], false, '', Object.create({ contract: c.CONTRACT })])('invalid top-level record %p denies', raw => denied(() => c.normalize(raw)));
  test.each(['contract', 'action', 'roleId', 'expected', 'definition', 'reason', 'authorityBinding'])('missing %s denies', field => { const raw = request(); delete raw[field]; denied(() => c.normalize(raw)); });
  test.each(['actorUserId', 'organizationId', 'sessionId', 'membershipId', 'assignTo', 'fixedRole', 'grant', 'allow', 'entitlement', 'assurance'])('injected %s cannot become ownership or an access grant', field => denied(() => c.normalize({ ...request(), [field]: 'owner' })));
  test.each(['owner', 'admin', 'member', 'viewer', 'OWNER', 'Admin', 'ｏｗｎｅｒ', 'ＭＥＭＢＥＲ'])('reserved or compatibility-equivalent fixed-role name %s denies', name => denied(() => c.definition({ ...definition(), name })));
  test.each(['owner\u00a0', '\u00a0owner', 'viewer\u3000', '\u1680owner', 'admin\u202f', 'member\u205f', 'Field reviewer\u00a0', '\u2003Field reviewer'])('Unicode edge whitespace cannot impersonate a reserved or ordinary label %p', name => denied(() => c.definition({ ...definition(), name })));
  test.each(['Field reviewer', 'Field\u00a0reviewer', 'Field\u3000reviewer'])('ordinary custom-label positive %p stays raw and grants nothing', name => expect(c.definition({ ...definition(), name }).name).toBe(name));
  test.each(['', ' leading', 'trailing ', 'line\nbreak', 'zero\u200bwidth', 'bidi\u202eoverride', '\ud800', 'x'.repeat(161)])('invalid definition name %p denies', name => denied(() => c.definition({ ...definition(), name })));
  test('ordinary long Unicode names remain labels, with exact raw text preserved', () => {
    const name = 'Dispatch 北 🌲 '.repeat(10).trim(); expect(c.definition({ ...definition(), name }).name).toBe(name);
  });
  test.each([null, undefined, [], {}, '', 'x'.repeat(63), 'G'.repeat(64)])('invalid authority binding %p denies', authorityBinding => denied(() => c.normalize({ ...request(), authorityBinding })));
  test.each(['CREATE', 'create ', '*', 'assign', 'delegate', 'restore', 'delete', null, undefined])('unknown/fuzzy/future action %p denies', action => denied(() => c.normalize({ ...request(), action })));
  test.each([accepted.CONTRACT, c.CONTRACT + ' ', '*', 'northstar.enterprise.custom-role-lifecycle.v2', null, undefined])('unknown version %p denies', contract => denied(() => c.normalize({ ...request(), contract })));
  test.each([null, undefined, {}, [], { id: null, revision: null, digest: null }, { id: null, revision: 0, digest: '' }, { id: crypto.randomUUID(), revision: 1.5, digest: 'a'.repeat(64) }])('invalid previous pin %p denies', expected => denied(() => c.normalize({ ...request(), expected })));
  test('create requires exactly the empty previous pin, while later actions cannot use it', () => {
    denied(() => c.normalize({ ...request(), expected: previous() })); denied(() => c.normalize({ ...request('review'), expected: { id: null, revision: 0, digest: null } }));
  });
  test.each(['review', 'activate', 'revoke'])('%s cannot smuggle replacement definition content', action => denied(() => c.normalize({ ...request(action), definition: definition() })));
  test.each([null, undefined, [], {}, { contract: c.REVIEW, digest: 'a'.repeat(64), confirmed: false }, { contract: c.REVIEW, digest: 'a'.repeat(64), confirmed: 'true' }, { contract: c.REVIEW, digest: 'a'.repeat(64), confirmed: true, actor: 'owner' }])('invalid explicit review %p denies', review => denied(() => c.normalize({ ...request(), review }, true)));
  test('a review field cannot appear in a preview envelope', () => denied(() => c.normalize({ ...request(), review: { contract: c.REVIEW, digest: 'a'.repeat(64), confirmed: true } })));
  test.each([[], Array(1), [...c.catalogue(), c.catalogue()[0]], [c.catalogue()[0], c.catalogue()[0]], [c.catalogue()[2], c.catalogue()[0]], null, undefined])('empty/sparse/duplicate/unsorted/over-bound requirements %p deny', requirements => denied(() => c.definition({ ...definition(), requirements })));
  test.each([
    row => { row.operation.method = '*'; }, row => { row.operation.path += '/'; }, row => { row.scope = '*'; },
    row => { row.capability.action = 'write'; }, row => { row.capability.resource = 'organization'; },
    row => { row.principal = 'owner'; }, row => { row.operation.action = 'automation_view'; },
    row => { row.capability = { resource: 'customer_financial.accounting.export', action: 'read' }; },
  ])('unknown or forged exact requirement denies', mutate => { const raw = definition(); mutate(raw.requirements[0]); denied(() => c.definition(raw)); });
  test.each([accepted.CONTRACT + ' ', 'northstar.enterprise.capability-contract.v2', '*', null, undefined])('definition cannot alias capability version %p', capabilityContract => denied(() => c.definition({ ...definition(), capabilityContract })));
  test('accessor/symbol/nonenumerable fields are rejected without invoking getters', () => {
    let called = 0; const raw = request(); Object.defineProperty(raw, 'definition', { enumerable: true, get() { called++; return definition(); } });
    denied(() => c.normalize(raw)); expect(called).toBe(0);
    denied(() => c.normalize({ ...request(), [Symbol('grant')]: true }));
    const hidden = request(); Object.defineProperty(hidden, 'action', { value: 'create', enumerable: false }); denied(() => c.normalize(hidden));
    const def = definition(); Object.defineProperty(def.requirements, '0', { enumerable: true, get() { called++; return c.catalogue()[0]; } }); denied(() => c.definition(def)); expect(called).toBe(0);
  });
  test('exact null-prototype data records work without inherited authority', () => {
    const raw = Object.assign(Object.create(null), request()); raw.definition = Object.assign(Object.create(null), raw.definition);
    expect(c.normalize(raw).action).toBe('create');
  });
});
