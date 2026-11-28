'use strict';

const c = require('../../src/enterprise/assignmentContract');
const roles = require('../../src/enterprise/customRoleContract');
const capabilities = require('../../src/enterprise/capabilityContract');
const location = require('../../src/enterprise/locationContract');
const id = suffix => 'c2000000-0000-4000-8000-' + suffix.padStart(12, '0');
const digest = 'a'.repeat(64), empty = () => ({ id: null, revision: 0, digest: null });
const pin = () => ({ id: id('2'), revision: 1, digest });
const clone = value => JSON.parse(JSON.stringify(value));
const catalogue = roles.catalogue();
const grant = (indices = [0], scope = { kind: 'company' }) => ({ actorUserId: id('3'), membershipId: id('4'), roleId: id('5'), rolePin: pin(),
  requirements: indices.map(index => clone(catalogue[index])), scope, expiresAt: '2030-02-28T12:30:00.000Z' });
const body = () => ({ contract: c.CONTRACT, action: 'grant', assignmentId: id('6'), expected: empty(), grant: grant(), reason: 'Explicit fictional assignment', authorityBinding: digest });
const denied = work => expect(work).toThrow(c.EnterpriseAssignmentError);
function locationRequest(action, committed) {
  const changes = { create: { name: 'Fictional location', address: null }, activate: {}, deactivate: {}, rename: { name: 'Correct current name' },
    correct: { name: 'Corrected name', address: null, correctedRevision: pin() }, relocate: { address: '9 Fictional Avenue' }, transfer: { target: { locationId: id('8'), pin: pin() } } };
  return { contract: location.CONTRACT, action, locationId: id('7'), expected: action === 'create' ? empty() : pin(), change: changes[action], reason: 'Reviewed fictional local transition',
    profilePin: { id: id('9'), version: 'org-profile-v1', hash: digest }, ...(committed ? { review: { contract: location.REVIEW, digest, confirmed: true } } : {}) };
}
function use(index = 0, scope = { kind: 'company' }) {
  const operation = clone(catalogue[index].operation); let request = null;
  // These are untrusted plain request envelopes. Only the actual context engine
  // can establish a current source reference/binding; normalization cannot.
  if (index === 1 || index === 2) request = { contract: index === 1 ? 'northstar.enterprise.context.v1' : location.CANONICAL_CONTEXT, binding: digest, location: {} };
  if (index === 4) request = { locationId: id('7'), beforeRevision: null };
  if (index > 4) request = locationRequest(operation.action, operation.path.endsWith('/commit'));
  return { contract: c.USE, assignmentId: id('6'), expected: pin(), authorityBinding: digest, scope, operation, request };
}

