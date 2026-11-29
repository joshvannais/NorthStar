'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { provisionDurableSession } = require('../helpers/account-session-fixture');
const { createDelegationClient, empty } = require('../helpers/m29-part2d-delegation-client');
const { createAssuranceClient } = require('../helpers/m29-part2e-assurance-client');
const { createControlledMaterial } = require('../helpers/m29-part2e-controlled-adapter');
const { createRecoveryClient, expected } = require('../helpers/m29-part2f-recovery-client');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { verifyPriorSource, startAcceptedPriorProcess, startCurrentRecoveryProcess } = require('../helpers/m29-part2f-process-fixture');
const assignments = require('../../src/enterprise/assignmentContract'), c = require('../../src/enterprise/assuranceContract');
const ROOT = path.resolve(__dirname, '../..'), R = 'canonical_enterprise_recovery_revisions_v1';
const oldTables = ['canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_location_revisions_v1', 'canonical_enterprise_delegation_revisions_v1', 'canonical_enterprise_assurance_trust_revisions_v1', 'canonical_enterprise_assurance_policy_revisions_v1', 'canonical_enterprise_assurance_session_events_v1', 'canonical_enterprise_assurance_uses_v1'];
(process.env.M19_PG_ADMIN_URL ? describe : describe.skip)('Mission29 2F genuine acceptedf317 upgrade and private audit recovery', () => {
  test('both-company nonempty old and new records survive upgrade, optional physical restart, old-source refusal and genuine new process', async () => {
    const priorEvidence = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (priorEvidence.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(priorEvidence.value) + '-part2f';
    let f, server, successful = false;
    const proof = { independent: false, fictionalOnly: true, actualProviderFederation: false, privateMaterialCaptured: false, groups: [], processes: [], physicalRestart: false };
    const request = (actor, url, options) => server.request(actor, url, options), delegation = createDelegationClient(request), assurance = createAssuranceClient(request), recovery = createRecoveryClient(request);
    async function stop() { if (server) { proof.processes.push(await server.stop()); server = null; } }
    async function extra(owner) {
      const userId = crypto.randomUUID(); await f.owner.query("INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,'Distinct controlled2F actor',$3,'local-only','admin','active')", [userId, owner.organizationId, userId + '@example.test']);
      return { organizationId: owner.organizationId, userId, role: 'admin', session: await provisionDurableSession(f.owner, { organizationId: owner.organizationId, userId, role: 'admin' }) };
    }
    async function scoped(table, owner) {
      const connection = await f.owner.connect(), guc = table === R ? 'northstar.enterprise_recovery_company_id' : table.includes('_assurance_') ? 'northstar.enterprise_assurance_company_id' : table.includes('_delegation_') ? 'northstar.enterprise_delegation_company_id' : table.includes('_assignment_') ? 'northstar.enterprise_assignment_company_id' : table.includes('_role_') ? 'northstar.enterprise_role_company_id' : 'northstar.enterprise_company_id';
      try { await connection.query('BEGIN READ ONLY'); await connection.query('SELECT set_config($1,$2,true)', [guc, owner.organizationId]);
        return (await connection.query('SELECT id,organization_id,encode(sha256(convert_to(to_jsonb(r)::TEXT,\'UTF8\')),\'hex\') AS raw_row_sha256 FROM public.' + table + ' r WHERE organization_id=$1 ORDER BY recorded_at,id', [owner.organizationId])).rows;
      } finally { await connection.query('ROLLBACK'); connection.release(); }
    }
    async function snapshots(worlds, tables) { const result = []; for (const table of tables) for (const world of worlds) result.push({ table, company: world.owner.organizationId, rows: await scoped(table, world.owner) }); return result; }
    async function acl() { return (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[])
      UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND (p.proname LIKE 'canonical_enterprise_assurance_v1_%' OR p.proname LIKE 'canonical_enterprise_recovery_v1_%') ORDER BY kind,identity`, [[...oldTables.filter(name => name.includes('_assurance_')), R]])).rows; }
    async function activeLocation(owner) {
      const locationId = crypto.randomUUID(); let pin = empty(), result;
      for (const action of ['create', 'activate']) { const context = expected(await request(owner, '/api/enterprise/context'), 200), body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected: pin, change: action === 'create' ? { name: 'Acceptedf317 retained source', address: null } : {}, reason: 'Explicit genuine prior source', profilePin: context.source.profilePin };
        const review = expected(await delegation.post(owner, '/api/enterprise/locations/preview', body), 200); result = expected(await delegation.post(owner, '/api/enterprise/locations/commit', { ...body, review: { ...review.review, confirmed: true } }, crypto.randomUUID()), 201).receipt; pin = result.pin; }
      return result;
    }
    async function governed(world, label) {
      const issued = (await delegation.apply(world.owner, 'issue', null, await delegation.intent(world, { change: { name: label + crypto.randomUUID() } }))).ticket;
      const approved = (await delegation.apply(world.approvers[0], 'approve', issued)).ticket; return (await delegation.prepare(world.executor, 'execute', approved)).committed;
    }
    try {
      proof.priorSource = verifyPriorSource(); f = await createArchitectureFixture();
      const worlds = [];
      const accounts = createNormalAccountClient({ owner: f.owner, get origin() { return server.origin; }, fetchAs: (actor, endpoint, options = {}) => fetch(server.origin + endpoint, { ...options, headers: { ...actor.session.headers, ...options.headers } }), json: request });
      for (const label of ['A', 'B']) { const owner = await f.actor('Acceptedf317 private ' + label), executor = await extra(owner), approver = await extra(owner); await accounts.prepare(owner); await accounts.prepare(executor); worlds.push({ owner, executor, approvers: [approver] }); }
      const materials = worlds.map((_world, i) => createControlledMaterial({ description: { contract: c.ADAPTER, adapterId: 'recovery-controlled-' + i, adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-enterprise-controlled', tier: c.TIER } }));
      server = await startAcceptedPriorProcess(f, { materials }); expect((await request(worlds[0].owner, '/api/enterprise/recovery/mine')).status).toBe(404);
      const oldHistory = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows; expect(oldHistory).toHaveLength(290); expect(oldHistory.at(-1).filename).toBe('294_enterprise_session_assurance_v1.sql'); expect(oldHistory.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(proof.priorSource.root, 'migrations')).map(row => [row.file, row.digest]));
      for (let i = 0; i < worlds.length; i++) {
        const world = worlds[i]; world.executor = (await accounts.login(world.executor)).actor; expect(world.executor.session.sessionId).toBeTruthy(); world.role = await delegation.activeRole(world.owner); world.location = await activeLocation(world.owner); world.target = world.location;
        world.assignments = { owner: await delegation.assign(world.owner, world.owner, world.role), executor: await delegation.assign(world.owner, world.executor, world.role), approvers: [await delegation.assign(world.owner, world.approvers[0], world.role)] };
        await materials[i].installTrust(f.owner, world.owner.organizationId); await assurance.policy(world.owner, materials[i], null, { maxAuthenticationAgeSeconds: 3600, challengeLifetimeSeconds: 300 });
        const packet = await governed(world, 'Accepted prior assured rename '), evidence = await assurance.stepUp(world.executor, materials[i]), done = await assurance.execute(world.executor, evidence, packet);
        world.location = done.result.operation.operation.data.receipt; world.target = world.location;
      }
      const inherited = await snapshots(worlds, oldTables), counts = [3, 3, 1, 3, 3, 1, 1, 2, 1];
      inherited.forEach((group, index) => expect(group.rows).toHaveLength(counts[Math.floor(index / 2)]));
      const ownership = await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner))); expect(ownership.every(value => Object.values(value).every(rows => rows.length > 0))).toBe(true);
      proof.groups.push('genuine acceptedf317 canonical process: exact290/294 plus nonempty both-company role/assignment/use/location/governance and T1/P1/E2/U1, seven ownership tables'); await stop();
      server = await startCurrentRecoveryProcess(f, materials);
      const upgraded = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows; expect(upgraded).toHaveLength(291); expect(upgraded.slice(0, 290)).toEqual(oldHistory); expect(upgraded.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql'); expect(upgraded.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(ROOT, 'migrations')).map(row => [row.file, row.digest]));
      expect(await snapshots(worlds, oldTables)).toEqual(inherited); for (const world of worlds) expect(await scoped(R, world.owner)).toEqual([]); expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership);
      proof.groups.push('current actual process upgrades290→291: all old immutable/private rows and ownership unchanged, new audit initially empty without adoption');
      const replay = [];
      for (let i = 0; i < worlds.length; i++) {
        const world = worlds[i], issuedOther = await accounts.login(world.owner); expect(issuedOther.status).toBe(200);
        replay.push(await recovery.apply(world.owner, 'revoke_sessions', world.owner, { sessionIds: [issuedOther.actor.session.sessionId] })); expect((await request(issuedOther.actor, '/api/auth/me')).status).toBe(401);
        const revoked = await recovery.apply(world.owner, 'revoke_membership', world.executor); expect((await request(world.executor, '/api/auth/me')).status).toBe(401);
        await recovery.apply(world.owner, 'restore_membership', world.executor, { source: { kind: 'membership_revocation', pin: revoked.result.receipt.pin } });
        expect((await request(world.executor, '/api/auth/me')).status).toBe(401); expect((await accounts.refresh(world.executor)).status).toBe(403); const logged = await accounts.login(world.executor); expect(logged.status).toBe(200); world.executor = logged.actor;
        const current = expected(await request(world.owner, '/api/enterprise/assignments'), 200), revokeBody = { contract: assignments.CONTRACT, action: 'revoke', assignmentId: world.assignments.executor.assignmentId, expected: world.assignments.executor.pin, grant: null, reason: 'New explicit post-restore assignment review', authorityBinding: current.authority.binding };
        const preview = expected(await delegation.post(world.owner, '/api/enterprise/assignments/preview', revokeBody), 200), revokedGrant = expected(await delegation.post(world.owner, '/api/enterprise/assignments/commit', { ...revokeBody, review: { ...preview.review, confirmed: true } }, crypto.randomUUID()), 201).receipt;
        const recovered = await recovery.apply(world.owner, 'recover_assignment', world.executor, { source: { kind: 'assignment', assignmentId: revokedGrant.assignmentId, expected: revokedGrant.pin, replacementAssignmentId: crypto.randomUUID(), expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 600000).toISOString() } }); world.assignments.executor = recovered.result.receipt.upstreamReceipt;
        const ready = await governed(world, 'New explicit recovered rename '), evidence = await assurance.stepUp(world.executor, materials[i]); await assurance.execute(world.executor, evidence, ready);
      }
      const tables = [...oldTables, R], stored = await snapshots(worlds, tables); for (const group of stored) expect(group.rows.length).toBeGreaterThan(0); expect(stored.filter(row => row.table === R).map(row => row.rows.length)).toEqual([4, 4]);
      for (const group of inherited) expect(stored.find(row => row.table === group.table && row.company === group.company).rows.filter(row => group.rows.some(old => old.id === row.id))).toEqual(group.rows);
      const privateAcl = await acl(); expect(privateAcl).toHaveLength(145); expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership);
      proof.groups.push('actual reviewed revoke/restore and NEW292 recovery plus fresh controlled assured operation: R4 each; old sessions remain revoked and old scoped/private rows stay attributable'); await stop();
      if (process.env.M29_PART2F_PHYSICAL_RESTART === '1') { expect(process.env.M29_DISPOSABLE_RESTART).toBe('1'); await f.restartCluster(); proof.physicalRestart = true; proof.groups.push('guarded physical PostgreSQL postmaster restart preserves both nonempty company histories and all145 private ACLs'); }
      expect(await snapshots(worlds, tables)).toEqual(stored); expect(await acl()).toEqual(privateAcl);
      const refused = await startAcceptedPriorProcess(f, { materials, expectMissing295: true }); expect(refused.startupDenied).toBe(true); expect(refused.childExitCode).toBe(1); proof.processes.push(refused);
      expect(await snapshots(worlds, tables)).toEqual(stored); expect(await acl()).toEqual(privateAcl); expect((await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows).toEqual(upgraded);
      proof.groups.push('genuine oldf317 refuses missing295 before grant: all145 private ACLs and known BOTH-company builtin row hashes unchanged; old-image rollback unsupported');
      server = await startCurrentRecoveryProcess(f, materials); const currentProcesses = proof.processes.filter(row => row.source.worktreeRawManifestSha256); expect(currentProcesses).toHaveLength(1); expect(server.nonce).not.toBe(currentProcesses[0].nonce);
      for (let i = 0; i < worlds.length; i++) { const result = expected(await recovery.post(worlds[i].owner, '/api/enterprise/recovery/commit', replay[i].committed, replay[i].key), 200); expect(result.receipt).toEqual(replay[i].result.receipt); }
      expect(await snapshots(worlds, tables)).toEqual(stored); expect(await acl()).toEqual(privateAcl); expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.owner)))).toEqual(ownership);
      proof.groups.push('fresh actual current canonical process recovers exact own-session receipts without new audit/effects, no role/record adoption or old-session revival');
      proof.history = stored; proof.privateAcl = privateAcl; proof.migrations = { before: 290, after: 291, latest: 295, no296: true, exactChecksums: true }; await stop(); successful = true;
    } finally {
      const failures = [], finish = async work => { try { await work(); } catch (error) { failures.push(error); } };
      try { if (server) await finish(stop); if (f) { await finish(() => f.close()); proof.observations = f.observations; proof.successful = successful; await finish(async () => fs.writeFileSync(path.join(f.evidence, 'part2f-upgrade-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })); } }
      finally { if (priorEvidence.present) process.env.M29_PART1F_EVIDENCE_DIR = priorEvidence.value; else delete process.env.M29_PART1F_EVIDENCE_DIR; }
      if (failures.length) throw new AggregateError(failures, 'Every2F fixture cleanup stage attempted');
    }
  }, 300000);
});
