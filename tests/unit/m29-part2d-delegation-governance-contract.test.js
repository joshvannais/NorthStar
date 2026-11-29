'use strict';
const c = require('../../src/enterprise/delegationContract'), roles = require('../../src/enterprise/customRoleContract'), l = require('../../src/enterprise/locationContract');
const id = number => 'd2000000-0000-4000-8000-' + String(number).padStart(12, '0'), digest = 'b'.repeat(64), clone = value => JSON.parse(JSON.stringify(value));
const pin = () => ({ id: id(2), revision: 1, digest }), empty = () => ({ id: null, revision: 0, digest: null });
const person = number => ({ actorUserId: id(number), membershipId: id(number + 100), assignmentId: id(number + 200), assignmentPin: pin() });
const request = action => ({ contract: l.CONTRACT, action, locationId: id(30), expected: action === 'create' ? empty() : pin(),
  change: { create: { name: 'Fictional north', address: null }, activate: {}, deactivate: {}, rename: { name: 'Reviewed name' },
    correct: { name: 'Correction', address: null, correctedRevision: pin() }, relocate: { address: '2 Fictional Road' }, transfer: { target: { locationId: id(31), pin: pin() } } }[action],
  reason: 'Explicit exact approved intent', profilePin: { id: id(40), version: 'org-profile-v1', hash: digest } });
