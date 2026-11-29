'use strict';
const crypto = require('node:crypto'), c = require('../../src/enterprise/assuranceContract'), d = require('../../src/enterprise/delegationContract');
const { createAssuranceAdapterRegistry, createControlledAssuranceAdapter } = require('../../src/enterprise/assuranceAdapter');
const { createControlledMaterial } = require('../helpers/m29-part2e-controlled-adapter');
const hash = text => crypto.createHash('sha256').update(text).digest('hex'), clone = value => JSON.parse(JSON.stringify(value));
const pin = (revision = 1) => ({ id: crypto.randomUUID(), revision, digest: hash(crypto.randomUUID()) });
function world(options = {}) {
  const material = createControlledMaterial(options), registry = createAssuranceAdapterRegistry(); registry.install(material.adapter);
  const challenge = c.challengeDocument({ contract: c.CHALLENGE, challengeId: crypto.randomUUID(), challengePin: pin(), policyPin: pin(), trustPin: pin(), organizationId: crypto.randomUUID(), actorUserId: crypto.randomUUID(), membershipId: crypto.randomUUID(), sessionId: crypto.randomUUID(), authorityBinding: hash('Unit context only; not server existence evidence'), nonce: crypto.randomUUID(), adapter: material.descriptor,
    createdAt: new Date(Date.now() - 2000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), requirements: { minimumFactors: 2, requireFederation: true, maxAuthenticationAgeSeconds: 60, challengeLifetimeSeconds: 60 } });
  const assertion = material.sign(challenge), request = c.complete({ contract: c.CONTRACT, challengeId: challenge.challengeId, expected: challenge.challengePin, policyPin: challenge.policyPin, trustPin: challenge.trustPin, authorityBinding: challenge.authorityBinding, assertion, reason: 'Controlled local unit request' });
  const requestKey = crypto.randomUUID(), expectation = { action: 'complete', challenge, evidencePin: null, requestKey, request }, snapshot = registry.capture(material.descriptor.adapterId);
  return { material, registry, challenge, assertion, request, expectation, snapshot };
}
function bridge(value, proof, changes = {}) {
  return JSON.stringify({ contract: c.BRIDGE, action: value.expectation.action, challenge: value.challenge, evidencePin: value.expectation.evidencePin, requestKey: value.expectation.requestKey,
    requestDigest: hash(c.canonicalJSON(value.expectation.request)), assertionDigest: hash(c.canonicalJSON(value.assertion)), facts: proof.facts, adapter: value.material.descriptor, ...changes });
}
describe('Mission29 2E actual local controlled cryptography and exact contracts', () => {
  test('a genuine controlled Ed25519 assertion verifies, produces only safe facts, and authenticates one exact SQL context', async () => {
    const value = world(), proof = await value.registry.verify(value.snapshot, value.assertion, value.expectation), document = bridge(value, proof), mac = value.registry.signBridge(proof, document);
    expect(value.material.verifyBridgeMac(document, mac)).toBe(true); expect(proof.evidenceTier).toBe(c.TIER); expect(Object.isFrozen(proof.facts)).toBe(true);
    expect(Object.hasOwn(proof, 'assertion')).toBe(false); expect(Object.hasOwn(proof, 'key')).toBe(false); expect(() => value.registry.signBridge(proof, document)).toThrow(c.EnterpriseAssuranceError);
  });
  test.each(['contract', 'challenge', 'assertionId', 'authenticatedAt', 'expiresAt', 'federated', 'factorKinds'])('changing signed %s without a real signature denies', async field => {
    const value = world(), changed = clone(value.assertion);
    if (field === 'challenge') changed.payload.challenge.nonce = crypto.randomUUID(); else if (field === 'assertionId') changed.payload.assertionId = crypto.randomUUID(); else if (field === 'authenticatedAt') changed.payload.authenticatedAt = new Date(Date.now() - 1000).toISOString(); else if (field === 'expiresAt') changed.payload.expiresAt = new Date(Date.now() + 30000).toISOString(); else if (field === 'federated') changed.payload.federated = false; else if (field === 'factorKinds') changed.payload.factorKinds = ['inherence', 'possession']; else changed.payload.contract += '.unknown';
    await expect(value.registry.verify(value.snapshot, changed, value.expectation)).rejects.toBeInstanceOf(c.EnterpriseAssuranceError);
  });
  test.each(['action', 'requestKey', 'requestDigest', 'assertionDigest', 'evidencePin', 'adapter', 'contract'])('a verified object is not an oracle for changed bridge %s', async field => {
    const value = world(), proof = await value.registry.verify(value.snapshot, value.assertion, value.expectation), changed = { [field]: field === 'adapter' ? { ...value.material.descriptor, audience: 'other-audience' } : field === 'evidencePin' ? pin(2) : crypto.randomUUID() };
    expect(() => value.registry.signBridge(proof, bridge(value, proof, changed))).toThrow(c.EnterpriseAssuranceError);
  });
  test('different actual verification material cannot reuse an old challenge even with the same bridge key and keyId', async () => {
    const value = world(), replacement = value.material.changedVerificationKey();
    expect(replacement.descriptor.keyFingerprint === value.material.descriptor.keyFingerprint).toBe(true); expect(replacement.descriptor.keyId === value.material.descriptor.keyId).toBe(true);
    expect(replacement.descriptor.verificationKeyFingerprint === value.material.descriptor.verificationKeyFingerprint).toBe(false);
    value.registry.install(replacement.adapter); const fresh = value.registry.capture(replacement.descriptor.adapterId);
    await expect(value.registry.verify(fresh, replacement.sign(value.challenge), value.expectation)).rejects.toBeInstanceOf(c.EnterpriseAssuranceError);
    expect(() => value.registry.assertCurrent(value.snapshot)).toThrow(c.EnterpriseAssuranceError);
  });
  test('replacement/removal/restoration while verification awaits cannot restore its old captured generation', async () => {
    let release; const gate = new Promise(resolve => { release = resolve; }), value = world({ beforeVerify: async () => gate });
    const pending = value.registry.verify(value.snapshot, value.assertion, value.expectation); value.registry.remove(value.material.descriptor.adapterId); value.registry.install(value.material.adapter); release();
    await expect(pending).rejects.toBeInstanceOf(c.EnterpriseAssuranceError);
    const fresh = value.registry.capture(value.material.descriptor.adapterId); await expect(value.registry.verify(fresh, value.assertion, value.expectation)).resolves.toMatchObject({ evidenceTier: c.TIER });
  });
  test('bounded non-cooperative adapter timeout settles and a later completion cannot mint a bridge proof', async () => {
    let release; const gate = new Promise(resolve => { release = resolve; }), value = world({ beforeVerify: async () => gate, timeoutMs: 20 });
    const pending = value.registry.verify(value.snapshot, value.assertion, value.expectation); await expect(pending).rejects.toMatchObject({ status: 503, code: 'enterprise_assurance_adapter_timeout' }); release(); await new Promise(resolve => setImmediate(resolve));
    expect(() => value.registry.signBridge(Object.freeze({ facts: {} }), '{}')).toThrow(c.EnterpriseAssuranceError);
  });
  test.each(['factor-shortfall', 'federation-shortfall', 'future-authentication', 'expired', 'too-old', 'beyond-challenge'])('real signed but unacceptable %s facts deny', async kind => {
    const value = world(), changes = kind === 'factor-shortfall' ? { factorKinds: ['possession'] } : kind === 'federation-shortfall' ? { federated: false } : kind === 'future-authentication' ? { authenticatedAt: new Date(Date.now() + 1000).toISOString() } : kind === 'expired' ? { authenticatedAt: new Date(Date.now() - 2000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() } : kind === 'too-old' ? { authenticatedAt: new Date(Date.now() - 61000).toISOString() } : { expiresAt: new Date(Date.now() + 120000).toISOString() };
    const assertion = value.material.sign(value.challenge, changes), request = c.complete({ ...value.request, assertion });
    await expect(value.registry.verify(value.snapshot, assertion, { ...value.expectation, request })).rejects.toBeInstanceOf(c.EnterpriseAssuranceError);
  });
  test('default registry is unavailable and creating a controlled adapter outside actual test mode denies', () => {
    expect(() => createAssuranceAdapterRegistry().capture('unknown-adapter')).toThrow(c.EnterpriseAssuranceError);
    const previous = process.env.NODE_ENV;try { process.env.NODE_ENV = 'production'; expect(() => createControlledAssuranceAdapter({})).toThrow(c.EnterpriseAssuranceError); } finally { process.env.NODE_ENV = previous; }
  });
  test.each([0, 1, 4, -1, 2.5, '2', null, undefined])('unsupported minimum factor value %s denies', value => { expect(() => c.requirements({ minimumFactors: value, requireFederation: false, maxAuthenticationAgeSeconds: 60, challengeLifetimeSeconds: 60 })).toThrow(c.EnterpriseAssuranceError); });
  test.each(['minimumFactors', 'requireFederation', 'maxAuthenticationAgeSeconds', 'challengeLifetimeSeconds'])('missing/null/extra policy %s is not a default', field => {
    const base = { minimumFactors: 2, requireFederation: false, maxAuthenticationAgeSeconds: 60, challengeLifetimeSeconds: 60 }, missing = { ...base }; delete missing[field];
    for (const value of [missing, { ...base, [field]: null }, { ...base, extra: true }]) expect(() => c.requirements(value)).toThrow(c.EnterpriseAssuranceError);
  });
  test('typed objects/accessors/array aliases do not execute user getters or silently normalize factors', () => {
    let accessed = 0; const value = world(), raw = { ...value.request }; Object.defineProperty(raw, 'reason', { enumerable: true, get() { accessed++; return 'untrusted'; } });
    expect(() => c.complete(raw)).toThrow(c.EnterpriseAssuranceError); expect(accessed).toBe(0);
    for (const factors of [['knowledge', 'knowledge'], ['possession', 'knowledge'], ['otp', 'password'], [], Object.assign(['knowledge', 'possession'], { hidden: true })]) expect(() => c.factors(factors)).toThrow(c.EnterpriseAssuranceError);
  });
  test('a duplicate-key bridge document cannot obtain a MAC and raw JSON numbers stay in the defined safe-integer domain', async () => {
    const value = world(), proof = await value.registry.verify(value.snapshot, value.assertion, value.expectation), document = bridge(value, proof);
    expect(() => value.registry.signBridge(proof, document.replace('{', '{"contract":"forged",'))).toThrow(c.EnterpriseAssuranceError);
    for (const number of [NaN, Infinity, -0, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => c.canonicalJSON({ number })).toThrow(c.EnterpriseAssuranceError);
    expect(c.canonicalJSON({ z: 'é𐐀', a: ['a', 42, null] })).toBe('{"a":["a",42,null],"z":"é𐐀"}');
    for (const raw of [{ 2: 'two', 10: 'ten' }, { '': true }, { 'bad-key': true }, { '\ue000': 'bmp', '𐀀': 'astral' }, { nested: [{ 1: 'one' }] }, { nested: { 'Δ': 'unicode key' } }]) expect(() => c.canonicalJSON(raw)).toThrow(c.EnterpriseAssuranceError);
    expect(c.canonicalJSON({ nested_value: { key2: 'é𐐀\ue000' } })).toBe('{"nested_value":{"key2":"é𐐀\ue000"}}');
  });
  test('assurance use preserves all original confirmations and denies unsupported delegated actions', () => {
    const value = world(), operation = { contract: d.CONTRACT, action: 'execute', delegationId: crypto.randomUUID(), expected: pin(3), proposal: null, reason: 'Existing confirmation required', authorityBinding: hash('delegation'), review: { contract: d.REVIEW, digest: hash('review'), confirmed: true }, operationReview: { contract: 'northstar.enterprise.location-review.v1', digest: hash('operating'), confirmed: true } };
    const request = { contract: c.USE, challengeId: value.challenge.challengeId, expectedEvidence: pin(2), policyPin: value.challenge.policyPin, trustPin: value.challenge.trustPin, authorityBinding: value.challenge.authorityBinding, assertion: value.assertion, request: operation, reason: 'Explicit assured handoff' };
    expect(c.execution(request).request.review.confirmed).toBe(true); expect(() => c.execution({ ...request, request: { ...operation, action: 'cancel' } })).toThrow(c.EnterpriseAssuranceError);
    expect(() => c.execution({ ...request, request: { ...operation, review: { ...operation.review, confirmed: false } } })).toThrow(c.EnterpriseAssuranceError);
  });
});
