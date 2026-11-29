'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createRecoveryClient, expected } = require('../helpers/m29-part2f-recovery-client');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { createDelegationClient } = require('../helpers/m29-part2d-delegation-client');
const assignments = require('../../src/enterprise/assignmentContract'), roles = require('../../src/enterprise/customRoleContract');
const { createAssuranceAdapterRegistry } = require('../../src/enterprise/assuranceAdapter');
const { createControlledMaterial, pendingControlledVerifications } = require('../helpers/m29-part2e-controlled-adapter');
const { createAssuranceClient } = require('../helpers/m29-part2e-assurance-client');
const TABLE = 'canonical_enterprise_recovery_revisions_v1', BASE = path.resolve(__dirname, '../..');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
actual('Mission29 2F actual restricted PostgreSQL and canonical recovery HTTP', () => {
  let f, client, accounts, delegation, guard, a, b;
  const lockObservations = [];
  beforeAll(async () => { f = await createEnterpriseUiFixture(); client = createRecoveryClient(f.json); accounts = createNormalAccountClient(f); delegation = createDelegationClient(f.json); guard = createCaseGuard(f, expect); await guard.initialize(); }, 240000);
  afterAll(async () => {
    try { if (f) { if (guard) await guard.settled(); await f.close(); } }
    finally { if (process.env.M29_PART2F_RACE_PROOF) { const output = process.env.M29_PART2F_RACE_PROOF; expect(path.isAbsolute(output)).toBe(true); expect(path.basename(output)).toMatch(/^m29-part2f-[a-z0-9-]+\.json$/);
      fs.writeFileSync(output, JSON.stringify({ at: new Date().toISOString(), writerOnly: true, actualDisposablePostgres: true, observationsOnlyNotAggregateVerdict: true, lockObservations, caseBoundaryProof: guard?.proof() }, null, 2) + '\n', { flag: 'wx' }); } }
  }, 180000);
  beforeEach(async () => { await guard.before(); a = await f.actor('Fictional2F private A'); b = await f.actor('Fictional2F private B'); guard.add(a, b); });
  afterEach(async () => { if (guard) await guard.after(expect.getState().currentTestName); });
  async function rows(actor) {
    const connection = await f.owner.connect();
    try { await connection.query('BEGIN READ ONLY'); await connection.query("SELECT set_config('northstar.enterprise_recovery_company_id',$1,true)", [actor.organizationId]);
      return (await connection.query('SELECT id,revision,action,digest,actor_user_id,actor_session_id,subject_user_id FROM public.' + TABLE + ' WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId])).rows;
    } finally { await connection.query('ROLLBACK'); connection.release(); }
  }
  async function secondSession(actor) { const result = await accounts.login(actor); expect(result.status).toBe(200); return result.actor; }
  async function recordedBoth() {
    for (const actor of [a, b]) { const other = await secondSession(actor); await client.apply(actor, 'revoke_sessions', actor, { sessionIds: [other.session.sessionId] }); }
    await guard.settled(); expect((await rows(a)).length).toBe(1); expect((await rows(b)).length).toBe(1);
    return guard.snapshot();
  }
  async function unchangedBusinessAndPriorAudit(before, expectedAudits = []) {
    const observed = [];
    for (const item of expectedAudits) {
      const requestId = item.result.body.requestId; expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      const deadline = Date.now() + 1250; let entries = [];
      do { entries = (await f.owner.query("SELECT id,organization_id,user_id,action,entity_type,entity_id,ip_address,details FROM public.audit_logs WHERE details->>'requestId'=$1", [requestId])).rows; if (entries.length) break; await new Promise(resolve => setTimeout(resolve, 5)); } while (Date.now() < deadline);
      expect(entries).toHaveLength(1); const row = entries[0];
      expect(row).toMatchObject({ organization_id: item.actor.organizationId, user_id: item.actor.userId, action: item.method + ' ' + item.result.status, entity_type: 'api_request', entity_id: '', ip_address: '', details: { actorLabel: 'authenticated', role: item.actor.role, requestId, correlationId: requestId, beforeState: null, afterState: { method: item.method, path: item.path, status: item.result.status } } });
      expect(Number.isInteger(row.details.afterState.duration)).toBe(true); observed.push(row.id);
      lockObservations.push({ label: 'exact_denied_request_security_audit', requestId, company: row.organization_id, actor: row.user_id, status: item.result.status, action: row.action });
    }
    await guard.settled(); const current = await guard.snapshot(); expect(current.map(group => group.organizationId)).toEqual(before.map(group => group.organizationId)); const additional = [];
    for (let i = 0; i < before.length; i++) {
      expect(current[i].rows.filter(row => row.ledger !== 'audit_logs')).toEqual(before[i].rows.filter(row => row.ledger !== 'audit_logs'));
      for (const row of before[i].rows.filter(row => row.ledger === 'audit_logs')) expect(current[i].rows.find(value => value.ledger === row.ledger && value.id === row.id)).toEqual(row);
      additional.push(...current[i].rows.filter(row => row.ledger === 'audit_logs' && !before[i].rows.some(old => old.ledger === row.ledger && old.id === row.id)).map(row => row.id));
    }
    expect(additional.sort()).toEqual(observed.sort());
    // Canonical request observability is an intentional append, including
    // denied/read requests. It must never mask private/auth/business effects.
  }
  async function assignmentTransition(owner, body, key = crypto.randomUUID()) {
    const current = expected(await f.json(owner, '/api/enterprise/assignments'), 200);
    body = { ...body, contract: assignments.CONTRACT, reason: 'Exact fictional2F inherited assignment review', authorityBinding: current.authority.binding };
    const preview = expected(await client.post(owner, '/api/enterprise/assignments/preview', body), 200);
    return expected(await client.post(owner, '/api/enterprise/assignments/commit', { ...body, review: { ...preview.review, confirmed: true } }, key), 201).receipt;
  }
  async function recoverable(owner = a, options = {}) {
    const recipient = await f.actor('Fictional2F recoverable recipient', { organizationId: owner.organizationId, role: 'admin' }), role = await delegation.activeRole(owner);
    const original = await delegation.assign(owner, recipient, role, options.scope || { kind: 'company' }, options.indices || [0], options.expiresAt || new Date(Math.floor(Date.now() / 1000) * 1000 + 3600000).toISOString());
    const source = options.live ? original : await assignmentTransition(owner, { action: 'revoke', assignmentId: original.assignmentId, expected: original.pin, grant: null });
    return { recipient, role, original, source };
  }
  const recoverySource = world => ({ kind: 'assignment', assignmentId: world.source.assignmentId, expected: world.source.pin, replacementAssignmentId: crypto.randomUUID(), expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 600000).toISOString() });
  async function useContext(actor, assignment) {
    const current = expected(await f.json(actor, '/api/enterprise/assignments/mine'), 200);
    return client.post(actor, '/api/enterprise/assignments/use', { contract: assignments.USE, assignmentId: assignment.assignmentId, expected: assignment.pin,
      authorityBinding: current.authority.binding, scope: assignment.grant.scope, operation: roles.catalogue()[0].operation, request: null });
  }
  async function observeRuntimeLock(observer, marker, label) {
    const deadline = Date.now() + 1250;
    while (Date.now() < deadline) {
      const row = (await observer.query("SELECT pid,wait_event_type,wait_event FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE $1 ORDER BY query_start LIMIT 1", ['%' + marker + '%'])).rows[0];
      if (row) { const activitySize = (await observer.query("SELECT current_setting('track_activity_query_size') AS size")).rows[0].size; lockObservations.push({ label, ...row, nativeActivityQuerySize: activitySize, observedAt: new Date().toISOString() }); return row.pid; }
      await new Promise(resolve => setTimeout(resolve, 8));
    }
    throw new Error('Actual runtime lock was not observed in the bounded fixture window');
  }
  async function awaitReached(promise) {
    let timer; try { await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Controlled adapter wait was not reached')), 1500); })]); }
    finally { clearTimeout(timer); }
  }
  async function assuranceRows(actor) {
    const connection = await f.owner.connect(), result = {};
    try { await connection.query('BEGIN READ ONLY'); await connection.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true)", [actor.organizationId]);
      for (const part of ['trust_revisions', 'policy_revisions', 'session_events', 'uses']) result[part] = (await connection.query('SELECT id,pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.to_jsonb(r)::TEXT,\'UTF8\')),\'hex\') AS raw_row_sha256 FROM public.canonical_enterprise_assurance_' + part + '_v1 r WHERE organization_id=$1 ORDER BY recorded_at,id', [actor.organizationId])).rows;
      return result;
    } finally { await connection.query('ROLLBACK'); connection.release(); }
  }
  async function controlledAssurance(owner) {
    const app = require('../../src/server').app, previous = { present: Object.hasOwn(app.locals, 'enterpriseAssuranceAdapters'), value: app.locals.enterpriseAssuranceAdapters }, registry = createAssuranceAdapterRegistry();
    let hold = false, entered, release;
    const reached = new Promise(resolve => { entered = resolve; }), waiting = new Promise(resolve => { release = resolve; });
    const material = createControlledMaterial({ beforeVerify: async () => { if (hold) { hold = false; entered(); await waiting; } } });
    app.locals.enterpriseAssuranceAdapters = registry; registry.install(material.adapter); await material.installTrust(f.owner, owner.organizationId);
    const assurance = createAssuranceClient(f.json); await assurance.policy(owner, material);
    return { material, assurance, reached, hold() { hold = true; }, release,
      restore() { release(); if (previous.present) app.locals.enterpriseAssuranceAdapters = previous.value; else delete app.locals.enterpriseAssuranceAdapters; } };
  }
  async function governed(owner) {
    const executorBase = await f.actor('Fictional assured executor', { organizationId: owner.organizationId, role: 'admin' }), executor = await secondSession(executorBase), approver = await f.actor('Fictional distinct approver', { organizationId: owner.organizationId, role: 'admin' });
    const role = await delegation.activeRole(owner), location = await f.location(owner, 'Fictional unchanged assured location');
    const world = { owner, executor, approvers: [approver], role, location, target: location, assignments: {
      owner: await delegation.assign(owner, owner, role), executor: await delegation.assign(owner, executor, role), approvers: [await delegation.assign(owner, approver, role)] } };
    const issued = (await delegation.apply(owner, 'issue', null, await delegation.intent(world))).ticket, approved = (await delegation.apply(approver, 'approve', issued)).ticket;
    return { ...world, approved, delegatedRequest: (await delegation.prepare(executor, 'execute', approved)).committed };
  }
  test('all291 exact migration hashes, full new295 readiness and private runtime/default boundaries are actual SQL', async () => {
    const history = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(history).toHaveLength(291); expect(history.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql'); expect(history.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(BASE, 'migrations')).map(row => [row.file, row.digest]));
    await expect(f.db.getPool().query('SELECT * FROM public.' + TABLE)).rejects.toMatchObject({ code: '42501' });
    await expect(f.db.getPool().query('SELECT public.canonical_enterprise_recovery_v1_subject($1,$2,FALSE)', [a.organizationId, a.userId])).rejects.toMatchObject({ code: '42501' });
    expect((await f.owner.query('SELECT count(*)::INTEGER AS count FROM public.' + TABLE)).rows[0].count).toBe(0);
    expect((await f.json(b, '/api/enterprise/recovery/subjects/' + a.userId)).status).toBe(404);
    const current = await client.subject(a); expect(current.subject.userId).toBe(a.userId); expect(current.unsupportedOwnershipTransitions).toContain('transfer_owner');
  });
  test('all four fixed roles can revoke only reviewed own other sessions, preserve acting access and recover one exact immutable receipt', async () => {
    for (const role of ['owner', 'admin', 'member', 'viewer']) {
      const actor = role === 'owner' ? a : await f.actor('Fictional core2F ' + role, { organizationId: a.organizationId, role });
      const other = await secondSession(actor), prepared = await client.prepare(actor, 'revoke_sessions', actor, { sessionIds: [other.session.sessionId] }), key = crypto.randomUUID();
      const result = expected(await client.post(actor, '/api/enterprise/recovery/commit', prepared.committed, key), 201);
      expect(result.receipt.action).toBe('revoke_sessions'); expect((await f.json(other, '/api/auth/me')).status).toBe(401); expect((await f.json(actor, '/api/auth/me')).status).toBe(200);
      expect(expected(await client.post(actor, '/api/enterprise/recovery/commit', prepared.committed, key), 200).replayed).toBe(true);
      const history = expected(await f.json(actor, '/api/enterprise/recovery/subjects/' + actor.userId + '/history'), 200);
      expect(history.items).toHaveLength(1); if (role === 'member' || role === 'viewer') expect(Object.hasOwn(history.items[0], 'reason')).toBe(false);
      if (role === 'owner' && process.env.M29_PART2F_INTERFACE_EXAMPLES) {
        const output = process.env.M29_PART2F_INTERFACE_EXAMPLES; expect(path.isAbsolute(output)).toBe(true); expect(path.basename(output)).toMatch(/^m29-part2f-[a-z0-9-]+\.json$/);
        fs.writeFileSync(output, JSON.stringify({ at: new Date().toISOString(), fictionalOnly: true, independent: false, cookieCsrfPasswordAndAssuranceFactsOmitted: true,
          getSubject: { method: 'GET', path: '/api/enterprise/recovery/mine', data: prepared.current }, preview: { method: 'POST', path: '/api/enterprise/recovery/preview', request: prepared.body, data: prepared.preview } }, null, 2) + '\n', { flag: 'wx' });
      }
    }
    const otherB = await secondSession(b); await client.apply(b, 'revoke_sessions', b, { sessionIds: [otherB.session.sessionId] });
    expect(await rows(a)).toHaveLength(4); expect(await rows(b)).toHaveLength(1);
  });
  test('owner membership revocation/restoration never revives prior issued cookies or refresh material, and genuine new login retains the same non-owner role', async () => {
    const member = await f.actor('Fictional recoverable admin', { organizationId: a.organizationId, role: 'admin' }), oldLogin = await secondSession(member), fork = await secondSession(member);
    const account = await f.account(member), revoked = await client.apply(a, 'revoke_membership', member);
    expect(revoked.result.receipt.afterSubject.membershipStatus).toBe('revoked');
    expect((await f.json(member, '/api/auth/me')).status).toBe(401); expect((await f.json(oldLogin, '/api/auth/me')).status).toBe(401);
    const deniedRefresh = await accounts.refresh(oldLogin); expect(deniedRefresh.status).toBe(403); expect(deniedRefresh.body.code).toBe('csrf_invalid'); const deniedLogin = await accounts.login(member); expect(deniedLogin.status).toBe(403); expect(deniedLogin.body.code).toBe('account_inactive');
    const restored = await client.apply(a, 'restore_membership', member, { source: { kind: 'membership_revocation', pin: revoked.result.receipt.pin } });
    expect(restored.result.receipt.afterSubject.membershipStatus).toBe('active');
    expect((await f.json(oldLogin, '/api/auth/me')).status).toBe(401); expect((await f.json(fork, '/api/auth/me')).status).toBe(401); const stillDenied = await accounts.refresh(fork); expect(stillDenied.status).toBe(403); expect(stillDenied.body.code).toBe('csrf_invalid');
    const fresh = await accounts.login(member); expect(fresh.status).toBe(200); expect((await f.account(fresh.actor)).membership.role).toBe('admin');
    const refreshed = await accounts.refresh(fresh.actor); expect(refreshed.status).toBe(200); expect((await accounts.logout(refreshed.actor)).status).toBe(200); expect((await f.json(refreshed.actor, '/api/auth/me')).status).toBe(401);
    expect((await f.owner.query('SELECT role,status FROM public.organization_memberships WHERE id=$1', [account.membership.id])).rows[0]).toEqual({ role: 'admin', status: 'active' }); expect(await rows(a)).toHaveLength(2);
  });
  test('assignment recovery commits a genuinely NEW separately confirmed current292 grant with exact ceiling, while the original remains revoked and unavailable', async () => {
    const world = await recoverable(), source = recoverySource(world), prepared = await client.prepare(a, 'recover_assignment', world.recipient, { source }), key = crypto.randomUUID();
    expect(prepared.preview.assignmentReview.confirmed).toBe(false); expect(prepared.committed.assignmentReview.confirmed).toBe(true);
    const result = expected(await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, key), 201), replacement = result.receipt.upstreamReceipt;
    expect(replacement.assignmentId).toBe(source.replacementAssignmentId); expect(replacement.assignmentId).not.toBe(world.original.assignmentId);
    expect(replacement.grant.requirements).toEqual(world.original.grant.requirements); expect(replacement.grant.scope).toEqual(world.original.grant.scope); expect(replacement.grant.rolePin).toEqual(world.original.grant.rolePin);
    expect(replacement.grant.actorUserId).toBe(world.recipient.userId); expect(replacement.grant.expiresAt).toBe(source.expiresAt);
    expect(expected(await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, key), 200).replayed).toBe(true);
    expect((await useContext(world.recipient, world.source)).status).toBe(403); expect(expected(await useContext(world.recipient, replacement), 200).operationExecuted).toBe(true);
    const history = expected(await f.json(a, '/api/enterprise/assignments/' + world.source.assignmentId + '/history'), 200); expect(history.history).toHaveLength(2); expect(history.history[0].state).toBe('revoked');
    expect(await rows(a)).toHaveLength(1);
  });
  test('assignment recovery denies live, foreign, self/owner, changed source and excessive-expiry combinations without creating audit/grants', async () => {
    const live = await recoverable(a, { live: true }), source = recoverySource(live), current = await client.build(a, 'recover_assignment', live.recipient, { source });
    expect((await client.post(a, '/api/enterprise/recovery/preview', current.body)).status).toBe(403);
    const world = await recoverable(), validSource = recoverySource(world), base = (await client.build(a, 'recover_assignment', world.recipient, { source: validSource })).body;
    expect((await client.post(a, '/api/enterprise/recovery/preview', { ...base, source: { ...validSource, expected: { ...validSource.expected, digest: '0'.repeat(64) } } })).status).toBe(403);
    expect((await client.post(a, '/api/enterprise/recovery/preview', { ...base, source: { ...validSource, expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 86402000).toISOString() } })).status).toBe(400);
    expect((await client.post(a, '/api/enterprise/recovery/preview', { ...base, source: { ...validSource, scope: '*' } })).status).toBe(400);
    const own = (await client.build(a, 'recover_assignment', a, { source: validSource })).body; expect((await client.post(a, '/api/enterprise/recovery/preview', own)).status).toBe(403);
    const foreign = await recoverable(b), foreignSource = recoverySource(foreign); expect((await client.post(a, '/api/enterprise/recovery/preview', { ...base, source: foreignSource })).status).toBe(403);
    expect(await rows(a)).toEqual([]); expect(await rows(b)).toEqual([]);
    const positive = await client.apply(a, 'recover_assignment', world.recipient, { source: validSource }); expect(positive.result.receipt.upstreamReceipt.assignmentId).toBe(validSource.replacementAssignmentId);
  });
  test('a prior292 request key cannot be adopted by recovery even for another fresh replacement; a new key provides a positive control', async () => {
    const world = await recoverable(), source = recoverySource(world), prepared = await client.prepare(a, 'recover_assignment', world.recipient, { source }), key = crypto.randomUUID();
    const unrelated = await assignmentTransition(a, { action: 'grant', assignmentId: crypto.randomUUID(), expected: { id: null, revision: 0, digest: null }, grant: { ...world.original.grant, expiresAt: source.expiresAt } }, key);
    expect((await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, key)).status).toBe(409); expect(await rows(a)).toEqual([]);
    const recovered = expected(await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()), 201);
    expect(recovered.receipt.upstreamReceipt.assignmentId).toBe(source.replacementAssignmentId); expect(recovered.receipt.upstreamReceipt.pin.id).not.toBe(unrelated.pin.id);
    const old = expected(await f.json(a, '/api/enterprise/assignments/' + unrelated.assignmentId + '/history'), 200); expect(old.history).toHaveLength(1); expect(old.history[0].pin).toEqual(unrelated.pin);
  });
  test('owner/last-owner/self membership changes and other-owner sessions are explicitly unsupported; competing admins cannot recover or self-grant', async () => {
    const otherOwner = await f.actor('Fictional additional owner', { organizationId: a.organizationId }), admin = await f.actor('Fictional competing admin', { organizationId: a.organizationId, role: 'admin' }), adminSession = await secondSession(admin);
    for (const target of [a, otherOwner]) {
      const body = (await client.build(a, 'revoke_membership', target)).body; expect((await client.post(a, '/api/enterprise/recovery/preview', body)).status).toBe(403);
    }
    const undisclosed = await client.subject(a, otherOwner); expect(undisclosed.sessionDisclosure).toBe('not_disclosed'); expect(undisclosed.sessions).toEqual([]);
    const otherOwnerBody = (await client.build(a, 'revoke_sessions', otherOwner, { sessionIds: [otherOwner.session.sessionId] })).body; expect((await client.post(a, '/api/enterprise/recovery/preview', otherOwnerBody)).status).toBe(403);
    const currentSessionBody = (await client.build(a, 'revoke_sessions', a, { sessionIds: [a.session.sessionId] })).body; expect((await client.post(a, '/api/enterprise/recovery/preview', currentSessionBody)).status).toBe(403);
    const adminBody = (await client.build(admin, 'revoke_membership', admin)).body; expect((await client.post(admin, '/api/enterprise/recovery/preview', adminBody)).status).toBe(403);
    const ownerTargetBody = (await client.build(admin, 'revoke_membership', otherOwner)).body; expect((await client.post(admin, '/api/enterprise/recovery/preview', ownerTargetBody)).status).toBe(403);
    const unsupported = { ...(await client.build(a, 'revoke_membership', admin)).body, action: 'transfer_owner' }; expect((await client.post(a, '/api/enterprise/recovery/preview', unsupported)).status).toBe(400);
    expect(await rows(a)).toEqual([]); expect((await f.account(a)).membership.role).toBe('owner'); expect((await f.account(otherOwner)).membership.role).toBe('owner');
    await client.apply(a, 'revoke_sessions', admin, { sessionIds: [adminSession.session.sessionId] }); expect((await f.json(adminSession, '/api/auth/me')).status).toBe(401); expect((await f.json(admin, '/api/auth/me')).status).toBe(200);
  });
  test('current reviewed sessions race with exact CAS and same-key receipts without duplicate append or foreign-session adoption', async () => {
    const fork = await secondSession(a), other = await secondSession(a), prepared = await client.prepare(a, 'revoke_sessions', a, { sessionIds: [other.session.sessionId] });
    const first = await Promise.all([client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()), client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID())]);
    expect(first.map(row => row.status).sort()).toEqual([201, 409]); expect(await rows(a)).toHaveLength(1);
    const next = await secondSession(a), ready = await client.prepare(a, 'revoke_sessions', a, { sessionIds: [next.session.sessionId] }), key = crypto.randomUUID();
    const duplicate = await Promise.all([client.post(a, '/api/enterprise/recovery/commit', ready.committed, key), client.post(a, '/api/enterprise/recovery/commit', ready.committed, key)]);
    expect(duplicate.map(row => row.status).sort()).toEqual([200, 201]); expect(duplicate[0].body.data.receipt.pin).toEqual(duplicate[1].body.data.receipt.pin); expect(await rows(a)).toHaveLength(2);
    expect((await client.post(a, '/api/enterprise/recovery/commit', { ...ready.committed, reason: 'Changed body after effect' }, key)).status).toBe(409);
    const forkCurrent = await client.subject(fork); expect((await client.post(fork, '/api/enterprise/recovery/commit', { ...ready.committed, authorityBinding: forkCurrent.authority.binding }, key)).status).toBe(409); expect(await rows(a)).toHaveLength(2);
  });
  test('stale subject comparisons deny before mutation and a fresh current review recovers safely', async () => {
    const target = await f.actor('Fictional mutable comparison', { organizationId: a.organizationId, role: 'admin' }), issued = await secondSession(target), prepared = await client.prepare(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] });
    await f.owner.query('UPDATE public.users SET name=$2,updated_at=clock_timestamp() WHERE id=$1', [target.userId, 'Fictional corrected current identity']);
    expect((await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID())).status).toBe(409); expect(await rows(a)).toEqual([]); expect((await f.json(issued, '/api/auth/me')).status).toBe(200);
    await client.apply(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] }); expect((await f.json(issued, '/api/auth/me')).status).toBe(401); expect(await rows(a)).toHaveLength(1);
  });
  test('expired review denies even receipt recovery without reviving an effect; immutable authorized history remains readable', async () => {
    const other = await secondSession(a), deadline = new Date(Math.floor(Date.now() / 1000) * 1000 + 4000).toISOString(), prepared = await client.prepare(a, 'revoke_sessions', a, { sessionIds: [other.session.sessionId], reviewExpiresAt: deadline }), key = crypto.randomUUID();
    expected(await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, key), 201);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(deadline) - Date.now() + 30)));
    expect((await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, key)).status).toBe(403); expect(await rows(a)).toHaveLength(1); expect((await f.json(a, '/api/auth/me')).status).toBe(200);
    expect(expected(await f.json(a, '/api/enterprise/recovery/subjects/' + a.userId + '/history'), 200).items).toHaveLength(1);
    const next = await secondSession(a); await client.apply(a, 'revoke_sessions', a, { sessionIds: [next.session.sessionId] }); expect(await rows(a)).toHaveLength(2);
  });
  test('an owner downgrade committed while recovery waits at its real earliest fence denies without append, then fresh restored authority recovers', async () => {
    const target = await f.actor('Fictional fence target', { organizationId: a.organizationId, role: 'admin' }), issued = await secondSession(target), prepared = await client.prepare(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] });
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending, open = false;
    try {
      await control.query('BEGIN'); open = true; await control.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['northstar.enterprise.custom-role:' + a.organizationId]);
      pending = client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID());
      await observeRuntimeLock(observer, 'canonical_enterprise_recovery_v1_commit', 'owner_downgrade_recovery_advisory_wait');
      await control.query("UPDATE public.organization_memberships SET role='admin',updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [a.organizationId, a.userId]);
      await control.query('COMMIT'); open = false; expect((await pending).status).toBe(403); expect(await rows(a)).toEqual([]); expect((await f.json(issued, '/api/auth/me')).status).toBe(200);
    } finally { if (open) await control.query('ROLLBACK'); if (pending) await pending.catch(() => {}); observer.release(); control.release(); }
    await f.owner.query("UPDATE public.organization_memberships SET role='owner',updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [a.organizationId, a.userId]);
    await client.apply(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] }); expect(await rows(a)).toHaveLength(1); expect((await f.json(issued, '/api/auth/me')).status).toBe(401);
  });
  test('genuine login queued first can finish before membership revocation, but its cookie/refresh never revives after restore', async () => {
    const target = await f.actor('Fictional login-first member', { organizationId: a.organizationId, role: 'member' }); await accounts.prepare(target);
    const prepared = await client.prepare(a, 'revoke_membership', target), control = await f.owner.connect(), observer = await f.db.getPool().connect(); let loginPending, revokePending, open = false, issued, revoked;
    try {
      await control.query('BEGIN'); open = true; await control.query('SELECT u.id FROM public.users u JOIN public.organization_memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id WHERE u.id=$1 FOR UPDATE OF u,m', [target.userId]);
      loginPending = accounts.login(target); await observeRuntimeLock(observer, 'SELECT u.id AS user_id', 'normal_login_waits_before_membership_revoke');
      revokePending = client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID());
      const outcome = await revokePending; expect(outcome.status).toBe(409); expect(outcome.body.error.code).toBe('enterprise_recovery_changed'); expect(await rows(a)).toEqual([]);
      await control.query('COMMIT'); open = false;
      issued = await loginPending; expect(issued.status).toBe(200);
      {
        // New295 refuses the opposite normal-auth lock order without waiting.
        // This is an atomic conflict, never cancellation of the normal login.
        expect(await rows(a)).toEqual([]); expect((await f.json(issued.actor, '/api/auth/me')).status).toBe(200);
        expect((await f.owner.query('SELECT status,role,revoked_at FROM public.organization_memberships WHERE id=$1', [prepared.current.subject.membershipId])).rows[0]).toEqual({ status: 'active', role: 'member', revoked_at: null });
        const session = (await f.owner.query('SELECT status,revoked_at FROM public.auth_sessions WHERE id=$1', [issued.actor.session.sessionId])).rows[0];
        expect(session).toEqual({ status: 'active', revoked_at: null });
        expect((await f.owner.query('SELECT count(*)::INTEGER AS count FROM public.auth_refresh_tokens WHERE session_id=$1 AND status=\'active\'', [issued.actor.session.sessionId])).rows[0].count).toBe(1);
        // Obtain a new current subject, preview, confirmation and request key.
        revoked = (await client.apply(a, 'revoke_membership', target)).result;
        expect(await rows(a)).toHaveLength(1); expect((await f.json(issued.actor, '/api/auth/me')).status).toBe(401);
      }
      lockObservations.push({ label: 'login_first_atomic_outcome', firstRecoveryStatus: outcome.status, freshReviewRequired: outcome.status === 409, finalRecoveryStatus: 201 });
    } finally { if (open) await control.query('ROLLBACK'); await Promise.allSettled([loginPending, revokePending].filter(Boolean)); observer.release(); control.release(); }
    await client.apply(a, 'restore_membership', target, { source: { kind: 'membership_revocation', pin: revoked.receipt.pin } });
    expect((await f.json(issued.actor, '/api/auth/me')).status).toBe(401); const stale = await accounts.refresh(issued.actor); expect(stale.status).toBe(403); expect(stale.body.code).toBe('csrf_invalid');
    expect((await accounts.login(target)).status).toBe(200); expect(await rows(a)).toHaveLength(2);
  });
  test('membership revocation queued first makes a genuine waiting login deny current authority; normal login resumes only after exact restore', async () => {
    const target = await f.actor('Fictional revoke-first member', { organizationId: a.organizationId, role: 'member' }); await accounts.prepare(target);
    const prepared = await client.prepare(a, 'revoke_membership', target), control = await f.owner.connect(), observer = await f.db.getPool().connect(); let loginPending, revokePending, open = false, revoked;
    try {
      await control.query('BEGIN'); open = true; await control.query('LOCK TABLE public.' + TABLE + ' IN SHARE MODE');
      revokePending = client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()); await observeRuntimeLock(observer, 'canonical_enterprise_recovery_v1_commit', 'membership_revoke_waits_before_normal_login');
      expect(Number((await observer.query("SELECT count(*) AS count FROM pg_locks WHERE relation=$1::regclass AND mode='RowExclusiveLock' AND NOT granted", ['public.' + TABLE])).rows[0].count)).toBe(1);
      loginPending = accounts.login(target); await observeRuntimeLock(observer, 'SELECT u.id AS user_id', 'normal_login_waits_after_membership_revoke');
      await control.query('COMMIT'); open = false; revoked = expected(await revokePending, 201);
      const denied = await loginPending; expect(denied.status).toBe(403); expect(denied.body.code).toBe('account_inactive'); expect((await f.json(target, '/api/auth/me')).status).toBe(401);
    } finally { if (open) await control.query('ROLLBACK'); await Promise.allSettled([loginPending, revokePending].filter(Boolean)); observer.release(); control.release(); }
    await client.apply(a, 'restore_membership', target, { source: { kind: 'membership_revocation', pin: revoked.receipt.pin } }); expect((await accounts.login(target)).status).toBe(200); expect(await rows(a)).toHaveLength(2);
  });
  test('genuine refresh wins its earlier user-row wait, invalidates the old selected-session review, then a fresh review revokes the rotated session', async () => {
    const target = await f.actor('Fictional refresh-first admin', { organizationId: a.organizationId, role: 'admin' }), issued = await secondSession(target), prepared = await client.prepare(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] });
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let refreshPending, revokePending, open = false, refreshed;
    try {
      await control.query('BEGIN'); open = true; await control.query('SELECT u.id FROM public.users u JOIN public.organization_memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id WHERE u.id=$1 FOR UPDATE OF u,m', [target.userId]);
      refreshPending = accounts.refresh(issued); await observeRuntimeLock(observer, 'SELECT u.status AS user_status', 'normal_refresh_waits_before_selected_revoke');
      revokePending = client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()); expect((await revokePending).status).toBe(409); expect(await rows(a)).toEqual([]);
      await control.query('COMMIT'); open = false; refreshed = await refreshPending; expect(refreshed.status).toBe(200); expect((await revokePending).status).toBe(409);
      expect(await rows(a)).toEqual([]); expect((await f.json(refreshed.actor, '/api/auth/me')).status).toBe(200);
    } finally { if (open) await control.query('ROLLBACK'); await Promise.allSettled([refreshPending, revokePending].filter(Boolean)); observer.release(); control.release(); }
    await client.apply(a, 'revoke_sessions', target, { sessionIds: [refreshed.actor.session.sessionId] }); expect((await f.json(refreshed.actor, '/api/auth/me')).status).toBe(401); expect((await accounts.refresh(refreshed.actor)).status).toBe(403); expect(await rows(a)).toHaveLength(1);
  });
  test('selected-session revocation wins before an already validated real refresh and the waiting refresh cannot rotate revoked material', async () => {
    const target = await f.actor('Fictional revoke-first admin', { organizationId: a.organizationId, role: 'admin' }), issued = await secondSession(target), prepared = await client.prepare(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] });
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let refreshPending, revokePending, open = false;
    try {
      await control.query('BEGIN'); open = true; await control.query('LOCK TABLE public.' + TABLE + ' IN SHARE MODE');
      revokePending = client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()); await observeRuntimeLock(observer, 'canonical_enterprise_recovery_v1_commit', 'selected_revoke_waits_before_normal_refresh');
      expect(Number((await observer.query("SELECT count(*) AS count FROM pg_locks WHERE relation=$1::regclass AND mode='RowExclusiveLock' AND NOT granted", ['public.' + TABLE])).rows[0].count)).toBe(1);
      refreshPending = accounts.refresh(issued); await observeRuntimeLock(observer, 'SELECT u.status AS user_status', 'normal_refresh_waits_after_selected_revoke');
      await control.query('COMMIT'); open = false; expected(await revokePending, 201);
      const denied = await refreshPending; expect(denied.status).toBe(401); expect(denied.body.code).toBe('refresh_replay'); expect((await f.json(issued, '/api/auth/me')).status).toBe(401);
    } finally { if (open) await control.query('ROLLBACK'); await Promise.allSettled([refreshPending, revokePending].filter(Boolean)); observer.release(); control.release(); }
    expect((await f.json(target, '/api/auth/me')).status).toBe(200); expect((await accounts.login(target)).status).toBe(200); expect(await rows(a)).toHaveLength(1);
  });
  test('genuine logout wins its earlier session-row wait and recovery cannot adopt that prior effect; a new issued session is a fresh positive control', async () => {
    const target = await f.actor('Fictional logout-first admin', { organizationId: a.organizationId, role: 'admin' }), issued = await secondSession(target), prepared = await client.prepare(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] });
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let logoutPending, revokePending, open = false;
    try {
      await control.query('BEGIN'); open = true; await control.query('SELECT id FROM public.auth_sessions WHERE id=$1 FOR UPDATE', [issued.session.sessionId]);
      logoutPending = accounts.logout(issued); await observeRuntimeLock(observer, 'SELECT token.id AS token_id', 'normal_logout_waits_before_selected_revoke');
      revokePending = client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()); expect((await revokePending).status).toBe(409); expect(await rows(a)).toEqual([]);
      await control.query('COMMIT'); open = false; expect((await logoutPending).status).toBe(200); expect((await revokePending).status).toBe(409);
      expect(await rows(a)).toEqual([]); expect((await f.owner.query('SELECT status,revoke_reason FROM public.auth_sessions WHERE id=$1', [issued.session.sessionId])).rows[0]).toEqual({ status: 'revoked', revoke_reason: 'logout' });
    } finally { if (open) await control.query('ROLLBACK'); await Promise.allSettled([logoutPending, revokePending].filter(Boolean)); observer.release(); control.release(); }
    const fresh = await secondSession(target); await client.apply(a, 'revoke_sessions', target, { sessionIds: [fresh.session.sessionId] }); expect((await f.json(fresh, '/api/auth/me')).status).toBe(401); expect((await f.json(issued, '/api/auth/me')).status).toBe(401); expect(await rows(a)).toHaveLength(1);
  });
  test('session revocation during actual controlled cryptographic verification denies late completion without an assurance append, while a new issued session can step up', async () => {
    const target = await f.actor('Fictional late step-up target', { organizationId: a.organizationId, role: 'admin' }), issued = await secondSession(target), setup = await controlledAssurance(a); let pending;
    try {
      const prepared = await setup.assurance.prepareCompletion(issued, setup.material), before = await assuranceRows(a);
      expect(before.trust_revisions).toHaveLength(1); expect(before.policy_revisions).toHaveLength(1); expect(before.session_events).toHaveLength(1); expect(before.uses).toEqual([]);
      setup.hold(); pending = setup.assurance.post(issued, '/api/enterprise/assurance/complete', prepared.body, prepared.key); await awaitReached(setup.reached);
      await client.apply(a, 'revoke_sessions', target, { sessionIds: [issued.session.sessionId] }); setup.release(); expect((await pending).status).toBe(403);
      expect(await assuranceRows(a)).toEqual(before); expect(pendingControlledVerifications()).toBe(0); expect((await f.json(issued, '/api/auth/me')).status).toBe(401); expect((await f.json(target, '/api/auth/me')).status).toBe(200);
      const fresh = await secondSession(target); await setup.assurance.stepUp(fresh, setup.material); expect((await assuranceRows(a)).session_events).toHaveLength(3); expect(await rows(a)).toHaveLength(1);
    } finally { setup.restore(); if (pending) await pending.catch(() => {}); }
  });
  test('membership revocation wins while an assured operating packet awaits verification: no late294/293/292/290 effect; exact restore needs NEW grant and reviews', async () => {
    const world = await governed(a), setup = await controlledAssurance(a); let pending;
    try {
      const evidence = await setup.assurance.stepUp(world.executor, setup.material), packet = await setup.assurance.usePacket(world.executor, evidence, world.delegatedRequest);
      const preview = expected(await setup.assurance.post(world.executor, '/api/enterprise/assurance/execute/preview', packet), 200), committed = { ...packet, review: { ...preview.review, confirmed: true } }, key = crypto.randomUUID();
      const before = await assuranceRows(a), locationBefore = await f.json(a, '/api/enterprise/locations/' + world.location.locationId + '/history'); expect(locationBefore.status).toBe(200); expect(locationBefore.body.data.history).toHaveLength(2); expect(before.session_events).toHaveLength(2); expect(before.uses).toEqual([]);
      setup.hold(); pending = setup.assurance.post(world.executor, '/api/enterprise/assurance/execute/commit', committed, key); await awaitReached(setup.reached);
      const revoked = await client.apply(a, 'revoke_membership', world.executor); setup.release(); expect((await pending).status).toBe(403);
      expect(await assuranceRows(a)).toEqual(before); expect((await f.json(a, '/api/enterprise/locations/' + world.location.locationId + '/history')).body.data).toEqual(locationBefore.body.data);
      expect(await rows(a)).toHaveLength(1); expect(pendingControlledVerifications()).toBe(0);
      await client.apply(a, 'restore_membership', world.executor, { source: { kind: 'membership_revocation', pin: revoked.result.receipt.pin } });
      const fresh = await secondSession(world.executor), currentAssignment = expected(await f.json(fresh, '/api/enterprise/assignments/mine'), 200);
      const currentLocationReview = expected(await client.post(fresh, '/api/enterprise/locations/preview', world.approved.proposal.request), 200);
      const staleUse = { contract: assignments.USE, assignmentId: world.assignments.executor.assignmentId, expected: world.assignments.executor.pin,
        authorityBinding: currentAssignment.authority.binding, scope: world.assignments.executor.grant.scope, operation: world.approved.proposal.operation,
        request: { ...world.approved.proposal.request, review: { ...currentLocationReview.review, confirmed: true } } };
      expect(() => assignments.normalizeUse(staleUse)).not.toThrow(); expect((await client.post(fresh, '/api/enterprise/assignments/use', staleUse, crypto.randomUUID())).status).toBe(403);
      const oldRevoked = await assignmentTransition(a, { action: 'revoke', assignmentId: world.assignments.executor.assignmentId, expected: world.assignments.executor.pin, grant: null });
      const recovered = await client.apply(a, 'recover_assignment', fresh, { source: { kind: 'assignment', assignmentId: oldRevoked.assignmentId, expected: oldRevoked.pin, replacementAssignmentId: crypto.randomUUID(), expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 600000).toISOString() } });
      const nextWorld = { ...world, executor: fresh, assignments: { ...world.assignments, executor: recovered.result.receipt.upstreamReceipt } };
      const issued = (await delegation.apply(a, 'issue', null, await delegation.intent(nextWorld))).ticket, approved = (await delegation.apply(nextWorld.approvers[0], 'approve', issued)).ticket;
      const nextRequest = (await delegation.prepare(fresh, 'execute', approved)).committed, nextEvidence = await setup.assurance.stepUp(fresh, setup.material);
      await setup.assurance.execute(fresh, nextEvidence, nextRequest); expect((await assuranceRows(a)).uses).toHaveLength(1); expect(await rows(a)).toHaveLength(3);
    } finally { setup.restore(); if (pending) await pending.catch(() => {}); }
  });
  test('core own-session security remains available to all fixed roles without subscription or completed onboarding', async () => {
    const actors = [a]; for (const role of ['admin', 'member', 'viewer']) actors.push(await f.actor('Fictional core canceled ' + role, { organizationId: a.organizationId, role }));
    const sessions = []; for (const actor of actors) sessions.push(await secondSession(actor));
    await f.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.organizationId]);
    await f.owner.query("UPDATE public.organization_onboarding SET status='business_profile_required',active_business_profile_id=NULL,completed_at=NULL WHERE organization_id=$1", [a.organizationId]);
    for (let i = 0; i < actors.length; i++) {
      const actor = actors[i], other = sessions[i], applied = await client.apply(actor, 'revoke_sessions', actor, { sessionIds: [other.session.sessionId] });
      expect(applied.result.receipt.action).toBe('revoke_sessions'); expect((await f.json(actor, '/api/auth/me')).status).toBe(200); expect((await f.json(other, '/api/auth/me')).status).toBe(401);
      expect((await f.account(actor)).membership.role).toBe(actor.role);
    }
    expect(await rows(a)).toHaveLength(4); expect(await rows(b)).toEqual([]);
  });
  test('raw aliases own malformed bytes, exact current CSRF/query/key rules and Origin plus Cookie without appending audit', async () => {
    const target = await secondSession(a), prepared = await client.prepare(a, 'revoke_sessions', a, { sessionIds: [target.session.sessionId] }), key = crypto.randomUUID(), origin = 'http://localhost:3000';
    const before = await rows(a), paths = ['/api/enterprise/recovery/commit', '/API/ENTERPRISE/RECOVERY/COMMIT/'];
    for (const url of paths) {
      for (const body of ['{"contract":"x","contract":"y"}', '{"a":{"x":1,"x":2}}', Buffer.from([0x7b, 0xff, 0x7d])]) {
        const result = await f.json(a, url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'Idempotency-Key': key }, body });
        expect(result.status).toBe(400); expect(result.headers.get('cache-control')).toBe('no-store'); expect(result.headers.get('vary').toLowerCase()).toContain('cookie');
      }
      expect((await f.json(a, url, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'Idempotency-Key': key }, body: JSON.stringify(prepared.committed) })).status).toBe(415);
    }
    expect((await f.json(a, paths[0], { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Idempotency-Key': key }, body: '{}' })).status).toBe(415);
    expect((await f.json(a, paths[0], { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ ...prepared.committed, reason: 'x'.repeat(66000) }) })).status).toBe(413);
    expect((await f.json(a, paths[0], { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'forged', 'Idempotency-Key': key }, body: JSON.stringify(prepared.committed) })).status).toBe(403);
    expect((await client.post(a, paths[0], prepared.committed)).status).toBe(400);
    expect((await client.post(a, '/api/enterprise/recovery/preview', prepared.body, key)).status).toBe(400);
    expect((await client.post(a, paths[0] + '?scope=all', prepared.committed, key)).status).toBe(400);
    for (const suffix of ['?scope=all', '?beforeRevision=0', '?beforeRevision=1&beforeRevision=2']) expect((await f.json(a, '/api/enterprise/recovery/subjects/' + a.userId + '/history' + suffix)).status).toBe(400);
    expect(await rows(a)).toEqual(before);
    const good = await f.json(a, paths[1], { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'Idempotency-Key': key }, body: JSON.stringify(prepared.committed) });
    expect(good.status).toBe(201); expect(good.headers.get('vary').toLowerCase()).toContain('origin'); expect(good.headers.get('vary').toLowerCase()).toContain('cookie'); expect(await rows(a)).toHaveLength(1);
  });
  test('native runtime SQL refuses forged identity/GUC/CSRF and private helpers; two known company histories survive', async () => {
    const before = await recordedBoth(), other = await secondSession(a), prepared = await client.prepare(a, 'revoke_sessions', a, { sessionIds: [other.session.sessionId] }), runtime = await f.db.getPool().connect();
    const variants = [[b.organizationId, a.userId, a.role, a.session.sessionId, a.session.csrfToken], [a.organizationId, a.userId, 'viewer', a.session.sessionId, a.session.csrfToken], [a.organizationId, a.userId, a.role, b.session.sessionId, a.session.csrfToken], [a.organizationId, a.userId, a.role, a.session.sessionId, 'forged']];
    try {
      for (const principal of variants) {
        await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        try { await runtime.query("SELECT set_config('northstar.enterprise_recovery_company_id',$1,true),set_config('northstar.enterprise_assignment_company_id',$1,true)", [a.organizationId]); await expect(runtime.query('SELECT public.canonical_enterprise_recovery_v1_commit($1,$2,$3,$4,$5,$6,$7::jsonb)', [...principal, crypto.randomUUID(), prepared.committed])).rejects.toMatchObject({ code: '42501' }); }
        finally { await runtime.query('ROLLBACK'); }
      }
      await runtime.query("SELECT set_config('northstar.enterprise_recovery_company_id',$1,false)", [a.organizationId]); await expect(runtime.query('SELECT * FROM public.' + TABLE)).rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('SELECT public.canonical_enterprise_recovery_v1_subject($1,$2,FALSE)', [a.organizationId, a.userId])).rejects.toMatchObject({ code: '42501' });
    } finally { runtime.release(); }
    // Snapshot was before the new ordinary session. The two audit chains must
    // remain exact while that real session is intentionally additional.
    for (const actor of [a, b]) expect((await rows(actor)).map(row => row.id)).toEqual(before.find(group => group.organizationId === actor.organizationId).rows.filter(row => row.ledger === TABLE).map(row => row.id));
    await client.apply(a, 'revoke_sessions', a, { sessionIds: [other.session.sessionId] }); expect(await rows(a)).toHaveLength(2); expect(await rows(b)).toHaveLength(1);
  });
  test('owner immutable UPDATE DELETE and exact non-CASCADE TRUNCATE all execute original trigger and preserve positive rows', async () => {
    const before = await recordedBoth(), owner = await f.owner.connect();
    try {
      for (const sql of ['UPDATE public.' + TABLE + " SET reason='forbidden'", 'DELETE FROM public.' + TABLE, 'TRUNCATE public.' + TABLE]) {
        await owner.query('BEGIN'); try { await owner.query("SELECT set_config('northstar.enterprise_recovery_company_id',$1,true)", [a.organizationId]); await expect(owner.query(sql)).rejects.toMatchObject({ code: '42501', message: 'Access recovery history is immutable' }); } finally { await owner.query('ROLLBACK'); }
      }
    } finally { owner.release(); }
    expect(await guard.snapshot()).toEqual(before);
  });
  test('native17 catalogue and controlled18 NOT NULL/enforcement data remain explicitly separate evidence tiers', async () => {
    const validator = require('../../src/enterprise/recoveryDatabaseAuthority');
    const native = (await f.owner.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,(to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
      ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o) AS columns,
      ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.o) AS target_columns FROM pg_constraint c WHERE c.conrelid=$1::regclass`, ['public.' + TABLE])).rows;
    const columns = (await f.owner.query('SELECT attname,attnotnull FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum', ['public.' + TABLE])).rows;
    expect(native).toHaveLength(23); expect(columns).toHaveLength(25); expect(columns.filter(row => row.attnotnull)).toHaveLength(23); expect(() => validator.verifyConstraints(TABLE, native, 170010)).not.toThrow();
    const controlled = native.map(row => ({ ...row, conenforced: true, conperiod: false }));
    for (const column of columns.filter(row => row.attnotnull)) controlled.push({ contype: 'n', convalidated: true, condeferrable: false, condeferred: false, conenforced: true, conperiod: false, expression: null, target: null, target_columns: [], columns: [column.attname] });
    expect(controlled).toHaveLength(46); expect(() => validator.verifyConstraints(TABLE, controlled, 180006)).not.toThrow();
    for (const mutate of [rows => rows.pop(), rows => rows.push({ ...rows.at(-1) }), rows => { rows[0].conenforced = false; }, rows => { rows[0].conperiod = true; }, rows => { rows[0].convalidated = false; }, rows => { rows.at(-1).columns = ['unknown']; }, rows => { rows.find(row => row.contype === 'f').target_columns = ['id']; }, rows => { rows.at(-1).expression = 'true'; }]) {
      const changed = JSON.parse(JSON.stringify(controlled)); mutate(changed); expect(() => validator.verifyConstraints(TABLE, changed, 180006)).toThrow(/Access recovery/);
    }
  });
  test.each(['column-grant', 'nullability', 'default', 'check', 'foreign', 'partial-index', 'policy', 'trigger', 'function', 'security', 'inheritance'])('dedicated295 readiness rejects actual %s poison before privilege mutation and rollback restores known rows', async kind => {
    const before = await recordedBoth(), owner = await f.owner.connect(), q = value => '"' + value.replaceAll('"', '""') + '"';
    try {
      await owner.query('BEGIN');
      if (kind === 'column-grant') await owner.query('GRANT SELECT(reason) ON public.' + TABLE + ' TO ' + q(f.roles.runtime));
      if (kind === 'nullability') await owner.query('ALTER TABLE public.' + TABLE + ' ALTER COLUMN reason DROP NOT NULL');
      if (kind === 'default') await owner.query('ALTER TABLE public.' + TABLE + ' ALTER COLUMN recorded_at SET DEFAULT now()');
      if (kind === 'check') { const name = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='c' AND pg_get_expr(conbin,conrelid) LIKE '%subject_role%'", ['public.' + TABLE])).rows[0].conname; await owner.query('ALTER TABLE public.' + TABLE + ' DROP CONSTRAINT ' + q(name)); }
      if (kind === 'foreign') { const name = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='f' AND confrelid='public.organizations'::regclass", ['public.' + TABLE])).rows[0].conname; await owner.query('ALTER TABLE public.' + TABLE + ' DROP CONSTRAINT ' + q(name)); await owner.query('ALTER TABLE public.' + TABLE + ' ADD CONSTRAINT fixture_wrong_foreign FOREIGN KEY(organization_id) REFERENCES public.organizations(id) ON DELETE NO ACTION'); }
      if (kind === 'partial-index') await owner.query('CREATE INDEX recovery_fixture_partial ON public.' + TABLE + '(organization_id,id) WHERE revision>1');
      if (kind === 'policy') { await owner.query('DROP POLICY canonical_enterprise_recovery_v1_company ON public.' + TABLE); await owner.query('CREATE POLICY canonical_enterprise_recovery_v1_company ON public.' + TABLE + ' USING(TRUE) WITH CHECK(TRUE)'); }
      if (kind === 'trigger') await owner.query('ALTER TABLE public.' + TABLE + ' DISABLE TRIGGER canonical_enterprise_recovery_v1_immutable');
      if (kind === 'function') await owner.query("CREATE OR REPLACE FUNCTION public.canonical_enterprise_recovery_v1_immutable() RETURNS TRIGGER LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$BEGIN RETURN NULL; END$$");
      if (kind === 'security') await owner.query('ALTER FUNCTION public.canonical_enterprise_recovery_v1_immutable() SECURITY DEFINER');
      if (kind === 'inheritance') { await owner.query('CREATE TABLE public.recovery_fixture_empty_parent()'); await owner.query('ALTER TABLE public.' + TABLE + ' INHERIT public.recovery_fixture_empty_parent'); }
      const poisonedAcl = await guard.acl(owner); await expect(require('../../src/enterprise/recoveryDatabaseAuthority').grantAndVerify(owner, f.roles.runtime)).rejects.toThrow(/Access recovery/); expect(await guard.acl(owner)).toEqual(poisonedAcl);
    } finally { await owner.query('ROLLBACK'); owner.release(); }
    expect(await guard.snapshot()).toEqual(before);
    const restored = await f.owner.connect(); try { await restored.query('BEGIN'); await require('../../src/enterprise/recoveryDatabaseAuthority').grantAndVerify(restored, f.roles.runtime); await restored.query('COMMIT'); } finally { await restored.query('ROLLBACK'); restored.release(); }
    expect((await client.subject(a)).expected.revision).toBe(1); await unchangedBusinessAndPriorAudit(before);
  });
  test.each(['column', 'table', 'helper', 'public', 'unexpected-table', 'unexpected-function'])('canonical startup refuses committed %s ACL/object poison without repairing ACLs or changing histories/role attributes', async kind => {
    const before = await recordedBoth(), { Pool } = require('pg'), { roleUrl } = require('../helpers/m29-part1f-fixture'), pools = [], q = value => '"' + value.replaceAll('"', '""') + '"';
    const roleAttributes = async () => (await f.owner.query('SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=ANY($1::TEXT[]) ORDER BY rolname', [[f.roles.owner, f.roles.runtime]])).rows;
    const originalRoles = await roleAttributes(); let repair;
    try {
      if (kind === 'column') { repair = 'REVOKE SELECT(reason) ON public.' + TABLE + ' FROM ' + q(f.roles.runtime); await f.owner.query('GRANT SELECT(reason) ON public.' + TABLE + ' TO ' + q(f.roles.runtime)); }
      if (kind === 'table') { repair = 'REVOKE SELECT ON public.' + TABLE + ' FROM ' + q(f.roles.runtime); await f.owner.query('GRANT SELECT ON public.' + TABLE + ' TO ' + q(f.roles.runtime)); }
      if (kind === 'helper') { repair = 'REVOKE ALL ON FUNCTION public.canonical_enterprise_recovery_v1_subject(UUID,UUID,BOOLEAN) FROM ' + q(f.roles.runtime); await f.owner.query('GRANT EXECUTE ON FUNCTION public.canonical_enterprise_recovery_v1_subject(UUID,UUID,BOOLEAN) TO ' + q(f.roles.runtime)); }
      if (kind === 'public') { repair = 'REVOKE ALL ON FUNCTION public.canonical_enterprise_recovery_v1_read(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER) FROM PUBLIC'; await f.owner.query('GRANT EXECUTE ON FUNCTION public.canonical_enterprise_recovery_v1_read(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER) TO PUBLIC'); }
      if (kind === 'unexpected-table') { repair = 'DROP TABLE public.canonical_enterprise_recovery_fixture_unknown'; await f.owner.query('CREATE TABLE public.canonical_enterprise_recovery_fixture_unknown(id UUID)'); }
      if (kind === 'unexpected-function') { repair = 'DROP FUNCTION public.canonical_enterprise_recovery_v1_unknown()'; await f.owner.query('CREATE FUNCTION public.canonical_enterprise_recovery_v1_unknown() RETURNS INTEGER LANGUAGE SQL AS $$SELECT 1$$'); }
      const poisoned = await guard.acl(), fresh = new Pool({ connectionString: roleUrl(f.database.connectionString, f.roles.runtime), max: 1 }); pools.push(fresh);
      await expect(f.db.runMigrations({ pool: f.owner, runtimePool: fresh })).rejects.toThrow(/Access recovery/);
      expect(await guard.acl()).toEqual(poisoned); expect(await guard.snapshot()).toEqual(before); expect(await roleAttributes()).toEqual(originalRoles);
      await f.owner.query(repair); repair = null;
      const recovered = new Pool({ connectionString: roleUrl(f.database.connectionString, f.roles.runtime), max: 1 }); pools.push(recovered); await f.db.runMigrations({ pool: f.owner, runtimePool: recovered });
      expect((await client.subject(a)).expected.revision).toBe(1); await unchangedBusinessAndPriorAudit(before); expect(await roleAttributes()).toEqual(originalRoles);
    } finally { if (repair) await f.owner.query(repair); await Promise.all(pools.map(pool => pool.end())); }
  });
  test('actual256-session batch bound refuses before mutation, then a new bounded current review succeeds', async () => {
    const target = await f.actor('Fictional bounded recovery subject', { organizationId: a.organizationId, role: 'member' }), account = await f.account(target);
    await f.owner.query("INSERT INTO public.auth_sessions(id,user_id,organization_id,membership_id,access_expires_at,refresh_expires_at,csrf_token_hash) SELECT gen_random_uuid(),$1,$2,$3,clock_timestamp()+INTERVAL '15minutes',clock_timestamp()+INTERVAL '1day',repeat('a',64) FROM generate_series(1,257)", [target.userId, a.organizationId, account.membership.id]);
    const current = await client.subject(a, target); expect(current.sessionsTruncated).toBe(true); expect(current.sessions).toHaveLength(32);
    const prepared = await client.prepare(a, 'revoke_membership', target); await guard.settled(); const before = await guard.snapshot();
    const denied = await client.post(a, '/api/enterprise/recovery/commit', prepared.committed, crypto.randomUUID()); expect(denied.status).toBe(429); expect(await rows(a)).toEqual([]); await unchangedBusinessAndPriorAudit(before, [{ actor: a, result: denied, method: 'POST', path: '/api/enterprise/recovery/commit' }]);
    await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='fixture-bound-reduction' WHERE user_id=$1", [target.userId]);
    await client.apply(a, 'revoke_membership', target); expect(await rows(a)).toHaveLength(1); expect((await f.owner.query('SELECT status FROM public.organization_memberships WHERE user_id=$1', [target.userId])).rows[0].status).toBe('revoked'); expect((await f.json(target, '/api/auth/me')).status).toBe(401);
  });
  test('canonical one-active-refresh-per-session invariant prevents fabricating an unreachable512-active-refresh batch while exact review still works', async () => {
    const target = await f.actor('Fictional canonical refresh bound', { organizationId: a.organizationId, role: 'member' }); await guard.settled(); const before = await guard.snapshot();
    await expect(f.owner.query("INSERT INTO public.auth_refresh_tokens(session_id,family_id,token_hash,expires_at) SELECT $1,gen_random_uuid(),encode(sha256(convert_to(gen_random_uuid()::TEXT,'UTF8')),'hex'),clock_timestamp()+INTERVAL '1day' FROM generate_series(1,513)", [target.session.sessionId])).rejects.toMatchObject({ code: '23505', constraint: 'auth_refresh_tokens_one_active_per_session' });
    expect((await f.owner.query('SELECT count(*)::INTEGER AS count FROM public.auth_refresh_tokens WHERE session_id=$1', [target.session.sessionId])).rows[0].count).toBe(0); expect(await rows(a)).toEqual([]); expect(await guard.snapshot()).toEqual(before);
    await client.apply(a, 'revoke_membership', target); expect(await rows(a)).toHaveLength(1); expect((await f.json(target, '/api/auth/me')).status).toBe(401);
  });
  test('server-clock expired but never revoked assignment is a nonempty immutable source for a genuinely NEW current grant', async () => {
    const expiry = new Date(Math.floor(Date.now() / 1000) * 1000 + 3000).toISOString(), world = await recoverable(a, { live: true, expiresAt: expiry }), source = recoverySource(world);
    const early = await client.build(a, 'recover_assignment', world.recipient, { source }); expect((await client.post(a, '/api/enterprise/recovery/preview', early.body)).status).toBe(403);
    const delay = Date.parse(expiry) - Date.now() + 20; expect(delay).toBeGreaterThan(0); expect(delay).toBeLessThan(3100); await new Promise(resolve => setTimeout(resolve, delay));
    const recovered = await client.apply(a, 'recover_assignment', world.recipient, { source }); expect(recovered.result.receipt.upstreamReceipt.assignmentId).not.toBe(world.original.assignmentId);
    const old = expected(await f.json(a, '/api/enterprise/assignments/' + world.original.assignmentId + '/history'), 200); expect(old.history).toHaveLength(1); expect(old.history[0].state).toBe('granted'); expect(old.history[0].grant.expiresAt).toBe(expiry);
    expect((await useContext(world.recipient, recovered.result.receipt.upstreamReceipt)).status).toBe(200); expect(await rows(a)).toHaveLength(1);
  });
  test('current role revocation denies recovered-grant receipt acknowledgement and use without revoking unrelated fixed-role access', async () => {
    const world = await recoverable(), applied = await client.apply(a, 'recover_assignment', world.recipient, { source: recoverySource(world) }), before = await rows(a);
    await delegation.roleTransition(a, 'revoke', world.role.roleId, world.role.pin);
    expect((await client.post(a, '/api/enterprise/recovery/commit', applied.committed, applied.key)).status).toBe(403); expect((await useContext(world.recipient, applied.result.receipt.upstreamReceipt)).status).toBe(403); expect(await rows(a)).toEqual(before);
    expect((await f.json(world.recipient, '/api/auth/me')).status).toBe(200); const other = await secondSession(world.recipient); await client.apply(world.recipient, 'revoke_sessions', world.recipient, { sessionIds: [other.session.sessionId] }); expect(await rows(a)).toHaveLength(2);
  });
});
