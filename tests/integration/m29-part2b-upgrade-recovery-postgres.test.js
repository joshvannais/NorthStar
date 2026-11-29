'use strict';

const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { Pool } = require('pg');
const { createArchitectureFixture, roleUrl, principal } = require('../helpers/m29-part1f-fixture');
const { EnterpriseContextRepository } = require('../../src/enterprise/contextRepository');
const { EnterpriseLocationRepository } = require('../../src/enterprise/locationRepository');
const role = require('../../src/enterprise/customRoleContract');
const actualPostgres = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const ROOT = path.resolve(__dirname, '../..');
const empty = () => ({ id: null, revision: 0, digest: null });

actualPostgres('Mission29 2B actual nonempty upgrade and protected rollback-source recovery', () => {
  test('286→289 preserves both companies and old2+2 location chains, denies missing291, and recovers role3+3 histories through two genuine canonical processes', async () => {
    const oldDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'm29-part2b-old286-'));
    let fixture, server, successful = false; const pools = new Set(), proof = { fictionalOnly: true, independent: false, groups: [] };
    function freshRuntime() { const pool = new Pool({ connectionString: roleUrl(fixture.database.connectionString, fixture.roles.runtime), max: 2 }); pools.add(pool); return pool; }
    async function migrate(directory) {
      const pool = freshRuntime();
      try { return await fixture.db.runMigrations({ pool: fixture.owner, runtimePool: pool, ...(directory ? { migrationsDirectory: directory } : {}) }); }
      finally { await pool.end(); pools.delete(pool); }
    }
    async function scopedRows(table, actor) {
      const client = await fixture.owner.connect();
      try {
        await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config($1,$2,true)", [table.includes('_role_') ? 'northstar.enterprise_role_company_id' : 'northstar.enterprise_company_id', actor.organizationId]);
        return (await client.query('SELECT to_jsonb(r) AS value FROM public.' + table + ' r WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId])).rows;
      } finally { await client.query('ROLLBACK'); client.release(); }
    }
    async function bothHistories(table, actors, heads, minimum) {
      const result = [];
      for (let index = 0; index < actors.length; index++) {
        const rows = await scopedRows(table, actors[index]); expect(rows).toHaveLength(minimum); expect(rows.at(-1).value.id).toBe(heads[index].pin.id);
        expect(rows.map(row => row.value.organization_revision)).toEqual(Array.from({ length: minimum }, (_, n) => n + 1));
        expect(rows.map(row => row.value.revision)).toEqual(Array.from({ length: minimum }, (_, n) => n + 1)); result.push(rows);
      }
      return result;
    }
    async function oldLocation(actor) {
      const context = await new EnterpriseContextRepository(fixture.runtime).read({ actorUserId: actor.userId, sessionId: actor.session.sessionId, organizationId: actor.organizationId });
      const repository = new EnterpriseLocationRepository(fixture.runtime), id = crypto.randomUUID();
      async function apply(action, expected, change) {
        const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId: id, expected, change, reason: 'Explicit fictional pre291 location history', profilePin: context.source.profilePin };
        const review = await repository.preview(principal(actor), body);
        return (await repository.commit(principal(actor), { ...body, review: { ...review.review, confirmed: true } }, crypto.randomUUID())).receipt;
      }
      const created = await apply('create', empty(), { name: 'Preserved pre291 location', address: null }); return apply('activate', created.pin, {});
    }
    async function roleTransition(actor, action, roleId, expected, definition = null) {
      const current = await server.request(actor, '/api/enterprise/roles'); expect(current.status).toBe(200);
      const body = { contract: role.CONTRACT, action, roleId, expected, definition, reason: 'Explicit upgrade-owned local role definition', authorityBinding: current.body.data.authority.binding };
      const options = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
      const preview = await server.request(actor, '/api/enterprise/roles/preview', { ...options, body: JSON.stringify(body) }); expect(preview.status).toBe(200);
      const result = await server.request(actor, '/api/enterprise/roles/commit', { ...options, headers: { ...options.headers, 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ ...body, review: { ...preview.body.data.review, confirmed: true } }) });
      expect(result.status).toBe(201); expect(result.body.data.receipt.grantsAccess).toBe(false); return result.body.data.receipt;
    }
    try {
      fixture = await createArchitectureFixture();
      for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).filter(file => /^\d{3}_.+\.sql$/.test(file) && Number(file.slice(0, 3)) < 291)) fs.copyFileSync(path.join(ROOT, 'migrations', file), path.join(oldDirectory, file));
      await migrate(oldDirectory);
      const oldHistory = (await fixture.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
      expect(oldHistory).toHaveLength(286); expect(oldHistory.at(-1).filename).toBe('290_enterprise_location_lifecycle_v1.sql');
      expect((await fixture.owner.query("SELECT to_regclass('public.canonical_enterprise_role_revisions_v1') AS relation")).rows[0].relation).toBeNull();
      const a = await fixture.actor('Upgrade private A'), b = await fixture.actor('Upgrade private B'), actors = [a, b], locations = [await oldLocation(a), await oldLocation(b)];
      const ownership = [await fixture.ownershipSnapshot(a), await fixture.ownershipSnapshot(b)]; expect(ownership.every(row => Object.values(row).every(rows => rows.length > 0))).toBe(true);
      const legacy = await bothHistories('canonical_enterprise_location_revisions_v1', actors, locations, 2);
      proof.groups.push('actual old286 source with nonempty seven-table ownership per company and two positive scoped location chains');
      server = await fixture.startServer(); const firstNonce = server.nonce, firstPid = server.pid;
      const upgraded = (await fixture.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
      expect(upgraded).toHaveLength(289); expect(upgraded.slice(0, 286)).toEqual(oldHistory); expect(upgraded.map(row => [row.filename, row.checksum])).toEqual(fixture.db.loadMigrations(path.join(ROOT, 'migrations')).map(row => [row.file, row.digest]));
      expect(upgraded.at(-1).filename).toBe('293_enterprise_delegation_approval_governance_v1.sql');
      expect([await fixture.ownershipSnapshot(a), await fixture.ownershipSnapshot(b)]).toEqual(ownership);
      expect(await bothHistories('canonical_enterprise_location_revisions_v1', actors, locations, 2)).toEqual(legacy);
      for (const actor of actors) expect((await server.request(actor, '/api/enterprise/roles')).body.data.roles).toEqual([]);
      proof.groups.push('genuine canonical process applies291+292+293 with old286 exact checksums, no role adoption and all nonempty inherited ownership/history preserved');
      const heads = [];
      for (const actor of actors) {
        const id = crypto.randomUUID(), content = { name: 'Explicit upgrade role', capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: [role.catalogue()[0]] };
        const draft = await roleTransition(actor, 'create', id, empty(), content), reviewed = await roleTransition(actor, 'review', id, draft.pin);
        heads.push(await roleTransition(actor, 'activate', id, reviewed.pin));
      }
      const roleHistory = await bothHistories('canonical_enterprise_role_revisions_v1', actors, heads, 3);
      for (let index = 0; index < actors.length; index++) {
        const result = await server.request(actors[index], '/api/enterprise/roles/' + heads[index].roleId + '/history'); expect(result.status).toBe(200);
        expect(result.body.data.history.map(row => row.pin.id)).toEqual(roleHistory[index].map(row => row.value.id).reverse());
      }
      proof.groups.push('actual reviewed role creation/review/activation through mounted canonical HTTP produces known nonempty3+3 histories without assignment');
      await server.stop(); server = null;
      await expect(migrate(oldDirectory)).rejects.toThrow('Applied migration source is missing: 291_enterprise_custom_role_lifecycle_v1.sql');
      expect(await bothHistories('canonical_enterprise_role_revisions_v1', actors, heads, 3)).toEqual(roleHistory);
      expect(await bothHistories('canonical_enterprise_location_revisions_v1', actors, locations, 2)).toEqual(legacy);
      expect([await fixture.ownershipSnapshot(a), await fixture.ownershipSnapshot(b)]).toEqual(ownership);
      proof.groups.push('fresh normally protected runtime pool denies missing291 source before mutation; both positive histories/ownership remain exact');
      await expect(migrate()).resolves.toBe(true); server = await fixture.startServer(); expect(server.nonce).not.toBe(firstNonce);
      for (let index = 0; index < actors.length; index++) {
        const read = await server.request(actors[index], '/api/enterprise/roles'); expect(read.status).toBe(200); expect(read.body.data.roles.map(row => row.pin)).toEqual([heads[index].pin]);
        expect(read.body.data.grantsAccess).toBe(false);
      }
      expect(await bothHistories('canonical_enterprise_role_revisions_v1', actors, heads, 3)).toEqual(roleHistory); expect(await bothHistories('canonical_enterprise_location_revisions_v1', actors, locations, 2)).toEqual(legacy);
      expect([await fixture.ownershipSnapshot(a), await fixture.ownershipSnapshot(b)]).toEqual(ownership);
      proof.groups.push('fresh protected current-source recovery and second genuine canonical process retain saved sessions/definitions and nonempty both-company ownership/history');
      proof.migrations = { before: 286, after: 289, through: 293, no294: true, exactNamesAndChecksums: true };
      proof.roleHistory = roleHistory; proof.locationHistory = legacy; proof.processInstances = [{ pid: firstPid, nonce: firstNonce }, { pid: server.pid, nonce: server.nonce }];
      proof.seedBoundary = 'Existing fixture-v1 estimates prove stored ownership/currency/amount preservation only, not a valid financial calculation or executed financial workflow.';
      await server.stop(); server = null; successful = true;
    } finally {
      if (server) await server.stop(); for (const pool of pools) await pool.end();
      if (fixture) { await fixture.close(); proof.observations = fixture.observations; proof.successful = successful; fs.writeFileSync(path.join(fixture.evidence, 'part2b-upgrade-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' }); }
      const resolved = path.resolve(oldDirectory); expect(path.dirname(resolved)).toBe(path.resolve(os.tmpdir())); expect(path.basename(resolved)).toMatch(/^m29-part2b-old286-/); fs.rmSync(resolved, { recursive: true, force: true });
    }
  }, 240000);
});
