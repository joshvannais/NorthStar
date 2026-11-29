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
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const regionContract = require('../../src/enterprise/regionContract');
const ROOT = path.resolve(__dirname, '../..');
const TABLES = ['canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_location_revisions_v1', 'canonical_enterprise_delegation_revisions_v1', 'canonical_enterprise_assurance_trust_revisions_v1', 'canonical_enterprise_assurance_policy_revisions_v1', 'canonical_enterprise_assurance_session_events_v1', 'canonical_enterprise_assurance_uses_v1', 'canonical_enterprise_recovery_revisions_v1'];
(process.env.M19_PG_ADMIN_URL ? describe : describe.skip)('Mission29 retained2G actual acceptedb318 upgrade and missing296 rollback boundary', () => {
  test('prior291/295 upgrades to292/296; nonempty Part2/region data and ACLs survive old-source refusal and genuine current restart', async () => {
    const previous = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (previous.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(previous.value) + '-part2g';
    let f, server, successful = false;
    const proof = { at: new Date().toISOString(), writerOnly: true, sourceCompatibilityNotRestore: true, privateMaterialCaptured: false, prior: null, groups: [], processes: [], physicalRestart: false };
    const request = (actor, endpoint, options) => server.request(actor, endpoint, options), d = createDelegationClient(request), a = createAssuranceClient(request), r = createRecoveryClient(request), regions = createRegionClient(request);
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
    async function migrationHistory(sourceRoot) { const result = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows; const source = f.db.loadMigrations(path.join(sourceRoot, 'migrations')); expect(result).toHaveLength(sourceRoot === ROOT ? 292 : 291); expect(result.map(row => [row.filename, row.checksum])).toEqual(source.map(row => [row.file, row.digest])); expect(result.at(-1).filename).toBe(sourceRoot === ROOT ? '296_enterprise_region_definitions_v1.sql' : '295_enterprise_access_recovery_audit_v1.sql'); return result; }
    async function publicEntries() { return (await f.owner.query("SELECT p.oid::regprocedure::TEXT AS identity FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND has_function_privilege($1,p.oid,'EXECUTE') ORDER BY identity", [f.roles.runtime])).rows.map(row => row.identity); }
    async function regionState(worlds) {
      const client = await f.owner.connect(), rows = [];
      try { await client.query('BEGIN READ ONLY'); for (const world of worlds) {
        await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [world.owner.organizationId]);
        const stored = (await client.query("SELECT id,revision,digest,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS raw_row_hash FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 ORDER BY revision", [world.owner.organizationId])).rows;
        expect(stored).toHaveLength(3); expect(stored.at(-1).id).toBe(world.region.pin.id); rows.push({ company: world.owner.organizationId, rows: stored });
      } await client.query('ROLLBACK'); } finally { client.release(); }
      const acls = (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND left(p.proname,28)='canonical_enterprise_region_' ORDER BY kind,identity`)).rows;
      expect(acls).toHaveLength(39); const table = (await f.owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='public.canonical_enterprise_region_revisions_v1'::regclass")).rows[0]; expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      return { rows, acls, table };
    }
    try {
      proof.prior = priorSource(); f = await createArchitectureFixture();
      const accountFixture = { get owner() { return f.owner; }, get origin() { return server.origin; }, fetchAs: (actor, endpoint, options = {}) => fetch(server.origin + endpoint, { ...options, headers: { ...actor.session.headers, ...options.headers } }), json: request };
      const accounts = createNormalAccountClient(accountFixture), worlds = [];
      for (const label of ['A', 'B']) { const owner = await f.actor('Acceptedb318 private ' + label), executor = await extra(owner), approver = await extra(owner); worlds.push({ owner, executor, approvers: [approver] }); }
      const materials = worlds.map((_, index) => createControlledMaterial({ description: { contract: assuranceContract.ADAPTER, adapterId: 'compatible-local-' + index, adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-controlled-compatible', tier: assuranceContract.TIER } }));
      server = await startProcess(f, 'prior', materials); const history = await migrationHistory(proof.prior.root);
      for (let index = 0; index < worlds.length; index++) {
        const world = worlds[index], oldOwner = world.owner; world.owner = (await accounts.login(world.owner)).actor; world.executor = (await accounts.login(world.executor)).actor; world.approvers[0] = (await accounts.login(world.approvers[0])).actor;
        expect(world.owner).toBeTruthy(); expect(world.executor).toBeTruthy(); expect(world.approvers[0]).toBeTruthy();
        world.role = await d.activeRole(world.owner); world.location = await location(world.owner); world.target = world.location;
        world.assignments = { owner: await d.assign(world.owner, world.owner, world.role), executor: await d.assign(world.owner, world.executor, world.role), approvers: [await d.assign(world.owner, world.approvers[0], world.role)] };
        await materials[index].installTrust(f.owner, world.owner.organizationId); await a.policy(world.owner, materials[index], null, { maxAuthenticationAgeSeconds: 3600, challengeLifetimeSeconds: 300 });
        const proposal = await d.intent(world, { threshold: 1, change: { name: 'Exact compatible governed rename ' + index } }), issued = (await d.apply(world.owner, 'issue', null, proposal)).ticket, approved = (await d.apply(world.approvers[0], 'approve', issued)).ticket, executed = await d.prepare(world.executor, 'execute', approved), evidence = await a.stepUp(world.executor, materials[index]);
        world.location = (await a.execute(world.executor, evidence, executed.committed)).result.operation.operation.data.receipt;
        await r.apply(world.owner, 'revoke_sessions', world.owner, { sessionIds: [oldOwner.session.sessionId] }); expect((await request(oldOwner, '/api/auth/me')).status).toBe(401);
        const own = await request(world.owner, '/api/enterprise/recovery/mine'); expect(own.status).toBe(200); expect(own.body.data.actingSessionId).toBe(world.owner.session.sessionId);
      }
      expect((await request(worlds[0].owner, '/dashboard/permissions')).status).toBe(200); expect((await request(worlds[0].owner, '/api/enterprise/regions')).status).toBe(404);
      const stored = await snapshot(worlds), counts = [3, 3, 1, 3, 3, 1, 1, 2, 1, 1]; stored.forEach((group, index) => expect(group.rows).toHaveLength(counts[index % TABLES.length]));
      const ownership = await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner))); expect(ownership.every(group => Object.values(group).every(rows => rows.length > 0))).toBe(true); const privateState = await aclAndRoles();
      const oldEntries = await publicEntries(); proof.groups.push('genuine acceptedb318291/295 with nonempty BOTH-company ten Part2 journals, seven ownership tables and145private ACLs'); await stop();
      server = await startProcess(f, 'current', materials); const upgraded = await migrationHistory(ROOT); expect(upgraded.slice(0, 291)).toEqual(history);
      expect(await snapshot(worlds)).toEqual(stored); expect(await aclAndRoles()).toEqual(privateState); expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership);
      const entries = await publicEntries(), added = entries.filter(value => !oldEntries.includes(value)); expect(oldEntries.every(value => entries.includes(value))).toBe(true);
      expect(added).toEqual(['canonical_enterprise_region_v1_commit(uuid,uuid,text,uuid,text,uuid,jsonb)', 'canonical_enterprise_region_v1_preview(uuid,uuid,text,uuid,text,jsonb)', 'canonical_enterprise_region_v1_read(uuid,uuid,text,uuid,uuid,text,integer)']);
      proof.groups.push('genuine current source adds only296 and exactly three reviewed runtime SQL entries; all inherited145ACLs and rows remain exact');
      for (let index = 0; index < worlds.length; index++) { const world = worlds[index], definition = { name: 'Known post-upgrade region ' + index, overlapRule: regionContract.OVERLAP, locations: [{ locationId: world.location.locationId, pin: world.location.pin }] };
        const created = (await regions.apply(world.owner, 'create', null, definition)).receipt, active = (await regions.apply(world.owner, 'activate', created)).receipt;
        world.region = (await regions.apply(world.owner, 'revise', active, { ...definition, name: 'Explicit revised post-upgrade region ' + index })).receipt;
        expect((await regions.read(world.owner)).regions[0].effectiveState).toBe('active'); }
      const regional = await regionState(worlds); proof.groups.push('actual mounted current3A creates known3+3 region histories without adopting or changing inherited ownership/Part2 rows'); await stop();
      server = await startProcess(f, 'prior', materials, { expectMissing296: true }); expect(server.startupDenied).toBe(true); await stop();
      expect(await migrationHistory(ROOT)).toEqual(upgraded); expect(await snapshot(worlds)).toEqual(stored); expect(await regionState(worlds)).toEqual(regional); expect(await aclAndRoles()).toEqual(privateState); expect(await publicEntries()).toEqual(entries);
      expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership); proof.groups.push('genuine b318 refuses missing296 before grants; all old145 and new39 ACLs, nonempty region/Part2 rows and ownership remain exact');
      if (process.env.M29_PART2G_PHYSICAL_RESTART === '1') { expect(process.env.M29_DISPOSABLE_RESTART).toBe('1'); await f.restartCluster(); proof.physicalRestart = true; proof.groups.push('guarded actual postmaster restart after old-source refusal'); }
      server = await startProcess(f, 'current', materials); expect(await migrationHistory(ROOT)).toEqual(upgraded); expect(await snapshot(worlds)).toEqual(stored); expect(await regionState(worlds)).toEqual(regional); expect(await aclAndRoles()).toEqual(privateState); expect(await publicEntries()).toEqual(entries);
      expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership);
      for (const world of worlds) { const mine = await request(world.owner, '/api/enterprise/recovery/mine'); expect(mine.status).toBe(200); expect(mine.body.data.actingSessionId).toBe(world.owner.session.sessionId); const region = await regions.read(world.owner); expect(region.regions[0].pin).toEqual(world.region.pin); expect(region.regions[0].effectiveState).toBe('active'); }
      expect((await request(worlds[0].owner, '/dashboard/permissions')).status).toBe(200); if (process.env.M29_PART2G_REQUIRE_CLEAN_SOURCE === '1') expect(server.source.worktreeMatchesHead).toBe(true);
      proof.groups.push('new genuine current process recovers both known region histories, mounted Part2/region consumers and184 exact ACLs'); await stop();
      proof.regionState = regional; proof.migrations = { before: 291, after: 292, through: 296, no297: true }; proof.newRuntimeEntries = added;
      successful = true;
    } finally {
      try { await stop(); } finally { if (f) { fs.writeFileSync(path.join(f.evidence, 'part2g-compatibility.json'), JSON.stringify({ ...proof, successful }, null, 2) + '\n', { flag: 'wx' }); await f.close(); } if (previous.present) process.env.M29_PART1F_EVIDENCE_DIR = previous.value; else delete process.env.M29_PART1F_EVIDENCE_DIR; }
    }
  }, 240000);
});
