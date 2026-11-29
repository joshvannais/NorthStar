'use strict';
// Actual canonical transport supplied by the caller; no auth/repository/SQL mocks.
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const c = require('../../src/enterprise/delegationContract'), assignments = require('../../src/enterprise/assignmentContract'), roles = require('../../src/enterprise/customRoleContract');
const empty = () => ({ id: null, revision: 0, digest: null }), clone = value => JSON.parse(JSON.stringify(value));
function createDelegationClient(request) {
  const post = (actor, url, body, key = null) => request(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
  async function roleTransition(actor, action, roleId, expected, definition = null) {
    const current = await request(actor, '/api/enterprise/roles'); assert.equal(current.status, 200);
    const body = { contract: roles.CONTRACT, action, roleId, expected, definition, reason: 'Explicit fictional2D role source', authorityBinding: current.body.data.authority.binding };
    const preview = await post(actor, '/api/enterprise/roles/preview', body); assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const result = await post(actor, '/api/enterprise/roles/commit', { ...body, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID());
    assert.equal(result.status, 201, JSON.stringify(result.body)); return result.body.data.receipt;
  }
  async function activeRole(actor) {
    const roleId = crypto.randomUUID(), created = await roleTransition(actor, 'create', roleId, empty(), { name: 'Explicit delegated location reviewer', capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: clone(roles.catalogue()) });
    const reviewed = await roleTransition(actor, 'review', roleId, created.pin); return roleTransition(actor, 'activate', roleId, reviewed.pin);
  }
  async function assign(owner, actor, role, scope = { kind: 'company' }, indices = [6, 8, 10, 12, 14, 16, 18], expiresAt = '2030-12-31T12:00:00.000Z') {
    const current = await request(owner, '/api/enterprise/assignments'), account = await request(actor, '/api/auth/me'); assert.equal(current.status, 200); assert.equal(account.status, 200);
    const body = { contract: assignments.CONTRACT, action: 'grant', assignmentId: crypto.randomUUID(), expected: empty(), grant: {
      actorUserId: actor.userId, membershipId: account.body.account.membership.id, roleId: role.roleId, rolePin: role.pin, requirements: indices.map(index => clone(roles.catalogue()[index])), scope, expiresAt },
    reason: 'Explicit non-elevating2D prerequisite', authorityBinding: current.body.data.authority.binding };
    const preview = await post(owner, '/api/enterprise/assignments/preview', body); assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const result = await post(owner, '/api/enterprise/assignments/commit', { ...body, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID());
    assert.equal(result.status, 201, JSON.stringify(result.body)); return result.body.data.receipt;
  }
  async function spec(actor, assignment) { const account = await request(actor, '/api/auth/me'); assert.equal(account.status, 200); return { actorUserId: actor.userId, membershipId: account.body.account.membership.id, assignmentId: assignment.assignmentId, assignmentPin: assignment.pin }; }
  async function intent(world, options = {}) {
    const action = options.action || 'rename', location = options.location || world.location, current = await request(world.owner, '/api/enterprise/context'); assert.equal(current.status, 200);
    const change = options.change || { create: { name: 'Explicit delegated new location', address: null }, activate: {}, deactivate: {}, rename: { name: 'Explicit governed current name' },
      correct: { name: 'Explicit correction', address: null, correctedRevision: location.pin }, relocate: { address: '8 Fictional Delegated Road' }, transfer: { target: { locationId: world.target.locationId, pin: world.target.pin } } }[action];
    const locationId = action === 'create' ? crypto.randomUUID() : location.locationId;
    return { issuerAssignment: { assignmentId: world.assignments.owner.assignmentId, assignmentPin: world.assignments.owner.pin }, recipient: await spec(world.executor, world.assignments.executor),
      approvers: await Promise.all(world.approvers.map((actor, index) => spec(actor, world.assignments.approvers[index]))).then(rows => rows.sort((a, b) => a.actorUserId.localeCompare(b.actorUserId))),
      threshold: options.threshold || world.approvers.length, scope: action === 'create' ? { kind: 'company' } : { kind: 'locations', locationIds: [locationId, ...(action === 'transfer' ? [world.target.locationId] : [])].sort() },
      operation: clone(roles.catalogue().find(row => row.operation.path === '/api/enterprise/locations/commit' && row.operation.action === action).operation),
      request: { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected: action === 'create' ? empty() : location.pin, change,
        reason: 'Explicit fictional governed intent', profilePin: current.body.data.source.profilePin }, expiresAt: options.expiresAt || new Date(Math.floor(Date.now() / 1000) * 1000 + 300000).toISOString() };
  }
  async function body(actor, action, ticket = null, proposal = null, options = {}) {
    const current = await request(actor, '/api/enterprise/delegations/mine'); assert.equal(current.status, 200, JSON.stringify(current.body));
    return { contract: c.CONTRACT, action, delegationId: ticket ? ticket.delegationId : crypto.randomUUID(), expected: ticket ? ticket.pin : empty(), proposal,
      reason: options.reason || 'Explicit bounded distinct approval', authorityBinding: current.body.data.authority.binding };
  }
  async function prepare(actor, action, ticket = null, proposal = null, options = {}) {
    const value = await body(actor, action, ticket, proposal, options), preview = await post(actor, '/api/enterprise/delegations/preview', value);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    return { value, preview: preview.body.data, committed: { ...value, review: { ...preview.body.data.review, confirmed: true },
      operationReview: action === 'execute' ? { ...preview.body.data.operationReview, confirmed: true } : null } };
  }
  async function apply(actor, action, ticket = null, proposal = null, options = {}) {
    const prepared = await prepare(actor, action, ticket, proposal, options), key = options.key || crypto.randomUUID();
    const result = await post(actor, '/api/enterprise/delegations/commit', prepared.committed, key); assert.equal(result.status, 201, JSON.stringify(result.body));
    return { ...prepared, key, result, ticket: result.body.data.receipt };
  }
  return { request, post, roleTransition, activeRole, assign, spec, intent, body, prepare, apply };
}
module.exports = { createDelegationClient, empty, clone };
