'use strict';

const region = require('../../src/enterprise/regionContract');
const assignments = require('../../src/enterprise/assignmentContract');
const capabilities = require('../../src/enterprise/capabilityContract');
const id = n => 'a3000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
const pin = (n = 1) => ({ id: id(n + 1000), revision: 1, digest: 'a'.repeat(64) });
const member = n => ({ locationId: id(n), pin: pin(n) });
const definition = () => ({ name: 'Northern group · 北 🌲', overlapRule: region.OVERLAP, locations: [member(1), member(2)] });
function body(action = 'create') {
  return { contract: region.CONTRACT, action, regionId: id(500), expected: action === 'create' ? { id: null, revision: 0, digest: null } : pin(500),
    definition: ['create', 'revise'].includes(action) ? definition() : null, reason: 'Explicit fictional grouping review', authorityBinding: 'b'.repeat(64) };
}
const clone = value => JSON.parse(JSON.stringify(value));
const invalid = value => expect(() => region.normalize(value)).toThrow(region.EnterpriseRegionError);

describe('Mission29 3A actual strict non-authorizing region contracts', () => {
  test.each(region.ACTIONS)('%s keeps the exact closed request and explicit review separate', action => {
    const input = body(action), normalized = region.normalize(input); expect(normalized).toEqual(input); expect(Object.isFrozen(normalized)).toBe(true);
    const committed = region.normalize({ ...input, review: { contract: region.REVIEW, digest: 'c'.repeat(64), confirmed: true } }, true);
    expect(committed.review.confirmed).toBe(true); expect(Object.isFrozen(committed.review)).toBe(true);
  });
  test('empty membership is explicit known empty and distinct from missing or null', () => {
    const value = definition(); value.locations = []; expect(region.definition(value).locations).toEqual([]);
    for (const locations of [null, undefined, {}, 'all', '*']) expect(() => region.definition({ ...value, locations })).toThrow();
    const omitted = { name: value.name, overlapRule: value.overlapRule }; expect(() => region.definition(omitted)).toThrow();
  });
  test('technical128-member boundary is accepted without implying a commercial limit', () => {
    const value = definition(); value.locations = Array.from({ length: 128 }, (_, index) => member(index + 1));
    expect(region.definition(value).locations).toHaveLength(128); value.locations.push(member(129)); expect(() => region.definition(value)).toThrow();
  });
  test('normalized definitions are detached and deeply immutable', () => {
    const input = body(), output = region.normalize(input); input.definition.name = 'Changed'; input.definition.locations[0].pin.digest = 'd'.repeat(64);
    expect(output.definition.name).toBe('Northern group · 北 🌲'); expect(output.definition.locations[0].pin.digest).toBe('a'.repeat(64));
    expect(Object.isFrozen(output.definition)).toBe(true); expect(Object.isFrozen(output.definition.locations)).toBe(true); expect(Object.isFrozen(output.definition.locations[0].pin)).toBe(true);
  });
  test.each(['*', 'Region', 'create ', 'review', 'grant', 'transfer', 'adopt', 'execute', '', null, undefined])('unsupported action %s denies', action => invalid({ ...body(), action }));
  test.each(['northstar.enterprise.region-definitions.v2', 'region', '*', '', null, undefined])('unknown contract %s denies', contract => invalid({ ...body(), contract }));
  test.each(['exclusive', 'allow', '*', '', null, undefined])('implicit or unknown overlap %s denies', overlapRule => {
    const input = body(); input.definition.overlapRule = overlapRule; invalid(input);
  });
  test.each(['Office.Legacy', '*', 'a3000000-0000-4000-8000-00000000000A', id(1) + ' ', '', null, undefined, { kind: 'location_identity', id: id(1) }])('noncanonical member identity %j denies', locationId => {
    const input = body(); input.definition.locations[0].locationId = locationId; invalid(input);
  });
  test.each(['A'.repeat(64), '*', 'a'.repeat(63), '', null, undefined])('bad digest %j denies', digest => {
    const input = body(); input.definition.locations[0].pin.digest = digest; invalid(input);
  });
  test.each([0, -1, 1.5, '1', 2147483648, Infinity, NaN, null, undefined])('bad source revision %j denies', revision => {
    const input = body(); input.definition.locations[0].pin.revision = revision; invalid(input);
  });
  test.each(['', ' Region', 'Region ', '\u00a0Region', 'Region\u3000', 'Reg\u0000ion', 'Reg\u200bion', '\ud800', 'x'.repeat(161)])('bad label %j denies', name => {
    const input = body(); input.definition.name = name; invalid(input);
  });
  test('Unicode values are preserved without fuzzy identity or label normalization', () => {
    const input = body(); input.definition.name = 'Équipe e\u0301 · 北 🌲'; expect(region.normalize(input).definition.name).toBe(input.definition.name);
    input.definition.name = '🌲'.repeat(160); expect(region.normalize(input).definition.name).toHaveLength(320);
  });
  test('duplicate and out-of-order members deny, including changed pins for one ID', () => {
    for (const locations of [[member(2), member(1)], [member(1), member(1)], [member(1), { locationId: id(1), pin: pin(2) }]]) {
      const input = body(); input.definition.locations = locations; invalid(input);
    }
  });
  test('sparse, accessor, extra and nonstandard array inputs deny without evaluating a getter', () => {
    const sparse = []; sparse.length = 1; const extra = [member(1)]; extra.scope = 'all';
    const accessor = []; let called = 0; Object.defineProperty(accessor, '0', { enumerable: true, get() { called++; return member(1); } });
    for (const locations of [sparse, extra, accessor, Object.assign(Object.create(null), { length: 0 })]) {
      const input = body(); input.definition.locations = locations; invalid(input);
    }
    expect(called).toBe(0);
  });
  test.each(['contract', 'action', 'regionId', 'expected', 'definition', 'reason', 'authorityBinding'])('missing/null/undefined required field %s denies', field => {
    const missing = body(); delete missing[field]; invalid(missing); invalid({ ...body(), [field]: null }); invalid({ ...body(), [field]: undefined });
  });
  test('unknown, hidden, symbol and accessor fields deny without reading authority getters', () => {
    const extra = { ...body(), grantsAccess: true }, hidden = body(), symbol = body(), getter = body(); let called = 0;
    Object.defineProperty(hidden, 'hidden', { value: true }); symbol[Symbol('scope')] = 'company';
    Object.defineProperty(getter, 'authorityBinding', { enumerable: true, get() { called++; return 'b'.repeat(64); } });
    for (const value of [extra, hidden, symbol, getter]) invalid(value); expect(called).toBe(0);
  });
  test('state changes cannot carry a definition and creation cannot adopt an existing pin', () => {
    invalid({ ...body(), expected: pin() }); for (const action of ['activate', 'deactivate', 'revoke']) invalid({ ...body(action), definition: definition() });
    invalid({ ...body('revise'), expected: { id: null, revision: 0, digest: null } });
  });
  test.each([false, null, undefined, 'true', 1])('confirmation %j never becomes an approval', confirmed => {
    expect(() => region.normalize({ ...body(), review: { contract: region.REVIEW, digest: 'c'.repeat(64), confirmed } }, true)).toThrow();
  });
  test('region administration is separate from the19 accepted operations and existing assignment scopes', () => {
    expect(capabilities.listOperations({ contract: capabilities.CONTRACT })).toHaveLength(19);
    expect(() => capabilities.describeOperation({ contract: capabilities.CONTRACT, operation: { method: 'GET', path: '/api/enterprise/regions', action: null } })).toThrow();
    expect(() => assignments.scope({ kind: 'regions', regionIds: [id(500)] })).toThrow();
    const rows = region.administrationOperations(); expect(rows).toHaveLength(4);
    expect(rows.filter(row => row.method === 'POST').every(row => row.fixedRoles.join(',') === 'owner')).toBe(true);
    expect(rows.every(row => row.permissions.some(permission => permission.resource === 'settings' && permission.action === 'read'))).toBe(true);
  });
});
