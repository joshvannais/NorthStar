'use strict';
const crypto = require('node:crypto'), path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createDelegationClient, clone } = require('../helpers/m29-part2d-delegation-client');
const { EnterpriseDelegationRepository } = require('../../src/enterprise/delegationRepository');
const c = require('../../src/enterprise/delegationContract');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const R = 'public.canonical_enterprise_delegation_revisions_v1', U = 'public.canonical_enterprise_assignment_uses_v1';
actual('Mission29 2D actual governed intent/threshold/current-authority SQL and canonical HTTP', () => {
  let f, client, a, b, outsider, member, initialA, initialB;
  beforeAll(async () => { f = await createEnterpriseUiFixture(); client = createDelegationClient((actor, url, options) => f.json(actor, url, options)); }, 240000);
  afterAll(async () => { if (f) await f.close(); }, 180000);
  afterEach(() => expect(f.outbound).toEqual([]));
  async function world(label) {
    const owner = await f.actor(label), executor = await f.actor(label + ' executor', { organizationId: owner.organizationId, role: 'admin' });
    const approvers = [await f.actor(label + ' approver1', { organizationId: owner.organizationId, role: 'admin' }), await f.actor(label + ' approver2', { organizationId: owner.organizationId, role: 'admin' })];
    const role = await client.activeRole(owner), location = await f.location(owner, label + ' canonical source'), target = await f.location(owner, label + ' canonical target');
    const assignments = { owner: await client.assign(owner, owner, role), executor: await client.assign(owner, executor, role), approvers: [] };
    for (const approver of approvers) assignments.approvers.push(await client.assign(owner, approver, role));
    return { owner, executor, approvers, role, assignments, location, target };
  }
  async function stored(actor, table = R) {
    const dbClient = await f.owner.connect();
    try {
      await dbClient.query('BEGIN READ ONLY'); await dbClient.query('SELECT set_config($1,$2,true)', [table === R ? 'northstar.enterprise_delegation_company_id' : table === U ? 'northstar.enterprise_assignment_company_id' : 'northstar.enterprise_company_id', actor.organizationId]);
      return (await dbClient.query('SELECT to_jsonb(r) AS value FROM ' + table + ' r WHERE organization_id=$1 ORDER BY recorded_at,id', [actor.organizationId])).rows;
    } finally { await dbClient.query('ROLLBACK'); dbClient.release(); }
  }
  async function approved(worldValue, ticket, threshold = 2) {
    let current = ticket; for (const approver of worldValue.approvers.slice(0, threshold)) current = (await client.apply(approver, 'approve', current)).ticket; return current;
  }
  const principal = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
  async function additionalSession(actor) {
    const credentials = require('../../src/auth/credentials'), id = crypto.randomUUID(), csrfToken = crypto.randomBytes(32).toString('base64url');
    const rows = (await f.owner.query('SELECT to_jsonb(m) AS value FROM public.organization_memberships m WHERE organization_id=$1 AND user_id=$2', [actor.organizationId, actor.userId])).rows; expect(rows).toHaveLength(1);
    await f.owner.query('INSERT INTO public.auth_sessions(id,user_id,organization_id,membership_id,access_expires_at,refresh_expires_at,csrf_token_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, actor.userId, actor.organizationId, rows[0].value.id, new Date(Date.now() + 900000), new Date(Date.now() + 1209600000), credentials.hashToken(csrfToken)]);
    expect((await f.owner.query('SELECT to_jsonb(m) AS value FROM public.organization_memberships m WHERE organization_id=$1 AND user_id=$2', [actor.organizationId, actor.userId])).rows).toEqual(rows);
    const cookie = Object.entries({ [credentials.ACCESS_COOKIE]: credentials.signAccess(actor.userId, id), [credentials.CSRF_COOKIE]: csrfToken }).map(([name, value]) => name + '=' + encodeURIComponent(value)).join('; ');
    return { ...actor, session: { sessionId: id, csrfToken, headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken } } };
  }
  async function observeWait(observer) {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const rows = (await observer.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE 'SELECT public.canonical_enterprise_delegation_v1_commit(%'")).rows;
      if (rows.length) return; await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Owned real governance commit did not reach authority lock fence');
  }
  beforeEach(async () => {
    const suffix = crypto.randomBytes(3).toString('hex'); a = await world('Governance A ' + suffix); b = await world('Governance B ' + suffix);
    outsider = await f.actor('Unlisted admin ' + suffix, { organizationId: a.owner.organizationId, role: 'admin' }); member = await f.actor('Fixed member ' + suffix, { organizationId: a.owner.organizationId, role: 'member' });
    initialA = (await client.apply(a.owner, 'issue', null, await client.intent(a))).ticket; initialB = (await client.apply(b.owner, 'issue', null, await client.intent(b))).ticket;
    const rows = [await stored(a.owner), await stored(b.owner)]; expect(rows.map(value => value.length)).toEqual([1, 1]); expect(rows[0][0].value.id).toBe(initialA.pin.id); expect(rows[1][0].value.id).toBe(initialB.pin.id);
  }, 60000);
  test('exact291 migrations through295 and restricted role preserve nonempty attributable two-company reload without membership elevation', async () => {
    const history = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(history).toHaveLength(291); expect(history.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.resolve(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
    expect(history.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql');
    expect((await f.db.getPool().query('SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]).toEqual({ role: f.roles.runtime, rolsuper: false, rolbypassrls: false });
    const first = new EnterpriseDelegationRepository(f.db.getPool()), second = new EnterpriseDelegationRepository(f.db.getPool());
    expect(await first.read(principal(a.executor))).toEqual(await second.read(principal(a.executor)));
    const rows = await f.json(a.executor, '/api/enterprise/delegations/' + initialA.delegationId + '/history'); expect(rows.status).toBe(200); expect(rows.body.data.history.map(row => row.pin)).toEqual([initialA.pin]);
    expect((await f.account(a.executor)).membership.role).toBe('admin'); expect((await f.account(member)).membership.role).toBe('member'); expect((await f.json(member, '/api/enterprise/delegations/mine')).status).toBe(403);
  });
  test('distinct current threshold gates actual292use/290effect and executor must still confirm the separate original operation review', async () => {
    const before = [await stored(a.owner), await stored(b.owner)];
    expect((await client.post(a.executor, '/api/enterprise/delegations/preview', await client.body(a.executor, 'execute', initialA))).status).toBe(403);
    for (const actor of [a.owner, a.executor, outsider]) expect((await client.post(actor, '/api/enterprise/delegations/preview', await client.body(actor, 'approve', initialA))).status).toBe(403);
    const once = (await client.apply(a.approvers[0], 'approve', initialA)).ticket;
    expect((await client.post(a.executor, '/api/enterprise/delegations/preview', await client.body(a.executor, 'execute', once))).status).toBe(403);
    const ready = (await client.apply(a.approvers[1], 'approve', once)).ticket, prepared = await client.prepare(a.executor, 'execute', ready);
    const missing = clone(prepared.committed); missing.operationReview = null; expect((await client.post(a.executor, '/api/enterprise/delegations/commit', missing, crypto.randomUUID())).status).toBe(400);
    expect(await stored(a.owner, U)).toEqual([]); const key = crypto.randomUUID(), executed = await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, key);
    expect(executed.status).toBe(201); expect(executed.body.data.operationExecuted).toBe(true); expect(executed.body.data.operation.operationExecuted).toBe(true);
    const rows = await stored(a.owner), useRows = await stored(a.owner, U); expect(rows).toHaveLength(4); expect(useRows).toHaveLength(1);
    expect(rows.at(-1).value.use_receipt_id).toBe(useRows[0].value.id); expect(useRows[0].value.location_revision_id).toBe(executed.body.data.operation.data.receipt.pin.id);
    expect((await stored(b.owner))).toEqual(before[1]); expect((await f.account(a.executor)).membership.role).toBe('admin');
    const recovered = await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, key); expect(recovered.status).toBe(200); expect(recovered.body.data.replayed).toBe(true);
    expect(recovered.body.data.receipt).toEqual(executed.body.data.receipt); expect(await stored(a.owner)).toEqual(rows); expect(await stored(a.owner, U)).toEqual(useRows);
  });
  test('same-key approvals recover exactly once and changed request/key or stale head cannot multiply approvals', async () => {
    const prepared = await client.prepare(a.approvers[0], 'approve', initialA), key = crypto.randomUUID();
    const same = await Promise.all([client.post(a.approvers[0], '/api/enterprise/delegations/commit', prepared.committed, key), client.post(a.approvers[0], '/api/enterprise/delegations/commit', prepared.committed, key)]);
    expect(same.map(row => row.status).sort()).toEqual([200, 201]); expect(same[0].body.data.receipt).toEqual(same[1].body.data.receipt); expect(await stored(a.owner)).toHaveLength(2);
    const changed = clone(prepared.committed); changed.reason = 'Changed acknowledgement'; expect((await client.post(a.approvers[0], '/api/enterprise/delegations/commit', changed, key)).status).toBe(409);
    expect((await client.post(a.approvers[0], '/api/enterprise/delegations/commit', prepared.committed, crypto.randomUUID())).status).toBe(409);
  });
  test('concurrent distinct approvers use exact CAS and fresh recovery; concurrent execute appends precisely one actual effect', async () => {
    const x = await client.prepare(a.approvers[0], 'approve', initialA), y = await client.prepare(a.approvers[1], 'approve', initialA);
    const approvals = await Promise.all([client.post(a.approvers[0], '/api/enterprise/delegations/commit', x.committed, crypto.randomUUID()), client.post(a.approvers[1], '/api/enterprise/delegations/commit', y.committed, crypto.randomUUID())]);
    expect(approvals.map(row => row.status).sort()).toEqual([201, 409]); const winner = approvals.find(row => row.status === 201).body.data.receipt;
    const loser = approvals[0].status === 201 ? a.approvers[1] : a.approvers[0], ready = (await client.apply(loser, 'approve', winner)).ticket;
    const execute = await client.prepare(a.executor, 'execute', ready), key = crypto.randomUUID();
    const responses = await Promise.all([client.post(a.executor, '/api/enterprise/delegations/commit', execute.committed, key), client.post(a.executor, '/api/enterprise/delegations/commit', execute.committed, key)]);
    expect(responses.map(row => row.status).sort()).toEqual([200, 201]); expect(await stored(a.owner)).toHaveLength(4); expect(await stored(a.owner, U)).toHaveLength(1);
  });
  test('a source change invalidates old approvals and old execution review; owner can still cancel unavailable intent without new operating authority', async () => {
    const ready = await approved(a, initialA), prepared = await client.prepare(a.executor, 'execute', ready);
    await f.transition(a.owner, 'rename', a.location.locationId, a.location.pin, { name: 'Independent current source change' });
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, crypto.randomUUID())).status).toBe(409); expect(await stored(a.owner, U)).toEqual([]);
    await f.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.owner.organizationId]);
    const cancelled = (await client.apply(a.owner, 'cancel', ready)).ticket; expect(cancelled.state).toBe('cancelled'); expect((await client.post(a.executor, '/api/enterprise/delegations/preview', await client.body(a.executor, 'execute', cancelled))).status).toBe(400);
  });
  test('reject/cancel are terminal and no reset, same-ID replacement, implicit renewal or issuer/recipient self-approval is accepted', async () => {
    const rejected = (await client.apply(a.approvers[0], 'reject', initialA)).ticket; expect(rejected.state).toBe('rejected');
    expect((await client.post(a.approvers[1], '/api/enterprise/delegations/preview', await client.body(a.approvers[1], 'approve', rejected))).status).toBe(400);
    const replacement = await client.body(a.owner, 'issue', null, await client.intent(a)); replacement.delegationId = rejected.delegationId;
    expect((await client.post(a.owner, '/api/enterprise/delegations/preview', replacement)).status).toBe(409);
    const self = await client.intent(a); self.approvers[0] = await client.spec(a.owner, a.assignments.owner); self.approvers.sort((x, y) => x.actorUserId.localeCompare(y.actorUserId));
    expect((await client.post(a.owner, '/api/enterprise/delegations/preview', await client.body(a.owner, 'issue', null, self))).status).toBe(403);
    expect((await client.post(a.executor, '/api/enterprise/delegations/preview', await client.body(a.executor, 'issue', null, await client.intent(a)))).status).toBe(403);
  });
  test('foreign company, recipient, assignment, unknown scope and unlisted approver never disclose or acquire governance authority', async () => {
    const foreign = await f.json(b.executor, '/api/enterprise/delegations/' + initialA.delegationId + '/history'); expect(foreign.status).toBe(404); expect(JSON.stringify(foreign.body)).not.toContain(a.location.name);
    expect((await f.json(outsider, '/api/enterprise/delegations/' + initialA.delegationId + '/history')).status).toBe(404); expect((await f.json(outsider, '/api/enterprise/delegations/mine')).body.data.delegations).toEqual([]);
    const foreignProposal = await client.intent(a); foreignProposal.recipient = await client.spec(b.executor, b.assignments.executor);
    expect((await client.post(a.owner, '/api/enterprise/delegations/preview', await client.body(a.owner, 'issue', null, foreignProposal))).status).toBe(403);
    const scope = await client.intent(a); scope.scope = { kind: 'region', regionId: crypto.randomUUID() };
    expect((await client.post(a.owner, '/api/enterprise/delegations/preview', await client.body(a.owner, 'issue', null, scope))).status).toBe(400);
    // An explicit nonempty expected pin for an unavailable company-local head
    // conflicts with that company's empty pin, without disclosing foreign data.
    const before = [await stored(a.owner), await stored(b.owner)]; expect((await client.post(b.executor, '/api/enterprise/delegations/preview', await client.body(b.executor, 'execute', initialA))).status).toBe(409);
    expect([await stored(a.owner), await stored(b.owner)]).toEqual(before);
  });
  test('all seven actual accepted location commits retain separate upstream review, exact scope and immutable result attribution', async () => {
    const receiptIds = [];
    for (const action of ['create', 'activate', 'rename', 'relocate', 'correct', 'deactivate', 'transfer']) {
      const proposal = await client.intent(a, { action, threshold: 1 }), issued = (await client.apply(a.owner, 'issue', null, proposal)).ticket;
      const ready = (await client.apply(a.approvers[0], 'approve', issued)).ticket, executed = await client.apply(a.executor, 'execute', ready);
      expect(executed.result.body.data.operation.data.receipt.action).toBe(action); expect(executed.result.body.data.operation.operationExecuted).toBe(true);
      receiptIds.push(executed.result.body.data.operation.useReceipt.id); a.location = executed.result.body.data.operation.data.receipt;
    }
    expect(new Set(receiptIds).size).toBe(7); expect(await stored(a.owner, U)).toHaveLength(7); expect((await stored(a.owner)).filter(row => row.value.action === 'execute')).toHaveLength(7);
    expect((await f.account(a.executor)).membership.role).toBe('admin'); expect((await stored(b.owner))[0].value.id).toBe(initialB.pin.id);
  });
  test('two simultaneous sessions of one actor cannot satisfy two duties, while a fresh session can explicitly refresh that single actor approval', async () => {
    const second = await additionalSession(a.approvers[0]), once = (await client.apply(a.approvers[0], 'approve', initialA)).ticket;
    const refreshed = (await client.apply(second, 'approve', once)).ticket;
    expect((await client.post(a.executor, '/api/enterprise/delegations/preview', await client.body(a.executor, 'execute', refreshed))).status).toBe(403);
    const ready = (await client.apply(a.approvers[1], 'approve', refreshed)).ticket, executed = await client.apply(a.executor, 'execute', ready);
    expect(executed.result.body.data.operationExecuted).toBe(true); expect(await stored(a.owner, U)).toHaveLength(1);
  });
  test('an expired or revoked approver session no longer counts; reapproval requires a fresh current explicit actor session', async () => {
    let ready = await approved(a, initialA), prepared = await client.prepare(a.executor, 'execute', ready);
    await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-governance-fixture' WHERE id=$1", [a.approvers[0].session.sessionId]);
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, crypto.randomUUID())).status).toBe(403); expect(await stored(a.owner, U)).toEqual([]);
    const second = await additionalSession(a.approvers[0]); ready = (await client.apply(second, 'approve', ready)).ticket;
    expect((await client.apply(a.executor, 'execute', ready)).result.status).toBe(201);
  });
  test('an unmet optional approver does not become an implicit mandatory actor when an explicit threshold1 is currently met by another actor', async () => {
    const issued = (await client.apply(a.owner, 'issue', null, await client.intent(a, { threshold: 1 }))).ticket, ready = (await client.apply(a.approvers[0], 'approve', issued)).ticket;
    await f.owner.query("UPDATE public.organization_memberships SET role='viewer',updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [a.owner.organizationId, a.approvers[1].userId]);
    expect((await client.apply(a.executor, 'execute', ready)).result.status).toBe(201); expect(await stored(a.owner, U)).toHaveLength(1);
  });
  test('the original issuer session is a current short-lived governance boundary, distinct from2C original grantor attribution', async () => {
    const ready = await approved(a, initialA), prepared = await client.prepare(a.executor, 'execute', ready);
    await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-governance-fixture' WHERE id=$1", [a.owner.session.sessionId]);
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, crypto.randomUUID())).status).toBe(403); expect(await stored(a.owner, U)).toEqual([]);
    const currentOwner = await additionalSession(a.owner); expect((await client.apply(currentOwner, 'cancel', ready)).ticket.state).toBe('cancelled');
  });
  test('a different executor session needs its own current binding and review; an old receipt is not a bearer grant across sessions', async () => {
    const ready = await approved(a, initialA), original = await client.prepare(a.executor, 'execute', ready), second = await additionalSession(a.executor);
    expect((await client.post(second, '/api/enterprise/delegations/commit', original.committed, crypto.randomUUID())).status).toBe(409);
    const prepared = await client.prepare(second, 'execute', ready), key = crypto.randomUUID(), result = await client.post(second, '/api/enterprise/delegations/commit', prepared.committed, key);
    expect(result.status).toBe(201); expect((await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, key)).status).toBe(409); expect(await stored(a.owner, U)).toHaveLength(1);
  });
  test('active-role revision suspends every pinned grant and cannot silently rebind approvals after later activation', async () => {
    const ready = await approved(a, initialA), prepared = await client.prepare(a.executor, 'execute', ready);
    const changed = await client.roleTransition(a.owner, 'revise', a.role.roleId, a.role.pin, { ...a.role.definition, name: 'Explicit changed role version' });
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, crypto.randomUUID())).status).toBe(403);
    const reviewed = await client.roleTransition(a.owner, 'review', changed.roleId, changed.pin); await client.roleTransition(a.owner, 'activate', reviewed.roleId, reviewed.pin);
    expect((await client.post(a.executor, '/api/enterprise/delegations/preview', await client.body(a.executor, 'execute', ready))).status).toBe(403); expect(await stored(a.owner, U)).toEqual([]);
  });
  test('a real server-clock expiry denies later execution and historical receipt recovery without deleting history', async () => {
    const moment = (await f.owner.query('SELECT clock_timestamp() AS value')).rows[0].value.getTime(), expiresAt = new Date(Math.floor(moment / 1000) * 1000 + 3000).toISOString();
    const issued = (await client.apply(a.owner, 'issue', null, await client.intent(a, { threshold: 1, expiresAt }))).ticket, ready = (await client.apply(a.approvers[0], 'approve', issued)).ticket;
    const executed = await client.apply(a.executor, 'execute', ready), before = await stored(a.owner), uses = await stored(a.owner, U);
    const deadline = Date.now() + 4000; while (Date.now() < deadline && !(await f.owner.query('SELECT clock_timestamp()>$1::timestamptz AS expired', [expiresAt])).rows[0].expired) await new Promise(resolve => setTimeout(resolve, 20));
    expect((await f.owner.query('SELECT clock_timestamp()>$1::timestamptz AS expired', [expiresAt])).rows[0].expired).toBe(true);
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', executed.committed, executed.key)).status).toBe(403); expect(await stored(a.owner)).toEqual(before); expect(await stored(a.owner, U)).toEqual(uses);
    expect((await f.json(a.executor, '/api/enterprise/delegations/' + issued.delegationId + '/history')).body.data.history).toHaveLength(3);
  });
  test('a legitimate location-bound transfer succeeds once and makes subsequent governed recovery unavailable under unchanged2C scope rules', async () => {
    const scope = { kind: 'locations', locationIds: [a.location.locationId, a.target.locationId].sort() };
    a.assignments.owner = await client.assign(a.owner, a.owner, a.role, scope, [18]); a.assignments.executor = await client.assign(a.owner, a.executor, a.role, scope, [18]);
    for (let index = 0; index < a.approvers.length; index++) a.assignments.approvers[index] = await client.assign(a.owner, a.approvers[index], a.role, scope, [18]);
    const issued = (await client.apply(a.owner, 'issue', null, await client.intent(a, { action: 'transfer', threshold: 1 }))).ticket;
    const ready = (await client.apply(a.approvers[0], 'approve', issued)).ticket, completed = await client.apply(a.executor, 'execute', ready), rows = await stored(a.owner);
    expect(completed.result.body.data.operation.data.receipt.state).toBe('transferred');
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', completed.committed, completed.key)).status).toBe(403); expect(await stored(a.owner)).toEqual(rows);
    expect((await f.json(a.owner, '/api/enterprise/locations/' + a.location.locationId + '/history')).status).toBe(200);
  });
  test('a new ticket cannot adopt pre-existing292 or290 receipt keys, including an identical underlying execution on another approved ticket', async () => {
    const ready = await approved(a, initialA), prepared = await client.prepare(a.executor, 'execute', ready);
    const context = await f.json(a.executor, '/api/enterprise/context'), current = await f.json(a.executor, '/api/enterprise/assignments/mine');
    const core = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: a.target.locationId, expected: a.target.pin,
      change: { name: 'Independent prior scope receipt' }, reason: 'Actual pre-existing292 receipt', profilePin: context.body.data.source.profilePin };
    const preview = await client.post(a.executor, '/api/enterprise/locations/preview', core), key = crypto.randomUUID(); expect(preview.status).toBe(200);
    const packet = { contract: 'northstar.enterprise.assignment-use.v1', assignmentId: a.assignments.executor.assignmentId, expected: a.assignments.executor.pin,
      authorityBinding: current.body.data.authority.binding, scope: a.assignments.executor.grant.scope, operation: prepared.value.proposal?.operation || initialA.proposal.operation,
      request: { ...core, review: { ...preview.body.data.review, confirmed: true } } };
    expect((await client.post(a.executor, '/api/enterprise/assignments/use', packet, key)).status).toBe(201); const before = await stored(a.owner);
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, key)).status).toBe(409); expect(await stored(a.owner)).toEqual(before); expect(await stored(a.owner, U)).toHaveLength(1);
    const duplicate = (await client.apply(a.owner, 'issue', null, initialA.proposal)).ticket, duplicateReady = await approved(a, duplicate);
    const otherPrepared = await client.prepare(a.executor, 'execute', duplicateReady), completed = await client.apply(a.executor, 'execute', ready);
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', otherPrepared.committed, completed.key)).status).toBe(409); expect(await stored(a.owner, U)).toHaveLength(2);
  });
  test.each(['issuer', 'recipient', 'approver'])('exact%s assignment requirements and location ceilings remain mandatory despite a wider fixed role', async kind => {
    const actor = kind === 'issuer' ? a.owner : kind === 'recipient' ? a.executor : a.approvers[0];
    for (const boundary of ['capability', 'location']) {
      const assignment = await client.assign(a.owner, actor, a.role, boundary === 'location' ? { kind: 'locations', locationIds: [a.target.locationId] } : { kind: 'company' }, boundary === 'capability' ? [10] : [12]);
      const proposal = await client.intent(a), spec = await client.spec(actor, assignment);
      if (kind === 'issuer') proposal.issuerAssignment = { assignmentId: spec.assignmentId, assignmentPin: spec.assignmentPin };
      if (kind === 'recipient') proposal.recipient = spec;
      if (kind === 'approver') { proposal.approvers = proposal.approvers.map(row => row.actorUserId === actor.userId ? spec : row); }
      expect((await client.post(a.owner, '/api/enterprise/delegations/preview', await client.body(a.owner, 'issue', null, proposal))).status).toBe(403);
    }
    expect(await stored(a.owner)).toHaveLength(1); expect(await stored(a.owner, U)).toEqual([]);
  });
  test.each(['issuer-session', 'approver-session', 'recipient-membership'])('identical durable execution recovery rechecks current%s instead of granting bearer access', async kind => {
    const ready = await approved(a, initialA), executed = await client.apply(a.executor, 'execute', ready), rows = await stored(a.owner), uses = await stored(a.owner, U);
    expect(rows).toHaveLength(4); expect(uses).toHaveLength(1);
    if (kind === 'recipient-membership') await f.owner.query("UPDATE public.organization_memberships SET role='viewer',updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [a.owner.organizationId, a.executor.userId]);
    else { const actor = kind === 'issuer-session' ? a.owner : a.approvers[0]; await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-governance-fixture' WHERE id=$1", [actor.session.sessionId]); }
    expect((await client.post(a.executor, '/api/enterprise/delegations/commit', executed.committed, executed.key)).status).toBe(403);
    expect(await stored(a.owner)).toEqual(rows); expect(await stored(a.owner, U)).toEqual(uses);
  });
  test.each(['recipient-membership', 'approver-membership', 'issuer-membership', 'executor-session'])('real waiting authority fence sees committed%s revocation before any append', async kind => {
    const ready = await approved(a, initialA), prepared = await client.prepare(a.executor, 'execute', ready), before = await stored(a.owner), blocker = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [a.owner.organizationId]);
      pending = client.post(a.executor, '/api/enterprise/delegations/commit', prepared.committed, crypto.randomUUID()); await observeWait(observer);
      if (kind === 'executor-session') await blocker.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-governance-fixture' WHERE id=$1", [a.executor.session.sessionId]);
      else { const actor = kind === 'recipient-membership' ? a.executor : kind === 'approver-membership' ? a.approvers[0] : a.owner;
        await blocker.query("UPDATE public.organization_memberships SET role='viewer',updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [actor.organizationId, actor.userId]); }
      await blocker.query('COMMIT'); expect((await pending).status).toBe(403); pending = null;
    } finally { await blocker.query('ROLLBACK'); blocker.release(); observer.release(); if (pending) await pending; }
    expect(await stored(a.owner)).toEqual(before); expect(await stored(a.owner, U)).toEqual([]);
  });
  test('a real waiting governance append forces whole retry and stale-head conflict rather than invisible approval adoption', async () => {
    const ready = await approved(a, initialA), execute = await client.prepare(a.executor, 'execute', ready), refresh = await client.prepare(a.approvers[0], 'approve', ready);
    const blocker = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await blocker.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('northstar.enterprise.custom-role:'||$1::text,0))", [a.owner.organizationId]);
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('northstar.enterprise.location:'||$1::text,0))", [a.owner.organizationId]);
      await blocker.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [a.owner.organizationId]);
      pending = client.post(a.executor, '/api/enterprise/delegations/commit', execute.committed, crypto.randomUUID()); await observeWait(observer);
      const actor = a.approvers[0]; expect((await blocker.query('SELECT public.canonical_enterprise_delegation_v1_commit($1,$2,$3,$4,$5,$6,$7::jsonb) result', [actor.organizationId, actor.userId, actor.role, actor.session.sessionId, actor.session.csrfToken, crypto.randomUUID(), refresh.committed])).rows[0].result.receipt.action).toBe('approve');
      await blocker.query('COMMIT'); expect((await pending).status).toBe(409); pending = null;
    } finally { await blocker.query('ROLLBACK'); blocker.release(); observer.release(); if (pending) await pending; }
    expect(await stored(a.owner)).toHaveLength(4); expect(await stored(a.owner, U)).toEqual([]);
  });
  test.each(['role', 'assignment', 'location'])('actual uncommitted old%s append cannot remain invisible after the governance authority wait', async kind => {
    const ready = await approved(a, initialA), execute = await client.prepare(a.executor, 'execute', ready); let mutation;
    if (kind === 'role') {
      const current = await f.json(a.owner, '/api/enterprise/roles'), core = { contract: 'northstar.enterprise.custom-role-lifecycle.v1', action: 'revise', roleId: a.role.roleId, expected: a.role.pin,
        definition: { ...a.role.definition, name: 'Actual old291 fence change' }, reason: 'Actual source waiting before governed commit', authorityBinding: current.body.data.authority.binding };
      const preview = await client.post(a.owner, '/api/enterprise/roles/preview', core); expect(preview.status).toBe(200); mutation = { ...core, review: { ...preview.body.data.review, confirmed: true } };
    }
    if (kind === 'assignment') {
      const current = await f.json(a.owner, '/api/enterprise/assignments'), core = { contract: 'northstar.enterprise.assignment-lifecycle.v1', action: 'revoke', assignmentId: a.assignments.executor.assignmentId,
        expected: a.assignments.executor.pin, grant: null, reason: 'Actual old292 ceiling revoked while waiting', authorityBinding: current.body.data.authority.binding };
      const preview = await client.post(a.owner, '/api/enterprise/assignments/preview', core); expect(preview.status).toBe(200); mutation = { ...core, review: { ...preview.body.data.review, confirmed: true } };
    }
    if (kind === 'location') {
      const core = { ...initialA.proposal.request, change: { name: 'Actual old290 source append' } }, preview = await client.post(a.owner, '/api/enterprise/locations/preview', core);
      expect(preview.status).toBe(200); mutation = { ...core, review: { ...preview.body.data.review, confirmed: true } };
    }
    const control = await f.db.getPool().connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await control.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      // The actual old commit takes its own earliest advisory/company locks
      // before the pending request, so it cannot await the blocked request.
      expect((await control.query('SELECT public.canonical_enterprise_' + kind + '_v1_commit($1,$2,$3,$4,$5,$6,$7::jsonb) result',
        [a.owner.organizationId, a.owner.userId, a.owner.role, a.owner.session.sessionId, a.owner.session.csrfToken, crypto.randomUUID(), mutation])).rows[0].result.replayed).toBe(false);
      pending = client.post(a.executor, '/api/enterprise/delegations/commit', execute.committed, crypto.randomUUID()); await observeWait(observer); await control.query('COMMIT');
      expect((await pending).status).toBe(kind === 'location' ? 409 : 403); pending = null;
    } finally { await control.query('ROLLBACK'); control.release(); observer.release(); if (pending) await pending; }
    expect(await stored(a.owner)).toHaveLength(3); expect(await stored(a.owner, U)).toEqual([]);
    expect((await client.apply(a.owner, 'cancel', ready)).ticket.state).toBe('cancelled');
  });
  test('real server-clock expiry after a witnessed authority wait denies before effect without changing production lock/time bounds', async () => {
    const now = (await f.owner.query('SELECT clock_timestamp() AS value')).rows[0].value.getTime(), expiresAt = new Date(Math.floor(now / 1000) * 1000 + 2000).toISOString();
    const issued = (await client.apply(a.owner, 'issue', null, await client.intent(a, { threshold: 1, expiresAt }))).ticket, ready = (await client.apply(a.approvers[0], 'approve', issued)).ticket;
    const execute = await client.prepare(a.executor, 'execute', ready), before = await stored(a.owner), control = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending;
    try {
      await control.query('BEGIN'); await control.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [a.owner.organizationId]);
      pending = client.post(a.executor, '/api/enterprise/delegations/commit', execute.committed, crypto.randomUUID()); await observeWait(observer);
      const deadline = Date.now() + 2300; let expired = false;
      while (Date.now() < deadline) { expired = (await control.query('SELECT clock_timestamp()>$1::timestamptz AS expired', [expiresAt])).rows[0].expired; if (expired) break; await new Promise(resolve => setTimeout(resolve, 10)); }
      expect(expired).toBe(true); await control.query('COMMIT'); expect((await pending).status).toBe(403); pending = null;
    } finally { await control.query('ROLLBACK'); control.release(); observer.release(); if (pending) await pending; }
    expect(await stored(a.owner)).toEqual(before); expect(await stored(a.owner, U)).toEqual([]);
  });
  test('runtime storage/private helpers and forged GUC/session/role declarations deny while known scoped owner history is nonempty', async () => {
    const before = [await stored(a.owner), await stored(b.owner)], runtime = await f.db.getPool().connect(); expect(before.map(rows => rows.length)).toEqual([1, 1]);
    try {
      await runtime.query("SELECT set_config('northstar.enterprise_delegation_company_id',$1,false)", [a.owner.organizationId]);
      for (const sql of ['SELECT * FROM ' + R, 'UPDATE ' + R + ' SET digest=digest', 'DELETE FROM ' + R, 'TRUNCATE ' + R, "SELECT public.canonical_enterprise_delegation_v1_person('{}'::jsonb)"]) await expect(runtime.query(sql)).rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('SELECT public.canonical_enterprise_delegation_v1_read($1,$2,$3,$4,NULL,$5,NULL)', [b.owner.organizationId, a.owner.userId, 'owner', a.owner.session.sessionId, 'all'])).rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('SELECT public.canonical_enterprise_delegation_v1_read($1,$2,$3,$4,NULL,$5,NULL)', [a.owner.organizationId, a.executor.userId, 'owner', a.executor.session.sessionId, 'all'])).rejects.toMatchObject({ code: '42501' });
    } finally { await runtime.query("SELECT set_config('northstar.enterprise_delegation_company_id','',false)"); runtime.release(); }
    const owner = await f.owner.connect(); try { await owner.query('BEGIN READ ONLY'); await owner.query("SELECT set_config('northstar.enterprise_delegation_company_id','',true)"); expect((await owner.query('SELECT id FROM ' + R)).rows).toEqual([]); } finally { await owner.query('ROLLBACK'); owner.release(); }
    expect([await stored(a.owner), await stored(b.owner)]).toEqual(before);
  });
  test('an actual closed restricted-role pool reports unavailable and cannot fall back to cached authority; live mounted source remains recoverable', async () => {
    const { Pool } = require('pg'), url = new URL(f.database.connectionString); url.username = f.roles.runtime; url.password = '';
    const pool = new Pool({ connectionString: url.toString(), max: 1 }), before = [await stored(a.owner), await stored(b.owner)];
    try { expect((await pool.query('SELECT current_user AS actor')).rows[0].actor).toBe(f.roles.runtime); } finally { await pool.end(); }
    await expect(new EnterpriseDelegationRepository(pool).read(principal(a.executor))).rejects.toMatchObject({ status: 503 });
    expect((await f.json(a.executor, '/api/enterprise/delegations/' + initialA.delegationId + '/history')).status).toBe(200); expect([await stored(a.owner), await stored(b.owner)]).toEqual(before);
  });
  test('immutable owner storage and mounted raw/body/header boundaries preserve exact nonempty histories', async () => {
    const before = [await stored(a.owner), await stored(b.owner)], value = await client.body(a.approvers[0], 'approve', initialA);
    const valid = await f.json(a.approvers[0], '/API/ENTERPRISE/DELEGATIONS/PREVIEW/', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://northstarsolutions.app' }, body: JSON.stringify(value) });
    expect(valid.status).toBe(200); expect(valid.headers.get('cache-control')).toBe('no-store'); expect(valid.headers.get('vary')).toContain('Origin'); expect(valid.headers.get('vary')).toContain('Cookie');
    for (const url of ['/api/enterprise/delegations/preview', '/API/ENTERPRISE/DELEGATIONS/COMMIT/']) {
      expect((await f.json(a.owner, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"contract":"one","contract":"two"}' })).status).toBe(400);
      expect((await f.json(a.owner, url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'not-json' })).status).toBe(415);
      expect((await f.json(a.owner, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(65537) })).status).toBe(413);
    }
    expect((await f.json(a.approvers[0], '/api/enterprise/delegations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': '' }, body: JSON.stringify(value) })).status).toBe(403);
    expect((await client.post(a.approvers[0], '/api/enterprise/delegations/preview?scope=*', value)).status).toBe(400);
    for (const sql of ['UPDATE ' + R + ' SET digest=digest', 'DELETE FROM ' + R, 'TRUNCATE ' + R + ',public.canonical_enterprise_assurance_uses_v1']) await expect(f.owner.query(sql)).rejects.toMatchObject({ code: '42501' });
    expect([await stored(a.owner), await stored(b.owner)]).toEqual(before);
  });
  test.each(['not-null', 'default', 'check', 'foreign-key', 'partial-index', 'policy', 'immutable-trigger', 'fence-trigger', 'function-body', 'function-security', 'inheritance'])('strict readiness denies actual%s drift; rollback preserves known governance/use rows', async kind => {
    const ready = await approved(a, initialA); await client.apply(a.executor, 'execute', ready);
    const before = [await stored(a.owner), await stored(b.owner), await stored(a.owner, U)]; expect(before.map(rows => rows.length)).toEqual([4, 1, 1]);
    const owner = await f.owner.connect();
    try {
      await owner.query('BEGIN');
      if (kind === 'not-null') await owner.query('ALTER TABLE ' + R + ' ALTER COLUMN reason DROP NOT NULL');
      if (kind === 'default') await owner.query("ALTER TABLE " + R + " ALTER COLUMN result SET DEFAULT '{}'::jsonb");
      if (kind === 'check') {
        const row = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='c' AND pg_get_expr(conbin,conrelid)='(revision > 0)'", [R])).rows[0]; expect(row).toBeDefined();
        await owner.query('ALTER TABLE ' + R + ' DROP CONSTRAINT "' + row.conname.replaceAll('"', '""') + '"'); await owner.query('ALTER TABLE ' + R + ' ADD CHECK(revision>=0)');
      }
      if (kind === 'foreign-key') {
        const row = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='f' AND pg_get_constraintdef(oid) LIKE '%issuer_assignment_id%'", [R])).rows[0]; expect(row).toBeDefined();
        await owner.query('ALTER TABLE ' + R + ' DROP CONSTRAINT "' + row.conname.replaceAll('"', '""') + '"');
        await owner.query('ALTER TABLE ' + R + ' ADD FOREIGN KEY(organization_id,issuer_assignment_revision_id) REFERENCES public.canonical_enterprise_assignment_revisions_v1(organization_id,id)');
      }
      if (kind === 'partial-index') {
        const row = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (organization_id, request_key)'", [R])).rows[0]; expect(row).toBeDefined();
        await owner.query('ALTER TABLE ' + R + ' DROP CONSTRAINT "' + row.conname.replaceAll('"', '""') + '"'); await owner.query("CREATE UNIQUE INDEX delegation_fixture_partial ON " + R + "(organization_id,request_key) WHERE action='issue'");
      }
      if (kind === 'policy') { await owner.query('DROP POLICY canonical_enterprise_delegation_revisions_v1_tenant ON ' + R); await owner.query('CREATE POLICY canonical_enterprise_delegation_revisions_v1_tenant ON ' + R + ' USING(TRUE) WITH CHECK(TRUE)'); }
      if (kind === 'immutable-trigger') await owner.query('ALTER TABLE ' + R + ' DISABLE TRIGGER canonical_enterprise_delegation_revisions_v1_immutable');
      if (kind === 'fence-trigger') await owner.query('ALTER TABLE ' + R + ' DISABLE TRIGGER canonical_enterprise_delegation_v1_assignment_fence');
      if (kind === 'function-body') await owner.query("CREATE OR REPLACE FUNCTION public.canonical_enterprise_delegation_v1_person(v JSONB) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS 'SELECT TRUE'");
      if (kind === 'function-security') await owner.query('ALTER FUNCTION public.canonical_enterprise_delegation_v1_authority(uuid,uuid,text,uuid,text,boolean) SECURITY DEFINER');
      if (kind === 'inheritance') { await owner.query('CREATE TABLE public.delegation_fixture_empty_parent()'); await owner.query('ALTER TABLE ' + R + ' INHERIT public.delegation_fixture_empty_parent'); }
      await expect(require('../../src/enterprise/delegationDatabaseAuthority').grantAndVerify(owner, f.roles.runtime)).rejects.toThrow(/Delegation/);
    } finally { await owner.query('ROLLBACK'); owner.release(); }
    const recovered = await f.owner.connect(); try { await recovered.query('BEGIN'); await require('../../src/enterprise/delegationDatabaseAuthority').grantAndVerify(recovered, f.roles.runtime); await recovered.query('COMMIT'); } finally { await recovered.query('ROLLBACK'); recovered.release(); }
    expect([await stored(a.owner), await stored(b.owner), await stored(a.owner, U)]).toEqual(before);
  });
  test('actual17 catalogue plus explicitly CONTROLLED18 NOTNULL/enforcement representations retain exact source definitions', async () => {
    const authority = require('../../src/enterprise/delegationDatabaseAuthority');
    const rows = (await f.owner.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,(to_jsonb(c)->>'conenforced')::boolean AS conenforced,(to_jsonb(c)->>'conperiod')::boolean AS conperiod,
      pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::text ELSE NULL END AS target,
      ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns,
      ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.ordinal) AS target_columns
      FROM pg_constraint c WHERE c.conrelid=$1::regclass`, [R])).rows;
    const version = Number((await f.owner.query("SELECT current_setting('server_version_num') AS version")).rows[0].version), structural = rows.filter(row => row.contype !== 'n');
    expect(structural).toHaveLength(28); expect(() => authority.verifyConstraints(rows, version)).not.toThrow();
    const columns = (await f.owner.query('SELECT attname FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped AND attnotnull ORDER BY attnum', [R])).rows; expect(columns).toHaveLength(31);
    // Controlled documentation-derived catalogue representation only. No claim
    // of actual local PostgreSQL18 startup or a fabricated SQL-response path.
    const modern = [...structural.map(row => ({ ...clone(row), conenforced: true, conperiod: false })), ...columns.map(row => ({ contype: 'n', columns: [row.attname], convalidated: true, condeferrable: false, condeferred: false,
      conenforced: true, conperiod: false, expression: null, target: null, target_columns: [] }))];
    expect(() => authority.verifyConstraints(modern, 180006)).not.toThrow(); expect(() => authority.verifyConstraints(structural.map(row => ({ ...clone(row), conenforced: null, conperiod: null })), 170010)).not.toThrow();
    const deny = work => { const changed = clone(modern); work(changed); expect(() => authority.verifyConstraints(changed, 180006)).toThrow(/Delegation/); };
    deny(value => value.pop()); deny(value => value.push(clone(value.at(-1)))); deny(value => { value.at(-1).columns = ['unknown_column']; });
    deny(value => { value.find(row => row.contype === 'f').target_columns = ['id']; }); deny(value => { value.find(row => row.contype === 'c').expression = '(revision >= 0)'; });
    for (const type of ['n', 'c', 'f', 'p']) for (const [field, invalid] of [['conenforced', false], ['conenforced', null], ['conperiod', true], ['convalidated', false], ['condeferrable', true], ['condeferred', true]]) deny(value => { value.find(row => row.contype === type)[field] = invalid; });
    expect([await stored(a.owner), await stored(b.owner)].map(value => value.length)).toEqual([1, 1]);
  });
});