describe('Mission29 2C exact non-authorizing assignment contracts', () => {
  test('normalization preserves actor/membership/role/pin/explicit scope and expiry without changing fixed identities or accepted19 operations', () => {
    const before = capabilities.listOperations({ contract: capabilities.CONTRACT }), value = c.normalize(body());
    expect(value.grant).toEqual(grant()); expect(Object.isFrozen(value.grant.rolePin)).toBe(true);
    expect(Object.hasOwn(value, 'effectiveRole')).toBe(false); expect(Object.hasOwn(value, 'allowed')).toBe(false);
    expect(capabilities.listOperations({ contract: capabilities.CONTRACT })).toBe(before); expect(before).toHaveLength(19);
    expect(roles.catalogue()).toEqual(catalogue);
  });
  test.each(Array.from({ length: 19 }, (_, index) => index))('exact accepted operation%s remains an explicit typed reference, not an access decision', index => {
    expect(c.normalize({ ...body(), grant: grant([index]) }).grant.requirements).toEqual([catalogue[index]]);
    expect(c.normalizeUse(use(index)).operation).toEqual(catalogue[index].operation);
  });
  test('a bounded canonical-location set has exact sorted immutable IDs; duplicate or reordered IDs are not silently normalized', () => {
    const value = c.normalize({ ...body(), grant: grant([4, 7, 8, 17, 18], { kind: 'locations', locationIds: [id('7'), id('8')] }) });
    expect(Object.isFrozen(value.grant.scope.locationIds)).toBe(true);
    for (const locationIds of [[id('8'), id('7')], [id('7'), id('7')], [], Array.from({ length: 33 }, (_, index) => id(String(index + 1))), ['*'], [id('7').toUpperCase()]]) {
      denied(() => c.scope({ kind: 'locations', locationIds }));
    }
  });
  test.each([0, 1, 2, 3, 5, 6])('company-wide projection or creation operation%s cannot be assigned a location-only scope', index => {
    const scope = { kind: 'locations', locationIds: [id('7'), id('8')] };
    denied(() => c.normalize({ ...body(), grant: grant([index], scope) })); denied(() => c.normalizeUse(use(index, scope)));
  });
  test.each([4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18])('bounded location operation%s retains the exact underlying request contract', index => {
    const scope = { kind: 'locations', locationIds: [id('7'), id('8')] };
    const normalized = c.normalizeUse(use(index, scope)); expect(normalized.scope).toEqual(scope); expect(normalized.request.locationId).toBe(id('7'));
  });
  test('a transfer requires both explicit IDs and cannot confer access to another target', () => {
    const scope = { kind: 'locations', locationIds: [id('7')] }; denied(() => c.normalizeUse(use(18, scope)));
    const value = use(12, scope); value.request.locationId = id('8'); denied(() => c.normalizeUse(value));
  });
  test.each([null, undefined, {}, { kind: 'region', regionId: id('7') }, { kind: 'record', recordId: id('7') }, { kind: 'company', organizationId: id('3') },
    { kind: 'legacy_profile_office', locationKey: 'headquarters' }, { kind: 'locations', locationIds: [id('7')], all: true }, { kind: '*' }, Object.create({ kind: 'company' })])('unsupported, inherited, omitted or widened scope%p denies', scope => {
    denied(() => c.normalize({ ...body(), grant: { ...grant(), scope } })); denied(() => c.normalizeUse({ ...use(), scope }));
  });
  test.each(['contract', 'action', 'assignmentId', 'expected', 'grant', 'reason', 'authorityBinding'])('missing lifecycle field%s denies', field => { const value = body(); delete value[field]; denied(() => c.normalize(value)); });
  test.each(['actorUserId', 'membershipId', 'roleId', 'rolePin', 'requirements', 'scope', 'expiresAt'])('missing exact grant field%s denies', field => { const value = body(); delete value.grant[field]; denied(() => c.normalize(value)); });
  test.each(['contract', 'assignmentId', 'expected', 'authorityBinding', 'scope', 'operation', 'request'])('missing use field%s cannot default to a broader grant', field => { const value = use(); delete value[field]; denied(() => c.normalizeUse(value)); });
  test.each(['effectiveRole', 'owner', 'allow', 'grantor', 'companyId', 'entitlement', 'assurance', 'delegate', 'skipApproval'])('injected%s never becomes acting authority', field => {
    denied(() => c.normalize({ ...body(), [field]: true })); denied(() => c.normalizeUse({ ...use(), [field]: true }));
  });
  test.each(['2030-02-30T12:30:00.000Z', '2030-02-28T12:30:00Z', '2030-02-28T12:30:00.001Z', '2030-02-28T13:30:00.000+01:00', 'infinity', null, undefined, 0])('invalid or noncanonical expiry%p denies without inventing a default', expiresAt => denied(() => c.normalize({ ...body(), grant: { ...grant(), expiresAt } })));
  test('a syntactically exact past time remains only a declaration; actual SQL clock owns grant/expiry currentness', () => {
    expect(c.normalize({ ...body(), grant: { ...grant(), expiresAt: '2000-01-01T00:00:00.000Z' } }).grant.expiresAt).toBe('2000-01-01T00:00:00.000Z');
  });
  test('revocation preserves exact previous pin and cannot carry replacement role, scope or membership', () => {
    const value = { ...body(), action: 'revoke', expected: pin(), grant: null };
    expect(c.normalize(value).grant).toBeNull(); denied(() => c.normalize({ ...value, grant: grant() })); denied(() => c.normalize({ ...value, expected: empty() }));
    denied(() => c.normalize({ ...body(), expected: pin() }));
  });
  test.each([false, null, 'true'])('explicit confirmation%p is never inferred', confirmed => denied(() => c.normalize({ ...body(), review: { contract: c.REVIEW, digest, confirmed } }, true)));
  test('confirmation has its own exact version and shape', () => {
    expect(c.normalize({ ...body(), review: { contract: c.REVIEW, digest, confirmed: true } }, true).review.confirmed).toBe(true);
    denied(() => c.normalize({ ...body(), review: { contract: roles.REVIEW, digest, confirmed: true } }, true));
    denied(() => c.normalize({ ...body(), review: { contract: c.REVIEW, digest, confirmed: true, delegate: true } }, true));
  });
  test('requirements cannot alias, reorder, duplicate, wildcard or introduce role/assignment administration', () => {
    for (const requirements of [[], [catalogue[1], catalogue[0]], [catalogue[0], catalogue[0]], [{ ...catalogue[0], scope: '*' }],
      [{ ...catalogue[0], capability: { resource: 'settings', action: 'READ' } }], [{ ...catalogue[0], operation: { method: 'POST', path: '/api/enterprise/assignments/commit', action: 'grant' } }]]) {
      denied(() => c.normalize({ ...body(), grant: { ...grant(), requirements } }));
    }
  });
  test('versions and exact methods/paths/actions cannot silently select an inherited helper or another operation', () => {
    denied(() => c.normalize({ ...body(), contract: c.USE })); denied(() => c.normalizeUse({ ...use(), contract: c.CONTRACT }));
    for (const operation of [{ method: 'get', path: catalogue[0].operation.path, action: null }, { ...catalogue[0].operation, path: '/api/enterprise/context/' }, { ...catalogue[0].operation, action: '*' }]) denied(() => c.normalizeUse({ ...use(), operation }));
    const value = use(12); value.request.action = 'deactivate'; denied(() => c.normalizeUse(value));
  });
  test('accessors, symbols, sparse arrays and inherited fields cannot execute or normalize into data', () => {
    let reads = 0; const value = body(); Object.defineProperty(value, 'grant', { enumerable: true, get() { reads++; return grant(); } }); denied(() => c.normalize(value));
    const scope = {}; Object.defineProperty(scope, 'kind', { enumerable: true, get() { reads++; return 'company'; } }); denied(() => c.scope(scope));
    const packet = use(1); Object.defineProperty(packet.request.location, 'label', { enumerable: true, get() { reads++; return 'Forged'; } }); denied(() => c.normalizeUse(packet));
    expect(reads).toBe(0); const symbolic = body(); symbolic[Symbol('grant')] = true; denied(() => c.normalize(symbolic));
    const requirements = [catalogue[0], catalogue[1]]; delete requirements[0]; denied(() => c.normalize({ ...body(), grant: { ...grant(), requirements } }));
  });
  test('detached immutable normalized requests cannot mutate stored authorities or unrelated workflows', () => {
    const raw = body(), value = c.normalize(raw); raw.grant.scope.kind = 'region'; raw.grant.requirements[0].scope = '*'; raw.grant.rolePin.revision = 99;
    expect(value.grant.scope.kind).toBe('company'); expect(value.grant.requirements[0]).toEqual(catalogue[0]); expect(value.grant.rolePin.revision).toBe(1);
    expect(() => { value.grant.requirements.push(catalogue[1]); }).toThrow(TypeError);
    const packet = use(1), normalized = c.normalizeUse(packet); packet.request.location.key = 'later'; expect(normalized.request.location.key).toBeUndefined();
  });
  test('an exceptional reflective scope trap denies through the same typed contract error', () => {
    const value = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('Controlled reflection failure'); } });
    denied(() => c.scope(value));
  });
});
