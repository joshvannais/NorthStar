'use strict';

const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { Pool } = require('pg');
const { createArchitectureFixture, roleUrl, principal } = require('../helpers/m29-part1f-fixture');
const { EnterpriseContextRepository } = require('../../src/enterprise/contextRepository');
const { EnterpriseLocationRepository } = require('../../src/enterprise/locationRepository');
const { EnterpriseCustomRoleRepository } = require('../../src/enterprise/customRoleRepository');
const roles = require('../../src/enterprise/customRoleContract'), c = require('../../src/enterprise/assignmentContract');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const ROOT = path.resolve(__dirname, '../..'), empty = () => ({ id: null, revision: 0, digest: null });

actual('Mission29 2C actual nonempty upgrade, mounted reload and missing292 recovery', () => {
  test('old287→current289 preserves both companies, explicitly assigns scoped authority, and reloads nonempty grant/use histories through genuine canonical processes', async () => {
    const oldDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'm29-part2c-old287-'));
    const priorEvidence = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    // The complete matrix also retains2B's architecture fixture. Give this new
    // suite a distinct immutable target in serial and separate Jest workers.
    if (priorEvidence.present && priorEvidence.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(priorEvidence.value) + '-part2c';
    let f, server, successful = false; const pools = new Set(), proof = { independent: false, fictionalOnly: true, groups: [], physicalRestart: false };
    async function migrate(directory) {
      const pool = new Pool({ connectionString: roleUrl(f.database.connectionString, f.roles.runtime), max: 2 }); pools.add(pool);
      try { return await f.db.runMigrations({ pool: f.owner, runtimePool: pool, ...(directory ? { migrationsDirectory: directory } : {}) }); }
      finally { await pool.end(); pools.delete(pool); }
    }
    async function scoped(table, actor) {
      const client = await f.owner.connect();
      try {
        await client.query('BEGIN READ ONLY');
        const guc = table.includes('_assignment_') ? 'northstar.enterprise_assignment_company_id' : table.includes('_role_') ? 'northstar.enterprise_role_company_id' : 'northstar.enterprise_company_id';
        await client.query('SELECT set_config($1,$2,true)', [guc, actor.organizationId]);
        return (await client.query('SELECT to_jsonb(r) AS value FROM public.' + table + ' r WHERE organization_id=$1 ORDER BY recorded_at,id', [actor.organizationId])).rows;
      } finally { await client.query('ROLLBACK'); client.release(); }
    }
    async function both(table, actors, heads, count) {
      const result = [];
      for (let index = 0; index < actors.length; index++) {
        const rows = await scoped(table, actors[index]); expect(rows).toHaveLength(count);
        if (heads) expect(rows.at(-1).value.id).toBe(heads[index].pin.id);
        result.push(rows);
      }
      return result;
    }
    async function oldLocation(actor) {
      const repository = new EnterpriseLocationRepository(f.runtime), locationId = crypto.randomUUID();
      async function apply(action, expected, change) {
        const context = await new EnterpriseContextRepository(f.runtime).read({ actorUserId: actor.userId, sessionId: actor.session.sessionId, organizationId: actor.organizationId });
        const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected, change, reason: 'Explicit old287 location history', profilePin: context.source.profilePin };
        const preview = await repository.preview(principal(actor), body);
        return (await repository.commit(principal(actor), { ...body, review: { ...preview.review, confirmed: true } }, crypto.randomUUID())).receipt;
      }
      const created = await apply('create', empty(), { name: 'Preserved old287 canonical location', address: null }); return apply('activate', created.pin, {});
    }
    async function oldRole(actor) {
      const repository = new EnterpriseCustomRoleRepository(f.runtime), roleId = crypto.randomUUID();
      async function apply(action, expected, definition = null) {
        const current = await repository.read(principal(actor));
        const body = { contract: roles.CONTRACT, action, roleId, expected, definition, reason: 'Explicit old287 role source', authorityBinding: current.authority.binding };
        const preview = await repository.preview(principal(actor), body);
        return (await repository.commit(principal(actor), { ...body, review: { ...preview.review, confirmed: true } }, crypto.randomUUID())).receipt;
      }
      const created = await apply('create', empty(), { name: 'Explicit pre292 role', capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: roles.catalogue() });
      const reviewed = await apply('review', created.pin); return apply('activate', reviewed.pin);
    }
    const post = (actor, url, value, key = null) => server.request(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(value) });
    async function assign(actor, role) {
      const current = await server.request(actor, '/api/enterprise/assignments'), account = await server.request(actor, '/api/auth/me'); expect(current.status).toBe(200); expect(account.status).toBe(200);
      const body = { contract: c.CONTRACT, action: 'grant', assignmentId: crypto.randomUUID(), expected: empty(), grant: { actorUserId: actor.userId,
        membershipId: account.body.account.membership.id, roleId: role.roleId, rolePin: role.pin, requirements: [0, 4, 11, 12].map(index => roles.catalogue()[index]), scope: { kind: 'company' }, expiresAt: '2030-12-31T12:00:00.000Z' },
      reason: 'Explicit new292 owner-scoped authority without changing fixed role', authorityBinding: current.body.data.authority.binding };
      const preview = await post(actor, '/api/enterprise/assignments/preview', body); expect(preview.status).toBe(200);
      const committed = await post(actor, '/api/enterprise/assignments/commit', { ...body, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID());
      expect(committed.status).toBe(201); return committed.body.data.receipt;
    }
    async function packet(actor, assignment, index, request) {
      const current = await server.request(actor, '/api/enterprise/assignments/mine'); expect(current.status).toBe(200);
      return { contract: c.USE, assignmentId: assignment.assignmentId, expected: assignment.pin, authorityBinding: current.body.data.authority.binding,
        scope: assignment.grant.scope, operation: roles.catalogue()[index].operation, request };
    }
    try {
      f = await createArchitectureFixture();
      for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).filter(file => /^\d{3}_.+\.sql$/.test(file) && Number(file.slice(0, 3)) < 292)) fs.copyFileSync(path.join(ROOT, 'migrations', file), path.join(oldDirectory, file));
      await migrate(oldDirectory);
      const oldHistory = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
      expect(oldHistory).toHaveLength(287); expect(oldHistory.at(-1).filename).toBe('291_enterprise_custom_role_lifecycle_v1.sql');
      expect((await f.owner.query("SELECT to_regclass('public.canonical_enterprise_assignment_revisions_v1') AS relation")).rows[0].relation).toBeNull();
      const a = await f.actor('Actual old287 private A'), b = await f.actor('Actual old287 private B'), actors = [a, b];
      const locations = [await oldLocation(a), await oldLocation(b)], definitions = [await oldRole(a), await oldRole(b)];
      const ownership = [await f.ownershipSnapshot(a), await f.ownershipSnapshot(b)]; expect(ownership.every(value => Object.values(value).every(rows => rows.length > 0))).toBe(true);
      const oldLocations = await both('canonical_enterprise_location_revisions_v1', actors, locations, 2), oldRoles = await both('canonical_enterprise_role_revisions_v1', actors, definitions, 3);
      proof.groups.push('actual old287 restricted-role SQL with nonempty seven-table ownership and known2+2 canonical-location/3+3 active-role histories');
      server = await f.startServer(); const first = { pid: server.pid, nonce: server.nonce };
      const upgraded = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
      expect(upgraded).toHaveLength(289); expect(upgraded.slice(0, 287)).toEqual(oldHistory);
      expect(upgraded.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(ROOT, 'migrations')).map(row => [row.file, row.digest]));
      expect(upgraded.at(-1).filename).toBe('293_enterprise_delegation_approval_governance_v1.sql');
      for (const actor of actors) {
        const mine = await server.request(actor, '/api/enterprise/assignments/mine'); expect(mine.status).toBe(200); expect(mine.body.data.assignments).toEqual([]);
        expect((await server.request(actor, '/api/enterprise/context')).status).toBe(200);
      }
      expect(await both('canonical_enterprise_location_revisions_v1', actors, locations, 2)).toEqual(oldLocations);
      expect(await both('canonical_enterprise_role_revisions_v1', actors, definitions, 3)).toEqual(oldRoles);
      expect([await f.ownershipSnapshot(a), await f.ownershipSnapshot(b)]).toEqual(ownership);
      proof.groups.push('genuine canonical process upgrades287→289 with exact prior checksums, no implicit assignments or old-record adoption and unchanged fixed owner behavior');
      const assignments = [await assign(a, definitions[0]), await assign(b, definitions[1])], useRequests = [], keys = [], receipts = [];
      for (let index = 0; index < actors.length; index++) {
        const actor = actors[index], assignment = assignments[index], location = locations[index];
        const context = await post(actor, '/api/enterprise/assignments/use', await packet(actor, assignment, 0, null)); expect(context.status).toBe(200);
        const history = await post(actor, '/api/enterprise/assignments/use', await packet(actor, assignment, 4, { locationId: location.locationId, beforeRevision: null })); expect(history.status).toBe(200); expect(history.body.data.data.history).toHaveLength(2);
        const request = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: location.locationId, expected: location.pin,
          change: { name: 'Explicit scoped persistent rename' }, reason: 'Actual new292 scoped use', profilePin: context.body.data.data.source.profilePin };
        const preview = await post(actor, '/api/enterprise/assignments/use', await packet(actor, assignment, 11, request)); expect(preview.status).toBe(200);
        const body = await packet(actor, assignment, 12, { ...request, review: { ...preview.body.data.data.review, confirmed: true } }), key = crypto.randomUUID();
        const committed = await post(actor, '/api/enterprise/assignments/use', body, key); expect(committed.status).toBe(201);
        useRequests.push(body); keys.push(key); receipts.push(committed.body.data);
      }
      const assignmentRows = await both('canonical_enterprise_assignment_revisions_v1', actors, assignments, 1), useRows = await both('canonical_enterprise_assignment_uses_v1', actors, null, 1);
      const locationRows = await both('canonical_enterprise_location_revisions_v1', actors, receipts.map(row => row.data.receipt), 3);
      expect(locationRows.map(rows => rows.slice(0, 2))).toEqual(oldLocations);
      expect(await both('canonical_enterprise_role_revisions_v1', actors, definitions, 3)).toEqual(oldRoles);
      for (let index = 0; index < actors.length; index++) expect(useRows[index][0].value.id).toBe(receipts[index].useReceipt.id);
      proof.groups.push('explicit reviewed actor/membership grants plus actual scoped context/history/rename produce nonempty1+1 assignment/use histories and attributable location3+3 without changing old ownership');
      await server.stop(); server = null;
      if (process.env.M29_PART2C_PHYSICAL_RESTART === '1') {
        expect(process.env.M29_DISPOSABLE_RESTART).toBe('1'); await f.restartCluster(); proof.physicalRestart = true;
        expect(await both('canonical_enterprise_assignment_revisions_v1', actors, assignments, 1)).toEqual(assignmentRows);
        expect(await both('canonical_enterprise_assignment_uses_v1', actors, null, 1)).toEqual(useRows);
        proof.groups.push('guarded actual loopback postmaster stop/start preserves known nonempty both-company assignments/use receipts and all ownership');
      }
      await expect(migrate(oldDirectory)).rejects.toThrow('Applied migration source is missing: 292_enterprise_scoped_assignments_v1.sql');
      expect((await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows).toEqual(upgraded);
      expect(await both('canonical_enterprise_assignment_revisions_v1', actors, assignments, 1)).toEqual(assignmentRows);
      expect(await both('canonical_enterprise_assignment_uses_v1', actors, null, 1)).toEqual(useRows);
      expect(await both('canonical_enterprise_location_revisions_v1', actors, receipts.map(row => row.data.receipt), 3)).toEqual(locationRows);
      proof.groups.push('fresh unopened protected runtime denies old287 source missing292 before mutation and preserves exact positive current histories');
      await expect(migrate()).resolves.toBe(true); server = await f.startServer(); expect(server.nonce).not.toBe(first.nonce);
      for (let index = 0; index < actors.length; index++) {
        const read = await server.request(actors[index], '/api/enterprise/assignments/mine'); expect(read.status).toBe(200); expect(read.body.data.assignments.map(row => row.pin)).toEqual([assignments[index].pin]);
        const recovered = await post(actors[index], '/api/enterprise/assignments/use', useRequests[index], keys[index]); expect(recovered.status).toBe(200);
        expect(recovered.body.data.data.receipt).toEqual(receipts[index].data.receipt); expect(recovered.body.data.useReceipt).toEqual(receipts[index].useReceipt);
      }
      expect(await both('canonical_enterprise_assignment_revisions_v1', actors, assignments, 1)).toEqual(assignmentRows);
      expect(await both('canonical_enterprise_assignment_uses_v1', actors, null, 1)).toEqual(useRows);
      expect(await both('canonical_enterprise_location_revisions_v1', actors, receipts.map(row => row.data.receipt), 3)).toEqual(locationRows);
      expect(await both('canonical_enterprise_role_revisions_v1', actors, definitions, 3)).toEqual(oldRoles);
      expect([await f.ownershipSnapshot(a), await f.ownershipSnapshot(b)]).toEqual(ownership);
      proof.groups.push('fresh current-source recovery and second genuine canonical process retain cookies, explicit grants, exact-use recovery and all nonempty scoped/ownership rows');
      proof.migrations = { before: 287, after: 289, through: 293, no294: true, exactNamesAndChecksums: true };
      proof.assignmentHistory = assignmentRows; proof.useHistory = useRows; proof.locationHistory = locationRows; proof.roleHistory = oldRoles;
      proof.processInstances = [first, { pid: server.pid, nonce: server.nonce }];
      proof.seedBoundary = 'Fixture-v1 estimates prove stored ownership/currency/amount only, not a valid financial calculation or executed financial workflow.';
      await server.stop(); server = null; successful = true;
    } finally {
      const failures = [];
      const finish = async work => { try { await work(); } catch (error) { failures.push(error); } };
      try {
        if (server) await finish(() => server.stop()); for (const pool of pools) await finish(() => pool.end());
        if (f) {
          await finish(() => f.close()); proof.observations = f.observations; proof.successful = successful;
          await finish(async () => fs.writeFileSync(path.join(f.evidence, 'part2c-upgrade-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' }));
        }
        await finish(async () => { const resolved = path.resolve(oldDirectory); expect(path.dirname(resolved)).toBe(path.resolve(os.tmpdir())); expect(path.basename(resolved)).toMatch(/^m29-part2c-old287-/); fs.rmSync(resolved, { recursive: true, force: true }); });
      } finally {
        if (priorEvidence.present) process.env.M29_PART1F_EVIDENCE_DIR = priorEvidence.value; else delete process.env.M29_PART1F_EVIDENCE_DIR;
      }
      if (failures.length) throw new AggregateError(failures, '2C fixture cleanup failed; every stage was attempted');
    }
  }, 240000);
});
