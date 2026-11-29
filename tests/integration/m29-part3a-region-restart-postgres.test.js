'use strict';

const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { startProcess } = require('../helpers/m29-part2g-process-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { EnterpriseRegionRepository } = require('../../src/enterprise/regionRepository');
const contract = require('../../src/enterprise/regionContract');
const enabled = process.env.M19_PG_ADMIN_URL && process.env.M29_DISPOSABLE_RESTART === '1';

(enabled ? describe : describe.skip)('Mission29 3A genuine region repository/process/PostgreSQL persistence', () => {
  test('known two-company region chains survive actual restart; changed sources need explicit current review and never move ownership', async () => {
    const previous = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (previous.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(previous.value) + '-part3a';
    let f, server, passed = false;
    const proof = { at: new Date().toISOString(), writerOnly: true, fictionalOnly: true, mocks: false, groups: [], processes: [], physicalRestart: false, privateMaterialCaptured: false };
    const request = (actor, endpoint, options) => server.request(actor, endpoint, options), regions = createRegionClient(request);
    const actorInput = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
    async function stop() { if (server) { proof.processes.push(await server.stop()); server = null; } }
    async function location(actor, action, head, change) {
      const context = await request(actor, '/api/enterprise/context'); expect(context.status).toBe(200);
      const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId: head?.locationId || crypto.randomUUID(), expected: head?.pin || { id: null, revision: 0, digest: null }, change,
        reason: 'Explicit fictional region restart source', profilePin: context.body.data.source.profilePin };
      const preview = await request(actor, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); expect(preview.status).toBe(200);
      const committed = await request(actor, '/api/enterprise/locations/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ ...body, review: { ...preview.body.data.review, confirmed: true } }) });
      expect(committed.status).toBe(201); return committed.body.data.receipt;
    }
    async function rows(worlds) {
      const client = await f.owner.connect(), result = [];
      try { await client.query('BEGIN READ ONLY'); for (const world of worlds) {
        await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [world.actor.organizationId]);
        const values = (await client.query("SELECT id,revision,digest,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS raw_row_hash FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 ORDER BY revision", [world.actor.organizationId])).rows;
        expect(values).toHaveLength(world.head.pin.revision); expect(values.at(-1).id).toBe(world.head.pin.id); expect(values.at(-1).digest).toBe(world.head.pin.digest); result.push({ company: world.actor.organizationId, rows: values });
      } await client.query('ROLLBACK'); } finally { client.release(); } return result;
    }
    async function authoritySnapshot() {
      const acls = (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND left(p.proname,28)='canonical_enterprise_region_' ORDER BY kind,identity`)).rows;
      expect(acls).toHaveLength(39);
      const roles = (await f.owner.query('SELECT rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=ANY($1::TEXT[]) ORDER BY rolname', [Object.values(f.roles)])).rows;
      expect(roles).toHaveLength(2); expect(roles.every(row => !row.rolsuper && !row.rolbypassrls && !row.rolcreaterole && !row.rolcreatedb)).toBe(true);
      return { acls, roles };
    }
    try {
      f = await createArchitectureFixture(); const worlds = [];
      for (const label of ['A', 'B']) worlds.push({ actor: await f.actor('Restart-only fictional company ' + label) });
      server = await startProcess(f, 'current');
      const accounts = createNormalAccountClient({ get owner() { return f.owner; }, get origin() { return server.origin; }, fetchAs: (actor, endpoint, options = {}) => fetch(server.origin + endpoint, { ...options, headers: { ...actor.session.headers, ...options.headers } }), json: request });
      for (const world of worlds) {
        const issued = await accounts.login(world.actor); expect(issued.status).toBe(200); world.actor = issued.actor;
        const created = await location(world.actor, 'create', null, { name: 'Explicit persisted member', address: null }); world.location = await location(world.actor, 'activate', created, {});
        world.definition = { name: 'Explicit persisted regional membership', overlapRule: contract.OVERLAP, locations: [{ locationId: world.location.locationId, pin: world.location.pin }] };
        const region = (await regions.apply(world.actor, 'create', null, world.definition)).receipt; world.head = (await regions.apply(world.actor, 'activate', region)).receipt;
      }
      const initial = await rows(worlds), ownership = await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor))), authority = await authoritySnapshot();
      for (const world of worlds) { const read = await new EnterpriseRegionRepository(f.runtime).read(actorInput(world.actor)); expect(read.regions[0].pin).toEqual(world.head.pin); expect(read.regions[0].effectiveState).toBe('active'); }
      proof.groups.push('genuine first canonical process and new restricted repository instances load known2+2 nonempty region chains; seven old ownership tables remain attributed'); await stop();
      server = await startProcess(f, 'current'); expect(await rows(worlds)).toEqual(initial); expect(await authoritySnapshot()).toEqual(authority);
      const a = worlds[0], b = worlds[1], oldHead = a.head; a.location = await location(a.actor, 'rename', a.location, { name: 'Real changed member source before restart' });
      const unavailable = (await regions.read(a.actor)).regions[0]; expect(unavailable.effectiveState).toBe('unavailable'); expect(unavailable.definition).toEqual(a.definition); expect(unavailable.pin).toEqual(oldHead.pin);
      expect((await regions.read(b.actor)).regions[0].effectiveState).toBe('active'); expect(await rows(worlds)).toEqual(initial);
      const foreign = await request(a.actor, '/api/enterprise/regions/' + b.head.regionId + '/history'); expect(foreign.status).toBe(404); expect(JSON.stringify(foreign.body)).not.toContain(b.actor.organizationId);
      a.definition = { ...a.definition, locations: [{ locationId: a.location.locationId, pin: a.location.pin }] }; a.head = (await regions.apply(a.actor, 'revise', a.head, a.definition)).receipt;
      expect((await regions.read(a.actor)).regions[0].effectiveState).toBe('active'); const current = await rows(worlds);
      expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor)))).toEqual(ownership); proof.groups.push('new real canonical process detects old290 source change without moving rows, then exact explicit revise restores only current region mapping'); await stop();
      await f.restartCluster(); proof.physicalRestart = true;
      server = await startProcess(f, 'current'); expect(await rows(worlds)).toEqual(current); expect(await authoritySnapshot()).toEqual(authority);
      expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor)))).toEqual(ownership);
      for (const world of worlds) { const read = await regions.read(world.actor), repository = await new EnterpriseRegionRepository(f.runtime).read(actorInput(world.actor)); expect(read.regions[0].pin).toEqual(world.head.pin); expect(repository.regions[0].pin).toEqual(world.head.pin); expect(read.regions[0].effectiveState).toBe('active'); }
      if (process.env.M29_PART3A_REQUIRE_CLEAN_SOURCE === '1') expect(server.source.worktreeMatchesHead).toBe(true);
      const history = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows; expect(history).toHaveLength(292); expect(history.at(-1).filename).toBe('296_enterprise_region_definitions_v1.sql'); expect(history.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.resolve(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
      proof.groups.push('actual guarded PostgreSQL restart plus third genuine canonical process/new repository instances preserve known3+2 region chains, all39 ACLs, restricted roles and ownership');
      proof.regionRows = current; proof.authority = authority; proof.migrations = { count: 292, latest: 296, no297: true }; await stop(); passed = true;
    } finally {
      try { await stop(); } finally { if (f) { fs.writeFileSync(path.join(f.evidence, 'part3a-region-restart.json'), JSON.stringify({ ...proof, passed }, null, 2) + '\n', { flag: 'wx' }); await f.close(); } if (previous.present) process.env.M29_PART1F_EVIDENCE_DIR = previous.value; else delete process.env.M29_PART1F_EVIDENCE_DIR; }
    }
  }, 240000);
});
