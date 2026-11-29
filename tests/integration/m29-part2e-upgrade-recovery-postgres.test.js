'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { provisionDurableSession } = require('../helpers/account-session-fixture');
const { createDelegationClient, empty } = require('../helpers/m29-part2d-delegation-client');
const { createAssuranceClient } = require('../helpers/m29-part2e-assurance-client');
const { createControlledMaterial } = require('../helpers/m29-part2e-controlled-adapter');
const { verifyPriorSource, startAcceptedPriorProcess, startCurrentAssuranceProcess } = require('../helpers/m29-part2e-process-fixture');
const assignments = require('../../src/enterprise/assignmentContract'), roles = require('../../src/enterprise/customRoleContract'), c = require('../../src/enterprise/assuranceContract');
const ROOT = path.resolve(__dirname, '../..'), actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const T = 'canonical_enterprise_assurance_trust_revisions_v1', P = 'canonical_enterprise_assurance_policy_revisions_v1', E = 'canonical_enterprise_assurance_session_events_v1', U = 'canonical_enterprise_assurance_uses_v1';
actual('Mission29 2E genuine accepted3a818 upgrade, private ACL refusal and unchanged-material recovery', () => {
  test('nonempty both-company old and new histories survive actual prior/current processes and the optional exclusive physical restart', async () => {
    const priorEvidence = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (priorEvidence.present && priorEvidence.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(priorEvidence.value) + '-part2e';
    let f, server, successful = false;
    const proof = { independent: false, fictionalOnly: true, actualProviderFederation: false, privateMaterialCaptured: false, groups: [], processes: [], physicalRestart: false };
    const request = (actor, url, options) => server.request(actor, url, options), delegation = createDelegationClient(request), assurance = createAssuranceClient(request);
    async function extra(owner, label) {
      const userId = crypto.randomUUID(); await f.owner.query("INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,$3,$4,'local-only','admin','active')", [userId, owner.organizationId, label, userId + '@example.test']);
      return { organizationId: owner.organizationId, userId, role: 'admin', session: await provisionDurableSession(f.owner, { organizationId: owner.organizationId, userId, role: 'admin' }) };
    }
    async function scoped(table, owner) {
      const connection = await f.owner.connect(), guc = table.includes('_assurance_') ? 'northstar.enterprise_assurance_company_id' : table.includes('_delegation_') ? 'northstar.enterprise_delegation_company_id' : table.includes('_assignment_') ? 'northstar.enterprise_assignment_company_id' : table.includes('_role_') ? 'northstar.enterprise_role_company_id' : 'northstar.enterprise_company_id';
      try { await connection.query('BEGIN READ ONLY'); await connection.query('SELECT set_config($1,$2,true)', [guc, owner.organizationId]);
        // Hash private trust rows inside PostgreSQL. Never capture pads, full
        // rows, opaque assertions, MAC packets or reusable proof documents.
        return (await connection.query('SELECT id,organization_id,encode(sha256(convert_to(to_jsonb(r)::TEXT,\'UTF8\')),\'hex\') AS raw_row_sha256 FROM public.' + table + ' r WHERE organization_id=$1 ORDER BY recorded_at,id', [owner.organizationId])).rows;
      } finally { await connection.query('ROLLBACK'); connection.release(); }
    }
    async function both(table, worlds, count, knownIds = null) {
      const result = [];
      for (let i = 0; i < worlds.length; i++) { const rows = await scoped(table, worlds[i].owner); expect(rows).toHaveLength(count); expect(rows.every(row => row.organization_id === worlds[i].owner.organizationId)).toBe(true); if (knownIds) expect(rows.at(-1).id).toBe(knownIds[i]); result.push(rows); }
      return result;
    }
    async function aclSnapshot() {
      return (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[])
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_assurance_v1_%' ORDER BY kind,identity`, [[T, P, E, U]])).rows;
    }
    async function location(owner) {
      const locationId = crypto.randomUUID();
      async function transition(action, expected, change) {
        const context = await request(owner, '/api/enterprise/context'); expect(context.status).toBe(200);
        const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected, change, reason: 'Genuine accepted source compatibility', profilePin: context.body.data.source.profilePin };
        const preview = await delegation.post(owner, '/api/enterprise/locations/preview', body); expect(preview.status).toBe(200);
        const result = await delegation.post(owner, '/api/enterprise/locations/commit', { ...body, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID()); expect(result.status).toBe(201); return result.body.data.receipt;
      }
      const created = await transition('create', empty(), { name: 'Accepted3a818 retained location', address: null }); return transition('activate', created.pin, {});
    }
    async function oldScopedRename(world) {
      const context = await request(world.executor, '/api/enterprise/context'), mine = await request(world.executor, '/api/enterprise/assignments/mine');expect(context.status).toBe(200);expect(mine.status).toBe(200);
      const core = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: world.location.locationId, expected: world.location.pin, change: { name: 'Accepted3a818 scoped predecessor' }, reason: 'Known nonempty inherited use', profilePin: context.body.data.source.profilePin };
      const preview = await delegation.post(world.executor, '/api/enterprise/locations/preview', core); expect(preview.status).toBe(200);
      const packet = { contract: assignments.USE, assignmentId: world.assignments.executor.assignmentId, expected: world.assignments.executor.pin, authorityBinding: mine.body.data.authority.binding, scope: world.assignments.executor.grant.scope, operation: roles.catalogue()[12].operation, request: { ...core, review: { ...preview.body.data.review, confirmed: true } } };
      const result = await delegation.post(world.executor, '/api/enterprise/assignments/use', packet, crypto.randomUUID());expect(result.status).toBe(201);world.location = result.body.data.data.receipt;world.target = world.location;
    }
    async function approved(world) {
      const issued = (await delegation.apply(world.owner, 'issue', null, await delegation.intent(world, { change: { name: 'Explicit distinct reviewed successor ' + crypto.randomUUID() } }))).ticket;return (await delegation.apply(world.approvers[0], 'approve', issued)).ticket;
    }
    async function stop() { if (server) { proof.processes.push(await server.stop());server = null; } }
    try {
      proof.priorSource = verifyPriorSource();f = await createArchitectureFixture();
      const owners = [await f.actor('Accepted3a818 private A'), await f.actor('Accepted3a818 private B')], worlds = [];
      for (const owner of owners) worlds.push({ owner, executor: await extra(owner, 'Distinct current executor'), approvers: [await extra(owner, 'Distinct current approver')] });
      server = await startAcceptedPriorProcess(f);
      expect((await request(owners[0], '/api/enterprise/assurance/session')).status).toBe(404);
      const oldHistory = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;expect(oldHistory).toHaveLength(289);expect(oldHistory.at(-1).filename).toBe('293_enterprise_delegation_approval_governance_v1.sql');
      expect(oldHistory.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(proof.priorSource.root, 'migrations')).map(row => [row.file, row.digest]));
      const oldExecuted = [];
      for (const world of worlds) {
        world.role = await delegation.activeRole(world.owner);world.location = await location(world.owner);world.target = world.location;
        world.assignments = { owner: await delegation.assign(world.owner, world.owner, world.role), executor: await delegation.assign(world.owner, world.executor, world.role), approvers: [await delegation.assign(world.owner, world.approvers[0], world.role)] };
        await oldScopedRename(world);const result = await delegation.apply(world.executor, 'execute', await approved(world));oldExecuted.push(result);world.location = result.result.body.data.operation.data.receipt;world.target = world.location;
      }
      const oldTables = ['canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_location_revisions_v1', 'canonical_enterprise_delegation_revisions_v1'];
      const oldCounts = [3, 3, 2, 4, 3], inherited = [];
      for (let i = 0; i < oldTables.length; i++) inherited.push(await both(oldTables[i], worlds, oldCounts[i]));
      const ownership = await Promise.all(owners.map(owner => f.ownershipSnapshot(owner)));expect(ownership.every(value => Object.values(value).every(rows => rows.length > 0))).toBe(true);
      proof.groups.push('genuine clean accepted3a818 canonical process: exact289/293, known both-company role3/assignment3/use2/location4/governance3 and seven nonempty ownership tables');await stop();
      const materials = worlds.map((_world, i) => createControlledMaterial({ description: { contract: c.ADAPTER, adapterId: 'restart-controlled-' + i, adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-enterprise-controlled', tier: c.TIER } }));
      server = await startCurrentAssuranceProcess(f, materials);
      const upgraded = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;expect(upgraded).toHaveLength(291);expect(upgraded.slice(0, 289)).toEqual(oldHistory);expect(upgraded.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql');expect(upgraded.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(ROOT, 'migrations')).map(row => [row.file, row.digest]));
      for (let i = 0; i < oldTables.length; i++) expect(await both(oldTables[i], worlds, oldCounts[i])).toEqual(inherited[i]);
      for (const owner of owners) { expect((await assurance.session(owner)).status).toBe('unconfigured');for (const table of [T, P, E, U]) expect(await scoped(table, owner)).toEqual([]); }
      expect(await Promise.all(owners.map(owner => f.ownershipSnapshot(owner)))).toEqual(ownership);proof.groups.push('actual current process upgrade289→291 preserves old rows/checksums/ownership and creates no implicit trust/policy/evidence/use');
      const executed = [], evidence = [];
      for (let i = 0; i < worlds.length; i++) {
        const world = worlds[i], material = materials[i];await material.installTrust(f.owner, world.owner.organizationId);await assurance.policy(world.owner, material, null, { maxAuthenticationAgeSeconds: 3600, challengeLifetimeSeconds: 300 });
        const ready = await delegation.prepare(world.executor, 'execute', await approved(world)), stepUp = await assurance.stepUp(world.executor, material);evidence.push(stepUp);
        executed.push(await assurance.execute(world.executor, stepUp, ready.committed));
      }
      const trusted = await both(T, worlds, 1), policies = await both(P, worlds, 1), events = await both(E, worlds, 2, evidence.map(row => row.result.receipt.pin.id)), uses = await both(U, worlds, 1, executed.map(row => row.result.receipt.id));
      const currentInherited = [];
      for (let i = 0; i < oldTables.length; i++) { const counts = [3, 3, 3, 5, 6];currentInherited.push(await both(oldTables[i], worlds, counts[i]));expect(currentInherited[i].map(rows => rows.slice(0, oldCounts[i]))).toEqual(inherited[i]); }
      const acl = await aclSnapshot();expect(acl).toHaveLength(108);proof.groups.push('real controlled cryptographic verification plus294→293→292→290 persists T1/P1/E2/U1 for each company without private material capture');await stop();
      if (process.env.M29_PART2E_PHYSICAL_RESTART === '1') { expect(process.env.M29_DISPOSABLE_RESTART).toBe('1');await f.restartCluster();proof.physicalRestart = true;proof.groups.push('guarded physical PostgreSQL postmaster restart preserves actual two-company assurance state and identity tuple currentness'); }
      expect(await both(T, worlds, 1)).toEqual(trusted);expect(await both(P, worlds, 1)).toEqual(policies);expect(await both(E, worlds, 2)).toEqual(events);expect(await both(U, worlds, 1)).toEqual(uses);expect(await aclSnapshot()).toEqual(acl);
      const denied = await startAcceptedPriorProcess(f, { expectMissing294: true });expect(denied.startupDenied).toBe(true);expect(denied.childExitCode).toBe(1);proof.processes.push(denied);
      expect((await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows).toEqual(upgraded);expect(await aclSnapshot()).toEqual(acl);
      expect(await both(T, worlds, 1)).toEqual(trusted);expect(await both(P, worlds, 1)).toEqual(policies);expect(await both(E, worlds, 2)).toEqual(events);expect(await both(U, worlds, 1)).toEqual(uses);
      proof.groups.push('genuine accepted3a818 refuses missing294 startup: all108 private table/column/function ACLs and known nonempty both-company raw-row hashes unchanged; old-image rollback is unavailable');
      server = await startCurrentAssuranceProcess(f, materials);const currentProcesses = proof.processes.filter(row => !row.source.clean);expect(currentProcesses).toHaveLength(1);expect(server.nonce === currentProcesses[0].nonce).toBe(false);
      for (let i = 0; i < worlds.length; i++) { const recovered = await assurance.post(worlds[i].executor, '/api/enterprise/assurance/execute/commit', executed[i].committed, executed[i].key);expect(recovered.status).toBe(200);expect(recovered.body.data.receipt).toEqual(executed[i].result.receipt);expect((await assurance.session(worlds[i].executor)).authority.binding).toBe(executed[i].committed.authorityBinding); }
      expect(await both(T, worlds, 1)).toEqual(trusted);expect(await both(P, worlds, 1)).toEqual(policies);expect(await both(E, worlds, 2)).toEqual(events);expect(await both(U, worlds, 1)).toEqual(uses);expect(await aclSnapshot()).toEqual(acl);
      for (let i = 0; i < oldTables.length; i++) expect(await both(oldTables[i], worlds, [3, 3, 3, 5, 6][i])).toEqual(currentInherited[i]);
      expect(await Promise.all(owners.map(owner => f.ownershipSnapshot(owner)))).toEqual(ownership);proof.groups.push('fresh actual process with exact unchanged trusted material/current persisted pins recovers both assured receipts with no new effects; ordinary tuple evidence survives genuine restart');
      proof.migrations = { before: 289, after: 291, latest: 295, no296: true, exactNamesAndChecksums: true };proof.safeHistory = { trusted, policies, events, uses };proof.privateAcl = acl;
      proof.seedBoundary = 'Stored fixture estimate values prove preservation only, never financial calculation or execution.';await stop();successful = true;
    } finally {
      const failures = [], finish = async work => { try { await work(); } catch (error) { failures.push(error); } };
      try { if (server) await finish(stop);if (f) { await finish(() => f.close());proof.observations = f.observations;proof.successful = successful;await finish(async () => fs.writeFileSync(path.join(f.evidence, 'part2e-upgrade-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })); } }
      finally { if (priorEvidence.present) process.env.M29_PART1F_EVIDENCE_DIR = priorEvidence.value;else delete process.env.M29_PART1F_EVIDENCE_DIR; }
      if (failures.length) throw new AggregateError(failures, 'Every2E fixture cleanup stage was attempted');
    }
  }, 300000);
});
