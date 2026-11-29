'use strict';

const a = require('./assignmentContract'), r = require('./customRoleContract'), d = require('./delegationContract');
const CONTRACT = 'northstar.enterprise.assurance.v1', POLICY = 'northstar.enterprise.assurance-policy.v1', POLICY_REVIEW = 'northstar.enterprise.assurance-policy-review.v1';
const CHALLENGE = 'northstar.enterprise.assurance-challenge.v1', ASSERTION = 'northstar.enterprise.assurance-assertion.v1', USE = 'northstar.enterprise.assurance-use.v1', USE_REVIEW = 'northstar.enterprise.assurance-use-review.v1';
const ADAPTER = 'northstar.enterprise.assurance-adapter.v1', BRIDGE = 'northstar.enterprise.assurance-bridge.v1', AUTHORITY = 'northstar.enterprise.assurance-authority.v1';
const TIER = 'controlled_fixture', FACTORS = Object.freeze(['inherence', 'knowledge', 'possession']);
class EnterpriseAssuranceError extends Error {
  constructor(status, code = 'enterprise_assurance_unavailable') {
    super('Assurance is unavailable. Refresh the exact session, current policy and trusted adapter, then request a fresh step-up.');
    this.name = 'EnterpriseAssuranceError'; this.status = status; this.code = code;
  }
}
function invalid() { throw new EnterpriseAssuranceError(400, 'enterprise_assurance_invalid'); }
function checked(work) { try { return work(); } catch (_error) { return invalid(); } }
const own = (value, fields) => checked(() => a.own(value, fields)), uuid = value => checked(() => a.uuid(value)), pin = (value, empty = false) => checked(() => a.pin(value, empty)), hash = value => checked(() => a.hash(value));
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
function integer(value, low, high) { if (!Number.isSafeInteger(value) || value < low || value > high) return invalid(); return value; }
function identifier(value) { if (typeof value !== 'string' || !/^[a-z][a-z0-9_.:-]{0,127}$/.test(value)) return invalid(); return value; }
function timestamp(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return invalid(); return value;
}
function array(raw, maximum) {
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype || raw.length < 1 || raw.length > maximum || Reflect.ownKeys(raw).length !== raw.length + 1) return invalid();
  return Array.from({ length: raw.length }, (_, index) => { const property = Object.getOwnPropertyDescriptor(raw, String(index)); if (!property || !property.enumerable || !Object.hasOwn(property, 'value')) return invalid(); return property.value; });
}
function factors(raw) { const result = array(raw, 3); if (result.some((value, index) => !FACTORS.includes(value) || (index > 0 && value <= result[index - 1]))) return invalid(); return Object.freeze(result); }
function requirements(raw) {
  const value = own(raw, ['minimumFactors', 'requireFederation', 'maxAuthenticationAgeSeconds', 'challengeLifetimeSeconds']);
  if (typeof value.requireFederation !== 'boolean') return invalid();
  return freeze({ minimumFactors: integer(value.minimumFactors, 2, 3), requireFederation: value.requireFederation, maxAuthenticationAgeSeconds: integer(value.maxAuthenticationAgeSeconds, 1, 3600), challengeLifetimeSeconds: integer(value.challengeLifetimeSeconds, 1, 300) });
}
function definition(raw) {
  const value = own(raw, ['adapterId', 'adapterVersion', 'audience', 'requirements']);
  return freeze({ adapterId: identifier(value.adapterId), adapterVersion: integer(value.adapterVersion, 1, 1), audience: identifier(value.audience), requirements: requirements(value.requirements) });
}
function review(raw, contract) { const value = own(raw, ['contract', 'digest', 'confirmed']); if (value.contract !== contract || value.confirmed !== true) return invalid(); return freeze({ contract, digest: hash(value.digest), confirmed: true }); }
function policy(raw, committed = false) {
  const fields = ['contract', 'action', 'expected', 'definition', 'authorityBinding', 'reason'], value = own(raw, committed ? [...fields, 'review'] : fields);
  if (value.contract !== POLICY || !['set', 'disable'].includes(value.action) || (value.action === 'disable' && value.definition !== null)) return invalid();
  const result = { contract: POLICY, action: value.action, expected: pin(value.expected, value.action === 'set'), definition: value.action === 'set' ? definition(value.definition) : null, authorityBinding: hash(value.authorityBinding), reason: checked(() => r.text(value.reason, 2000)) };
  if (committed) result.review = review(value.review, POLICY_REVIEW); return freeze(result);
}
function descriptor(raw) {
  const value = own(raw, ['contract', 'adapterId', 'adapterVersion', 'keyId', 'audience', 'tier', 'keyFingerprint', 'verificationKeyFingerprint']);
  if (value.contract !== ADAPTER || value.tier !== TIER) return invalid();
  return freeze({ contract: ADAPTER, adapterId: identifier(value.adapterId), adapterVersion: integer(value.adapterVersion, 1, 1), keyId: uuid(value.keyId), audience: identifier(value.audience), tier: TIER, keyFingerprint: hash(value.keyFingerprint), verificationKeyFingerprint: hash(value.verificationKeyFingerprint) });
}
function challengeDocument(raw) {
  const value = own(raw, ['contract', 'challengeId', 'challengePin', 'policyPin', 'trustPin', 'organizationId', 'actorUserId', 'membershipId', 'sessionId', 'authorityBinding', 'nonce', 'adapter', 'createdAt', 'expiresAt', 'requirements']);
  if (value.contract !== CHALLENGE) return invalid(); const createdAt = timestamp(value.createdAt), expiresAt = timestamp(value.expiresAt); if (expiresAt <= createdAt) return invalid();
  return freeze({ contract: CHALLENGE, challengeId: uuid(value.challengeId), challengePin: pin(value.challengePin), policyPin: pin(value.policyPin), trustPin: pin(value.trustPin), organizationId: uuid(value.organizationId), actorUserId: uuid(value.actorUserId), membershipId: uuid(value.membershipId), sessionId: uuid(value.sessionId), authorityBinding: hash(value.authorityBinding), nonce: uuid(value.nonce), adapter: descriptor(value.adapter), createdAt, expiresAt, requirements: requirements(value.requirements) });
}
function assertion(raw) {
  const value = own(raw, ['payload', 'signature']), payload = own(value.payload, ['contract', 'challenge', 'assertionId', 'authenticatedAt', 'expiresAt', 'federated', 'factorKinds']);
  if (payload.contract !== ASSERTION || typeof payload.federated !== 'boolean' || typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value.signature) || Buffer.from(value.signature, 'base64url').toString('base64url') !== value.signature) return invalid();
  const authenticatedAt = timestamp(payload.authenticatedAt), expiresAt = timestamp(payload.expiresAt); if (expiresAt <= authenticatedAt) return invalid();
  return freeze({ payload: { contract: ASSERTION, challenge: challengeDocument(payload.challenge), assertionId: uuid(payload.assertionId), authenticatedAt, expiresAt, federated: payload.federated, factorKinds: factors(payload.factorKinds) }, signature: value.signature });
}
function challenge(raw) {
  const value = own(raw, ['contract', 'challengeId', 'policyPin', 'trustPin', 'authorityBinding', 'reason']); if (value.contract !== CONTRACT) return invalid();
  return freeze({ contract: CONTRACT, challengeId: uuid(value.challengeId), policyPin: pin(value.policyPin), trustPin: pin(value.trustPin), authorityBinding: hash(value.authorityBinding), reason: checked(() => r.text(value.reason, 2000)) });
}
function complete(raw) {
  const value = own(raw, ['contract', 'challengeId', 'expected', 'policyPin', 'trustPin', 'authorityBinding', 'assertion', 'reason']); if (value.contract !== CONTRACT) return invalid();
  return freeze({ contract: CONTRACT, challengeId: uuid(value.challengeId), expected: pin(value.expected), policyPin: pin(value.policyPin), trustPin: pin(value.trustPin), authorityBinding: hash(value.authorityBinding), assertion: assertion(value.assertion), reason: checked(() => r.text(value.reason, 2000)) });
}
function execution(raw, committed = false) {
  const fields = ['contract', 'challengeId', 'expectedEvidence', 'policyPin', 'trustPin', 'authorityBinding', 'assertion', 'request', 'reason'], value = own(raw, committed ? [...fields, 'review'] : fields);
  if (value.contract !== USE) return invalid(); const request = checked(() => d.normalize(value.request, true)); if (request.action !== 'execute') return invalid();
  const result = { contract: USE, challengeId: uuid(value.challengeId), expectedEvidence: pin(value.expectedEvidence), policyPin: pin(value.policyPin), trustPin: pin(value.trustPin), authorityBinding: hash(value.authorityBinding), assertion: assertion(value.assertion), request, reason: checked(() => r.text(value.reason, 2000)) }; if (committed) result.review = review(value.review, USE_REVIEW); return freeze(result);
}
function facts(raw) {
  const value = own(raw, ['authenticatedAt', 'expiresAt', 'federated', 'factorKinds']); if (typeof value.federated !== 'boolean') return invalid();
  return freeze({ authenticatedAt: timestamp(value.authenticatedAt), expiresAt: timestamp(value.expiresAt), federated: value.federated, factorKinds: factors(value.factorKinds) });
}
// Strict JSON-data copying never invokes getters/toJSON or accepts hidden fields.
function jsonData(raw) {
  let nodes = 0;
  function walk(value, depth) {
    if (++nodes > 5000 || depth > 24) return invalid();
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') { if (!value.isWellFormed()) return invalid(); return value; }
    if (typeof value === 'number') { if (!Number.isSafeInteger(value) || Object.is(value, -0)) return invalid(); return value; }
    if (!value || typeof value !== 'object') return invalid();
    if (Array.isArray(value)) { if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 100 || Reflect.ownKeys(value).length !== value.length + 1) return invalid(); return Array.from({ length: value.length }, (_, i) => { const property = Object.getOwnPropertyDescriptor(value, String(i)); if (!property || !property.enumerable || !Object.hasOwn(property, 'value')) return invalid(); return walk(property.value, depth + 1); }); }
    // This canonicalizer serves closed protocol documents, not arbitrary map
    // keys. Excluding numeric/Unicode keys makes Node property enumeration and
    // PostgreSQL C ordering identical; Unicode string VALUES remain intact.
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid(); const result = Object.create(null), keys = Reflect.ownKeys(value); if (keys.length > 100 || keys.some(key => typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) return invalid();
    for (const key of keys.sort()) { const property = Object.getOwnPropertyDescriptor(value, key); if (!property.enumerable || !Object.hasOwn(property, 'value')) return invalid(); Object.defineProperty(result, key, { value: walk(property.value, depth + 1), enumerable: true }); } return result;
  }
  const result = walk(raw, 0); if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 131072) return invalid(); return result;
}
const canonicalJSON = value => JSON.stringify(jsonData(value));
module.exports = { CONTRACT, POLICY, POLICY_REVIEW, CHALLENGE, ASSERTION, USE, USE_REVIEW, ADAPTER, BRIDGE, AUTHORITY, TIER, FACTORS, EnterpriseAssuranceError, invalid, own, uuid, pin, hash, freeze, integer, identifier, timestamp, factors, requirements, definition, review, policy, descriptor, challengeDocument, assertion, challenge, complete, execution, facts, jsonData, canonicalJSON };
