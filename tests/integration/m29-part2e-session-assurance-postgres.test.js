'use strict';
const crypto = require('node:crypto'), path = require('node:path'), fs = require('node:fs');
const c = require('../../src/enterprise/assuranceContract');
const { createAssuranceAdapterRegistry } = require('../../src/enterprise/assuranceAdapter');
const { createControlledMaterial, pendingControlledVerifications } = require('../helpers/m29-part2e-controlled-adapter');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createAssuranceClient } = require('../helpers/m29-part2e-assurance-client');
const { createDelegationClient } = require('../helpers/m29-part2d-delegation-client');
const { provisionDurableSession } = require('../helpers/account-session-fixture');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const T = 'canonical_enterprise_assurance_trust_revisions_v1', P = 'canonical_enterprise_assurance_policy_revisions_v1', E = 'canonical_enterprise_assurance_session_events_v1', U = 'canonical_enterprise_assurance_uses_v1';
const BASE = path.resolve(__dirname, '../..'), quote = value => '"' + value.replaceAll('"', '""') + '"';
actual('Mission29 2E real restricted PostgreSQL and canonical assurance HTTP', () => {
  let f, registry, client, delegation, a, b, materialA, materialB, priorRegistry, app, verificationHook;
  let baselineAcl, priorCaseRows = [];
  const knownCompanies = [], caseBoundaries = [], ledgerTables = [T, P, E, U, 'canonical_enterprise_location_revisions_v1', 'canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_delegation_revisions_v1', 'canonical_enterprise_assignment_fences_v1', 'organizations', 'canonical_business_profiles', 'users', 'organization_memberships', 'auth_sessions', 'subscriptions', 'workforce_profiles', 'canonical_operations', 'canonical_customers', 'canonical_opportunities', 'canonical_estimates', 'notification_preferences', 'organization_account_preferences', 'audit_logs'];
  const clone = value => JSON.parse(JSON.stringify(value));
  const factsFor = assertion => ({ authenticatedAt: assertion.payload.authenticatedAt, expiresAt: assertion.payload.expiresAt, federated: assertion.payload.federated, factorKinds: assertion.payload.factorKinds });
  const principal = actor => [actor.organizationId, actor.userId, actor.role, actor.session.sessionId, actor.session.csrfToken];
  async function additional(owner, role = 'admin') {
    const userId = crypto.randomUUID(); await f.owner.query('INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,$3,$4,\'fixture-only\',$5,\'active\')', [userId, owner.organizationId, 'Controlled assurance actor', userId + '@example.test', role]);
    const session = await provisionDurableSession(f.owner, { organizationId: owner.organizationId, userId, role }); return { organizationId: owner.organizationId, userId, role, session };
  }
  async function simultaneousSession(actor) {
    const credentials = require('../../src/auth/credentials'), account = await f.account(actor), sessionId = crypto.randomUUID(), csrfToken = crypto.randomBytes(32).toString('base64url');
    await f.owner.query('INSERT INTO public.auth_sessions(id,user_id,organization_id,membership_id,access_expires_at,refresh_expires_at,csrf_token_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [sessionId, actor.userId, actor.organizationId, account.membership.id, new Date(Date.now() + 900000), new Date(Date.now() + 86400000), credentials.hashToken(csrfToken)]);
    const cookie = credentials.ACCESS_COOKIE + '=' + encodeURIComponent(credentials.signAccess(actor.userId, sessionId)) + '; ' + credentials.CSRF_COOKIE + '=' + encodeURIComponent(csrfToken);
    return { ...actor, session: { sessionId, csrfToken, headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken } } };
  }
  // Safe known-row snapshot: no pads, assertions, nonces or bridge packets.
  async function stored(actor, table) {
    const dbClient = await f.owner.connect();
    try { await dbClient.query('BEGIN READ ONLY'); await dbClient.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true)", [actor.organizationId]);
      return (await dbClient.query(`SELECT id,${table === U ? "'use'::TEXT" : table === P ? 'state' : table === T ? "'trust'::TEXT" : 'kind'} AS state,
        pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.to_jsonb(r)::TEXT,'UTF8')),'hex') AS raw_row_sha256 FROM public.${table} r WHERE organization_id=$1 ORDER BY recorded_at,id`, [actor.organizationId])).rows;
    } finally { await dbClient.query('ROLLBACK'); dbClient.release(); }
  }
  async function configure(owner, material, changes = {}) { registry.install(material.adapter); const trust = await material.installTrust(f.owner, owner.organizationId); const policy = await client.policy(owner, material, null, changes); return { trust, policy }; }
  async function aclSnapshot(connection = f.owner) {
    // Catalogue only: no trust row, opaque assertion or ephemeral MAC values.
    return (await connection.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[])
      UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_assurance_v1_%' ORDER BY kind,identity`, [[T, P, E, U]])).rows;
  }
  async function waitLock(observer, pid) {
    const deadline = Date.now() + 1250;
    while (Date.now() < deadline) { const row = (await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0]; if (row?.wait_event_type === 'Lock') return; await new Promise(resolve => setTimeout(resolve, 8)); }
    throw new Error('Controlled runtime lock was not observed within the bounded fixture window');
  }
  async function stableCaseAcl() {
    // NULL and{} both mean no explicit column grants. Preserve literal table
    // and function ACLs; every actual column grant remains visible and fails.
    return (await aclSnapshot()).map(row => row.kind === 'column' && row.acl === '{}' ? { ...row, acl: '' } : row);
  }
  async function scopedCaseRows() {
    const connection = await f.owner.connect(), result = [];
    try {
      await connection.query('BEGIN READ ONLY');
      for (const organizationId of knownCompanies) {
        await connection.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true),set_config('northstar.enterprise_company_id',$1,true),set_config('northstar.enterprise_role_company_id',$1,true),set_config('northstar.enterprise_assignment_company_id',$1,true),set_config('northstar.enterprise_delegation_company_id',$1,true)", [organizationId]);
        const sql = ledgerTables.map(table => {
          const id = table.endsWith('_fences_v1') || table === 'organization_account_preferences' ? 'organization_id' : 'id', scope = table === 'organizations' ? 'id' : 'organization_id';
          const value = ['users', 'organization_memberships', 'auth_sessions'].includes(table) ? "pg_catalog.jsonb_build_object('row',pg_catalog.to_jsonb(r),'xmin',r.xmin::TEXT)" : 'pg_catalog.to_jsonb(r)';
          return "SELECT '" + table + "'::TEXT AS ledger," + id + " AS id,pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(" + value + "::TEXT,'UTF8')),'hex') AS row_version_sha256 FROM public." + table + ' r WHERE ' + scope + '=$1';
        }).join(' UNION ALL ');
        result.push({ organizationId, rows: (await connection.query(sql + ' ORDER BY ledger,id', [organizationId])).rows });
      }
      return result;
    } finally { await connection.query('ROLLBACK');connection.release(); }
  }
  function noBorrowedClients() {
    for (const pool of [f.owner, f.db.getPool()]) { expect(pool.waitingCount).toBe(0);expect(pool.totalCount).toBe(pool.idleCount); }
  }
  async function settledCaseWork() {
    // Request-completion audit persistence is asynchronous in the accepted
    // server. Drain it naturally within2s; do not cancel it or clear a queue.
    const deadline = Date.now() + 2000, idle = () => pendingControlledVerifications() === 0 && [f.owner, f.db.getPool()].every(pool => pool.waitingCount === 0 && pool.totalCount === pool.idleCount);
    while (!idle() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    expect(pendingControlledVerifications()).toBe(0);noBorrowedClients();
    // Each observer uses the SAME role it observes, so pg_stat_activity does
    // not hide another role's state and falsely prove quiescence.
    for (const pool of [f.owner, f.db.getPool()]) {
      const count = (await pool.query("SELECT count(*)::INTEGER AS count FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND backend_type='client backend' AND pid<>pg_backend_pid() AND state<>'idle'")).rows[0].count;
      expect(count).toBe(0);
    }
    noBorrowedClients();
  }
  async function operated(owner) {
    const executor = await additional(owner), approver = await additional(owner), role = await delegation.activeRole(owner), location = await f.location(owner, 'Controlled assured source');
    const world = { owner, executor, approvers: [approver], role, location, target: location, assignments: {
      owner: await delegation.assign(owner, owner, role), executor: await delegation.assign(owner, executor, role), approvers: [await delegation.assign(owner, approver, role)] } };
    const issued = (await delegation.apply(owner, 'issue', null, await delegation.intent(world))).ticket, approved = (await delegation.apply(approver, 'approve', issued)).ticket;
    const ready = await delegation.prepare(executor, 'execute', approved); return { ...world, approved, delegatedRequest: ready.committed };
  }
  // Same bounded real provisioning lifecycle as accepted2C/2D. Expensive cold
  // schema startup is separate from the unchanged15s operation/test-body gate.
  beforeAll(async () => {
    f = await createEnterpriseUiFixture();app = require('../../src/server').app;baselineAcl = await stableCaseAcl();expect(baselineAcl).toHaveLength(108);
  }, 240000);
  afterAll(async () => {
    if (!f) return;
    try {
      await settledCaseWork();
      for (const table of [T, P, E, U]) expect(priorCaseRows.flatMap(group => group.rows).filter(row => row.ledger === table).length).toBeGreaterThan(0);
    } finally {
      try { await f.close(); }
      finally {
        if (process.env.M29_PART2E_CASE_PROOF) {
          const output = process.env.M29_PART2E_CASE_PROOF;expect(path.isAbsolute(output)).toBe(true);expect(path.basename(output)).toMatch(/^m29-part2e-[a-z0-9-]+\.json$/);
          fs.writeFileSync(output, JSON.stringify({ independent: false, actualDisposablePostgres: true, suiteOwnedProvisioning: true, startupBudgetMs: 240000, teardownBudgetMs: 180000, testBodyBudgetMs: 15000, pendingControlledVerifications: pendingControlledVerifications(), companies: knownCompanies.length, scopedTables: ledgerTables.length, builtinRowHashesIndependentOfPoisonedFunctions: true, privateRowBodiesCaptured: false, columnAclNullAndEmptyMeanNoExplicitGrants: true, priorCaseRowsSha256: crypto.createHash('sha256').update(JSON.stringify(priorCaseRows)).digest('hex'), caseBoundaries }, null, 2) + '\n', { flag: 'wx' });
        }
        f = null;
      }
    }
  }, 180000);
  beforeEach(async () => {
    await settledCaseWork();expect(await scopedCaseRows()).toEqual(priorCaseRows);expect(await stableCaseAcl()).toEqual(baselineAcl);noBorrowedClients();
    verificationHook = null;
    priorRegistry = { present: Object.hasOwn(app.locals, 'enterpriseAssuranceAdapters'), value: app.locals.enterpriseAssuranceAdapters };
    registry = createAssuranceAdapterRegistry(); app.locals.enterpriseAssuranceAdapters = registry;
    client = createAssuranceClient(f.json), delegation = createDelegationClient(f.json);
    a = await f.actor('Controlled assurance private A'); b = await f.actor('Controlled assurance private B');
    knownCompanies.push(a.organizationId, b.organizationId);
    const description = id => ({ contract: c.ADAPTER, adapterId: id, adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-enterprise-controlled', tier: c.TIER });
    materialA = createControlledMaterial({ description: description('controlled-a'), beforeVerify: async info => { if (verificationHook) await verificationHook(info); } }); materialB = createControlledMaterial({ description: description('controlled-b') });
  });
  afterEach(async () => {
    try {
      expect(f.outbound).toEqual([]);await settledCaseWork();expect(await stableCaseAcl()).toEqual(baselineAcl);
      const current = await scopedCaseRows();expect(current.slice(0, priorCaseRows.length)).toEqual(priorCaseRows);noBorrowedClients();
      caseBoundaries.push({ case: expect.getState().currentTestName, previousCompaniesCompared: priorCaseRows.length, previousNonemptyRowsCompared: priorCaseRows.reduce((total, group) => total + group.rows.length, 0), exactPriorRowsPreserved: true, exactAclRecords: baselineAcl.length, pendingVerifications: 0, borrowedOwnerClients: 0, borrowedRuntimeClients: 0 });priorCaseRows = current;
    } finally {
      if (app && priorRegistry) { if (priorRegistry.present) app.locals.enterpriseAssuranceAdapters = priorRegistry.value; else delete app.locals.enterpriseAssuranceAdapters; }
      verificationHook = null;
    }
  });
  test('all291 exact migration checksums and private default-empty trust preserve safe own-session access without fabricated assurance', async () => {
    const history = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(history).toHaveLength(291); expect(history.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql'); expect(history.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(BASE, 'migrations')).map(row => [row.file, row.digest]));
    const status = await client.session(a); expect(status.status).toBe('unconfigured'); expect(status.adapterAvailable).toBe(false); expect(status.providerFederationDemonstrated).toBe(false); expect(status.authorization).toBe('not_evaluated');
    const runtime = await f.db.getPool().connect(); try { for (const table of [T, P, E, U]) await expect(runtime.query('SELECT * FROM public.' + table)).rejects.toMatchObject({ code: '42501' }); } finally { runtime.release(); }
    expect(await stored(a, T)).toEqual([]); const account = await f.json(a, '/api/auth/me'); expect(account.status).toBe(200);
  });
  test('exact controlled policy/challenge/real signed completion persist known nonempty both-company histories and recover only identical receipt', async () => {
    await configure(a, materialA); await configure(b, materialB);
    const proofA = await client.stepUp(a, materialA), proofB = await client.stepUp(b, materialB);
    expect((await stored(a, T)).length).toBe(1); expect((await stored(b, T)).length).toBe(1); expect((await stored(a, P)).length).toBe(1); expect((await stored(b, P)).length).toBe(1);
    const before = [await stored(a, E), await stored(b, E)]; expect(before.map(rows => rows.length)).toEqual([2, 2]); expect(before[0].at(-1).id).toBe(proofA.result.receipt.pin.id); expect(before[1].at(-1).id).toBe(proofB.result.receipt.pin.id);
    const recovered = await client.post(a, '/api/enterprise/assurance/complete', proofA.body, proofA.key); expect(recovered.status).toBe(200); expect(recovered.body.data.receipt).toEqual(proofA.result.receipt);
    expect([await stored(a, E), await stored(b, E)]).toEqual(before); expect((await client.session(a)).status).toBe('step_up_required');
  });
  test('actual assurance→293→292→290 composition keeps each confirmation, appends once, and current recovery repeats no effect', async () => {
    await configure(a, materialA); const world = await operated(a), proof = await client.stepUp(world.executor, materialA);
    const executed = await client.execute(world.executor, proof, world.delegatedRequest); expect(executed.result.operationExecuted).toBe(true); expect(executed.result.receipt.evidenceTier).toBe(c.TIER);
    const before = await stored(a, U); expect(before).toHaveLength(1); expect(before[0].id).toBe(executed.result.receipt.id);
    const recovered = await client.post(world.executor, '/api/enterprise/assurance/execute/commit', executed.committed, executed.key); expect(recovered.status).toBe(200); expect(recovered.body.data.receipt).toEqual(executed.result.receipt); expect(await stored(a, U)).toEqual(before); expect(await stored(b, U)).toEqual([]);
  });
  test.each(['member', 'viewer'])('core own-session step-up remains available to %s without granting an operating role', async role => {
    await configure(a, materialA); const actor = await additional(a, role), proof = await client.stepUp(actor, materialA);
    expect(proof.result.receipt.kind).toBe('evidence'); expect((await f.json(actor, '/api/enterprise/assurance/policy')).status).toBe(403);
    expect((await client.post(actor, '/api/enterprise/assurance/execute/commit', {}, crypto.randomUUID())).status).toBe(403);
    expect((await f.json(actor, '/api/auth/me')).body.account.membership.role).toBe(role);
  });
  test('assurance policy and step-up are core security, not a premium or active-subscription gate', async () => {
    await f.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.organizationId]);
    await configure(a, materialA); expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence'); expect((await f.json(a, '/api/auth/me')).status).toBe(200);
  });
  test.each(['signature', 'nonce', 'future-authentication', 'factor-shortfall', 'federation-shortfall'])('actual HTTP refuses %s evidence and keeps the open challenge unchanged', async kind => {
    await configure(a, materialA);
    const changes = kind === 'future-authentication' ? { authenticatedAt: new Date(Date.now() + 1000).toISOString() } : kind === 'factor-shortfall' ? { factorKinds: ['possession'] } : kind === 'federation-shortfall' ? { federated: false } : {};
    const prepared = await client.prepareCompletion(a, materialA, changes), body = clone(prepared.body);
    if (kind === 'signature') body.assertion.signature = (body.assertion.signature[0] === 'A' ? 'B' : 'A') + body.assertion.signature.slice(1);
    if (kind === 'nonce') { const changed = clone(prepared.issued.result.challenge); changed.nonce = crypto.randomUUID(); body.assertion = materialA.sign(changed); }
    const before = await stored(a, E); expect(before).toHaveLength(1);
    expect((await client.post(a, '/api/enterprise/assurance/complete', body, prepared.key)).status).toBe(403); expect(await stored(a, E)).toEqual(before);
  });
  test('another company, actor or simultaneous session cannot adopt a valid challenge or acknowledgement', async () => {
    await configure(a, materialA); await configure(b, materialB); const prepared = await client.prepareCompletion(a, materialA), other = await additional(a);
    const second = await simultaneousSession(a);
    for (const actor of [b, other, second]) {
      const current = await client.session(actor), body = { ...prepared.body, policyPin: current.policy.pin, trustPin: current.trust.pin, authorityBinding: current.authority.binding };
      expect(current.evidence).toEqual([]);
      expect((await client.post(actor, '/api/enterprise/assurance/complete', body, crypto.randomUUID())).status).toBe(403);
    }
    expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(201); expect(await stored(b, E)).toEqual([]);
  });
  test('real signed acknowledgement and SQL verified/GUC labels cannot fabricate an assured-use receipt without the private bridge', async () => {
    await configure(a, materialA); const world = await operated(a), proof = await client.stepUp(world.executor, materialA), packet = await client.usePacket(world.executor, proof, world.delegatedRequest);
    const preview = await client.post(world.executor, '/api/enterprise/assurance/execute/preview', packet); expect(preview.status).toBe(200);
    const body = { ...packet, review: { ...preview.body.data.review, confirmed: true } }, runtime = await f.db.getPool().connect(), before = await stored(a, U);
    try {
      await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await runtime.query("SELECT set_config('northstar.enterprise_assurance_verified','true',true),set_config('northstar.enterprise_assurance_company_id',$1,true)", [a.organizationId]);
      await expect(runtime.query('SELECT public.canonical_enterprise_assurance_v1_execute($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)', [...principal(world.executor), crypto.randomUUID(), body, factsFor(proof.assertion), '0'.repeat(64)])).rejects.toMatchObject({ code: '42501', message: 'Trusted assurance verification unavailable' });
    } finally { await runtime.query('ROLLBACK'); runtime.release(); }
    expect(await stored(a, U)).toEqual(before); expect(before).toHaveLength(0); expect((await client.execute(world.executor, proof, world.delegatedRequest)).result.operationExecuted).toBe(true);
  });
  test('direct runtime completion with supplied true claims also needs a genuine private-key MAC, not a public context digest', async () => {
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA), runtime = await f.db.getPool().connect(), before = await stored(a, E);
    try {
      const context = (await runtime.query('SELECT public.canonical_enterprise_assurance_v1_verification_context($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) result', [...principal(a), 'complete', prepared.key, prepared.body, factsFor(prepared.assertion)])).rows[0].result;
      expect(context.authorization).toBe('not_evaluated');
      await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await expect(runtime.query('SELECT public.canonical_enterprise_assurance_v1_complete($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)', [...principal(a), prepared.key, prepared.body, factsFor(prepared.assertion), crypto.createHash('sha256').update(context.bridgeDocument).digest('hex')])).rejects.toMatchObject({ code: '42501', message: 'Trusted assurance verification unavailable' });
    } finally { await runtime.query('ROLLBACK'); runtime.release(); }
    expect(await stored(a, E)).toEqual(before); expect(before).toHaveLength(1);
  });
  test('private helpers, pad columns and direct owner history mutations are denied with nonempty positive controls', async () => {
    await configure(a, materialA); const world = await operated(a), proof = await client.stepUp(world.executor, materialA); await client.execute(world.executor, proof, world.delegatedRequest);
    const before = await Promise.all([T, P, E, U].map(table => stored(a, table))); expect(before.map(rows => rows.length)).toEqual([1, 1, 2, 1]);
    const runtime = await f.db.getPool().connect(); try {
      await runtime.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,false)", [a.organizationId]);
      await expect(runtime.query('SELECT inner_pad,outer_pad FROM public.' + T)).rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query("SELECT public.canonical_enterprise_assurance_v1_hmac(decode(repeat('36',64),'hex'),decode(repeat('5c',64),'hex'),'public-only-negative')")).rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('TRUNCATE ' + [T, P, E, U].map(table => 'public.' + table).join(','))).rejects.toMatchObject({ code: '42501' });
    } finally { runtime.release(); }
    for (const query of ['UPDATE public.' + T + ' SET enabled=enabled', 'DELETE FROM public.' + E, 'TRUNCATE ' + [T, P, E, U].map(table => 'public.' + table).join(',')]) {
      const owner = await f.owner.connect();try { await owner.query('BEGIN'); await owner.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true)", [a.organizationId]); await expect(owner.query(query)).rejects.toMatchObject({ code: '42501' }); } finally { await owner.query('ROLLBACK'); owner.release(); }
    }
    expect(await Promise.all([T, P, E, U].map(table => stored(a, table)))).toEqual(before);
  });
  test('policy and persisted trust ABA restoration create new pins and never revive old evidence', async () => {
    await configure(a, materialA); const proof = await client.stepUp(a, materialA), before = await stored(a, E);
    await client.policy(a, materialA, null, { maxAuthenticationAgeSeconds: 30 });
    await client.policy(a, materialA); expect((await client.post(a, '/api/enterprise/assurance/complete', proof.body, proof.key)).status).toBe(409);
    const fresh = await client.stepUp(a, materialA); await materialA.installTrust(f.owner, a.organizationId, { enabled: false }); await materialA.installTrust(f.owner, a.organizationId);
    expect((await client.post(a, '/api/enterprise/assurance/complete', fresh.body, fresh.key)).status).toBe(503);
    expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence'); expect((await stored(a, E)).slice(0, 2)).toEqual(before);
  });
  test('same-session ordinary requests preserve tuple evidence; committed identity tuple ABA requires fresh step-up', async () => {
    await configure(a, materialA); const proof = await client.stepUp(a, materialA), stable = (await client.session(a)).authority.binding;
    for (let i = 0; i < 3; i++) { expect((await f.json(a, '/api/auth/me')).status).toBe(200); expect((await client.session(a)).authority.binding).toBe(stable); }
    await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='controlled-only-aba' WHERE id=$1", [a.session.sessionId]);
    expect((await f.json(a, '/api/enterprise/assurance/session')).status).toBe(401);
    await f.owner.query("UPDATE public.auth_sessions SET status='active',revoked_at=NULL,revoke_reason=NULL WHERE id=$1", [a.session.sessionId]);
    expect((await client.session(a)).authority.binding === stable).toBe(false); expect((await client.post(a, '/api/enterprise/assurance/complete', proof.body, proof.key)).status).toBe(409);
    expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence');
  });
  test('changed actual Ed25519 material with the same bridge identity fails old persisted trust after a fresh capture', async () => {
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA), replacement = materialA.changedVerificationKey();registry.install(replacement.adapter);
    const replacedBody = { ...prepared.body, assertion: replacement.sign(prepared.issued.result.challenge) };
    expect((await client.post(a, '/api/enterprise/assurance/complete', replacedBody, prepared.key)).status).toBe(403); expect((await stored(a, E)).length).toBe(1);
    await replacement.installTrust(f.owner, a.organizationId); expect((await client.post(a, '/api/enterprise/assurance/complete', replacedBody, prepared.key)).status).toBe(503);
    expect((await client.stepUp(a, replacement)).result.receipt.kind).toBe('evidence');
  });
  test('policy change while the actual adapter awaits denies completion without a late append and fresh current proof recovers', async () => {
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA); let release, observed; const seen = new Promise(resolve => { observed = resolve; }), gate = new Promise(resolve => { release = resolve; });
    verificationHook = async () => { observed(); await gate; }; const pending = client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key); await seen;
    await client.policy(a, materialA, null, { maxAuthenticationAgeSeconds: 30 }); release(); expect((await pending).status).toBe(409); verificationHook = null;
    expect((await stored(a, E)).length).toBe(1); expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence');
  });
  test('registry removal/restoration during a genuine pending HTTP verification cannot append or execute later', async () => {
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA); let release, observed; const seen = new Promise(resolve => { observed = resolve; }), gate = new Promise(resolve => { release = resolve; });
    verificationHook = async () => { observed(); await gate; }; const pending = client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key); await seen; registry.remove(materialA.descriptor.adapterId);registry.install(materialA.adapter);release();expect((await pending).status).toBe(503);verificationHook = null;
    expect((await stored(a, E)).length).toBe(1); expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(201);
  });
  test('actual concurrent policy CAS and exact completed-key recovery have one attributable append', async () => {
    registry.install(materialA.adapter); await materialA.installTrust(f.owner, a.organizationId);
    const prepared = await client.preparePolicy(a, materialA), keys = [crypto.randomUUID(), crypto.randomUUID()];
    const changes = await Promise.all(keys.map(key => client.post(a, '/api/enterprise/assurance/policy/commit', prepared.committed, key)));
    expect(changes.map(row => row.status).sort()).toEqual([201, 409]); expect((await stored(a, P)).length).toBe(1);
    const next = await client.preparePolicy(a, materialA, null, { maxAuthenticationAgeSeconds: 30 }), key = crypto.randomUUID();
    const recovered = await Promise.all([client.post(a, '/api/enterprise/assurance/policy/commit', next.committed, key), client.post(a, '/api/enterprise/assurance/policy/commit', next.committed, key)]);
    expect(recovered.map(row => row.status).sort()).toEqual([200, 201]); expect(recovered[0].body.data.receipt).toEqual(recovered[1].body.data.receipt); expect((await stored(a, P)).length).toBe(2);
  });
  test('explicit policy disable and restoration preserve history and safe access without reviving old challenge pins', async () => {
    await configure(a, materialA);const prepared = await client.prepareCompletion(a, materialA), current = await client.session(a), body = { contract: c.POLICY, action: 'disable', expected: current.policy.pin, definition: null, authorityBinding: current.authority.binding, reason: 'Explicit controlled policy stop' };
    const preview = await client.post(a, '/api/enterprise/assurance/policy/preview', body);expect(preview.status).toBe(200);const committed = { ...body, review: { ...preview.body.data.review, confirmed: true } }, key = crypto.randomUUID();
    expect((await client.post(a, '/api/enterprise/assurance/policy/commit', committed, key)).status).toBe(201);expect((await client.session(a)).status).toBe('policy_disabled');expect((await stored(a, P)).map(row => row.state)).toEqual(['active', 'disabled']);
    expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(409);
    const disabled = await client.session(a);expect((await client.post(a, '/api/enterprise/assurance/complete', { ...prepared.body, policyPin: disabled.policy.pin }, prepared.key)).status).toBe(503);expect((await stored(a, E)).length).toBe(1);expect((await f.json(a, '/api/auth/me')).status).toBe(200);
    await client.policy(a, materialA);expect((await stored(a, P)).map(row => row.state)).toEqual(['active', 'disabled', 'active']);expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(409);
    expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence');expect((await stored(a, E)).length).toBe(3);
  });
  test('every own-session role receives minimal policy discovery; only authorized policy/history expose the real review note', async () => {
    const noteA = 'Controlled administrator-only review note A', noteB = 'Controlled administrator-only review note B';
    async function annotated(owner, material, reason) {
      registry.install(material.adapter);await material.installTrust(f.owner, owner.organizationId);const prepared = await client.preparePolicy(owner, material), body = { ...prepared.body, reason }, preview = await client.post(owner, '/api/enterprise/assurance/policy/preview', body);expect(preview.status).toBe(200);
      expect((await client.post(owner, '/api/enterprise/assurance/policy/commit', { ...body, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID())).status).toBe(201);
    }
    await annotated(a, materialA, noteA);await annotated(b, materialB, noteB);const actors = [a, await additional(a, 'admin'), await additional(a, 'member'), await additional(a, 'viewer')];
    for (const actor of actors) {
      const own = await client.session(actor);expect(Object.keys(own.policy).sort()).toEqual(['appliesToExistingV1Consumers', 'authorization', 'definition', 'pin', 'state']);expect(own.policy.definition.requirements.minimumFactors).toBe(2);expect(JSON.stringify(own).includes(noteA)).toBe(false);expect(JSON.stringify(own).includes(noteB)).toBe(false);
      expect((await client.stepUp(actor, materialA)).result.receipt.kind).toBe('evidence');const privileged = actor.role === 'owner' || actor.role === 'admin';
      for (const route of ['/api/enterprise/assurance/policy', '/api/enterprise/assurance/policy/history']) { const result = await f.json(actor, route);expect(result.status).toBe(privileged ? 200 : 403);if (privileged) { const projection = route.endsWith('/history') ? result.body.data.history[0] : result.body.data.policy;expect(projection.reason).toBe(noteA);expect(projection.actorUserId).toBe(a.userId);expect(projection.recordedAt).toBeDefined();expect(JSON.stringify(result.body).includes(noteB)).toBe(false); } }
    }
    const foreign = await f.json(b, '/api/enterprise/assurance/policy');expect(foreign.status).toBe(200);expect(foreign.body.data.policy.reason).toBe(noteB);expect(JSON.stringify(foreign.body).includes(noteA)).toBe(false);
    const admin = actors[1], read = await client.session(admin), body = { contract: c.POLICY, action: 'disable', expected: read.policy.pin, definition: null, authorityBinding: read.authority.binding, reason: 'Admin cannot acquire owner management' };
    expect((await client.post(admin, '/api/enterprise/assurance/policy/preview', body)).status).toBe(403);const runtime = await f.db.getPool().connect();try { await expect(runtime.query('SELECT public.canonical_enterprise_assurance_v1_policy_preview($1,$2,$3,$4,$5,$6::jsonb)', [...principal(admin), body])).rejects.toMatchObject({ code: '42501' }); } finally { runtime.release(); }
    expect((await stored(a, P)).length).toBe(1);expect((await stored(b, P)).length).toBe(1);
  });
  test('three-factor non-federated policy and exact authentication age use signed facts without inferring a human assurance level', async () => {
    await configure(a, materialA, { minimumFactors: 3, requireFederation: false, maxAuthenticationAgeSeconds: 2 });const prepared = await client.prepareCompletion(a, materialA, { federated: false });
    expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(403);const facts = ['inherence', 'knowledge', 'possession'], assertion = materialA.sign(prepared.issued.result.challenge, { federated: false, factorKinds: facts, authenticatedAt: new Date().toISOString() });
    const completed = await client.post(a, '/api/enterprise/assurance/complete', { ...prepared.body, assertion }, prepared.key);expect(completed.status).toBe(201);expect(completed.body.data.receipt.facts.factorKinds).toEqual(facts);expect(completed.body.data.receipt.facts.federated).toBe(false);
    const stale = await client.prepareCompletion(a, materialA, { federated: false, factorKinds: facts, authenticatedAt: new Date(Date.now() - 3000).toISOString() });expect((await client.post(a, '/api/enterprise/assurance/complete', stale.body, stale.key)).status).toBe(403);expect((await stored(a, E)).length).toBe(3);
    const fresh = materialA.sign(stale.issued.result.challenge, { federated: false, factorKinds: facts, authenticatedAt: new Date().toISOString() });expect((await client.post(a, '/api/enterprise/assurance/complete', { ...stale.body, assertion: fresh }, stale.key)).status).toBe(201);expect((await stored(a, E)).length).toBe(4);
  });
  test('actual challenge and completion same-key concurrency recover one nonce and one immutable evidence row', async () => {
    await configure(a, materialA); const issued = await client.challenge(a);
    const recovery = await Promise.all([client.post(a, '/api/enterprise/assurance/challenge', issued.body, issued.key), client.post(a, '/api/enterprise/assurance/challenge', issued.body, issued.key)]);
    expect(recovery.map(row => row.status)).toEqual([200, 200]); expect(recovery.every(row => row.body.data.challenge.nonce === issued.result.challenge.nonce)).toBe(true); expect((await stored(a, E)).length).toBe(1);
    const assertion = materialA.sign(issued.result.challenge), current = await client.session(a), body = { contract: c.CONTRACT, challengeId: issued.body.challengeId, expected: issued.result.receipt.pin, policyPin: current.policy.pin, trustPin: current.trust.pin, authorityBinding: current.authority.binding, assertion, reason: 'Exact controlled concurrent completion' }, key = crypto.randomUUID();
    const completed = await Promise.all([client.post(a, '/api/enterprise/assurance/complete', body, key), client.post(a, '/api/enterprise/assurance/complete', body, key)]);
    expect(completed.map(row => row.status).sort()).toEqual([200, 201]); expect(completed[0].body.data.receipt).toEqual(completed[1].body.data.receipt); expect((await stored(a, E)).length).toBe(2);
    expect((await client.post(a, '/api/enterprise/assurance/complete', body, crypto.randomUUID())).status).toBe(409); expect((await stored(a, E)).length).toBe(2);
  });
  test('expiry denies later use and identical acknowledgement recovery while original safe account access remains', async () => {
    await configure(a, materialA, { challengeLifetimeSeconds: 2 }); const world = await operated(a), proof = await client.stepUp(world.executor, materialA), executed = await client.execute(world.executor, proof, world.delegatedRequest), before = await stored(a, U);
    const delay = Date.parse(proof.assertion.payload.expiresAt) - Date.now() + 25; expect(delay).toBeGreaterThan(0); await new Promise(resolve => setTimeout(resolve, delay));
    expect((await client.post(world.executor, '/api/enterprise/assurance/execute/commit', executed.committed, executed.key)).status).toBe(403);
    expect((await f.json(world.executor, '/api/auth/me')).status).toBe(200); expect(await stored(a, U)).toEqual(before); expect((await client.stepUp(world.executor, materialA)).result.receipt.kind).toBe('evidence');
  });
  test('actual non-cooperative adapter deadline and late completion append no evidence, then the same trusted configuration recovers', async () => {
    const baseDescription = { contract: c.ADAPTER, adapterId: 'short-controlled', adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-enterprise-controlled', tier: c.TIER };
    let release; const gate = new Promise(resolve => { release = resolve; }); let delay = true;
    const material = createControlledMaterial({ description: baseDescription, beforeVerify: async () => { if (delay) await gate; }, timeoutMs: 30 });
    await configure(a, material); const prepared = await client.prepareCompletion(a, material), before = await stored(a, E);
    expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(503); release(); delay = false; await new Promise(resolve => setImmediate(resolve));
    expect(await stored(a, E)).toEqual(before); expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(201); expect((await stored(a, E)).length).toBe(2);
  });
  test.each(['trust', 'session', 'membership', 'actor'])('current %s replacement during asynchronous verification denies late evidence without changing safe access', async kind => {
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA), before = await stored(a, E);
    let release, observed; const seen = new Promise(resolve => { observed = resolve; }), gate = new Promise(resolve => { release = resolve; });
    verificationHook = async () => { observed(); await gate; };
    const pending = client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key);
    try {
      await seen;
      if (kind === 'trust') await materialA.installTrust(f.owner, a.organizationId, { enabled: false });
      else if (kind === 'session') await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='controlled-await' WHERE id=$1", [a.session.sessionId]);
      else if (kind === 'membership') await f.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
      else await f.owner.query("UPDATE public.users SET status='suspended' WHERE id=$1", [a.userId]);
    } finally { release(); }
    expect([403, 409, 503].includes((await pending).status)).toBe(true); verificationHook = null; expect(await stored(a, E)).toEqual(before);
    if (kind === 'trust') await materialA.installTrust(f.owner, a.organizationId);
    else if (kind === 'session') await f.owner.query("UPDATE public.auth_sessions SET status='active',revoked_at=NULL,revoke_reason=NULL WHERE id=$1", [a.session.sessionId]);
    else if (kind === 'membership') await f.owner.query("UPDATE public.organization_memberships SET status='active',revoked_at=NULL WHERE user_id=$1", [a.userId]);
    else await f.owner.query("UPDATE public.users SET status='active' WHERE id=$1", [a.userId]);
    expect([409, 503].includes((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status)).toBe(true);
    expect((await f.json(a, '/api/auth/me')).status).toBe(200); expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence');
  });
  test('real assurance fence waits reject a policy append committed after their snapshot, with exact nonempty recovery', async () => {
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA), update = await client.preparePolicy(a, materialA, null, { maxAuthenticationAgeSeconds: 40 });
    const runtime = await f.db.getPool().connect(), observer = await f.db.getPool().connect(), owner = await f.owner.connect(), before = await stored(a, E); let pending;
    try {
      const pid = (await runtime.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const facts = factsFor(prepared.assertion), context = (await runtime.query('SELECT public.canonical_enterprise_assurance_v1_verification_context($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) result', [...principal(a), 'complete', prepared.key, prepared.body, facts])).rows[0].result;
      const snapshot = registry.capture(materialA.descriptor.adapterId), verified = await registry.verify(snapshot, prepared.assertion, { action: 'complete', challenge: context.challenge, evidencePin: null, requestKey: prepared.key, request: prepared.body });
      const mac = registry.signBridge(verified, context.bridgeDocument);
      await owner.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); await owner.query('SELECT public.canonical_enterprise_assignment_v1_fence($1)', [a.organizationId]);
      await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); await runtime.query("SET LOCAL lock_timeout='2000ms'");
      pending = runtime.query('SELECT public.canonical_enterprise_assurance_v1_complete($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9) result', [...principal(a), prepared.key, prepared.body, facts, mac]).then(() => ({ code: 'unexpected-success' }), error => ({ code: error.code }));
      await waitLock(observer, pid);
      await owner.query('SELECT public.canonical_enterprise_assurance_v1_policy_commit($1,$2,$3,$4,$5,$6,$7::jsonb)', [...principal(a), crypto.randomUUID(), update.committed]);
      await owner.query('COMMIT'); expect((await pending).code).toBe('40001');
    } finally { await owner.query('ROLLBACK'); await runtime.query('ROLLBACK'); if (pending) await pending; owner.release();runtime.release();observer.release(); }
    expect(await stored(a, E)).toEqual(before); expect((await stored(a, P)).length).toBe(2); expect((await client.stepUp(a, materialA)).result.receipt.kind).toBe('evidence');
  });
  test('direct runtime receipt recovery rechecks assurance expiry after waiting for an original issuer identity lock', async () => {
    await configure(a, materialA); const world = await operated(a), issued = await client.challenge(world.executor), expiresAt = new Date(Date.now() + 1800).toISOString();
    const assertion = materialA.sign(issued.result.challenge, { expiresAt }), current = await client.session(world.executor);
    const completion = { contract: c.CONTRACT, challengeId: issued.result.challenge.challengeId, expected: issued.result.receipt.pin, policyPin: current.policy.pin, trustPin: current.trust.pin, authorityBinding: current.authority.binding, assertion, reason: 'Bounded controlled SQL expiry fence' };
    const completed = await client.post(world.executor, '/api/enterprise/assurance/complete', completion, crypto.randomUUID()); expect(completed.status).toBe(201);
    const proof = { assertion, result: completed.body.data }, executed = await client.execute(world.executor, proof, world.delegatedRequest), before = await stored(a, U);
    const runtime = await f.db.getPool().connect(), observer = await f.db.getPool().connect(), owner = await f.owner.connect(); let pending;
    try {
      const pid = (await runtime.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, facts = factsFor(assertion);
      const context = (await runtime.query('SELECT public.canonical_enterprise_assurance_v1_verification_context($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) result', [...principal(world.executor), 'execute', executed.key, executed.committed, facts])).rows[0].result;
      const snapshot = registry.capture(materialA.descriptor.adapterId), verified = await registry.verify(snapshot, assertion, { action: 'execute', challenge: context.challenge, evidencePin: context.evidencePin, requestKey: executed.key, request: executed.committed }), mac = registry.signBridge(verified, context.bridgeDocument);
      await owner.query('BEGIN'); await owner.query('SELECT id FROM public.auth_sessions WHERE id=$1 FOR UPDATE', [world.owner.session.sessionId]);
      await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); await runtime.query("SET LOCAL lock_timeout='2000ms'");
      pending = runtime.query('SELECT public.canonical_enterprise_assurance_v1_execute($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9) result', [...principal(world.executor), executed.key, executed.committed, facts, mac]).then(() => ({ code: 'unexpected-success' }), error => ({ code: error.code, message: error.message }));
      await waitLock(observer, pid); const delay = Date.parse(expiresAt) - Date.now() + 20; expect(delay).toBeGreaterThan(0); expect(delay).toBeLessThan(1850); await new Promise(resolve => setTimeout(resolve, delay));
      await owner.query('COMMIT'); const result = await pending; expect(result.code).toBe('42501'); expect(result.message).toBe('Current adapter-attested facts do not satisfy assurance policy');
    } finally { await owner.query('ROLLBACK'); await runtime.query('ROLLBACK'); if (pending) await pending; owner.release();runtime.release();observer.release(); }
    expect(await stored(a, U)).toEqual(before); expect(before).toHaveLength(1); expect((await f.json(world.executor, '/api/auth/me')).status).toBe(200);
  });
  test('a completed legacy governance effect and same key cannot be adopted by a fresh assurance wrapper', async () => {
    await configure(a, materialA); const world = await operated(a), key = crypto.randomUUID(), proof = await client.stepUp(world.executor, materialA), packet = await client.usePacket(world.executor, proof, world.delegatedRequest);
    // Obtain each genuine review while the original operation is current,
    // then execute it through the existing unwrapped safe consumer first.
    const preview = await client.post(world.executor, '/api/enterprise/assurance/execute/preview', packet); expect(preview.status).toBe(200);
    const committed = { ...packet, review: { ...preview.body.data.review, confirmed: true } };
    const legacy = await delegation.post(world.executor, '/api/enterprise/delegations/commit', world.delegatedRequest, key); expect(legacy.status).toBe(201);
    expect((await client.post(world.executor, '/api/enterprise/assurance/execute/commit', committed, key)).status).toBe(409);
    expect((await client.post(world.executor, '/api/enterprise/assurance/execute/commit', committed, crypto.randomUUID())).status).toBe(409);
    expect(await stored(a, U)).toEqual([]); expect((await delegation.request(world.executor, '/api/enterprise/delegations/mine')).status).toBe(200);
  });
  test('assured-use concurrency recovers one immutable operation; changed body, new key and another session do not adopt it', async () => {
    await configure(a, materialA); const world = await operated(a), proof = await client.stepUp(world.executor, materialA), packet = await client.usePacket(world.executor, proof, world.delegatedRequest);
    const preview = await client.post(world.executor, '/api/enterprise/assurance/execute/preview', packet); expect(preview.status).toBe(200); const body = { ...packet, review: { ...preview.body.data.review, confirmed: true } }, key = crypto.randomUUID();
    const results = await Promise.all([client.post(world.executor, '/api/enterprise/assurance/execute/commit', body, key), client.post(world.executor, '/api/enterprise/assurance/execute/commit', body, key)]);
    expect(results.map(row => row.status).sort()).toEqual([200, 201]); expect(results[0].body.data.receipt).toEqual(results[1].body.data.receipt); const before = await stored(a, U);expect(before).toHaveLength(1);
    expect((await client.post(world.executor, '/api/enterprise/assurance/execute/commit', { ...body, reason: 'Changed reviewed body' }, key)).status).toBe(409);
    expect((await client.post(world.executor, '/api/enterprise/assurance/execute/commit', body, crypto.randomUUID())).status).toBe(409);
    expect([403, 409].includes((await client.post(await simultaneousSession(world.executor), '/api/enterprise/assurance/execute/commit', body, key)).status)).toBe(true);expect(await stored(a, U)).toEqual(before);
  });
  test('raw parser owns Express-equivalent aliases and preserves exact CSRF, no-store, and Origin/Cookie composition', async () => {
    const origin = 'http://localhost:3000';
    const anonymous = await fetch(f.origin + '/api/enterprise/assurance/session', { headers: { Origin: origin, 'X-Assurance-Verified': 'true' } });expect(anonymous.status).toBe(401);expect(anonymous.headers.get('cache-control')).toBe('no-store');expect(anonymous.headers.get('vary').toLowerCase()).toContain('cookie');
    await configure(a, materialA); const prepared = await client.prepareCompletion(a, materialA), before = await stored(a, E);
    for (const route of ['/api/enterprise/assurance/complete', '/API/ENTERPRISE/ASSURANCE/COMPLETE/']) {
      const duplicate = await f.json(a, route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'Idempotency-Key': prepared.key }, body: '{"contract":"x","contract":"y"}' });expect(duplicate.status).toBe(400);expect(duplicate.headers.get('cache-control')).toBe('no-store');
      expect((await f.json(a, route, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'Idempotency-Key': prepared.key }, body: JSON.stringify(prepared.body) })).status).toBe(415);
    }
    expect((await f.json(a, '/api/enterprise/assurance/complete', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': prepared.key, 'X-CSRF-Token': 'forged' }, body: JSON.stringify(prepared.body) })).status).toBe(403);
    expect((await f.json(a, '/api/enterprise/assurance/session?verified=true')).status).toBe(400);
    expect((await f.json(a, '/api/enterprise/assurance/complete', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': prepared.key }, body: JSON.stringify({ ...prepared.body, reason: 'x'.repeat(66000) }) })).status).toBe(413);
    expect(await stored(a, E)).toEqual(before);const good = await f.json(a, '/api/enterprise/assurance/complete', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'Idempotency-Key': prepared.key }, body: JSON.stringify(prepared.body) });expect(good.status).toBe(201);expect(good.headers.get('vary').toLowerCase()).toContain('origin');expect(good.headers.get('vary').toLowerCase()).toContain('cookie');
  });
  test('FORCE RLS owner views are non-vacuous per company and runtime cannot read any direct private table with forged company GUC', async () => {
    await configure(a, materialA);await configure(b, materialB);const pa = await client.stepUp(a, materialA), pb = await client.stepUp(b, materialB);
    const owner = await f.owner.connect(), runtime = await f.db.getPool().connect();
    try {
      await owner.query('BEGIN READ ONLY');await owner.query("SELECT set_config('northstar.enterprise_assurance_company_id','',true)");expect(Number((await owner.query('SELECT count(*) AS count FROM public.' + E)).rows[0].count)).toBe(0);
      for (const [actor, proof] of [[a, pa], [b, pb]]) { await owner.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true)", [actor.organizationId]);const rows = (await owner.query('SELECT id FROM public.' + E + ' ORDER BY revision')).rows;expect(rows).toHaveLength(2);expect(rows[1].id).toBe(proof.result.receipt.pin.id); }
      for (const actor of [a, b]) { await runtime.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,false)", [actor.organizationId]);for (const table of [T, P, E, U]) await expect(runtime.query('SELECT id FROM public.' + table)).rejects.toMatchObject({ code: '42501' }); }
    } finally { await owner.query('ROLLBACK');owner.release();runtime.release(); }
  });
  test('actual SQL bridge refuses truncated, malformed, changed-key and changed-body MACs, with a genuine current positive completion', async () => {
    await configure(a, materialA);const prepared = await client.prepareCompletion(a, materialA), facts = factsFor(prepared.assertion), runtime = await f.db.getPool().connect(), before = await stored(a, E);
    try {
      const context = (await runtime.query('SELECT public.canonical_enterprise_assurance_v1_verification_context($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) result', [...principal(a), 'complete', prepared.key, prepared.body, facts])).rows[0].result;
      const snapshot = registry.capture(materialA.descriptor.adapterId), verified = await registry.verify(snapshot, prepared.assertion, { action: 'complete', challenge: context.challenge, evidencePin: null, requestKey: prepared.key, request: prepared.body }), mac = registry.signBridge(verified, context.bridgeDocument);
      const variants = [null, '', mac.slice(0, 32), mac + '00', mac.toUpperCase(), '0'.repeat(64)];
      for (const supplied of variants) {
        await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');try { await expect(runtime.query('SELECT public.canonical_enterprise_assurance_v1_complete($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)', [...principal(a), prepared.key, prepared.body, facts, supplied])).rejects.toMatchObject({ code: '42501' }); } finally { await runtime.query('ROLLBACK'); }
      }
      for (const [key, body] of [[crypto.randomUUID(), prepared.body], [prepared.key, { ...prepared.body, reason: 'Different canonical bridge request' }]]) {
        await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');try { await expect(runtime.query('SELECT public.canonical_enterprise_assurance_v1_complete($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)', [...principal(a), key, body, facts, mac])).rejects.toMatchObject({ code: '42501', message: 'Trusted assurance verification unavailable' }); } finally { await runtime.query('ROLLBACK'); }
      }
    } finally { runtime.release(); }
    expect(await stored(a, E)).toEqual(before);expect(before).toHaveLength(1);expect((await client.post(a, '/api/enterprise/assurance/complete', prepared.body, prepared.key)).status).toBe(201);
  });
  test('actual PostgreSQL17 structural catalogues and explicitly controlled18 NOT NULL/enforcement representations are distinct evidence', async () => {
    const validator = require('../../src/enterprise/assuranceDatabaseAuthority'), metadata = { evidence: 'actual_postgresql17_and_controlled18_only', tables: [], controlled18Negatives: 0 };
    for (const table of [T, P, E, U]) {
      const actualRows = (await f.owner.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,NULL::BOOLEAN AS conenforced,NULL::BOOLEAN AS conperiod,pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,
        CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
        ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o) AS columns,
        ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.o) AS target_columns FROM pg_constraint c WHERE c.conrelid=$1::regclass`, ['public.' + table])).rows;
      const columns = (await f.owner.query('SELECT attname,attnotnull FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum', ['public.' + table])).rows;
      expect(() => validator.verifyConstraints(table, actualRows, 170010)).not.toThrow();
      const controlled = actualRows.map(row => ({ ...row, conenforced: true, conperiod: false }));
      for (const column of columns.filter(row => row.attnotnull)) controlled.push({ contype: 'n', convalidated: true, condeferrable: false, condeferred: false, conenforced: true, conperiod: false, expression: null, target: null, target_columns: [], columns: [column.attname] });
      expect(() => validator.verifyConstraints(table, controlled, 180006)).not.toThrow();
      const mutations = [rows => rows.pop(), rows => rows.push(clone(rows.at(-1))), rows => { rows[0].conenforced = false; }, rows => { rows[0].conperiod = true; }, rows => { rows.at(-1).columns = ['unknown_column']; }, rows => { rows.at(-1).expression = 'true'; }, rows => { rows[0].convalidated = false; }];
      for (const mutate of mutations) { const rows = clone(controlled);mutate(rows);expect(() => validator.verifyConstraints(table, rows, 180006)).toThrow(/Assurance/);metadata.controlled18Negatives++; }
      metadata.tables.push({ name: table, actualStructuralConstraints: actualRows.length, actualColumns: columns.length, actualNotNullColumns: columns.filter(row => row.attnotnull).length, controlled18Constraints: controlled.length });
    }
    expect(metadata.tables.reduce((sum, row) => sum + row.actualStructuralConstraints, 0)).toBe(64);expect(metadata.tables.reduce((sum, row) => sum + row.actualColumns, 0)).toBe(76);expect(metadata.tables.reduce((sum, row) => sum + row.actualNotNullColumns, 0)).toBe(70);expect(metadata.controlled18Negatives).toBe(28);
  });
  test('actual canonical migration startup rejects committed pad-column drift without committing any privilege repair or history change', async () => {
    await configure(a, materialA);await configure(b, materialB);await client.stepUp(a, materialA);await client.stepUp(b, materialB);
    const before = [await stored(a, T), await stored(b, T), await stored(a, E), await stored(b, E)];expect(before.map(rows => rows.length)).toEqual([1, 1, 2, 2]);
    const { Pool } = require('pg'), { roleUrl } = require('../helpers/m29-part1f-fixture'), pools = [];
    try {
      await f.owner.query('GRANT SELECT(inner_pad) ON public.' + T + ' TO ' + quote(f.roles.runtime));const poisoned = await aclSnapshot();expect(poisoned).toHaveLength(108);
      const fresh = new Pool({ connectionString: roleUrl(f.database.connectionString, f.roles.runtime), max: 1 });pools.push(fresh);
      await expect(f.db.runMigrations({ pool: f.owner, runtimePool: fresh })).rejects.toThrow(/Assurance unexpected direct column grantee/);
      expect(await aclSnapshot()).toEqual(poisoned);expect([await stored(a, T), await stored(b, T), await stored(a, E), await stored(b, E)]).toEqual(before);
      await f.owner.query('REVOKE SELECT(inner_pad) ON public.' + T + ' FROM ' + quote(f.roles.runtime));
      const recovered = new Pool({ connectionString: roleUrl(f.database.connectionString, f.roles.runtime), max: 1 });pools.push(recovered);await f.db.runMigrations({ pool: f.owner, runtimePool: recovered });
      expect((await recovered.query("SELECT has_column_privilege(current_user,$1,'inner_pad','SELECT') AS access", ['public.' + T])).rows[0].access).toBe(false);
      expect([await stored(a, T), await stored(b, T), await stored(a, E), await stored(b, E)]).toEqual(before);expect((await client.session(a)).status).toBe('step_up_required');
    } finally { await f.owner.query('REVOKE SELECT(inner_pad) ON public.' + T + ' FROM ' + quote(f.roles.runtime));await Promise.all(pools.map(pool => pool.end())); }
  });
  test('private HMAC UTF8 RFC vectors agree with Node; binary RFC vectors exercise raw BYTEA construction separately', async () => {
    // Public RFC4231 data only. Application MACs remain full256 bits, never128.
    const vectors = [
      { key: Buffer.alloc(20, 0x0b), data: Buffer.from('Hi There'), known: 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7', text: true },
      { key: Buffer.from('Jefe'), data: Buffer.from('what do ya want for nothing?'), known: '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', text: true },
      { key: Buffer.alloc(20, 0xaa), data: Buffer.alloc(50, 0xdd), known: '773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe', text: false },
      { key: Buffer.from(Array.from({ length: 25 }, (_, i) => i + 1)), data: Buffer.alloc(50, 0xcd), known: '82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b', text: false },
      { key: Buffer.alloc(20, 0x0c), data: Buffer.from('Test With Truncation'), known: 'a3b6167473100ee06e0c796c2955552b', text: true, publishedPrefixOnly: true },
      { key: Buffer.alloc(131, 0xaa), data: Buffer.from('Test Using Larger Than Block-Size Key - Hash Key First'), known: '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54', text: true },
      { key: Buffer.alloc(131, 0xaa), data: Buffer.from('This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.'), known: '9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2', text: true },
    ];
    for (const vector of vectors) {
      const reduced = vector.key.length > 64 ? crypto.createHash('sha256').update(vector.key).digest() : vector.key, inner = Buffer.alloc(64, 0x36), outer = Buffer.alloc(64, 0x5c);
      for (let i = 0; i < reduced.length; i++) { inner[i] ^= reduced[i]; outer[i] ^= reduced[i]; }
      const node = crypto.createHmac('sha256', vector.key).update(vector.data).digest('hex');
      const actual = (await f.owner.query(vector.text ? "SELECT encode(public.canonical_enterprise_assurance_v1_hmac($1,$2,$3),'hex') AS digest" : "SELECT encode(sha256($2::bytea||sha256($1::bytea||$3::bytea)),'hex') AS digest", [inner, outer, vector.text ? vector.data.toString('utf8') : vector.data])).rows[0].digest;
      expect(actual === node).toBe(true); expect(vector.publishedPrefixOnly ? actual.startsWith(vector.known) : actual === vector.known).toBe(true); inner.fill(0); outer.fill(0);
    }
    for (const value of [{ z: 'é𐐀', a: [0, 42, null, true] }, { quote: '"\\', x: 'northstar', nested: { b: 2, a: 1 } }, { nested_value: { key2: 'é𐐀\ue000' } }]) {
      const actual = (await f.owner.query('SELECT public.canonical_enterprise_assurance_v1_canonical($1::jsonb) AS value', [value])).rows[0].value; expect(actual === c.canonicalJSON(value)).toBe(true);
    }
    for (const value of [{ 2: 'two', 10: 'ten' }, { '': true }, { 'bad-key': true }, { '\ue000': 'bmp', '𐀀': 'astral' }, { nested: [{ 1: 'one' }] }, { nested: { 'Δ': 'unicode key' } }]) {
      expect(() => c.canonicalJSON(value)).toThrow(c.EnterpriseAssuranceError);await expect(f.owner.query('SELECT public.canonical_enterprise_assurance_v1_canonical($1::jsonb)', [value])).rejects.toMatchObject({ code: '22023', message: 'Assurance protocol key unavailable' });
    }
  });
  test.each(['column-grant', 'nullability', 'default', 'check', 'foreign', 'partial-index', 'policy', 'trigger', 'function', 'security', 'inheritance'])('actual dedicated readiness denies %s drift and rollback restores exact positive histories', async kind => {
    await configure(a, materialA); await configure(b, materialB); await client.stepUp(a, materialA); await client.stepUp(b, materialB);
    const before = [await stored(a, T), await stored(b, T), await stored(a, E), await stored(b, E)]; expect(before.map(rows => rows.length)).toEqual([1, 1, 2, 2]); const owner = await f.owner.connect();
    try {
      await owner.query('BEGIN');
      if (kind === 'column-grant') await owner.query('GRANT SELECT(inner_pad) ON public.' + T + ' TO ' + quote(f.roles.runtime));
      if (kind === 'nullability') await owner.query('ALTER TABLE public.' + T + ' ALTER COLUMN inner_pad DROP NOT NULL');
      if (kind === 'default') await owner.query('ALTER TABLE public.' + T + ' ALTER COLUMN recorded_at SET DEFAULT now()');
      if (kind === 'check') { const name = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='c' AND pg_get_expr(conbin,conrelid) LIKE '%verification_key_fingerprint%'", ['public.' + T])).rows[0].conname; await owner.query('ALTER TABLE public.' + T + ' DROP CONSTRAINT ' + quote(name)); await owner.query('ALTER TABLE public.' + T + ' ADD CHECK(TRUE)'); }
      if (kind === 'foreign') { const name = (await owner.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='f' AND confrelid=$2::regclass", ['public.' + E, 'public.' + T])).rows[0].conname; await owner.query('ALTER TABLE public.' + E + ' DROP CONSTRAINT ' + quote(name)); await owner.query('ALTER TABLE public.' + E + ' ADD FOREIGN KEY(organization_id,trust_revision_id) REFERENCES public.' + T + '(organization_id,id) ON DELETE CASCADE'); }
      if (kind === 'partial-index') await owner.query('CREATE INDEX assurance_fixture_partial ON public.' + T + '(organization_id,id) WHERE enabled');
      if (kind === 'policy') { await owner.query('DROP POLICY ' + quote(T + '_tenant') + ' ON public.' + T); await owner.query('CREATE POLICY ' + quote(T + '_tenant') + ' ON public.' + T + ' USING(TRUE) WITH CHECK(TRUE)'); }
      if (kind === 'trigger') await owner.query('ALTER TABLE public.' + T + ' DISABLE TRIGGER ' + quote(T + '_fence'));
      if (kind === 'function') await owner.query("CREATE OR REPLACE FUNCTION public.canonical_enterprise_assurance_v1_hmac(inner_value BYTEA,outer_value BYTEA,message_value TEXT) RETURNS BYTEA LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS 'SELECT NULL::BYTEA'");
      if (kind === 'security') await owner.query('ALTER FUNCTION public.canonical_enterprise_assurance_v1_hmac(BYTEA,BYTEA,TEXT) SECURITY DEFINER');
      if (kind === 'inheritance') { await owner.query('CREATE TABLE public.assurance_fixture_empty_parent()'); await owner.query('ALTER TABLE public.' + T + ' INHERIT public.assurance_fixture_empty_parent'); }
      const poisonedAcl = kind === 'column-grant' ? await aclSnapshot(owner) : null;
      await expect(require('../../src/enterprise/assuranceDatabaseAuthority').grantAndVerify(owner, f.roles.runtime)).rejects.toThrow(/Assurance/);
      if (kind === 'column-grant') { const remains = (await owner.query("SELECT has_column_privilege($1,$2,'inner_pad','SELECT') AS granted", [f.roles.runtime, 'public.' + T])).rows[0].granted;expect(remains).toBe(true);expect(poisonedAcl).toHaveLength(108);expect(await aclSnapshot(owner)).toEqual(poisonedAcl); }
    } finally { await owner.query('ROLLBACK'); owner.release(); }
    const restored = await f.owner.connect();try { await restored.query('BEGIN'); await require('../../src/enterprise/assuranceDatabaseAuthority').grantAndVerify(restored, f.roles.runtime); await restored.query('COMMIT'); } finally { await restored.query('ROLLBACK'); restored.release(); }
    expect([await stored(a, T), await stored(b, T), await stored(a, E), await stored(b, E)]).toEqual(before);
  });
});