function proposal(action = 'rename') {
  return { issuerAssignment: { assignmentId: id(10), assignmentPin: pin() }, recipient: person(11), approvers: [person(12), person(13)], threshold: 2,
    scope: action === 'create' ? { kind: 'company' } : { kind: 'locations', locationIds: action === 'transfer' ? [id(30), id(31)] : [id(30)] },
    operation: clone(roles.catalogue().find(row => row.operation.path === '/api/enterprise/locations/commit' && row.operation.action === action).operation),
    request: request(action), expiresAt: '2030-06-30T12:00:00.000Z' };
}
const body = () => ({ contract: c.CONTRACT, action: 'issue', delegationId: id(50), expected: empty(), proposal: proposal(), reason: 'Explicit distinct duties', authorityBinding: digest });
const denied = work => expect(work).toThrow(c.EnterpriseDelegationError);
describe('Mission29 2D bounded non-authorizing governance contracts', () => {
  test.each(['create', 'activate', 'deactivate', 'rename', 'correct', 'relocate', 'transfer'])('exact supported%s intent retains untouched upstream review/source contract', action => {
    const source = proposal(action), value = c.normalize({ ...body(), proposal: source }); expect(value.proposal).toEqual(source);
    expect(Object.isFrozen(value.proposal.approvers[0].assignmentPin)).toBe(true); expect(Object.isFrozen(value.proposal.request.change)).toBe(true);
    expect(Object.hasOwn(value, 'allowed')).toBe(false); expect(Object.hasOwn(value, 'effectiveRole')).toBe(false); expect(roles.catalogue()).toHaveLength(19);
  });
  test.each(roles.catalogue().filter(row => row.operation.path !== '/api/enterprise/locations/commit'))('unsupported operation%p denies rather than inventing approval', row => {
    const source = proposal(); source.operation = row.operation; denied(() => c.proposal(source));
  });
  test.each(['contract', 'action', 'delegationId', 'expected', 'proposal', 'reason', 'authorityBinding'])('omitted lifecycle%s cannot default', field => { const value = body(); delete value[field]; denied(() => c.normalize(value)); });
  test.each(['issuerAssignment', 'recipient', 'approvers', 'threshold', 'scope', 'operation', 'request', 'expiresAt'])('omitted proposal%s cannot broaden scope', field => { const value = proposal(); delete value[field]; denied(() => c.proposal(value)); });
  test.each(['actorUserId', 'membershipId', 'assignmentId', 'assignmentPin'])('omitted participant%s denies', field => { const value = proposal(); delete value.approvers[0][field]; denied(() => c.proposal(value)); });
  test.each([undefined, null, 0, -1, 1.5, '1', 3, 9, true])('invalid or unreachable threshold%p denies', threshold => denied(() => c.proposal({ ...proposal(), threshold })));
  test.each([[], [person(12), person(12)], [person(13), person(12)], [person(11)], Array.from({ length: 9 }, (_, index) => person(index + 20))].map(approvers => [approvers]))('empty, duplicate, executor, unordered or excessive approvers deny', approvers => denied(() => c.proposal({ ...proposal(), approvers })));
  test('threshold1 and explicitly bounded8 each preserve exact distinct identity and never infer separation from sessions', () => {
    expect(c.proposal({ ...proposal(), threshold: 1 }).threshold).toBe(1);
    const value = c.proposal({ ...proposal(), approvers: Array.from({ length: 8 }, (_, index) => person(index + 20)), threshold: 8 }); expect(value.approvers).toHaveLength(8);
    const duplicateMembership = proposal(); duplicateMembership.approvers[1].membershipId = duplicateMembership.approvers[0].membershipId; denied(() => c.proposal(duplicateMembership));
  });
  test.each([undefined, null, {}, { kind: '*' }, { kind: 'region', regionId: id(30) }, { kind: 'record', recordId: id(30) }, { kind: 'legacy_profile_office', locationKey: 'headquarters' },
    { kind: 'company' }, { kind: 'locations', locationIds: [id(30), id(31)] }, { kind: 'locations', locationIds: [id(31)] }])('unknown, excessive or mismatched noncreation scope%p denies', scope => denied(() => c.proposal({ ...proposal(), scope })));
  test('creation requires explicit company authority and transfer requires precisely two distinct touched IDs', () => {
    denied(() => c.proposal({ ...proposal('create'), scope: { kind: 'locations', locationIds: [id(30)] } }));
    denied(() => c.proposal({ ...proposal('transfer'), scope: { kind: 'locations', locationIds: [id(30)] } }));
    const value = proposal('transfer'); value.request.change.target.locationId = id(30); denied(() => c.proposal(value));
  });
  test.each(['owner', 'grant', 'forward', 'reset', 'renew', 'approve-all', 'APPROVE', '*', null])('unsupported action%p never implies delegation', action => denied(() => c.normalize({ ...body(), action })));
  test.each(['approve', 'reject', 'cancel', 'execute'])('subsequent%s pins the exact ticket and cannot change its issued content', action => {
    const value = { ...body(), action, expected: pin(), proposal: null }; expect(c.normalize(value).proposal).toBeNull();
    denied(() => c.normalize({ ...value, proposal: proposal() })); denied(() => c.normalize({ ...value, expected: empty() }));
  });
  test.each(['allowed', 'effectiveRole', 'skipApproval', 'thresholdOverride', 'force', 'delegateTo', 'companyId', 'entitlement', 'assurance'])('injected%s is not authority', field => denied(() => c.normalize({ ...body(), [field]: true })));
  test('governance and original operation confirmation remain separate exact explicit acknowledgements', () => {
    const value = { ...body(), action: 'execute', expected: pin(), proposal: null, review: { contract: c.REVIEW, digest, confirmed: true }, operationReview: { contract: l.REVIEW, digest, confirmed: true } };
    expect(c.normalize(value, true).operationReview.contract).toBe(l.REVIEW);
    for (const key of ['review', 'operationReview']) for (const confirmed of [false, undefined, null, 'true']) {
      const bad = clone(value); bad[key].confirmed = confirmed; denied(() => c.normalize(bad, true));
    }
    denied(() => c.normalize({ ...value, operationReview: null }, true)); denied(() => c.normalize({ ...value, operationReview: value.review }, true));
    denied(() => c.normalize({ ...body(), review: value.review, operationReview: value.operationReview }, true));
    expect(c.normalize({ ...body(), review: value.review, operationReview: null }, true).review.confirmed).toBe(true);
  });
  test.each(['2030-06-31T12:00:00.000Z', '2030-06-30T12:00:00Z', '2030-06-30T12:00:00.001Z', '2030-06-30T13:00:00.000+01:00', 'infinity', null, undefined, 0])('invalid or implicit expiry%p denies', expiresAt => denied(() => c.proposal({ ...proposal(), expiresAt })));
  test('a syntactically past declaration is not a current grant; actual SQL clock must deny it', () => expect(c.proposal({ ...proposal(), expiresAt: '2000-01-01T00:00:00.000Z' }).expiresAt).toBe('2000-01-01T00:00:00.000Z'));
  test('raw names/fields do not alias exact operation IDs or schema versions', () => {
    for (const operation of [{ ...proposal().operation, path: '/api/enterprise/locations/commit/' }, { ...proposal().operation, method: 'post' }, { ...proposal().operation, action: '*' }, { method: 'POST', path: '/api/enterprise/delegations/commit', action: 'execute' }]) denied(() => c.proposal({ ...proposal(), operation }));
    denied(() => c.normalize({ ...body(), contract: 'northstar.enterprise.assignment-lifecycle.v1' }));
    const bad = proposal(); bad.request.action = 'deactivate'; denied(() => c.proposal(bad));
    const prematurelyConfirmed = proposal(); prematurelyConfirmed.request.review = { contract: l.REVIEW, digest, confirmed: true }; denied(() => c.proposal(prematurelyConfirmed));
  });
  test('getters, inherited/symbol fields, sparse lists and reflection traps never normalize into authority', () => {
    let reads = 0; const value = proposal(); Object.defineProperty(value.approvers[0], 'membershipId', { enumerable: true, get() { reads++; return id(112); } }); denied(() => c.proposal(value));
    const sparse = proposal(); delete sparse.approvers[0]; denied(() => c.proposal(sparse));
    const symbolic = proposal(); symbolic[Symbol('skip')] = true; denied(() => c.proposal(symbolic));
    denied(() => c.proposal(Object.create(proposal()))); denied(() => c.proposal(new Proxy({}, { ownKeys() { throw new Error('trap'); } })));
    expect(reads).toBe(0);
  });
  test('normalization detaches source values and preserves issued references without modifying inherited19-operation vocabulary', () => {
    const original = proposal(), value = c.proposal(original); original.approvers[0].assignmentId = id(999); original.request.change.name = 'Later input';
    expect(value.approvers[0].assignmentId).toBe(id(212)); expect(value.request.change.name).toBe('Reviewed name'); expect(roles.catalogue()).toHaveLength(19);
  });
});
