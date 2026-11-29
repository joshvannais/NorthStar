'use strict';
const crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { createDelegationClient } = require('../helpers/m29-part2d-delegation-client');
const ui = require('../../public/js/permissions-admin');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
actual('Mission29 2G actual restricted PostgreSQL, normal issued sessions and mounted component', () => {
  let f, accounts, guard, a, b, admin, member, viewer, clients = [];
  beforeAll(async () => { f = await createEnterpriseUiFixture(); accounts = createNormalAccountClient(f); guard = createCaseGuard(f, expect); await guard.initialize(); }, 240000);
  afterAll(async () => { for (const client of clients) client.destroy(); if (f) { expect(f.outbound).toEqual([]); if (guard) await guard.settled(); await f.close(); } }, 180000);
  beforeEach(async () => {
    await guard.before();
    const raw = await f.actor('Permissions fictional A'), rawB = await f.actor('Permissions fictional B');
    const others = await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional ' + role, { organizationId: raw.organizationId, role })));
    const issued = await Promise.all([raw, rawB, ...others].map(actor => accounts.login(actor))); issued.forEach(item => expect(item.status).toBe(200));
    [a, b, admin, member, viewer] = issued.map(item => item.actor);
    guard.add(a, b);
  }, 30000);
  afterEach(async () => { for (const client of clients) client.destroy(); clients = []; if (guard) await guard.after(expect.getState().currentTestName); });
  async function controller(actor, override) {
    const account = await f.account(actor), client = ui.createController({ fetch: (path, options) => override ? override(path, options) : f.fetchAs(actor, path, options),
      getAccount: () => account, getSessionMarker: () => actor.session.csrfToken, uuid: crypto.randomUUID }); clients.push(client); await client.load(); expect(client.getState().phase).toBe('ready'); return client;
  }
  async function apply(client, kind, input) {
    await client.preview(kind, input); expect(client.getState().phase).toBe('review'); const prepared = client.getState().review;
    await client.commit(true, true); expect(client.getState().phase).toBe('saved'); const receipt = client.getState().receipt.value; await client.load(); return { prepared, receipt };
  }
  async function activeRole(client, name = 'Field reviewer · 北 🌲') {
    const made = await apply(client, 'role', { action: 'create', name, requirements: [0, 6, 8, 10, 12, 14, 16, 18], reason: 'Explicit local role definition' });
    await apply(client, 'role', { action: 'review', id: made.receipt.roleId, reason: 'Review exact bounded definition' });
    return (await apply(client, 'role', { action: 'activate', id: made.receipt.roleId, reason: 'Activate reviewed definition only' })).receipt;
  }
  async function rows(table, actor, setting, fields) {
    const connection = await f.owner.connect(); try { await connection.query('BEGIN READ ONLY'); await connection.query('SELECT set_config($1,$2,true)', [setting, actor.organizationId]);
      const result = await connection.query('SELECT ' + fields + ' FROM public.' + table + ' WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId]); await connection.query('ROLLBACK'); return result.rows;
    } finally { connection.release(); }
  }
  test('same shared page mounts through actual HTTP; private API stays unauthenticated and demo is a non-authorizing shell', async () => {
    for (const path of ['/dashboard/permissions', '/demo/permissions']) { const response = await global.fetch(f.origin + path); expect(response.status).toBe(200); const html = await response.text(); expect(html).toContain('permissions-admin-view.js'); expect(html).toContain('permissionsReview'); }
    const response = await global.fetch(f.origin + '/api/enterprise/recovery/mine'); expect(response.status).toBe(401); expect(response.headers.get('cache-control')).toBe('no-store');
  });
  test('actual mounted case/slash/query demo aliases share the shell while lookalikes remain unmounted and paid access remains current', async () => {
    const aliases = ['/demo/permissions', '/demo/permissions/', '/DEMO/permissions', '/demo/Permissions', '/DEMO/PERMISSIONS/', '/DeMo/PeRmIsSiOnS/?source=fictional', '/demo/permissions?source=fictional'];
    for (const actor of [null, a]) for (const url of aliases) { const response = actor ? await f.fetchAs(actor, url) : await global.fetch(f.origin + url); expect(response.status).toBe(200); const html = await response.text(); expect(html).toContain('permissions-admin-view.js'); expect(html).not.toContain(a.organizationId); }
    for (const url of ['/demo/permissions//', '/demoish/permissions', '/demolition/permissions', '/demo-permissions']) { const response = await global.fetch(f.origin + url); expect(response.status).toBe(404); }
    for (const url of ['/dashboard/permissions', '/DASHBOARD/PERMISSIONS/']) expect((await f.fetchAs(a, url)).status).toBe(200);
    const current = await f.account(a); expect(current.organization.id).toBe(a.organizationId); const c = await controller(a); expect(c.getState().data.account.organization.id).toBe(a.organizationId);
    for (const url of ['/DEMO/SETTINGS/', '/demo/Settings', '/DEMO/TEAM/', '/demo/Team']) { const response = await global.fetch(f.origin + url); expect(response.status).toBe(200); expect(await response.text()).toContain("/^\\/demo(?:\\/|$)/i"); }
  });
  test('actual UI protocol creates/reviews/activates, reloads and isolates nonempty A+B role histories', async () => {
    const ca = await controller(a), cb = await controller(b), ra = await activeRole(ca), rb = await activeRole(cb, 'Different company private role');
    expect(ca.getState().data.roles.roles.map(row => row.roleId)).toContain(ra.roleId); expect(ca.getState().data.roles.roles.map(row => row.roleId)).not.toContain(rb.roleId);
    const first = await rows('canonical_enterprise_role_revisions_v1', a, 'northstar.enterprise_role_company_id', 'id,role_id,revision,digest,action');
    const second = await rows('canonical_enterprise_role_revisions_v1', b, 'northstar.enterprise_role_company_id', 'id,role_id,revision,digest,action'); expect(first).toHaveLength(3); expect(second).toHaveLength(3);
    const reloaded = await controller(a); expect(reloaded.getState().data.roles.roles[0].pin).toEqual(ra.pin);
    await reloaded.history('role', ra.roleId); expect(reloaded.getState().history.rows.map(item => item.action)).toEqual(['activate', 'review', 'create']);
    await cb.history('role', ra.roleId); expect(cb.getState().phase).toBe('unavailable'); expect(await rows('canonical_enterprise_role_revisions_v1', a, 'northstar.enterprise_role_company_id', 'id,role_id,revision,digest,action')).toEqual(first);
  });
  test('all four fixed roles retain exact own acting-session identity; others cannot acquire owner mutation by labels', async () => {
    const owner = await controller(a); await owner.preview('role', { action: 'create', name: 'Owner-only typed request', requirements: [0], reason: 'Explicit owner preview' }); const body = owner.getState().review.body;
    for (const actor of [a, admin, member, viewer]) {
      const mine = await f.json(actor, '/api/enterprise/recovery/mine'); expect(mine.status).toBe(200); expect(mine.body.data.actingSessionId).toBe(actor.session.sessionId);
      if (actor !== a) { const denied = await f.json(actor, '/api/enterprise/roles/preview', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Access-Role': 'owner' }, body: JSON.stringify(body) }); expect(denied.status).toBe(403); }
    }
    const subject = await f.json(a, '/api/enterprise/recovery/subjects/' + member.userId); expect(subject.status).toBe(200); expect(subject.body.data).not.toHaveProperty('actingSessionId');
    const foreign = await f.json(a, '/api/enterprise/recovery/subjects/' + b.userId); expect(foreign.status).toBe(404); expect(JSON.stringify(foreign.body)).not.toContain(b.organizationId);
    const ownExplicit = await f.json(a, '/api/enterprise/recovery/subjects/' + a.userId); expect(ownExplicit.body.data.actingSessionId).toBe(a.session.sessionId);
  });
  test('scoped assignment exact subject and current role are preserved, while regions/legacy adoption are refused', async () => {
    const client = await controller(a), role = await activeRole(client), location = await f.location(a, 'Registered duplicate label', '1 Fictional Street');
    await client.load(); await client.lookupSubject(member.userId); expect(client.getState().data.subject.subject.userId).toBe(member.userId);
    await client.preview('assignment', { action: 'grant', roleId: role.roleId, subjectUserId: member.userId, requirements: [2], scope: 'locations', locationIds: [location.locationId], expiresAt: '2030-01-01T00:00:00.000Z', reason: 'Cannot elevate a fixed member into settings.update' });
    expect(client.getState().phase).toBe('denied');
    expect(await rows('canonical_enterprise_assignment_revisions_v1', a, 'northstar.enterprise_assignment_company_id', 'id,revision,digest')).toEqual([]);
    await client.load(); await client.lookupSubject(admin.userId);
    const grant = await apply(client, 'assignment', { action: 'grant', roleId: role.roleId, subjectUserId: admin.userId, requirements: [2], scope: 'locations', locationIds: [location.locationId], expiresAt: '2030-01-01T00:00:00.000Z', reason: 'Explicit registered location only within fixed admin ceiling' });
    expect(grant.receipt.grant.scope).toEqual({ kind: 'locations', locationIds: [location.locationId] });
    await client.lookupSubject(member.userId); const ownRead = await apply(client, 'assignment', { action: 'grant', roleId: role.roleId, subjectUserId: member.userId, requirements: [0], scope: 'company', expiresAt: '2030-01-01T00:00:00.000Z', reason: 'Read-only company context within fixed member ceiling' });
    const mine = await controller(member); expect(mine.getState().data.assignments.assignments.map(row => row.assignmentId)).toContain(ownRead.receipt.assignmentId); expect(mine.getState().data.assignments.assignments.map(row => row.assignmentId)).not.toContain(grant.receipt.assignmentId); expect(mine.getState().data).not.toHaveProperty('roles');
    const source = client.getState().data; expect(() => ui.buildRequest('assignment', { action: 'grant', roleId: role.roleId, subjectUserId: member.userId, requirements: [0], scope: 'region', reason: 'Unsupported region' }, source, source.account, crypto.randomUUID, Date.now())).toThrow();
    await client.history('assignment', grant.receipt.assignmentId); expect(client.getState().history.rows).toHaveLength(1);
  });
  test('review/source race is a precise conflict; failed current review appends nothing and a fresh review recovers', async () => {
    const first = await controller(a), second = await controller(a), made = await activeRole(first); await second.load();
    await first.preview('role', { action: 'revoke', id: made.roleId, reason: 'First exact stale review' }); expect(first.getState().phase).toBe('review');
    await apply(second, 'role', { action: 'revise', id: made.roleId, name: 'New reviewed source', requirements: [0], reason: 'Competing current source revision' });
    await first.commit(true); expect(first.getState().phase).toBe('changed');
    const actualRows = await rows('canonical_enterprise_role_revisions_v1', a, 'northstar.enterprise_role_company_id', 'id,role_id,revision,digest,action'); expect(actualRows).toHaveLength(4); expect(actualRows[3].action).toBe('revise');
    await first.load(); await apply(first, 'role', { action: 'revoke', id: made.roleId, reason: 'Fresh current review after conflict' }); expect(await rows('canonical_enterprise_role_revisions_v1', a, 'northstar.enterprise_role_company_id', 'id,role_id,revision,digest,action')).toHaveLength(5);
  });
  test('policy uses current preview and keeps own-session privacy while default adapter remains unavailable', async () => {
    const client = await controller(a); await apply(client, 'policy', { action: 'set', adapterId: 'unconfigured.local', audience: 'fictional.local', minimumFactors: 2, requireFederation: true, maxAuthenticationAgeSeconds: 300, challengeLifetimeSeconds: 120, reason: 'OWNER_ONLY_POLICY_CANARY_2G' });
    expect(client.getState().data.assurance.status).toBe('adapter_unavailable');
    for (const actor of [member, viewer]) { const result = await f.json(actor, '/api/enterprise/assurance/session'); expect(result.status).toBe(200); expect(JSON.stringify(result.body)).not.toContain('OWNER_ONLY_POLICY_CANARY_2G'); expect(result.body.data.adapterAvailable).toBe(false); expect((await f.json(actor, '/api/enterprise/assurance/policy')).status).toBe(403); }
    await client.history('policy'); expect(client.getState().history.rows[0].reason).toBe('OWNER_ONLY_POLICY_CANARY_2G');
    await apply(client, 'policy', { action: 'disable', reason: 'Explicit bounded policy disable' }); expect(client.getState().data.assurance.status).toBe('policy_disabled');
  });
  test('actual administration approvals/rejection/cancellation retain distinct duty and never execute the ticket', async () => {
    const d = createDelegationClient(f.json), approver = (await accounts.login(await f.actor('Distinct fictional approver', { organizationId: a.organizationId, role: 'admin' }))).actor;
    const role = await d.activeRole(a), location = await f.location(a, 'Governed source remains unchanged'), world = { owner: a, executor: admin, approvers: [approver], role, location,
      assignments: { owner: await d.assign(a, a, role), executor: await d.assign(a, admin, role), approvers: [await d.assign(a, approver, role)] } };
    const proposal = await d.intent(world, { threshold: 1, change: { name: 'Explicit governed proposed rename' } }), first = (await d.apply(a, 'issue', null, proposal)).ticket;
    const owner = await controller(a); await owner.preview('delegation', { action: 'approve', id: first.delegationId, reason: 'Issuer cannot self approve' }); expect(owner.getState().phase).toBe('denied');
    const reviewer = await controller(approver); const accepted = await apply(reviewer, 'delegation', { action: 'approve', id: first.delegationId, reason: 'Distinct current actor approval only' }); expect(accepted.receipt.action).toBe('approve');
    const second = (await d.apply(a, 'issue', null, proposal)).ticket; await reviewer.load(); expect((await apply(reviewer, 'delegation', { action: 'reject', id: second.delegationId, reason: 'Explicit distinct rejection' })).receipt.action).toBe('reject');
    const third = (await d.apply(a, 'issue', null, proposal)).ticket; await owner.load(); expect((await apply(owner, 'delegation', { action: 'cancel', id: third.delegationId, reason: 'Current issuer cancels exact ticket' })).receipt.action).toBe('cancel');
    const history = await rows('canonical_enterprise_delegation_revisions_v1', a, 'northstar.enterprise_delegation_company_id', 'id,revision,digest,action'); expect(history).toHaveLength(6); expect(history.map(item => item.action)).not.toContain('execute');
    const locations = await rows('canonical_enterprise_location_revisions_v1', a, 'northstar.enterprise_company_id', 'id,revision,digest,action'); expect(locations).toHaveLength(2); expect(locations[1].digest).toBe(location.pin.digest);
  });
  test('own session revocation uses normal issued sessions; acting selection stays denied and old cookies do not revive', async () => {
    const other = (await accounts.login(member)).actor, client = await controller(member);
    await client.preview('recovery', { action: 'revoke_sessions', subjectUserId: member.userId, sessionIds: [member.session.sessionId], reason: 'Acting session is deliberately unsupported' }); expect(client.getState().phase).toBe('denied');
    await client.load(); await apply(client, 'recovery', { action: 'revoke_sessions', subjectUserId: member.userId, sessionIds: [other.session.sessionId], reason: 'Explicit exact other session revocation' });
    expect((await f.json(other, '/api/enterprise/recovery/mine')).status).toBe(401); expect((await f.json(member, '/api/enterprise/recovery/mine')).status).toBe(200);
    const history = await rows('canonical_enterprise_recovery_revisions_v1', member, 'northstar.enterprise_recovery_company_id', 'id,revision,digest,action,subject_user_id'); expect(history).toHaveLength(1); expect(history[0].subject_user_id).toBe(member.userId);
  });
  test('owner revocation and attributable restore stay reviewed; old login material is not a recovery grant', async () => {
    const client = await controller(a); await client.lookupSubject(member.userId);
    await apply(client, 'recovery', { action: 'revoke_membership', subjectUserId: member.userId, reason: 'Explicit current non-owner revocation' });
    expect((await f.json(member, '/api/enterprise/recovery/mine')).status).toBe(401); await client.lookupSubject(member.userId);
    await apply(client, 'recovery', { action: 'restore_membership', subjectUserId: member.userId, reason: 'Exact attributable restore retains member role' });
    expect((await f.json(member, '/api/enterprise/recovery/mine')).status).toBe(401); const fresh = await accounts.login(member); expect(fresh.status).toBe(200); expect(fresh.actor.session.sessionId).not.toBe(member.session.sessionId);
    expect((await f.json(fresh.actor, '/api/enterprise/recovery/mine')).body.data.subject.role).toBe('member');
  });
  test('assignment recovery requires BOTH reviews and produces a genuinely new non-elevating grant', async () => {
    const client = await controller(a), role = await activeRole(client); await client.lookupSubject(member.userId);
    const original = await apply(client, 'assignment', { action: 'grant', roleId: role.roleId, subjectUserId: member.userId, requirements: [0], scope: 'company', expiresAt: '2030-01-01T00:00:00.000Z', reason: 'Explicit read-only source grant' });
    await apply(client, 'assignment', { action: 'revoke', id: original.receipt.assignmentId, reason: 'Explicit source revocation' }); await client.lookupSubject(member.userId);
    const expiry = new Date(Math.floor(Date.now() / 1000) * 1000 + 1200000).toISOString();
    await client.preview('recovery', { action: 'recover_assignment', subjectUserId: member.userId, assignmentId: original.receipt.assignmentId, expiresAt: expiry, reason: 'New reviewed bounded replacement; no old authority revived' });
    expect(client.getState().phase).toBe('review'); expect(client.getState().review.assignmentReview.confirmed).toBe(false);
    expect(client.getState().review.plan.assignmentBody.grant.requirements).toEqual(original.receipt.grant.requirements);
    const before = await rows('canonical_enterprise_assignment_revisions_v1', a, 'northstar.enterprise_assignment_company_id', 'id,assignment_id,revision,digest,action'); expect(before).toHaveLength(2);
    await client.commit(true, false); expect(client.getState().phase).toBe('review'); expect(await rows('canonical_enterprise_assignment_revisions_v1', a, 'northstar.enterprise_assignment_company_id', 'id,assignment_id,revision,digest,action')).toEqual(before);
    await client.commit(true, true); expect(client.getState().phase).toBe('saved'); const newId = client.getState().receipt.value.source.replacementAssignmentId; expect(newId).not.toBe(original.receipt.assignmentId);
    await client.load(); const replacement = client.getState().data.assignments.assignments.find(item => item.assignmentId === newId); expect(replacement.grant.requirements).toEqual(original.receipt.grant.requirements); expect(replacement.grant.scope).toEqual(original.receipt.grant.scope); expect(replacement.grant.expiresAt).toBe(expiry);
    expect(client.getState().data.assignments.assignments.find(item => item.assignmentId === original.receipt.assignmentId).state).toBe('revoked');
  });
  test('genuine controlled local assurance evidence remains nonempty history, never fabricated provider access', async () => {
    const app = require('../../src/server').app, prior = { present: Object.hasOwn(app.locals, 'enterpriseAssuranceAdapters'), value: app.locals.enterpriseAssuranceAdapters };
    const registry = require('../../src/enterprise/assuranceAdapter').createAssuranceAdapterRegistry(), material = require('../helpers/m29-part2e-controlled-adapter').createControlledMaterial();
    const assuranceClient = require('../helpers/m29-part2e-assurance-client').createAssuranceClient(f.json);
    app.locals.enterpriseAssuranceAdapters = registry;
    try {
      registry.install(material.adapter); await material.installTrust(f.owner, a.organizationId); await assuranceClient.policy(a, material); await assuranceClient.stepUp(a, material);
      const client = await controller(a); expect(client.getState().errors).not.toHaveProperty('assurance'); expect(client.getState().data.assurance.evidence).toHaveLength(1); expect(client.getState().data.assurance.evidence[0].kind).toBe('evidence'); expect(client.getState().data.assurance.providerFederationDemonstrated).toBe(false);
      const source = await controller(b); expect(source.getState().data.assurance.evidence).toEqual([]); expect(source.getState().data.assurance.adapterAvailable).toBe(false);
    } finally { if (prior.present) app.locals.enterpriseAssuranceAdapters = prior.value; else delete app.locals.enterpriseAssuranceAdapters; }
  });
  test('server denies old reviewed commit after genuine logout, without a business history append', async () => {
    const client = await controller(a); await client.preview('role', { action: 'create', name: 'Never appended', requirements: [0], reason: 'Stale session cannot commit' }); expect(client.getState().phase).toBe('review');
    expect((await accounts.logout(a)).status).toBe(200); await client.commit(true); expect(client.getState().phase).toBe('denied');
    expect(await rows('canonical_enterprise_role_revisions_v1', a, 'northstar.enterprise_role_company_id', 'id,revision,digest')).toEqual([]);
  });
});
