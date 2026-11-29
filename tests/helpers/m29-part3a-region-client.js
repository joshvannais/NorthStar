'use strict';

const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const contract = require('../../src/enterprise/regionContract');
function createRegionClient(json) {
  async function read(actor) { const result = await json(actor, '/api/enterprise/regions'); assert.equal(result.status, 200); return result.body.data; }
  async function prepare(actor, action, head, definition = null, options = {}) {
    const current = await read(actor);
    const body = { contract: contract.CONTRACT, action, regionId: options.regionId || head?.regionId || crypto.randomUUID(),
      expected: head?.pin || { id: null, revision: 0, digest: null }, definition,
      reason: options.reason || 'Explicit fictional region review', authorityBinding: current.authority.binding };
    const preview = await json(actor, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(preview.status, 200); assert.equal(preview.body.data.review.confirmed, false);
    return { body: { ...body, review: { ...preview.body.data.review, confirmed: true } }, preview: preview.body.data,
      key: options.key || crypto.randomUUID() };
  }
  async function commit(actor, prepared) {
    return json(actor, '/api/enterprise/regions/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': prepared.key }, body: JSON.stringify(prepared.body) });
  }
  async function apply(actor, action, head, definition = null, options = {}) {
    const prepared = await prepare(actor, action, head, definition, options), result = await commit(actor, prepared);
    assert.equal(result.status, 201); return { receipt: result.body.data.receipt, prepared, result: result.body.data };
  }
  async function history(actor, regionId) {
    const result = await json(actor, '/api/enterprise/regions/' + regionId + '/history'); assert.equal(result.status, 200); return result.body.data;
  }
  return { read, prepare, commit, apply, history };
}
module.exports = { createRegionClient };
