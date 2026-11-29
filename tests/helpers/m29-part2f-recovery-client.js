'use strict';
const assert = require('node:assert/strict'), crypto = require('node:crypto'), c = require('../../src/enterprise/recoveryContract');
const expected = (result, status) => { assert.equal(result.status, status, 'Recovery HTTP expected ' + status + ', observed ' + result.status + ', code ' + (result.body?.error?.code || 'unavailable')); return result.body.data; };
function createRecoveryClient(request) {
  const post = (actor, url, body, key = null) => request(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
  const subject = async (actor, target = actor) => expected(await request(actor, target.userId === actor.userId ? '/api/enterprise/recovery/mine' : '/api/enterprise/recovery/subjects/' + target.userId), 200);
  async function build(actor, action, target = actor, options = {}) {
    const current = await subject(actor, target), body = { contract: c.CONTRACT, action, subjectUserId: target.userId, subjectMembershipId: current.subject.membershipId,
      subjectPin: current.subject.pin, expected: current.expected, sessionIds: options.sessionIds || [], source: options.source || null,
      reason: options.reason || 'Explicit bounded fictional access recovery', authorityBinding: current.authority.binding,
      reviewExpiresAt: options.reviewExpiresAt || new Date(Math.floor(Date.now() / 1000) * 1000 + 240000).toISOString() };
    return { current, body };
  }
  async function prepare(actor, action, target = actor, options = {}) {
    const { current, body } = await build(actor, action, target, options);
    const preview = expected(await post(actor, '/api/enterprise/recovery/preview', body), 200);
    return { current, body, preview, committed: { ...body, review: { ...preview.review, confirmed: true }, assignmentReview: preview.assignmentReview ? { ...preview.assignmentReview, confirmed: true } : null } };
  }
  async function apply(actor, action, target = actor, options = {}, key = crypto.randomUUID()) {
    const prepared = await prepare(actor, action, target, options);
    return { ...prepared, key, result: expected(await post(actor, '/api/enterprise/recovery/commit', prepared.committed, key), 201) };
  }
  return { request, post, subject, build, prepare, apply };
}
module.exports = { createRecoveryClient, expected };
