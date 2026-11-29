'use strict';

const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { startProcess } = require('../helpers/m29-part3b-process-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { EnterpriseRegionalReadRepository } = require('../../src/enterprise/regionalReadRepository');
const enabled = process.env.M19_PG_ADMIN_URL && process.env.M29_DISPOSABLE_RESTART === '1';
(enabled ? describe : describe.skip)('Mission29 3B genuine canonical prior/current persistence and restart', () => {
  test('exact prior2806/current292 same-schema processes retain nonempty A+B pins, private ACLs and ownership across real restart', async () => {
    const previous = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (previous.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(previous.value) + '-part3b';
    let f, server, passed = false;
    const proof = { at: new Date().toISOString(), writerOnly: true, fictionalOnly: true, mocks: false, groups: [], processes: [], physicalRestart: false, privateMaterialCaptured: false };
    const successfulPosts = [];
    const request = async (actor, endpoint, options) => { const result = await server.request(actor, endpoint, options);
      if (options?.method === 'POST' && result.status < 400) successfulPosts.push({ actor, path: endpoint, result }); return result; };
    const regions = createRegionClient(request);
    const actorInput = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
    async function stop() { if (server) { proof.processes.push(await server.stop()); server = null; } }
    async function location(actor, action, head, change) {
      const context = await request(actor, '/api/enterprise/context'); expect(context.status).toBe(200);
      const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId: head?.locationId || crypto.randomUUID(), expected: head?.pin || { id: null, revision: 0, digest: null }, change, reason: 'Fictional exact source compatibility review', profilePin: context.body.data.source.profilePin };
      const preview = await request(actor, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); expect(preview.status).toBe(200);
      const commit = await request(actor, '/api/enterprise/locations/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ ...body, review: { ...preview.body.data.review, confirmed: true } }) }); expect(commit.status).toBe(201); return commit.body.data.receipt;
    }
    async function regionalSnapshot(worlds) {
      const client = await f.owner.connect(), result = [];
      try { await client.query('BEGIN READ ONLY'); for (const world of worlds) {
        await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [world.actor.organizationId]);
        const rows = (await client.query("SELECT id,region_id,revision,digest,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS raw_row_hash FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 ORDER BY organization_revision", [world.actor.organizationId])).rows;
        expect(rows).toHaveLength(2); expect(rows.at(-1).id).toBe(world.head.pin.id); expect(rows.at(-1).digest).toBe(world.head.pin.digest); result.push({ company: world.actor.organizationId, rows });
      } await client.query('ROLLBACK'); } finally { client.release(); } return result;
    }
    async function regionAcl() {
      return (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND left(p.proname,28)='canonical_enterprise_region_' ORDER BY kind,identity`)).rows;
    }
    async function allEnterpriseSecurity() {
      const prefix = "left(c.relname,length('canonical_enterprise_'))='canonical_enterprise_'";
      const acl = (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND ${prefix}
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND ${prefix} AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND left(p.proname,length('canonical_enterprise_'))='canonical_enterprise_' ORDER BY kind,identity`)).rows;
      const relations = (await f.owner.query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND ${prefix} ORDER BY c.relname`)).rows;
      expect(relations.map(row => row.relname)).toEqual(['canonical_enterprise_location_revisions_v1', 'canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_fences_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_delegation_revisions_v1', 'canonical_enterprise_assurance_policy_revisions_v1', 'canonical_enterprise_assurance_session_events_v1', 'canonical_enterprise_assurance_trust_revisions_v1', 'canonical_enterprise_assurance_uses_v1', 'canonical_enterprise_recovery_revisions_v1', 'canonical_enterprise_region_revisions_v1'].sort());
      expect(relations.every(row => row.relrowsecurity && row.relforcerowsecurity && row.owner === f.roles.owner)).toBe(true);
      expect(acl.filter(row => row.kind === 'function').length).toBeGreaterThan(100); expect(acl.filter(row => row.kind === 'column').length).toBeGreaterThan(200);
      const roles = (await f.owner.query('SELECT rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=ANY($1::TEXT[]) ORDER BY rolname', [Object.values(f.roles)])).rows;
      expect(roles).toHaveLength(2); expect(roles.every(row => !row.rolsuper && !row.rolbypassrls && !row.rolcreaterole && !row.rolcreatedb)).toBe(true);
      return { acl, relations, roles };
    }
    const auditObservations = [];
    async function exactAudit(event) {
      const requestId = event.result.body.requestId; expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      let rows = []; const deadline = Date.now() + 1250;
      do { rows = (await f.owner.query("SELECT id,organization_id,user_id,action,entity_type,entity_id,ip_address,details FROM public.audit_logs WHERE details->>'requestId'=$1", [requestId])).rows;
        if (!rows.length) await new Promise(resolve => setTimeout(resolve, 5));
      } while (!rows.length && Date.now() < deadline);
      expect(rows).toHaveLength(1); const row = rows[0];
      expect(row).toMatchObject({ organization_id: event.actor.organizationId, user_id: event.actor.userId, action: 'POST ' + event.result.status, entity_type: 'api_request', entity_id: '', ip_address: '',
        details: { actorLabel: 'authenticated', role: event.actor.role, requestId, correlationId: requestId, beforeState: null,
          afterState: { method: 'POST', path: event.path, status: event.result.status } } });
      expect(Number.isInteger(row.details.afterState.duration)).toBe(true); return row;
    }
    async function unchangedSourcesAndExactAudit(before, expected = []) {
      const observed = [];
      for (const event of expected) {
        expect(event.result.status).toBe(200); const row = await exactAudit({ ...event, path: '/api/enterprise/regional/read-model' }), requestId = event.result.body.requestId; observed.push(row.id);
        auditObservations.push({ id: row.id, organizationId: row.organization_id, actor: row.user_id, requestId, action: row.action, entityType: row.entity_type, path: row.details.afterState.path, status: 200 });
      }
      const current = await guardSnapshot(); expect(current.map(row => row.organizationId)).toEqual(before.map(row => row.organizationId)); const added = [];
      for (let index = 0; index < before.length; index++) {
        expect(current[index].rows.filter(row => row.ledger !== 'audit_logs')).toEqual(before[index].rows.filter(row => row.ledger !== 'audit_logs'));
        for (const row of before[index].rows.filter(row => row.ledger === 'audit_logs')) expect(current[index].rows.find(value => value.ledger === row.ledger && value.id === row.id)).toEqual(row);
        added.push(...current[index].rows.filter(row => row.ledger === 'audit_logs' && !before[index].rows.some(prior => prior.ledger === row.ledger && prior.id === row.id)).map(row => row.id));
      }
      expect(added.sort()).toEqual(observed.sort()); return current;
    }
    let guard;
    async function guardSnapshot() { await guard.settled(); return guard.snapshot(); }
    try {
      f = await createArchitectureFixture(); server = await startProcess(f, 'prior'); const worlds = [];
      const accounts = createNormalAccountClient({ get owner() { return f.owner; }, get origin() { return server.origin; }, fetchAs: (actor, endpoint, options = {}) => fetch(server.origin + endpoint, { ...options, headers: { ...actor.session.headers, ...options.headers } }), json: request });
      for (const label of ['A', 'B']) {
        const issued = await accounts.login(await f.actor('Fictional regional compatibility ' + label)); expect(issued.status).toBe(200); const actor = issued.actor;
        const created = await location(actor, 'create', null, { name: 'Fictional explicit canonical member ' + label, address: null }), member = await location(actor, 'activate', created, {});
        const draft = (await regions.apply(actor, 'create', null, { name: 'Fictional exact current region ' + label, overlapRule: 'allow_same_company', locations: [{ locationId: member.locationId, pin: member.pin }] })).receipt;
        const head = (await regions.apply(actor, 'activate', draft)).receipt;
        const until = new Date(Date.now()).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z'), from = new Date(Date.now() - 86400000).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z');
        worlds.push({ actor, member, head, query: { contract: 'northstar.enterprise.regional-read.v1', regions: [{ reference: { kind: 'region_identity', organizationId: actor.organizationId, id: head.regionId }, pin: head.pin }], window: { fromInclusive: from, untilExclusive: until }, displayTimeZone: 'UTC' } });
      }
      guard = createCaseGuard({ get owner() { return f.owner; }, db: { getPool: () => f.runtime }, outbound: [] }, expect); await guard.initialize(); guard.add(...worlds.map(world => world.actor));
      expect(successfulPosts).toHaveLength(16); for (const event of successfulPosts) await exactAudit(event);
      let stored = await guardSnapshot(); const initialStored = stored, regionRows = await regionalSnapshot(worlds), ownership = await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor))), inheritedAcl = await guard.acl(), newAcl = await regionAcl(), security = await allEnterpriseSecurity();
      expect(newAcl).toHaveLength(39); expect(stored).toHaveLength(2); expect(stored.every(world => world.rows.length > 10)).toBe(true);
      const model = world => request(world.actor, '/api/enterprise/regional/read-model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(world.query) });
      for (const world of worlds) { const prior = await model(world); expect(prior.status).toBe(404); expect(prior.body).not.toHaveProperty('data'); }
      stored = await unchangedSourcesAndExactAudit(stored);
      proof.groups.push('genuine exact accepted2806 starts all292 and creates known2+2 region and location chains; new read endpoint absent404, no schema upgrade invented'); await stop();
      server = await startProcess(f, 'current'); const facts = [], firstReads = [];
      for (const world of worlds) { const result = await model(world); expect(result.status).toBe(200); expect(result.body.data.metrics.location_lifecycle_records.value).toBe(2); expect(result.body.data.metrics.registered_member_locations.value).toBe(1); expect(result.body.data.scope.regions[0].pin).toEqual(world.head.pin); facts.push(result.body.data.factsDigest);
        const direct = await new EnterpriseRegionalReadRepository(f.runtime).read(actorInput(world.actor), world.query); expect(direct.factsDigest).toBe(result.body.data.factsDigest); firstReads.push({ actor: world.actor, result }); }
      stored = await unchangedSourcesAndExactAudit(stored, firstReads); expect(await regionalSnapshot(worlds)).toEqual(regionRows); expect(await guard.acl()).toEqual(inheritedAcl); expect(await regionAcl()).toEqual(newAcl);
      expect(await allEnterpriseSecurity()).toEqual(security);
      expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor)))).toEqual(ownership);
      proof.groups.push('genuine current process and restricted repositories aggregate BOTH companies; business/auth/private/prior-audit rows and full security catalogue unchanged; exactly2 attributable POST200 audit appends'); await stop();
      server = await startProcess(f, 'prior'); for (const world of worlds) { expect((await model(world)).status).toBe(404); const current = await regions.read(world.actor); expect(current.regions[0].pin).toEqual(world.head.pin); expect(current.regions[0].effectiveState).toBe('active'); }
      stored = await unchangedSourcesAndExactAudit(stored); expect(await regionalSnapshot(worlds)).toEqual(regionRows); expect(await guard.acl()).toEqual(inheritedAcl); expect(await regionAcl()).toEqual(newAcl);
      expect(await allEnterpriseSecurity()).toEqual(security);
      proof.groups.push('genuine exact prior2806 remains compatible after current no-schema read deployment, with same private ACLs, sources and old safe access; not an old missing296 refusal'); await stop();
      await f.restartCluster(); proof.physicalRestart = true; server = await startProcess(f, 'current');
      const restartReads = [];
      for (let index = 0; index < worlds.length; index++) { const result = await model(worlds[index]); expect(result.status).toBe(200); expect(result.body.data.factsDigest).toBe(facts[index]); expect((await new EnterpriseRegionalReadRepository(f.runtime).read(actorInput(worlds[index].actor), worlds[index].query)).factsDigest).toBe(facts[index]); restartReads.push({ actor: worlds[index].actor, result }); }
      stored = await unchangedSourcesAndExactAudit(stored, restartReads); expect(await regionalSnapshot(worlds)).toEqual(regionRows); expect(await guard.acl()).toEqual(inheritedAcl); expect(await regionAcl()).toEqual(newAcl); expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor)))).toEqual(ownership);
      expect(await allEnterpriseSecurity()).toEqual(security);
      const migrations = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows; expect(migrations).toHaveLength(292); expect(migrations.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.resolve(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
      proof.groups.push('actual guarded PostgreSQL restart/fourth process preserves BOTH-company facts, all business/auth/private/prior-audit hashes and complete security catalogue; exactly2 further POST200 audits and292 checksums');
      proof.regionRows = regionRows; proof.initialSafeStoredRowHashes = initialStored; proof.finalSafeStoredRowHashes = stored; proof.exactAttributableNewSecurityAudits = auditObservations; expect(auditObservations).toHaveLength(4);
      proof.factsDigests = facts; proof.aclRecords = { inheritedSubset: inheritedAcl.length, region: newAcl.length, completeEnterprisePrefix: security.acl.length }; proof.allEnterpriseSecurity = security; proof.migrations = { count: 292, latest: 296, no297: true };
      await stop(); passed = true;
    } finally { try { await stop(); } finally { if (f) { fs.writeFileSync(path.join(f.evidence, 'part3b-regional-read-restart.json'), JSON.stringify({ ...proof, passed }, null, 2) + '\n', { flag: 'wx' }); await f.close(); } if (previous.present) process.env.M29_PART1F_EVIDENCE_DIR = previous.value; else delete process.env.M29_PART1F_EVIDENCE_DIR; } }
  }, 240000);
});
