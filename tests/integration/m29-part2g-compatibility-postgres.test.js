'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { priorSource, startProcess } = require('../helpers/m29-part2g-process-fixture');
const { provisionDurableSession } = require('../helpers/account-session-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createDelegationClient } = require('../helpers/m29-part2d-delegation-client');
const { createRecoveryClient } = require('../helpers/m29-part2f-recovery-client');
const { createAssuranceClient } = require('../helpers/m29-part2e-assurance-client');
const { createControlledMaterial } = require('../helpers/m29-part2e-controlled-adapter');
const assuranceContract = require('../../src/enterprise/assuranceContract');
const ROOT = path.resolve(__dirname, '../..');
const TABLES = ['canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_location_revisions_v1', 'canonical_enterprise_delegation_revisions_v1', 'canonical_enterprise_assurance_trust_revisions_v1', 'canonical_enterprise_assurance_policy_revisions_v1', 'canonical_enterprise_assurance_session_events_v1', 'canonical_enterprise_assurance_uses_v1', 'canonical_enterprise_recovery_revisions_v1'];
(process.env.M19_PG_ADMIN_URL ? describe : describe.skip)('Mission29 2G actual accepted98eeda/current startup and compatible rollback', () => {
  test('same291/295 data/ACLs survive prior/current/prior/current genuine processes and optional physical restart', async () => {
    const previous = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (previous.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(previous.value) + '-part2g';
    let f, server, successful = false;
    const proof = { at: new Date().toISOString(), writerOnly: true, sourceCompatibilityNotRestore: true, privateMaterialCaptured: false, prior: null, groups: [], processes: [], physicalRestart: false };
    const request = (actor, endpoint, options) => server.request(actor, endpoint, options), d = createDelegationClient(request), a = createAssuranceClient(request), r = createRecoveryClient(request);
    async function stop() { if (server) { proof.processes.push(await server.stop()); server = null; } }
    async function extra(owner) { const userId = crypto.randomUUID(); await f.owner.query("INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,'Distinct fictional2G admin',$3,'local-only','admin','active')", [userId, owner.organizationId, userId + '@example.test']); return { organizationId: owner.organizationId, userId, role: 'admin', session: await provisionDurableSession(f.owner, { organizationId: owner.organizationId, userId, role: 'admin' }) }; }
    async function location(owner) {
      const current = await request(owner, '/api/enterprise/context'); expect(current.status).toBe(200); const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'create', locationId: crypto.randomUUID(), expected: { id: null, revision: 0, digest: null }, change: { name: 'Exact compatible source', address: null }, reason: 'Explicit local compatible location', profilePin: current.body.data.source.profilePin };
      const createdPreview = await d.post(owner, '/api/enterprise/locations/preview', body); expect(createdPreview.status).toBe(200); const created = await d.post(owner, '/api/enterprise/locations/commit', { ...body, review: { ...createdPreview.body.data.review, confirmed: true } }, crypto.randomUUID()); expect(created.status).toBe(201);
      const activate = { ...body, action: 'activate', expected: created.body.data.receipt.pin, change: {} }, preview = await d.post(owner, '/api/enterprise/locations/preview', activate); expect(preview.status).toBe(200); const ready = await d.post(owner, '/api/enterprise/locations/commit', { ...activate, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID()); expect(ready.status).toBe(201); return ready.body.data.receipt;
    }
    async function snapshot(worlds) {
      const client = await f.owner.connect(), result = [];
      try { await client.query('BEGIN READ ONLY'); for (const world of worlds) {
        for (const key of ['northstar.enterprise_role_company_id', 'northstar.enterprise_assignment_company_id', 'northstar.enterprise_company_id', 'northstar.enterprise_delegation_company_id', 'northstar.enterprise_assurance_company_id', 'northstar.enterprise_recovery_company_id']) await client.query('SELECT set_config($1,$2,true)', [key, world.owner.organizationId]);
        for (const table of TABLES) { const rows = (await client.query("SELECT id,digest,encode(sha256(convert_to(to_jsonb(r)::TEXT,'UTF8')),'hex') AS raw_row_hash FROM public." + table + ' r WHERE organization_id=$1 ORDER BY id', [world.owner.organizationId])).rows; result.push({ company: world.owner.organizationId, table, rows }); }
      } await client.query('ROLLBACK'); return result; } finally { client.release(); }
    }
    async function aclAndRoles() {
      const privateTables = TABLES.filter(name => name.includes('assurance') || name.includes('recovery'));
      const acls = (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[])
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND (p.proname LIKE 'canonical_enterprise_assurance_v1_%' OR p.proname LIKE 'canonical_enterprise_recovery_v1_%') ORDER BY kind,identity`, [privateTables])).rows;
      expect(acls).toHaveLength(145);
      const roleAttributes = (await f.owner.query('SELECT rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolcanlogin FROM pg_roles WHERE rolname=ANY($1::TEXT[]) ORDER BY rolname', [Object.values(f.roles)])).rows; expect(roleAttributes).toHaveLength(2); expect(roleAttributes.every(row => !row.rolsuper && !row.rolbypassrls && !row.rolcreaterole && !row.rolcreatedb)).toBe(true);
      return { acls, roleAttributes };
    }
    async function migrationHistory() { const result = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows; expect(result).toHaveLength(291); expect(result.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(ROOT, 'migrations')).map(row => [row.file, row.digest])); expect(result.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql'); return result; }
    try {
      proof.prior = priorSource(); f = await createArchitectureFixture();
      const accountFixture = { get owner() { return f.owner; }, get origin() { return server.origin; }, fetchAs: (actor, endpoint, options = {}) => fetch(server.origin + endpoint, { ...options, headers: { ...actor.session.headers, ...options.headers } }), json: request };
      const accounts = createNormalAccountClient(accountFixture), worlds = [];
      for (const label of ['A', 'B']) { const owner = await f.actor('Compatible98 private ' + label), executor = await extra(owner), approver = await extra(owner); worlds.push({ owner, executor, approvers: [approver] }); }
      const materials = worlds.map((_, index) => createControlledMaterial({ description: { contract: assuranceContract.ADAPTER, adapterId: 'compatible-local-' + index, adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-controlled-compatible', tier: assuranceContract.TIER } }));
      server = await startProcess(f, 'prior', materials); const history = await migrationHistory();
      for (let index = 0; index < worlds.length; index++) {
        const world = worlds[index], oldOwner = world.owner; world.owner = (await accounts.login(world.owner)).actor; world.executor = (await accounts.login(world.executor)).actor; world.approvers[0] = (await accounts.login(world.approvers[0])).actor;
        expect(world.owner).toBeTruthy(); expect(world.executor).toBeTruthy(); expect(world.approvers[0]).toBeTruthy();
        world.role = await d.activeRole(world.owner); world.location = await location(world.owner); world.target = world.location;
        world.assignments = { owner: await d.assign(world.owner, world.owner, world.role), executor: await d.assign(world.owner, world.executor, world.role), approvers: [await d.assign(world.owner, world.approvers[0], world.role)] };
        await materials[index].installTrust(f.owner, world.owner.organizationId); await a.policy(world.owner, materials[index], null, { maxAuthenticationAgeSeconds: 3600, challengeLifetimeSeconds: 300 });
        const proposal = await d.intent(world, { threshold: 1, change: { name: 'Exact compatible governed rename ' + index } }), issued = (await d.apply(world.owner, 'issue', null, proposal)).ticket, approved = (await d.apply(world.approvers[0], 'approve', issued)).ticket, executed = await d.prepare(world.executor, 'execute', approved), evidence = await a.stepUp(world.executor, materials[index]);
        world.location = (await a.execute(world.executor, evidence, executed.committed)).result.operation.operation.data.receipt;
        await r.apply(world.owner, 'revoke_sessions', world.owner, { sessionIds: [oldOwner.session.sessionId] }); expect((await request(oldOwner, '/api/auth/me')).status).toBe(401);
        const own = await request(world.owner, '/api/enterprise/recovery/mine'); expect(own.status).toBe(200); expect(own.body.data).not.toHaveProperty('actingSessionId');
      }
      expect((await request(worlds[0].owner, '/dashboard/permissions')).status).toBe(404);
      const stored = await snapshot(worlds), counts = [3, 3, 1, 3, 3, 1, 1, 2, 1, 1]; stored.forEach((group, index) => expect(group.rows).toHaveLength(counts[index % TABLES.length]));
      const ownership = await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner))); expect(ownership.every(group => Object.values(group).every(rows => rows.length > 0))).toBe(true); const privateState = await aclAndRoles();
      proof.groups.push('genuine accepted98eeda291/295 with nonempty BOTH-company ten Part2 journals, seven ownership tables and145private ACLs'); await stop();
      for (const kind of ['current', 'prior', 'current']) {
        server = await startProcess(f, kind, materials); expect(await migrationHistory()).toEqual(history); expect(await snapshot(worlds)).toEqual(stored); expect(await aclAndRoles()).toEqual(privateState); expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership);
        for (const world of worlds) { const mine = await request(world.owner, '/api/enterprise/recovery/mine'); expect(mine.status).toBe(200); if (kind === 'current') expect(mine.body.data.actingSessionId).toBe(world.owner.session.sessionId); else expect(mine.body.data).not.toHaveProperty('actingSessionId'); }
        expect((await request(worlds[0].owner, '/dashboard/permissions')).status).toBe(kind === 'current' ? 200 : 404);
        if (process.env.M29_PART2G_REQUIRE_CLEAN_SOURCE === '1' && kind === 'current') expect(server.source.worktreeMatchesHead).toBe(true);
        proof.groups.push('genuine ' + kind + ' starts compatible291/295 and preserves exact nonempty rows, ownership,145private ACLs and restricted roles'); await stop();
        if (kind === 'prior' && process.env.M29_PART2G_PHYSICAL_RESTART === '1') { expect(process.env.M29_DISPOSABLE_RESTART).toBe('1'); await f.restartCluster(); proof.physicalRestart = true; proof.groups.push('guarded actual postmaster restart between compatible rollback and current-source recovery'); }
      }
      successful = true;
    } finally {
      try { await stop(); } finally { if (f) { fs.writeFileSync(path.join(f.evidence, 'part2g-compatibility.json'), JSON.stringify({ ...proof, successful }, null, 2) + '\n', { flag: 'wx' }); await f.close(); } if (previous.present) process.env.M29_PART1F_EVIDENCE_DIR = previous.value; else delete process.env.M29_PART1F_EVIDENCE_DIR; }
    }
  }, 240000);
});
