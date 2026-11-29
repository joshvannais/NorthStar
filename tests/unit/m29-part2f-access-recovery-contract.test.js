'use strict';
const crypto = require('node:crypto'), c = require('../../src/enterprise/recoveryContract'), assignments = require('../../src/enterprise/assignmentContract');
const uuid = () => crypto.randomUUID(), hash = () => crypto.randomBytes(32).toString('hex');
const pin = () => ({ id: uuid(), revision: 1, digest: hash() });
function body(action = 'revoke_sessions') {
  return { contract: c.CONTRACT, action, subjectUserId: uuid(), subjectMembershipId: uuid(), subjectPin: hash(), expected: { id: null, revision: 0, digest: null },
    sessionIds: action === 'revoke_sessions' ? [uuid()] : [], source: action === 'restore_membership' ? { kind: 'membership_revocation', pin: pin() } : action === 'recover_assignment' ?
      { kind: 'assignment', assignmentId: uuid(), expected: pin(), replacementAssignmentId: uuid(), expiresAt: '2026-11-29T20:00:00.000Z' } : null,
    reason: 'Explicit private recovery · 北 🌲', authorityBinding: hash(), reviewExpiresAt: '2026-11-29T19:00:00.000Z' };
}
const committed = value => ({ ...value, review: { contract: c.REVIEW, digest: hash(), confirmed: true }, assignmentReview: value.action === 'recover_assignment' ? { contract: assignments.REVIEW, digest: hash(), confirmed: true } : null });
describe('Mission29 2F exact non-authorizing recovery contract', () => {
  test.each(c.ACTIONS)('%s is a detached immutable typed request, never a new role or authorization result', action => {
    const raw = body(action), result = c.normalize(raw); expect(result).toEqual(raw); expect(result).not.toBe(raw); expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.sessionIds)).toBe(true);
    if (result.source) expect(Object.isFrozen(result.source)).toBe(true); raw.reason = 'later input'; expect(result.reason).not.toBe(raw.reason);
  });
  test.each(c.ACTIONS)('%s requires exact own and original assignment confirmations as applicable', action => { const raw = committed(body(action)); expect(c.normalize(raw, true)).toEqual(raw); });
  test.each(['contract', 'action', 'subjectUserId', 'subjectMembershipId', 'subjectPin', 'expected', 'sessionIds', 'source', 'reason', 'authorityBinding', 'reviewExpiresAt'])('missing/null/undefined %s deny before any stateful caller', field => {
    const raw = body(field === 'source' ? 'restore_membership' : 'revoke_sessions'); for (const value of [null, undefined]) { const changed = { ...raw, [field]: value }; expect(() => c.normalize(changed)).toThrow(c.EnterpriseRecoveryError); }
    const missing = { ...raw }; delete missing[field]; expect(() => c.normalize(missing)).toThrow(c.EnterpriseRecoveryError);
  });
  test.each(['OWNER', 'owner', '*', 'revoke', 'revoke-session', 'transfer_owner', 'promote_owner', 'demote_owner', 'revoke_owner_membership'])('unsupported/fuzzy action %s cannot become a grant', action => { expect(() => c.normalize({ ...body(), action })).toThrow(c.EnterpriseRecoveryError); });
  test('version mismatch and extra authority labels deny', () => {
    expect(() => c.normalize({ ...body(), contract: c.CONTRACT + '.next' })).toThrow(c.EnterpriseRecoveryError);
    expect(() => c.normalize({ ...body(), verified: true })).toThrow(c.EnterpriseRecoveryError);
    expect(() => c.normalize({ ...body(), role: 'owner' })).toThrow(c.EnterpriseRecoveryError);
  });
  test('getter/prototype/symbol payloads cannot execute or broaden typed data', () => {
    let calls = 0; const raw = body(); Object.defineProperty(raw, 'subjectPin', { enumerable: true, get() { calls++; return hash(); } });
    expect(() => c.normalize(raw)).toThrow(c.EnterpriseRecoveryError); expect(calls).toBe(0);
    expect(() => c.normalize(Object.assign(Object.create({ inherited: true }), body()))).toThrow(c.EnterpriseRecoveryError);
    expect(() => c.normalize({ ...body(), [Symbol('authority')]: true })).toThrow(c.EnterpriseRecoveryError);
  });
  test('selected UUIDs are exact nonempty bounded sorted unique data; sparse or accessor entries deny', () => {
    const ids = [uuid(), uuid()].sort(), raw = { ...body(), sessionIds: ids }; expect(c.normalize(raw).sessionIds).toEqual(ids);
    for (const bad of [[], [ids[0], ids[0]], [...ids].reverse(), Array(2), ['*'], Array.from({ length: 33 }, uuid).sort()]) expect(() => c.normalize({ ...raw, sessionIds: bad })).toThrow(c.EnterpriseRecoveryError);
    let calls = 0; const getter = [ids[0]]; Object.defineProperty(getter, '0', { enumerable: true, get() { calls++; return ids[0]; } }); expect(() => c.normalize({ ...raw, sessionIds: getter })).toThrow(c.EnterpriseRecoveryError); expect(calls).toBe(0);
  });
  test('non-session operations cannot smuggle selected sessions or another source kind', () => {
    for (const action of c.ACTIONS.filter(value => value !== 'revoke_sessions')) expect(() => c.normalize({ ...body(action), sessionIds: [uuid()] })).toThrow(c.EnterpriseRecoveryError);
    expect(() => c.normalize({ ...body(), source: { kind: 'assignment' } })).toThrow(c.EnterpriseRecoveryError);
  });
  test('assignment recovery requires a new identity and cannot replace its ceiling or carry a wildcard', () => {
    const raw = body('recover_assignment'); expect(() => c.normalize({ ...raw, source: { ...raw.source, replacementAssignmentId: raw.source.assignmentId } })).toThrow(c.EnterpriseRecoveryError);
    expect(() => c.normalize({ ...raw, source: { ...raw.source, scope: '*' } })).toThrow(c.EnterpriseRecoveryError);
    expect(() => c.normalize({ ...raw, source: { ...raw.source, expected: { id: null, revision: 0, digest: null } } })).toThrow(c.EnterpriseRecoveryError);
  });
  test('review FALSE/missing/wrong domain and inferred original approval all deny', () => {
    const raw = committed(body('recover_assignment'));
    for (const review of [null, undefined, { ...raw.review, confirmed: false }, { ...raw.review, contract: assignments.REVIEW }]) expect(() => c.normalize({ ...raw, review }, true)).toThrow(c.EnterpriseRecoveryError);
    for (const assignmentReview of [null, undefined, { ...raw.assignmentReview, confirmed: false }, { ...raw.assignmentReview, contract: c.REVIEW }]) expect(() => c.normalize({ ...raw, assignmentReview }, true)).toThrow(c.EnterpriseRecoveryError);
  });
  test('whole-second valid UTC comparisons are exact; malformed calendar/time/offset/fraction inputs deny', () => {
    for (const value of ['2026-02-30T00:00:00.000Z', '2026-11-29T19:00:00Z', '2026-11-29T19:00:00.001Z', '2026-11-29T19:00:00.000+00:00', '', 1]) expect(() => c.normalize({ ...body(), reviewExpiresAt: value })).toThrow(c.EnterpriseRecoveryError);
  });
  test('reason Unicode values remain display data while controls/invalid Unicode deny', () => {
    for (const value of ['', ' padded', 'padded ', 'a\nowner', 'a\u200bowner', '\ud800']) expect(() => c.normalize({ ...body(), reason: value })).toThrow(c.EnterpriseRecoveryError);
    expect(c.normalize(body()).reason).toBe('Explicit private recovery · 北 🌲');
  });
});
