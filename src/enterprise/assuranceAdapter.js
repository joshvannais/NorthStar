'use strict';

const crypto = require('node:crypto'), c = require('./assuranceContract');
const { parseUnambiguousJson } = require('../scheduling/recommendationHttpBoundary');
const adapters = new WeakMap(), snapshots = new WeakMap(), verified = new WeakMap(), registries = new WeakSet();
const unavailable = () => { throw new c.EnterpriseAssuranceError(503, 'enterprise_assurance_adapter_unavailable'); };
const denied = () => { throw new c.EnterpriseAssuranceError(403, 'enterprise_assurance_evidence_unavailable'); };
function pads(key) {
  const inner = Buffer.alloc(64, 0x36), outer = Buffer.alloc(64, 0x5c);
  for (let i = 0; i < key.length; i++) { inner[i] ^= key[i]; outer[i] ^= key[i]; }
  return { inner, outer };
}
// Controlled fixture only. No provider binding, network transport, environment
// credential lookup or automatic registration is implemented by this factory.
function createControlledAssuranceAdapter(raw) {
  if (process.env.NODE_ENV !== 'test') return unavailable();
  const value = c.own(raw, ['descriptor', 'publicKey', 'bridgeKey', 'beforeVerify', 'timeoutMs']);
  if (!(value.publicKey instanceof crypto.KeyObject) || value.publicKey.type !== 'public' || value.publicKey.asymmetricKeyType !== 'ed25519' ||
      !Buffer.isBuffer(value.bridgeKey) || value.bridgeKey.length !== 32 || (value.beforeVerify !== null && typeof value.beforeVerify !== 'function')) return unavailable();
  const descriptor = c.own(value.descriptor, ['contract', 'adapterId', 'adapterVersion', 'keyId', 'audience', 'tier']), key = Buffer.from(value.bridgeKey), expanded = pads(key);
  const description = c.descriptor({ ...descriptor, keyFingerprint: crypto.createHash('sha256').update(expanded.inner).update(expanded.outer).digest('hex'),
    verificationKeyFingerprint: crypto.createHash('sha256').update(value.publicKey.export({ type: 'spki', format: 'der' })).digest('hex') });
  const adapter = Object.freeze({ descriptor: description });
  adapters.set(adapter, { descriptor: description, publicKey: value.publicKey, key, beforeVerify: value.beforeVerify, timeoutMs: c.integer(value.timeoutMs, 1, 5000) });
  expanded.inner.fill(0); expanded.outer.fill(0); return adapter;
}
function createAssuranceAdapterRegistry() {
  const entries = new Map(); let generation = 0;
  const current = snapshot => {
    const value = snapshots.get(snapshot);
    if (!value || value.registry !== registry || value.generation !== generation || entries.get(value.state.descriptor.adapterId) !== value.adapter || process.env.NODE_ENV !== 'test') return unavailable();
    return value;
  };
  const registry = Object.freeze({
    install(adapter) {
      const state = adapters.get(adapter); if (!state || process.env.NODE_ENV !== 'test') return unavailable();
      entries.set(state.descriptor.adapterId, adapter); generation++; return state.descriptor;
    },
    remove(adapterId) { c.identifier(adapterId); entries.delete(adapterId); generation++; },
    describe(adapterId) { c.identifier(adapterId); const adapter = entries.get(adapterId); return adapter && process.env.NODE_ENV === 'test' ? adapters.get(adapter).descriptor : null; },
    capture(adapterId) {
      c.identifier(adapterId); const adapter = entries.get(adapterId); if (!adapter || process.env.NODE_ENV !== 'test') return unavailable();
      const snapshot = Object.freeze({}); snapshots.set(snapshot, { registry, adapter, state: adapters.get(adapter), generation }); return snapshot;
    },
    descriptor(snapshot) { return current(snapshot).state.descriptor; },
    assertCurrent(snapshot) { current(snapshot); },
    async verify(snapshot, rawAssertion, rawExpectation) {
      const captured = current(snapshot), state = captured.state, token = c.assertion(rawAssertion);
      const expectation = c.own(rawExpectation, ['action', 'challenge', 'evidencePin', 'requestKey', 'request']);
      if (!['complete', 'preview_execute', 'execute'].includes(expectation.action)) return denied();
      const expected = c.freeze({ action: expectation.action, challenge: c.challengeDocument(expectation.challenge), evidencePin: expectation.action === 'complete' ? null : c.pin(expectation.evidencePin),
        requestKey: expectation.action === 'preview_execute' ? null : c.uuid(expectation.requestKey),
        request: expectation.action === 'complete' ? c.complete(expectation.request) : c.execution(expectation.request, expectation.action === 'execute') });
      if (c.canonicalJSON(token.payload.challenge) !== c.canonicalJSON(expected.challenge) || c.canonicalJSON(expected.challenge.adapter) !== c.canonicalJSON(state.descriptor) ||
          c.canonicalJSON(expected.request.assertion) !== c.canonicalJSON(token)) return denied();
      const controller = new AbortController(); let timer;
      try {
        const work = (async () => {
          if (state.beforeVerify) await state.beforeVerify(Object.freeze({ signal: controller.signal, action: expected.action, challengeId: expected.challenge.challengeId }));
          if (controller.signal.aborted) return unavailable(); current(snapshot);
          if (!crypto.verify(null, Buffer.from(c.canonicalJSON(token.payload), 'utf8'), state.publicKey, Buffer.from(token.signature, 'base64url'))) return denied();
          const now = Date.now(), facts = c.facts({ authenticatedAt: token.payload.authenticatedAt, expiresAt: token.payload.expiresAt, federated: token.payload.federated, factorKinds: token.payload.factorKinds });
          if (Date.parse(facts.authenticatedAt) > now || Date.parse(facts.expiresAt) <= now || Date.parse(facts.expiresAt) > Date.parse(expected.challenge.expiresAt) ||
              now - Date.parse(facts.authenticatedAt) > expected.challenge.requirements.maxAuthenticationAgeSeconds * 1000 || facts.factorKinds.length < expected.challenge.requirements.minimumFactors ||
              (expected.challenge.requirements.requireFederation && !facts.federated)) return denied();
          if (controller.signal.aborted) return unavailable(); current(snapshot);
          const result = Object.freeze({ facts, descriptor: state.descriptor, evidenceTier: c.TIER });
          verified.set(result, { registry, snapshot, token, expected, verifiedAt: Date.now(), consumed: false }); return result;
        })();
        const deadline = new Promise((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new c.EnterpriseAssuranceError(503, 'enterprise_assurance_adapter_timeout')); }, state.timeoutMs); });
        return await Promise.race([work, deadline]);
      } finally { clearTimeout(timer); }
    },
    signBridge(proof, document) {
      const value = verified.get(proof); if (!value || value.registry !== registry || value.consumed) return denied();
      const captured = current(value.snapshot); if (Date.now() - value.verifiedAt > 5000 || Date.parse(proof.facts.expiresAt) <= Date.now()) return denied();
      if (typeof document !== 'string' || Buffer.byteLength(document, 'utf8') > 131072) return denied(); let parsed;
      try { parsed = parseUnambiguousJson(document); } catch (_error) { return denied(); }
      const expected = { contract: c.BRIDGE, action: value.expected.action, challenge: value.expected.challenge, evidencePin: value.expected.evidencePin,
        requestKey: value.expected.requestKey, requestDigest: crypto.createHash('sha256').update(c.canonicalJSON(value.expected.request), 'utf8').digest('hex'),
        assertionDigest: crypto.createHash('sha256').update(c.canonicalJSON(value.token), 'utf8').digest('hex'), facts: proof.facts, adapter: captured.state.descriptor };
      if (c.canonicalJSON(parsed) !== c.canonicalJSON(expected)) return denied();
      value.consumed = true;
      // Internal SQL parameter only: never expose or persist this bearer MAC.
      return crypto.createHmac('sha256', captured.state.key).update(document, 'utf8').digest('hex');
    },
  });
  registries.add(registry); return registry;
}
const isAssuranceAdapterRegistry = value => registries.has(value);
module.exports = { createAssuranceAdapterRegistry, createControlledAssuranceAdapter, isAssuranceAdapterRegistry };
