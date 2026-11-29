'use strict';
// Real canonical HTTP only. Error messages contain status/code, never packets.
const assert = require('node:assert/strict'), crypto = require('node:crypto'), c = require('../../src/enterprise/assuranceContract');
function expected(result, status) { assert.equal(result.status, status, 'Assurance HTTP expected ' + status + ', observed ' + result.status + ', code ' + (result.body?.error?.code || 'unavailable')); return result.body.data; }
function createAssuranceClient(request) {
  const post = (actor, url, body, key = null) => request(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
  const session = async actor => expected(await request(actor, '/api/enterprise/assurance/session'), 200);
  async function preparePolicy(owner, material, prior = null, changes = {}) {
    const current = expected(await request(owner, '/api/enterprise/assurance/policy'), 200);
    const body = { contract: c.POLICY, action: 'set', expected: prior || current.policy?.pin || { id: null, revision: 0, digest: null }, definition: {
      adapterId: material.descriptor.adapterId, adapterVersion: material.descriptor.adapterVersion, audience: material.descriptor.audience,
      requirements: { minimumFactors: 2, requireFederation: true, maxAuthenticationAgeSeconds: 60, challengeLifetimeSeconds: 60, ...changes } }, authorityBinding: current.authority.binding, reason: 'Explicit controlled-fixture assurance policy' };
    const preview = expected(await post(owner, '/api/enterprise/assurance/policy/preview', body), 200), committed = { ...body, review: { ...preview.review, confirmed: true } };
    return { body, committed };
  }
  async function policy(owner, material, prior = null, changes = {}) { const prepared = await preparePolicy(owner, material, prior, changes); return { ...prepared, receipt: expected(await post(owner, '/api/enterprise/assurance/policy/commit', prepared.committed, crypto.randomUUID()), 201).receipt }; }
  async function challenge(actor) {
    const current = await session(actor), body = { contract: c.CONTRACT, challengeId: crypto.randomUUID(), policyPin: current.policy.pin, trustPin: current.trust.pin, authorityBinding: current.authority.binding, reason: 'Explicit controlled local step-up' }, key = crypto.randomUUID();
    return { result: expected(await post(actor, '/api/enterprise/assurance/challenge', body, key), 201), body, key };
  }
  async function prepareCompletion(actor, material, changes = {}) {
    const issued = await challenge(actor), current = await session(actor), assertion = material.sign(issued.result.challenge, changes);
    const body = { contract: c.CONTRACT, challengeId: issued.result.challenge.challengeId, expected: issued.result.receipt.pin, policyPin: current.policy.pin, trustPin: current.trust.pin, authorityBinding: current.authority.binding, assertion, reason: 'Explicit controlled assertion completion' }, key = crypto.randomUUID();
    return { issued, assertion, body, key };
  }
  async function stepUp(actor, material, changes = {}) { const prepared = await prepareCompletion(actor, material, changes); return { ...prepared, result: expected(await post(actor, '/api/enterprise/assurance/complete', prepared.body, prepared.key), 201) }; }
  async function usePacket(actor, evidence, delegatedRequest) {
    const current = await session(actor);
    return { contract: c.USE, challengeId: evidence.result.receipt.challengeId, expectedEvidence: evidence.result.receipt.pin, policyPin: current.policy.pin, trustPin: current.trust.pin, authorityBinding: current.authority.binding,
      assertion: evidence.assertion, request: delegatedRequest, reason: 'Explicit fully reviewed assurance handoff' };
  }
  async function execute(actor, evidence, delegatedRequest, key = crypto.randomUUID()) {
    const body = await usePacket(actor, evidence, delegatedRequest), preview = expected(await post(actor, '/api/enterprise/assurance/execute/preview', body), 200), committed = { ...body, review: { ...preview.review, confirmed: true } };
    return { body, committed, key, result: expected(await post(actor, '/api/enterprise/assurance/execute/commit', committed, key), 201) };
  }
  return { request, post, session, preparePolicy, policy, challenge, prepareCompletion, stepUp, usePacket, execute };
}
module.exports = { createAssuranceClient, expected };
