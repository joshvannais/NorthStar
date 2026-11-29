'use strict';

const crypto = require('node:crypto'), path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const c = require('../../src/enterprise/assignmentContract');
const roles = require('../../src/enterprise/customRoleContract');
const { EnterpriseAssignmentRepository } = require('../../src/enterprise/assignmentRepository');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const R = 'public.canonical_enterprise_assignment_revisions_v1', U = 'public.canonical_enterprise_assignment_uses_v1';
const empty = () => ({ id: null, revision: 0, digest: null });
const catalogue = roles.catalogue(), clone = value => JSON.parse(JSON.stringify(value));

actual('Mission29 2C actual scoped assignment SQL/canonical HTTP', () => {
  let f, a, b, adminA, adminB, member, roleA, roleB, locationsA, locationsB, assignedA, assignedB;
  beforeAll(async () => { f = await createEnterpriseUiFixture(); }, 240000);
  afterAll(async () => { if (f) await f.close(); }, 180000);
  afterEach(() => { expect(f.outbound).toEqual([]); });
  const principal = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
  const post = (actor, url, value, key = null) => f.json(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(value) });
  async function roleRequest(actor, action, roleId, expected, definition = null) {
    const current = await f.json(actor, '/api/enterprise/roles'); expect(current.status).toBe(200);
    const value = { contract: roles.CONTRACT, action, roleId, expected, definition, reason: 'Explicit fictional2C role source', authorityBinding: current.body.data.authority.binding };
    const preview = await post(actor, '/api/enterprise/roles/preview', value); expect(preview.status).toBe(200);
    return { ...value, review: { ...preview.body.data.review, confirmed: true } };
  }
  async function roleTransition(actor, action, roleId, expected, definition = null) {
    const value = await roleRequest(actor, action, roleId, expected, definition), result = await post(actor, '/api/enterprise/roles/commit', value, crypto.randomUUID());
    expect(result.status).toBe(201); return result.body.data.receipt;
  }
  async function activeRole(actor) {
    const id = crypto.randomUUID(), definition = { name: 'Explicit scoped enterprise reviewer', capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: clone(catalogue) };
    const created = await roleTransition(actor, 'create', id, empty(), definition), reviewed = await roleTransition(actor, 'review', id, created.pin);
    return roleTransition(actor, 'activate', id, reviewed.pin);
  }
  async function grantRequest(owner, recipient, role, indices, scope, expiresAt = '2030-12-31T12:00:00.000Z') {
    const current = await f.json(owner, '/api/enterprise/assignments'); expect(current.status).toBe(200);
    const account = await f.account(recipient);
    return { contract: c.CONTRACT, action: 'grant', assignmentId: crypto.randomUUID(), expected: empty(), grant: {
      actorUserId: recipient.userId, membershipId: account.membership.id, roleId: role.roleId, rolePin: role.pin,
      requirements: indices.map(index => clone(catalogue[index])), scope, expiresAt }, reason: 'Explicit fictional scoped grant', authorityBinding: current.body.data.authority.binding };
  }
  async function review(owner, value) {
    const preview = await post(owner, '/api/enterprise/assignments/preview', value); expect(preview.status).toBe(200);
    return { ...value, review: { ...preview.body.data.review, confirmed: true } };
  }
  async function assign(owner, recipient, role, indices, scope, expiresAt) {
    const value = await review(owner, await grantRequest(owner, recipient, role, indices, scope, expiresAt));
    const result = await post(owner, '/api/enterprise/assignments/commit', value, crypto.randomUUID()); expect(result.status).toBe(201); return result.body.data.receipt;
  }
  async function packet(actor, assignment, index, request = null) {
    const current = await f.json(actor, '/api/enterprise/assignments/mine'); expect(current.status).toBe(200);
    return { contract: c.USE, assignmentId: assignment.assignmentId, expected: assignment.pin, authorityBinding: current.body.data.authority.binding,
      scope: assignment.grant.scope, operation: clone(catalogue[index].operation), request };
  }
  const use = async (actor, assignment, index, request = null, key = null) => post(actor, '/api/enterprise/assignments/use', await packet(actor, assignment, index, request), key);
  async function additionalSession(actor) {
    // The older provisioning helper upserts/touches membership and subscription.
    // This case inserts only a genuine second durable session; membership stays exact.
    const credentials = require('../../src/auth/credentials'), sessionId = crypto.randomUUID(), csrfToken = crypto.randomBytes(32).toString('base64url');
    const before = (await f.owner.query('SELECT to_jsonb(m) AS value FROM public.organization_memberships m WHERE organization_id=$1 AND user_id=$2', [actor.organizationId, actor.userId])).rows;
    expect(before).toHaveLength(1);
    await f.owner.query('INSERT INTO public.auth_sessions(id,user_id,organization_id,membership_id,access_expires_at,refresh_expires_at,csrf_token_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [sessionId, actor.userId, actor.organizationId, before[0].value.id, new Date(Date.now() + 900000), new Date(Date.now() + 1209600000), credentials.hashToken(csrfToken)]);
    expect((await f.owner.query('SELECT to_jsonb(m) AS value FROM public.organization_memberships m WHERE organization_id=$1 AND user_id=$2', [actor.organizationId, actor.userId])).rows).toEqual(before);
    const cookie = Object.entries({ [credentials.ACCESS_COOKIE]: credentials.signAccess(actor.userId, sessionId), [credentials.CSRF_COOKIE]: csrfToken }).map(([name, value]) => name + '=' + encodeURIComponent(value)).join('; ');
    return { ...actor, session: { sessionId, csrfToken, headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken } } };
  }
  async function stored(actor, table = R) {
    const client = await f.owner.connect();
    try {
      await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_assignment_company_id',$1,true)", [actor.organizationId]);
      return (await client.query('SELECT to_jsonb(r) AS value FROM ' + table + ' r WHERE organization_id=$1 ORDER BY recorded_at,id', [actor.organizationId])).rows;
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  async function renameRequest() {
    const current = await f.json(adminA, '/api/enterprise/context');
    const request = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: locationsA[0].locationId,
      expected: locationsA[0].pin, change: { name: 'Actual scoped change' }, reason: 'Explicit fictional currentness test', profilePin: current.body.data.source.profilePin };
    const preview = await use(adminA, assignedA, 11, request); expect(preview.status).toBe(200);
    return { ...request, review: { ...preview.body.data.data.review, confirmed: true } };
  }
  async function observeUseWait(observer) {
    const deadline = Date.now() + 1500; let found = false;
    while (Date.now() < deadline) {
      const rows = (await observer.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE 'SELECT public.canonical_enterprise_assignment_v1_use(%'" )).rows;
      if (rows.length) { found = true; break; } await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(found).toBe(true);
  }
  beforeEach(async () => {
    const suffix = crypto.randomBytes(3).toString('hex'); a = await f.actor('Assignment A ' + suffix); b = await f.actor('Assignment B ' + suffix);
    adminA = await f.actor('Assigned admin A ' + suffix, { organizationId: a.organizationId, role: 'admin' });
    adminB = await f.actor('Assigned admin B ' + suffix, { organizationId: b.organizationId, role: 'admin' });
    member = await f.actor('Assigned member ' + suffix, { organizationId: a.organizationId, role: 'member' });
    roleA = await activeRole(a); roleB = await activeRole(b);
    locationsA = [await f.location(a, 'A canonical north'), await f.location(a, 'A canonical south')];
    locationsB = [await f.location(b, 'B canonical north'), await f.location(b, 'B canonical south')];
    const scope = locations => ({ kind: 'locations', locationIds: locations.map(row => row.locationId).sort() });
    assignedA = await assign(a, adminA, roleA, [4, 11, 12, 17, 18], scope(locationsA));
    assignedB = await assign(b, adminB, roleB, [4, 11, 12, 17, 18], scope(locationsB));
    const both = [await stored(a), await stored(b)]; expect(both.map(rows => rows.length)).toEqual([1, 1]);
    expect(both[0][0].value.id).toBe(assignedA.pin.id); expect(both[1][0].value.id).toBe(assignedB.pin.id);
  }, 45000);

  test('exact291 migration checksums, restricted runtime and nonempty two-company immutable assignment histories reload without adopting membership', async () => {
    const history = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(history).toHaveLength(291); expect(history.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.resolve(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
    expect(history.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql');
    expect((await f.db.getPool().query('SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]).toEqual({ role: f.roles.runtime, rolsuper: false, rolbypassrls: false });
    const first = new EnterpriseAssignmentRepository(f.db.getPool()), second = new EnterpriseAssignmentRepository(f.db.getPool());
    expect(await first.read(principal(adminA), null, 'mine')).toEqual(await second.read(principal(adminA), null, 'mine'));
    const result = await f.json(adminA, '/api/enterprise/assignments/' + assignedA.assignmentId + '/history'); expect(result.status).toBe(200);
    expect(result.body.data.history).toHaveLength(1); expect(result.body.data.history[0].pin).toEqual(assignedA.pin); expect(result.body.data.history[0].authorization).toBe('not_evaluated');
    expect((await f.account(adminA)).membership.role).toBe('admin'); expect((await f.account(member)).membership.role).toBe('member');
  });
  test('a location grant is actually enforced on mounted history reads while existing company access and unrelated controls retain accepted behavior', async () => {
    const before = [await stored(a), await stored(b)], left = await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null });
    expect(left.status).toBe(200); expect(left.body.data.operationExecuted).toBe(true); expect(left.body.data.authorization.assignmentPin).toEqual(assignedA.pin);
    expect(left.body.data.data.history).toHaveLength(2); expect(left.body.data.data.history.every(row => row.locationId === locationsA[0].locationId)).toBe(true);
    const foreign = await use(adminA, assignedA, 4, { locationId: locationsB[0].locationId, beforeRevision: null }); expect([400, 403]).toContain(foreign.status); expect(JSON.stringify(foreign.body)).not.toContain(locationsB[0].name);
    expect((await f.json(adminA, '/api/enterprise/locations')).status).toBe(200);
    expect((await f.json(member, '/api/enterprise/locations')).status).toBe(403);
    expect([await stored(a), await stored(b)]).toEqual(before); expect(await stored(a, U)).toEqual([]);
  });
  test('company-scoped member context uses the accepted engine in the same read-only transaction and cannot elevate fixed role or acquire company administration', async () => {
    const assignment = await assign(a, member, roleA, [0, 1, 2], { kind: 'company' });
    const original = await f.json(member, '/api/enterprise/context'), current = await use(member, assignment, 0);
    expect(current.status).toBe(200); expect(current.body.data.operationExecuted).toBe(true);
    expect(current.body.data.data.binding).toBe(original.body.data.binding); expect(current.body.data.data.actor.role).toBe('member');
    const legacy = original.body.data.locations[0];
    const selected = await use(member, assignment, 1, { contract: 'northstar.enterprise.context.v1', binding: original.body.data.binding, location: legacy.reference });
    expect(selected.status).toBe(200); expect(selected.body.data.data.selectedLocation.reference).toEqual({ ...legacy.reference,
      provenance: { ...legacy.reference.provenance, declaredAt: selected.body.data.data.observedAt } });
    const canonical = original.body.data.canonicalContext.locations.find(row => row.reference.id === locationsA[0].locationId);
    const canonicalSelected = await use(member, assignment, 2, { contract: 'northstar.enterprise.canonical-location-context.v1', binding: canonical.binding, location: { reference: canonical.reference, pin: canonical.pin } });
    expect(canonicalSelected.status).toBe(200); expect(canonicalSelected.body.data.data.canonicalContext.selectedLocation.reference.id).toBe(locationsA[0].locationId);
    expect((await f.json(member, '/api/enterprise/assignments')).status).toBe(403);
    const broadened = await grantRequest(a, member, roleA, [4], { kind: 'company' }); expect((await post(a, '/api/enterprise/assignments/preview', broadened)).status).toBe(403);
    expect((await f.account(member)).membership.role).toBe('member');
  });
  test('company scope composes all19 accepted operations with the real fixed admin, canonical review/receipt engine and no historical ownership move', async () => {
    const assignment = await assign(a, adminA, roleA, catalogue.map((_row, index) => index), { kind: 'company' });
    const baseline = await f.json(adminA, '/api/enterprise/context'); expect(baseline.status).toBe(200);
    expect((await use(adminA, assignment, 0)).status).toBe(200);
    const legacy = baseline.body.data.locations[0].reference;
    expect((await use(adminA, assignment, 1, { contract: 'northstar.enterprise.context.v1', binding: baseline.body.data.binding, location: legacy })).status).toBe(200);
    const selected = baseline.body.data.canonicalContext.locations[0];
    expect((await use(adminA, assignment, 2, { contract: 'northstar.enterprise.canonical-location-context.v1', binding: selected.binding, location: { reference: selected.reference, pin: selected.pin } })).status).toBe(200);
    expect((await use(adminA, assignment, 3)).body.data.data.locations).toHaveLength(2);
    expect((await use(adminA, assignment, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(200);
    const locationId = crypto.randomUUID(); let head = empty(), created;
    async function apply(action, change) {
      const current = await f.json(adminA, '/api/enterprise/context');
      const request = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected: head, change, reason: 'Actual scoped engine composition', profilePin: current.body.data.source.profilePin };
      const previewIndex = catalogue.findIndex(row => row.operation.action === action && row.operation.path.endsWith('/preview'));
      const preview = await use(adminA, assignment, previewIndex, request); expect(preview.status).toBe(200);
      const confirmed = { ...request, review: { ...preview.body.data.data.review, confirmed: true } };
      const result = await use(adminA, assignment, previewIndex + 1, confirmed, crypto.randomUUID()); expect(result.status).toBe(201);
      expect(result.body.data.operationExecuted).toBe(true); expect(result.body.data.authorization.fixedRole).toBe('admin');
      head = result.body.data.data.receipt.pin; return result.body.data;
    }
    created = await apply('create', { name: 'Scoped new canonical identity', address: null });
    await apply('activate', {}); await apply('rename', { name: 'Scoped corrected display' });
    await apply('correct', { name: 'Scoped historical correction', address: null, correctedRevision: created.data.receipt.pin });
    await apply('relocate', { address: '17 Fictional Continuity Avenue' }); await apply('deactivate', {}); await apply('activate', {});
    const transferred = await apply('transfer', { target: { locationId: locationsA[0].locationId, pin: locationsA[0].pin } });
    expect(transferred.data.receipt.state).toBe('transferred');
    const uses = await stored(a, U); expect(uses).toHaveLength(8); expect(new Set(uses.map(row => row.value.location_revision_id)).size).toBe(8);
    expect(uses.every(row => row.value.assignment_id === assignment.assignmentId && row.value.actor_user_id === adminA.userId)).toBe(true);
    expect((await f.account(adminA)).membership.role).toBe('admin');
  });
  test('review/head CAS, identical recovery and changed body/key are exact; grant receipts never resurrect a revoked assignment', async () => {
    const raw = await grantRequest(a, adminA, roleA, [4], { kind: 'company' }), confirmed = await review(a, raw), key = crypto.randomUUID();
    const results = await Promise.all([post(a, '/api/enterprise/assignments/commit', confirmed, key), post(a, '/api/enterprise/assignments/commit', confirmed, key)]);
    expect(results.map(row => row.status).sort()).toEqual([200, 201]); expect(results[0].body.data.receipt).toEqual(results[1].body.data.receipt);
    const assignment = results[0].body.data.receipt; expect((await stored(a)).filter(row => row.value.assignment_id === assignment.assignmentId)).toHaveLength(1);
    expect((await post(a, '/api/enterprise/assignments/commit', { ...confirmed, reason: 'Changed body under the same key' }, key)).status).toBe(409);
    const competing = await review(a, await grantRequest(a, adminA, roleA, [4], { kind: 'company' }));
    const race = await Promise.all([post(a, '/api/enterprise/assignments/commit', competing, crypto.randomUUID()), post(a, '/api/enterprise/assignments/commit', competing, crypto.randomUUID())]);
    expect(race.map(row => row.status).sort()).toEqual([201, 409]);
    const authority = await f.json(a, '/api/enterprise/assignments');
    const revoke = await review(a, { contract: c.CONTRACT, action: 'revoke', assignmentId: assignment.assignmentId, expected: assignment.pin, grant: null,
      reason: 'Explicit terminal revocation', authorityBinding: authority.body.data.authority.binding });
    const revoked = await post(a, '/api/enterprise/assignments/commit', revoke, crypto.randomUUID()); expect(revoked.status).toBe(201);
    expect(revoked.body.data.receipt.state).toBe('revoked');
    const historical = await post(a, '/api/enterprise/assignments/commit', confirmed, key); expect(historical.status).toBe(200); expect(historical.body.data.receipt.authorization).toBe('not_evaluated');
    const denied = await use(adminA, assignment, 4, { locationId: locationsA[0].locationId, beforeRevision: null }); expect([403, 409]).toContain(denied.status);
    expect((await f.json(adminA, '/api/enterprise/assignments/' + assignment.assignmentId + '/history')).body.data.history.map(row => row.state)).toEqual(['revoked', 'granted']);
  });
  test('no other company/actor/role/membership or legacy location declaration can be adopted, and location grants cannot disclose company-wide projections', async () => {
    const before = [await stored(a), await stored(b)];
    const foreign = await packet(adminB, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null });
    const result = await post(adminB, '/api/enterprise/assignments/use', foreign); expect(result.status).toBe(403); expect(JSON.stringify(result.body)).not.toContain(locationsA[0].name);
    expect((await f.json(adminB, '/api/enterprise/assignments/' + assignedA.assignmentId + '/history')).status).toBe(404);
    for (const field of ['actorUserId', 'membershipId', 'roleId']) {
      const value = await grantRequest(a, adminA, roleA, [4], { kind: 'company' });
      if (field === 'actorUserId') value.grant[field] = adminB.userId;
      if (field === 'membershipId') value.grant[field] = (await f.account(adminB)).membership.id;
      if (field === 'roleId') { value.grant.roleId = roleB.roleId; value.grant.rolePin = roleB.pin; }
      expect((await post(a, '/api/enterprise/assignments/preview', value)).status).toBe(403);
    }
    const scoped = await grantRequest(a, adminA, roleA, [4], { kind: 'locations', locationIds: [locationsB[0].locationId] });
    expect((await post(a, '/api/enterprise/assignments/preview', scoped)).status).toBe(403);
    for (const index of [0, 1, 2, 3, 5, 6]) {
      const value = await packet(adminA, assignedA, index); expect((await post(adminA, '/api/enterprise/assignments/use', value)).status).toBe(400);
    }
    await expect(new EnterpriseAssignmentRepository(f.db.getPool()).read({ ...principal(adminA), actorAccessRole: 'owner' }, null, 'mine')).rejects.toMatchObject({ status: 403 });
    expect([await stored(a), await stored(b)]).toEqual(before);
  });
  test('actor assignments work in simultaneous current sessions, while use bindings and committed receipt recovery remain exact to the acting session', async () => {
    const second = await additionalSession(adminA);
    const old = await packet(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null });
    expect((await post(second, '/api/enterprise/assignments/use', old)).status).toBe(409);
    expect((await use(second, assignedA, 4, old.request)).status).toBe(200);
    const current = await f.json(adminA, '/api/enterprise/context'), request = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename',
      locationId: locationsA[0].locationId, expected: locationsA[0].pin, change: { name: 'Current scoped rename' }, reason: 'Actual cross-session key boundary', profilePin: current.body.data.source.profilePin };
    const preview = await use(adminA, assignedA, 11, request); expect(preview.status).toBe(200);
    const confirmed = { ...request, review: { ...preview.body.data.data.review, confirmed: true } }, packetA = await packet(adminA, assignedA, 12, confirmed), key = crypto.randomUUID();
    const committed = await post(adminA, '/api/enterprise/assignments/use', packetA, key); expect(committed.status).toBe(201);
    const replay = await post(adminA, '/api/enterprise/assignments/use', packetA, key); expect(replay.status).toBe(200); expect(replay.body.data.data.receipt).toEqual(committed.body.data.data.receipt);
    expect(replay.body.data.useReceipt).toEqual(committed.body.data.useReceipt);
    expect((await post(second, '/api/enterprise/assignments/use', await packet(second, assignedA, 12, confirmed), key)).status).toBe(409);
    const other = await assign(a, adminA, roleA, [11, 12], assignedA.grant.scope);
    expect((await post(adminA, '/api/enterprise/assignments/use', await packet(adminA, other, 12, confirmed), key)).status).toBe(409);
    expect(await stored(a, U)).toHaveLength(1);
  });
  test('an explicit scoped key cannot adopt an old accepted290 receipt or append an unrequested second effect', async () => {
    const current = await f.json(adminA, '/api/enterprise/context'), body = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: locationsA[0].locationId,
      expected: locationsA[0].pin, change: { name: 'Legacy290 owned receipt' }, reason: 'Explicit old-path positive control', profilePin: current.body.data.source.profilePin };
    const preview = await post(adminA, '/api/enterprise/locations/preview', body); expect(preview.status).toBe(200);
    const confirmed = { ...body, review: { ...preview.body.data.review, confirmed: true } }, key = crypto.randomUUID();
    expect((await post(adminA, '/api/enterprise/locations/commit', confirmed, key)).status).toBe(201);
    const before = await f.json(adminA, '/api/enterprise/locations/' + locationsA[0].locationId + '/history');
    expect((await post(adminA, '/api/enterprise/assignments/use', await packet(adminA, assignedA, 12, confirmed), key)).status).toBe(409);
    expect((await f.json(adminA, '/api/enterprise/locations/' + locationsA[0].locationId + '/history')).body.data.history).toEqual(before.body.data.history);
    expect(await stored(a, U)).toEqual([]);
  });
  test('a legitimate bounded transfer commits once and makes that location-bound assignment unavailable to every later use, including receipt recovery', async () => {
    const current = await f.json(adminA, '/api/enterprise/context'), request = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'transfer', locationId: locationsA[0].locationId,
      expected: locationsA[0].pin, change: { target: { locationId: locationsA[1].locationId, pin: locationsA[1].pin } }, reason: 'Explicit governed scoped succession', profilePin: current.body.data.source.profilePin };
    const preview = await use(adminA, assignedA, 17, request); expect(preview.status).toBe(200);
    const confirmed = { ...request, review: { ...preview.body.data.data.review, confirmed: true } }, value = await packet(adminA, assignedA, 18, confirmed), key = crypto.randomUUID();
    const committed = await post(adminA, '/api/enterprise/assignments/use', value, key); expect(committed.status).toBe(201); expect(committed.body.data.data.receipt.state).toBe('transferred');
    expect((await post(adminA, '/api/enterprise/assignments/use', value, key)).status).toBe(403);
    expect((await use(adminA, assignedA, 4, { locationId: locationsA[1].locationId, beforeRevision: null })).status).toBe(403);
    expect((await f.json(adminA, '/api/enterprise/locations/' + locationsA[0].locationId + '/history')).status).toBe(200);
    expect(await stored(a, U)).toHaveLength(1); expect((await stored(a)).map(row => row.value.id)).toEqual([assignedA.pin.id]);
  });
  test('role revision change suspends old assignments through later reactivation; explicit new reviewed assignments recover without rewriting old attribution', async () => {
    const definition = { ...roleA.definition, name: 'New explicitly reviewed source revision' };
    const revised = await roleTransition(a, 'revise', roleA.roleId, roleA.pin, definition);
    expect((await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(403);
    const reviewed = await roleTransition(a, 'review', roleA.roleId, revised.pin), active = await roleTransition(a, 'activate', roleA.roleId, reviewed.pin);
    expect((await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(403);
    const next = await assign(a, adminA, active, [4], assignedA.grant.scope); expect((await use(adminA, next, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(200);
    const history = await stored(a); expect(history).toHaveLength(2); expect(history[0].value.id).toBe(assignedA.pin.id); expect(history[0].value.role_revision_id).toBe(roleA.pin.id);
  });
  test('current grantor membership and ceiling are required without treating the original grantor login session as a reusable credential', async () => {
    await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='fictional-local' WHERE id=$1", [a.session.sessionId]);
    expect((await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(200);
    await f.owner.query("UPDATE public.organization_memberships SET role='admin',updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
    expect((await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(403);
    await f.owner.query("UPDATE public.organization_memberships SET role='owner',updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
    expect((await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(403);
    expect(await stored(a)).toHaveLength(1);
  });
  test('core assignment security remains available in every tier while scoped operating writes retain existing onboarding/subscription gates', async () => {
    await f.owner.query("UPDATE public.subscriptions SET status='canceled',updated_at=clock_timestamp() WHERE organization_id=$1", [a.organizationId]);
    const next = await assign(a, adminA, roleA, [4], { kind: 'company' }); expect((await use(adminA, next, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(200);
    const current = await f.json(adminA, '/api/enterprise/context'), request = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: locationsA[0].locationId,
      expected: locationsA[0].pin, change: { name: 'Denied paid effect' }, reason: 'Keep inherited current entitlement gate', profilePin: current.body.data.source.profilePin };
    expect((await use(adminA, assignedA, 11, request)).status).toBe(403); expect(await stored(a, U)).toEqual([]);
  });
  test.each(['recipient-downgrade', 'recipient-revoked', 'grantor-downgrade', 'session-revoked'])('actual waiting scoped mutation denies %s committed at its current authority fence', async kind => {
    const request = await renameRequest(), value = await packet(adminA, assignedA, 12, request), before = [await stored(a), await stored(b)];
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await control.query('BEGIN'); await control.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [a.organizationId]);
      pending = post(adminA, '/api/enterprise/assignments/use', value, crypto.randomUUID()); await observeUseWait(observer);
      if (kind === 'recipient-downgrade') await control.query("UPDATE public.organization_memberships SET role='viewer',updated_at=clock_timestamp() WHERE user_id=$1", [adminA.userId]);
      if (kind === 'recipient-revoked') await control.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [adminA.userId]);
      if (kind === 'grantor-downgrade') await control.query("UPDATE public.organization_memberships SET role='admin',updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
      if (kind === 'session-revoked') await control.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-fence' WHERE id=$1", [adminA.session.sessionId]);
      await control.query('COMMIT'); expect((await pending).status).toBe(403);
      expect([await stored(a), await stored(b)]).toEqual(before); expect(await stored(a, U)).toEqual([]);
    } finally { await control.query('ROLLBACK'); control.release(); observer.release(); if (pending) await pending; }
  });
  test.each(['role', 'location', 'assignment'])('real %s append while a scoped use waits cannot remain invisible in its SERIALIZABLE source snapshot', async kind => {
    const context = await f.json(adminA, '/api/enterprise/context'), request = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'transfer',
      locationId: locationsA[0].locationId, expected: locationsA[0].pin, change: { target: { locationId: locationsA[1].locationId, pin: locationsA[1].pin } }, reason: 'Actual cross-authority waiting fence', profilePin: context.body.data.source.profilePin };
    const preview = await use(adminA, assignedA, 17, request); expect(preview.status).toBe(200);
    const value = await packet(adminA, assignedA, 18, { ...request, review: { ...preview.body.data.data.review, confirmed: true } });
    let mutation;
    if (kind === 'role') mutation = await roleRequest(a, 'revise', roleA.roleId, roleA.pin, { ...roleA.definition, name: 'Actual waiting role revision' });
    if (kind === 'location') {
      const current = await f.json(a, '/api/enterprise/context'), body = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: locationsA[1].locationId,
        expected: locationsA[1].pin, change: { name: 'Actual waiting target revision' }, reason: 'Actual current target change', profilePin: current.body.data.source.profilePin };
      const review = await post(a, '/api/enterprise/locations/preview', body); expect(review.status).toBe(200); mutation = { ...body, review: { ...review.body.data.review, confirmed: true } };
    }
    if (kind === 'assignment') {
      const current = await f.json(a, '/api/enterprise/assignments');
      mutation = await review(a, { contract: c.CONTRACT, action: 'revoke', assignmentId: assignedA.assignmentId, expected: assignedA.pin, grant: null,
        reason: 'Actual waiting assignment revocation', authorityBinding: current.body.data.authority.binding });
    }
    const control = await f.db.getPool().connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await control.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const entry = kind === 'role' ? 'role' : kind === 'location' ? 'location' : 'assignment';
      const committed = (await control.query('SELECT public.canonical_enterprise_' + entry + '_v1_commit($1,$2,$3,$4,$5,$6,$7::jsonb) AS value',
        [a.organizationId, a.userId, a.role, a.session.sessionId, a.session.csrfToken, crypto.randomUUID(), mutation])).rows[0].value;
      expect(committed.replayed).toBe(false);
      pending = post(adminA, '/api/enterprise/assignments/use', value, crypto.randomUUID()); await observeUseWait(observer);
      await control.query('COMMIT'); const response = await pending; expect(response.status).toBe(kind === 'role' ? 403 : 409);
      const source = await f.json(a, '/api/enterprise/locations/' + locationsA[0].locationId + '/history'); expect(source.status).toBe(200); expect(source.body.data.history).toHaveLength(2);
      expect(await stored(a, U)).toEqual([]); expect(await stored(b)).toHaveLength(1);
    } finally { await control.query('ROLLBACK'); control.release(); observer.release(); if (pending) await pending; }
  });
  test('a grant expiring during a real bounded wait denies at the server clock before mutation, with a surviving positive grant control', async () => {
    let moment = (await f.owner.query('SELECT clock_timestamp() AS moment')).rows[0].moment;
    if (moment.getUTCMilliseconds() > 200) await new Promise(resolve => setTimeout(resolve, 1030 - moment.getUTCMilliseconds()));
    moment = (await f.owner.query('SELECT clock_timestamp() AS moment')).rows[0].moment;
    const expiresAt = new Date(Math.floor(moment.getTime() / 1000) * 1000 + 2000).toISOString();
    const short = await assign(a, adminA, roleA, [11, 12], assignedA.grant.scope, expiresAt), request = await renameRequest();
    const value = await packet(adminA, short, 12, request), control = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await control.query('BEGIN'); await control.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [a.organizationId]);
      pending = post(adminA, '/api/enterprise/assignments/use', value, crypto.randomUUID()); await observeUseWait(observer);
      const deadline = Date.now() + 2300;
      while (Date.now() < deadline && (await observer.query('SELECT clock_timestamp() AS moment')).rows[0].moment.getTime() <= Date.parse(expiresAt)) await new Promise(resolve => setTimeout(resolve, 10));
      expect((await observer.query('SELECT clock_timestamp() AS moment')).rows[0].moment.getTime()).toBeGreaterThan(Date.parse(expiresAt));
      await control.query('COMMIT'); expect((await pending).status).toBe(403); expect(await stored(a, U)).toEqual([]);
      expect((await use(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null })).status).toBe(200);
    } finally { await control.query('ROLLBACK'); control.release(); observer.release(); if (pending) await pending; }
  });
  test.each(['membership', 'session', 'role'])('identical scoped receipt recovery still denies current %s revocation and never repeats a prior effect', async kind => {
    const value = await packet(adminA, assignedA, 12, await renameRequest()), key = crypto.randomUUID();
    expect((await post(adminA, '/api/enterprise/assignments/use', value, key)).status).toBe(201); const before = await stored(a, U); expect(before).toHaveLength(1);
    if (kind === 'membership') await f.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [adminA.userId]);
    if (kind === 'session') await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-receipt' WHERE id=$1", [adminA.session.sessionId]);
    if (kind === 'role') await roleTransition(a, 'revoke', roleA.roleId, roleA.pin);
    expect([401, 403]).toContain((await post(adminA, '/api/enterprise/assignments/use', value, key)).status);
    await expect(new EnterpriseAssignmentRepository(f.db.getPool()).use(principal(adminA), value, key)).rejects.toMatchObject({ status: 403 }); expect(await stored(a, U)).toEqual(before);
  });
  test('only the same real read-only snapshot can run shared context work; runtime cannot forge a GUC, private helper or direct storage write', async () => {
    const { EnterpriseContextRepository } = require('../../src/enterprise/contextRepository'), client = await f.db.getPool().connect();
    try {
      await expect(new EnterpriseContextRepository().readWithClient(client, { organizationId: a.organizationId, actorUserId: adminA.userId, sessionId: adminA.session.sessionId })).rejects.toMatchObject({ status: 503 });
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const current = await new EnterpriseContextRepository().readWithClient(client, { organizationId: a.organizationId, actorUserId: adminA.userId, sessionId: adminA.session.sessionId }); expect(current.actor.id).toBe(adminA.userId); await client.query('ROLLBACK');
      for (const table of ['canonical_enterprise_assignment_fences_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1']) {
        await client.query('BEGIN'); await client.query("SELECT set_config('northstar.enterprise_assignment_company_id',$1,true)", [b.organizationId]);
        await expect(client.query('SELECT * FROM public.' + table)).rejects.toMatchObject({ code: '42501' }); await client.query('ROLLBACK');
        for (const command of ['UPDATE public.' + table + ' SET organization_id=organization_id', 'DELETE FROM public.' + table, 'TRUNCATE public.' + table]) {
          await expect(client.query(command)).rejects.toMatchObject({ code: '42501' });
        }
      }
      for (const [query, values] of [
        ['SELECT public.canonical_enterprise_assignment_v1_fence($1)', [a.organizationId]],
        ['SELECT public.canonical_enterprise_assignment_v1_subject($1,$2,$3,FALSE)', [a.organizationId, adminA.userId, (await f.account(adminA)).membership.id]],
      ]) await expect(client.query(query, values)).rejects.toMatchObject({ code: '42501' });
    } finally { await client.query('ROLLBACK'); client.release(); }
    expect([await stored(a), await stored(b)].map(rows => rows.length)).toEqual([1, 1]);
  });
  test.each(['fence-nullability', 'fence-check', 'role-fence', 'location-fence', 'assignment-default', 'assignment-fk', 'use-index', 'inheritance', 'policy', 'immutable-trigger', 'function'])('readiness denies actual %s drift and recovers exact nonempty histories after rollback', async kind => {
    expect((await use(adminA, assignedA, 12, await renameRequest(), crypto.randomUUID())).status).toBe(201);
    const before = [await stored(a), await stored(b), await stored(a, U)], client = await f.owner.connect(); expect(before.map(rows => rows.length)).toEqual([1, 1, 1]);
    try {
      await client.query('BEGIN');
      if (kind === 'fence-nullability') await client.query('ALTER TABLE public.canonical_enterprise_assignment_fences_v1 ALTER COLUMN revision DROP NOT NULL');
      if (kind === 'fence-check') {
        const name = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid='public.canonical_enterprise_assignment_fences_v1'::regclass AND contype='c'")).rows[0].conname;
        await client.query('ALTER TABLE public.canonical_enterprise_assignment_fences_v1 DROP CONSTRAINT "' + name.replace(/"/g, '""') + '"'); await client.query('ALTER TABLE public.canonical_enterprise_assignment_fences_v1 ADD CHECK(revision>=0)');
      }
      if (kind === 'role-fence' || kind === 'location-fence') { const name = kind.split('-')[0]; await client.query('ALTER TABLE public.canonical_enterprise_' + name + '_revisions_v1 DISABLE TRIGGER canonical_enterprise_assignment_v1_' + name + '_fence'); }
      if (kind === 'assignment-default') await client.query('ALTER TABLE ' + R + ' ALTER COLUMN recorded_at SET DEFAULT now()');
      if (kind === 'assignment-fk') {
        const name = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='f' AND confrelid=$1::regclass", [R])).rows[0].conname;
        await client.query('ALTER TABLE ' + R + ' DROP CONSTRAINT "' + name.replace(/"/g, '""') + '"'); await client.query('ALTER TABLE ' + R + ' ADD FOREIGN KEY(organization_id,previous_id) REFERENCES ' + R + '(organization_id,id)');
      }
      if (kind === 'use-index') {
        //293 references this exact scoped unique key. Detach only that FK in
        //this rollback-only fault transaction to reach the original index test.
        const incoming = await client.query(`SELECT c.conname,
          ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o) AS columns,
          ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.o) AS referenced,
          c.confupdtype,c.confdeltype,c.condeferrable,c.condeferred,c.convalidated
          FROM pg_constraint c WHERE c.conrelid='public.canonical_enterprise_delegation_revisions_v1'::regclass AND c.confrelid=$1::regclass AND c.contype='f'`, [U]);
        expect(incoming.rows).toHaveLength(1);
        expect(incoming.rows[0]).toMatchObject({ columns: ['organization_id', 'use_receipt_id'], referenced: ['organization_id', 'id'], confupdtype: 'a', confdeltype: 'a', condeferrable: false, condeferred: false, convalidated: true });
        await client.query('ALTER TABLE public.canonical_enterprise_delegation_revisions_v1 DROP CONSTRAINT "' + incoming.rows[0].conname.replace(/"/g, '""') + '"');
        const name = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='u'", [U])).rows[0].conname;
        await client.query('ALTER TABLE ' + U + ' DROP CONSTRAINT "' + name.replace(/"/g, '""') + '"'); await client.query('CREATE UNIQUE INDEX assignment_fixture_partial ON ' + U + '(organization_id,id) WHERE assignment_revision=1');
      }
      if (kind === 'inheritance') { await client.query('CREATE TABLE public.assignment_fixture_empty_parent()'); await client.query('ALTER TABLE ' + R + ' INHERIT public.assignment_fixture_empty_parent'); }
      if (kind === 'policy') { await client.query('DROP POLICY canonical_enterprise_assignment_revisions_v1_tenant ON ' + R); await client.query('CREATE POLICY canonical_enterprise_assignment_revisions_v1_tenant ON ' + R + ' USING(TRUE) WITH CHECK(TRUE)'); }
      if (kind === 'immutable-trigger') await client.query('ALTER TABLE ' + R + ' DISABLE TRIGGER canonical_enterprise_assignment_revisions_v1_immutable');
      if (kind === 'function') await client.query("CREATE OR REPLACE FUNCTION public.canonical_enterprise_assignment_v1_scope(v JSONB) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS 'SELECT TRUE'");
      await expect(require('../../src/enterprise/assignmentDatabaseAuthority').grantAndVerify(client, f.roles.runtime)).rejects.toThrow(/Assignment/);
    } finally { await client.query('ROLLBACK'); client.release(); }
    const recovered = await f.owner.connect();
    try { await recovered.query('BEGIN'); await require('../../src/enterprise/assignmentDatabaseAuthority').grantAndVerify(recovered, f.roles.runtime); await require('../../src/enterprise/delegationDatabaseAuthority').grantAndVerify(recovered, f.roles.runtime); await recovered.query('COMMIT'); }
    finally { await recovered.query('ROLLBACK'); recovered.release(); }
    expect([await stored(a), await stored(b), await stored(a, U)]).toEqual(before);
  });
  test('raw aliases/CSRF/query/unknown boundaries compose no-store Cookie+Origin without accepting client-side widening', async () => {
    const value = await packet(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null });
    const valid = await f.json(adminA, '/API/ENTERPRISE/ASSIGNMENTS/USE/', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://northstarsolutions.app' }, body: JSON.stringify(value) });
    expect(valid.status).toBe(200); expect(valid.headers.get('cache-control')).toBe('no-store'); expect(valid.headers.get('vary')).toContain('Origin'); expect(valid.headers.get('vary')).toContain('Cookie');
    for (const url of ['/api/enterprise/assignments/preview', '/API/ENTERPRISE/ASSIGNMENTS/COMMIT/', '/api/enterprise/assignments/use']) {
      expect((await f.json(adminA, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"contract":"one","contract":"two"}' })).status).toBe(400);
      expect((await f.json(adminA, url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'not-json' })).status).toBe(415);
      expect((await f.json(adminA, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(65537) })).status).toBe(413);
    }
    expect((await f.json(adminA, '/api/enterprise/assignments/use', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': '' }, body: JSON.stringify(value) })).status).toBe(403);
    expect((await post(adminA, '/api/enterprise/assignments/use?scope=all', value)).status).toBe(400);
    for (const scope of [{ kind: 'region', id: crypto.randomUUID() }, { kind: 'record', id: locationsA[0].locationId }, { kind: 'legacy_profile_office', locationKey: 'headquarters' }, null]) expect((await post(adminA, '/api/enterprise/assignments/use', { ...value, scope })).status).toBe(400);
    expect(await stored(a, U)).toEqual([]); expect((await stored(a))[0].value.id).toBe(assignedA.pin.id);
  });
  test('immutable storage protects known nonempty assignment and scoped-use rows from owner rewrite, delete and truncate', async () => {
    expect((await use(adminA, assignedA, 12, await renameRequest(), crypto.randomUUID())).status).toBe(201);
    const before = [await stored(a), await stored(b), await stored(a, U)]; expect(before.map(rows => rows.length)).toEqual([1, 1, 1]);
    for (const table of [R, U]) {
      // Include the exact owned referencing table when targeting R, so the
      // immutable trigger is reached rather than an earlier FK TRUNCATE guard.
      for (const statement of ['UPDATE ' + table + ' SET digest=digest WHERE organization_id=$1', 'DELETE FROM ' + table + ' WHERE organization_id=$1', 'TRUNCATE ' + (table === R ? R + ',' + U : U) + ',public.canonical_enterprise_delegation_revisions_v1,public.canonical_enterprise_assurance_uses_v1']) {
        const client = await f.owner.connect();
        try {
          await client.query('BEGIN'); await client.query("SELECT set_config('northstar.enterprise_assignment_company_id',$1,true)", [a.organizationId]);
          await expect(client.query(statement, statement.startsWith('TRUNCATE') ? [] : [a.organizationId])).rejects.toMatchObject({ code: '42501' });
        } finally { await client.query('ROLLBACK'); client.release(); }
      }
    }
    expect([await stored(a), await stored(b), await stored(a, U)]).toEqual(before);
  });
  test('actual17 catalog and explicitly CONTROLLED documented18 representations retain exact new-table NOT NULL/enforcement/FK/CHECK boundaries', async () => {
    const authority = require('../../src/enterprise/assignmentDatabaseAuthority');
    const expected = [[ 'canonical_enterprise_assignment_fences_v1', 3, 2 ], ['canonical_enterprise_assignment_revisions_v1', 24, 26], ['canonical_enterprise_assignment_uses_v1', 11, 15]];
    for (const [table, structuralCount, notNullCount] of expected) {
      const qualified = 'public.' + table;
      const rows = (await f.owner.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,
        (to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,pg_get_expr(c.conbin,c.conrelid) AS expression,
        c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
        ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns,
        ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.ordinal) AS target_columns
        FROM pg_constraint c WHERE c.conrelid=$1::regclass`, [qualified])).rows;
      const version = Number((await f.owner.query("SELECT current_setting('server_version_num') AS version")).rows[0].version);
      expect(() => authority.verifyConstraints(table, rows, version)).not.toThrow();
      const structural = rows.filter(row => row.contype !== 'n'); expect(structural).toHaveLength(structuralCount);
      const columns = (await f.owner.query('SELECT attname FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped AND attnotnull ORDER BY attnum', [qualified])).rows;
      expect(columns).toHaveLength(notNullCount);
      // This is controlled metadata derived from a live catalog and primary18
      // documentation, not PostgreSQL18 execution or a SQL-response mock.
      const modern = [...structural.map(row => ({ ...clone(row), conenforced: true, conperiod: false })),
        ...columns.map(row => ({ contype: 'n', columns: [row.attname], convalidated: true, condeferrable: false, condeferred: false, conenforced: true,
          conperiod: false, expression: null, target: null, target_columns: [] }))];
      expect(() => authority.verifyConstraints(table, modern, 180006)).not.toThrow();
      const old = structural.map(row => ({ ...clone(row), conenforced: null, conperiod: null })); expect(() => authority.verifyConstraints(table, old, 170010)).not.toThrow();
      const deny = mutate => { const changed = clone(modern); mutate(changed); expect(() => authority.verifyConstraints(table, changed, 180006)).toThrow(/Assignment/); };
      deny(value => value.pop()); deny(value => value.push(clone(value.at(-1)))); deny(value => { value.at(-1).columns = ['unknown_column']; });
      deny(value => { value.find(row => row.contype === 'f').target_columns = ['role_id']; });
      deny(value => { value.find(row => row.contype === 'c').expression = '(revision >= 0)'; });
      for (const type of ['n', 'c', 'f', 'p']) {
        for (const [field, invalid] of [['conenforced', false], ['conenforced', null], ['conperiod', true], ['convalidated', false], ['condeferrable', true], ['condeferred', true]]) {
          deny(value => { value.find(row => row.contype === type)[field] = invalid; });
        }
      }
    }
    expect([await stored(a), await stored(b)].map(rows => rows.length)).toEqual([1, 1]);
  });
  test('absent or unknown credentials and another same-company actor cannot turn declarations/bindings into a grant', async () => {
    const value = await packet(adminA, assignedA, 4, { locationId: locationsA[0].locationId, beforeRevision: null }), credentials = require('../../src/auth/credentials');
    for (const headers of [{}, { Cookie: credentials.ACCESS_COOKIE + '=not-a-session' }]) {
      for (const url of ['/api/enterprise/assignments', '/api/enterprise/assignments/mine', '/api/enterprise/assignments/' + assignedA.assignmentId + '/history']) {
        const response = await global.fetch(f.origin + url, { headers }); expect(response.status).toBe(401); expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.get('vary')).toContain('Cookie');
      }
      const denied = await global.fetch(f.origin + '/api/enterprise/assignments/use', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); expect(denied.status).toBe(401);
    }
    const wrongActor = await packet(member, assignedA, 4, value.request); expect((await post(member, '/api/enterprise/assignments/use', wrongActor)).status).toBe(403);
    expect([await stored(a), await stored(b)].map(rows => rows.length)).toEqual([1, 1]); expect(await stored(a, U)).toEqual([]);
  });
});
