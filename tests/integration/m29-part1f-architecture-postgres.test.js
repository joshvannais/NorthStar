'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { Pool } = require('pg');
const { createArchitectureFixture, roleUrl, principal } = require('../helpers/m29-part1f-fixture');
const { EnterpriseLocationRepository } = require('../../src/enterprise/locationRepository');
const { EnterpriseContextRepository } = require('../../src/enterprise/contextRepository');
const enabled = process.env.M19_PG_ADMIN_URL && process.env.M29_DISPOSABLE_RESTART === '1' && process.env.M29_PART1F_PROCESS_WORKER !== '1';
const ENDPOINT = '/api/enterprise/locations', EMPTY = { id: null, revision: 0, digest: null };
const contextPrincipal = actor => ({ actorUserId: actor.userId, sessionId: actor.session.sessionId, organizationId: actor.organizationId });
const selection = choice => ({ contract: 'northstar.enterprise.canonical-location-context.v1', binding: choice.binding, location: { reference: choice.reference, pin: choice.pin } });
const clone = value => JSON.parse(JSON.stringify(value));

(enabled ? describe : describe.skip)('Mission29 1F isolated actual PostgreSQL/process/restart architecture campaign', () => {
  test('preserves nonempty ownership across upgrade, repository/process/PostgreSQL restart, races, denial and rollback-source recovery', async () => {
    const fixture = await createArchitectureFixture(), checks = [], report = { independent: false, fictionalOnly: true, repositoryOrSqlMocks: false, physicalPostgresRestartRequested: true, physicalPostgresRestart: false, checks, passed: false };
    let server, successful = false, cleanup = false;
    const record = label => { checks.push(label); process.stdout.write('PASS 1F ' + label + '\n'); };
    const historyRows = () => fixture.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename').then(result => result.rows);
    async function allHistory(scopes) {
      expect(scopes).toHaveLength(2); const result = {};
      for (const { actor, heads } of scopes) {
        const client = await fixture.owner.connect(); let rows;
        try {
          await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [actor.organizationId]);
          rows = (await client.query('SELECT to_jsonb(r) AS document FROM public.canonical_enterprise_location_revisions_v1 r WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId])).rows.map(row => row.document);
        } finally { await client.query('ROLLBACK'); client.release(); }
        const expected = heads.reduce((count, head) => count + head.pin.revision, 0);
        expect(expected).toBeGreaterThan(0); expect(rows).toHaveLength(expected); expect(rows.every(row => row.organization_id === actor.organizationId)).toBe(true);
        expect(rows.map(row => row.organization_revision)).toEqual(Array.from({ length: expected }, (_, index) => index + 1));
        for (const head of heads) {
          const chain = rows.filter(row => row.location_id === head.locationId).sort((a, b) => a.revision - b.revision);
          expect(chain.map(row => row.revision)).toEqual(Array.from({ length: head.pin.revision }, (_, index) => index + 1));
          expect(chain.at(-1)).toMatchObject({ id: head.pin.id, digest: head.pin.digest, revision: head.pin.revision, state: head.state });
        }
        result[actor.organizationId] = rows;
      }
      report.positiveLedgerSnapshots ||= [];
      report.positiveLedgerSnapshots.push({ tenants: scopes.map(scope => ({ company: scope.actor.organizationId, count: result[scope.actor.organizationId].length, heads: scope.heads.map(head => ({ locationId: head.locationId, pin: head.pin })) })), exactRowsSha256: crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex') });
      return result;
    }
    const currentContext = async actor => { const response = await server.request(actor, '/api/enterprise/context'); expect(response.status).toBe(200); return response.body.data; };
    async function prepare(actor, action, locationId, expected, change) {
      const context = await currentContext(actor), body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected, change, reason: 'Explicit fictional architecture validation review', profilePin: context.source.profilePin };
      const preview = await server.request(actor, ENDPOINT + '/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); expect(preview.status).toBe(200);
      return { ...body, review: { ...preview.body.data.review, confirmed: true } };
    }
    const commit = (actor, body, key = crypto.randomUUID()) => server.request(actor, ENDPOINT + '/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });
    async function apply(actor, action, locationId, expected, change) { const response = await commit(actor, await prepare(actor, action, locationId, expected, change)); expect(response.status).toBe(201); return response.body.data.receipt; }
    async function active(actor, name) { const created = await apply(actor, 'create', crypto.randomUUID(), EMPTY, { name, address: null }); return apply(actor, 'activate', created.locationId, created.pin, {}); }
    const resolve = (actor, choice) => server.request(actor, '/api/enterprise/context/resolve-canonical', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selection(choice)) });
    async function runInventory(migrationsDirectory) {
      const unopenedRuntime = new Pool({ connectionString: roleUrl(fixture.database.connectionString, fixture.roles.runtime), max: 2 });
      try { return await fixture.db.runMigrations({ pool: fixture.owner, runtimePool: unopenedRuntime, ...(migrationsDirectory ? { migrationsDirectory } : {}) }); }
      finally { await unopenedRuntime.end(); }
    }
    try {
      const a = await fixture.actor('Fictional architecture A'), b = await fixture.actor('Fictional architecture B');
      const beforeA = await fixture.ownershipSnapshot(a), beforeB = await fixture.ownershipSnapshot(b), old = await historyRows();
      expect(old).toHaveLength(285); expect(old.at(-1).filename).toBe('289_automation_center_runtime_read_authority_v1.sql');
      expect((await fixture.owner.query("SELECT to_regclass('public.canonical_enterprise_location_revisions_v1') AS ledger")).rows[0].ledger).toBeNull();
      record('prior285/no290 has nonempty company/profile/workforce/customer/work/estimate ownership fixtures');
      server = await fixture.startServer(); const firstProcess = server.nonce;
      const current = fixture.db.loadMigrations(path.resolve(__dirname, '../../migrations')), upgraded = await historyRows();
      expect(upgraded).toHaveLength(290); expect(upgraded.slice(0, 285)).toEqual(old); expect(upgraded.map(row => [row.filename, row.checksum])).toEqual(current.map(row => [row.file, row.digest]));
      expect(await fixture.ownershipSnapshot(a)).toEqual(beforeA); expect(await fixture.ownershipSnapshot(b)).toEqual(beforeB);
      const initial = await currentContext(a); expect(initial.canonicalContext.locations).toEqual([]); expect(initial.locations.map(row => row.reference.locationKey)).toEqual(['headquarters', 'Office.Legacy']);
      record('genuine new-process canonical startup upgrades exact290/294 without adopting offices or changing old nonempty ownership');
      for (const actor of [a, b]) {
        expect((await server.request(actor, '/api/auth/me')).body.account.organization.id).toBe(actor.organizationId);
        expect((await server.request(actor, '/api/v1/business-profile')).status).toBe(200);
        const workforce = await server.request(actor, '/api/workforce?organizationId=' + (actor === a ? b.organizationId : a.organizationId));
        expect(workforce.status).toBe(200); expect(JSON.stringify(workforce.body)).toContain('Office.Legacy'); expect(JSON.stringify(workforce.body)).not.toContain(actor === a ? b.userId : a.userId);
      }
      record('actual account/profile/workforce consumers retain current cookie company and legacy homeLocation despite forged company query');
      let first = await active(a, 'Registered A north'), target = await active(a, 'Registered A south'); const foreign = await active(b, 'Foreign registered B');
      const beforeChoices = await currentContext(a), staleChoice = beforeChoices.canonicalContext.locations.find(row => row.reference.id === first.locationId);
      const freshPool = new Pool({ connectionString: roleUrl(fixture.database.connectionString, fixture.roles.runtime), max: 2 });
      try {
        const read = await new EnterpriseLocationRepository(freshPool).read(principal(a), first.locationId, 'history'); expect(read.history[0].pin).toEqual(first.pin);
        const context = await new EnterpriseContextRepository(freshPool).read(contextPrincipal(a)); expect(context.canonicalContext.locations.map(row => row.reference.id).sort()).toEqual([first.locationId, target.locationId].sort());
      } finally { await freshPool.end(); }
      record('new actual repository instances and new runtime pool reload exact durable revisions and context');
      const left = await prepare(a, 'rename', first.locationId, first.pin, { name: 'Concurrent left' }), right = await prepare(a, 'rename', first.locationId, first.pin, { name: 'Concurrent right' });
      const raced = await Promise.all([commit(a, left), commit(a, right)]); expect(raced.map(row => row.status).sort()).toEqual([201, 409]); first = raced.find(row => row.status === 201).body.data.receipt;
      expect((await resolve(a, staleChoice)).status).toBe(409);
      const freshChoice = (await currentContext(a)).canonicalContext.locations.find(row => row.reference.id === first.locationId); expect((await resolve(a, freshChoice)).status).toBe(200);
      record('real mounted concurrent CAS admits one append and denies old resolution with positive fresh recovery');
      const replayKey = crypto.randomUUID(), replayBody = await prepare(a, 'create', crypto.randomUUID(), EMPTY, { name: 'Durable idempotent declaration', address: null });
      const replayed = await Promise.all([commit(a, replayBody, replayKey), commit(a, replayBody, replayKey)]); expect(replayed.map(row => row.status).sort()).toEqual([200, 201]); expect(replayed[0].body.data.receipt).toEqual(replayed[1].body.data.receipt);
      report.concurrentSameKeyStatuses = replayed.map(row => row.status);
      const replayReceipt = replayed[0].body.data.receipt;
      const ledgerSnapshot = () => allHistory([{ actor: a, heads: [first, target, replayReceipt] }, { actor: b, heads: [foreign] }]);
      expect((await new EnterpriseLocationRepository(fixture.runtime).read(principal(a), replayReceipt.locationId, 'history')).total).toBe(1);
      record('actual same-key concurrency persists one receipt and one immutable revision');
      const wrongPin = clone(freshChoice); wrongPin.pin = target.pin; expect((await resolve(a, wrongPin)).status).toBe(409);
      expect((await resolve(b, freshChoice)).status).toBe(409);
      expect((await server.request(a, ENDPOINT + '/' + foreign.locationId + '/history')).status).toBe(404);
      await expect(new EnterpriseContextRepository(fixture.runtime).read({ ...contextPrincipal(a), organizationId: b.organizationId })).rejects.toMatchObject({ status: 403 });
      const client = await fixture.runtime.connect();
      try {
        await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [b.organizationId]);
        await expect(client.query('SELECT public.canonical_enterprise_location_v1_read($1,$2,$3,$4,$5,$6,$7)', [b.organizationId, a.userId, 'owner', a.session.sessionId, foreign.locationId, 'history', null])).rejects.toMatchObject({ code: '42501' });
      } finally { await client.query('ROLLBACK'); client.release(); }
      record('forced company/session/location/revision and client-GUC counterexamples deny actual repository/SQL/HTTP access');
      const invalidHome = await server.request(a, '/api/workforce/profiles/' + a.workforceProfileId, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operationalRole: 'technician', homeLocationId: first.locationId, skillIds: [] }) });
      expect(invalidHome.status).toBe(400); expect(invalidHome.body.error.code).toBe('invalid_workforce_location');
      expect(await fixture.ownershipSnapshot(a)).toEqual(beforeA); expect(await fixture.ownershipSnapshot(b)).toEqual(beforeB);
      record('a canonical location UUID cannot silently replace a permitted legacy workforce homeLocation');
      const ledgerBeforeRestart = await ledgerSnapshot(); await server.stop(); server = await fixture.startServer(); expect(server.nonce).not.toBe(firstProcess);
      expect((await resolve(a, freshChoice)).status).toBe(200); expect(await ledgerSnapshot()).toEqual(ledgerBeforeRestart);
      const processReplay = await commit(a, replayBody, replayKey); expect(processReplay.status).toBe(200); expect(processReplay.body.data.receipt).toEqual(replayReceipt);
      record('a different genuine canonical HTTP process recovers the same cookies, exact pins, history and idempotent receipt');
      const secondProcess = server.nonce; await server.stop(); await fixture.restartCluster(); server = await fixture.startServer(); expect(server.nonce).not.toBe(secondProcess);
      report.physicalPostgresRestart = true;
      expect((await resolve(a, freshChoice)).status).toBe(200); expect(await ledgerSnapshot()).toEqual(ledgerBeforeRestart);
      const restartReplay = await commit(a, replayBody, replayKey); expect(restartReplay.status).toBe(200); expect(restartReplay.body.data.receipt).toEqual(replayReceipt);
      expect(await fixture.ownershipSnapshot(a)).toEqual(beforeA); expect(await fixture.ownershipSnapshot(b)).toEqual(beforeB);
      record('actual bounded postmaster restart plus a new mounted process preserves all290 hashes and nonempty ownership/history');
      await fixture.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
      expect([401, 403]).toContain((await server.request(a, '/api/enterprise/context')).status);
      await expect(new EnterpriseLocationRepository(fixture.runtime).read(principal(a), first.locationId, 'history')).rejects.toMatchObject({ status: 403 });
      await fixture.owner.query("UPDATE public.organization_memberships SET status='active',revoked_at=NULL,updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
      expect((await resolve(a, freshChoice)).status).toBe(409); const restored = (await currentContext(a)).canonicalContext.locations.find(row => row.reference.id === first.locationId); expect((await resolve(a, restored)).status).toBe(200);
      record('revocation after restart denies later HTTP/SQL reads and restoration requires a fresh comparison binding');
      const transfer = await prepare(a, 'transfer', first.locationId, first.pin, { target: { locationId: target.locationId, pin: target.pin } });
      target = await apply(a, 'rename', target.locationId, target.pin, { name: 'Target changed after transfer review' }); expect((await commit(a, transfer)).status).toBe(409);
      first = await apply(a, 'transfer', first.locationId, first.pin, { target: { locationId: target.locationId, pin: target.pin } }); expect(first.state).toBe('transferred');
      expect((await currentContext(a)).canonicalContext.locations.map(row => row.reference.id)).not.toContain(first.locationId);
      expect(await fixture.ownershipSnapshot(a)).toEqual(beforeA); expect(await fixture.ownershipSnapshot(b)).toEqual(beforeB);
      record('changed target review denies; fresh governed succession leaves workforce/customers/work/financial ownership unmoved');
      const beforeRollback = await ledgerSnapshot(); await server.stop();
      await expect(runInventory(fixture.baseline)).rejects.toThrow('Applied migration source is missing: 290_enterprise_location_lifecycle_v1.sql');
      expect(await ledgerSnapshot()).toEqual(beforeRollback); expect(await historyRows()).toEqual(upgraded);
      expect(await runInventory()).toBe(true); server = await fixture.startServer();
      expect((await server.request(a, ENDPOINT + '/' + first.locationId + '/history')).body.data.history[0].state).toBe('transferred');
      expect(await ledgerSnapshot()).toEqual(beforeRollback);
      record('old285 source inventory fails closed without deleting new history; current290 source recovers through new canonical startup');
      for (const [url, file] of [['/dashboard', 'public/demo-dashboard.html'], ['/dashboard/business-profile', 'public/dashboard/business-profile.html'], ['/dashboard/settings', 'public/dashboard/settings.html']]) {
        const response = await server.request(a, url); expect(response.status).toBe(200); expect(response.bytes).toBe(fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8'));
      }
      for (const asset of ['/js/location-context.js', '/css/location-context.css']) expect((await server.request(a, asset)).bytes).toBe(fs.readFileSync(path.resolve(__dirname, '../../public', asset.slice(1)), 'utf8'));
      expect((await server.request(null, '/api/enterprise/context')).status).toBe(401); expect((await server.request(null, '/demo')).status).toBe(200);
      expect(await fixture.ownershipSnapshot(a)).toEqual(beforeA); expect(await fixture.ownershipSnapshot(b)).toEqual(beforeB);
      record('three actual mounted paid files/assets and public demo/unauthenticated negatives preserve their existing boundaries');
      report.migrations = { before: 285, after: 290, through: 294, no295: true, exactNamesAndChecksums: true };
      report.processPids = fixture.observations.processes.map(row => row.pid).concat(server.pid);
      report.processInstances = fixture.observations.processes.map(row => [row.pid, row.nonce]).concat([[server.pid, server.nonce]]); expect(new Set(report.processInstances.map(value => JSON.stringify(value))).size).toBe(4);
      successful = true;
    } catch (error) { report.error = error.message; throw error; }
    finally {
      try { await fixture.close(); cleanup = true; }
      finally { report.passed = successful && cleanup; report.generatedDatabaseAndRolesCleanupCompleted = cleanup; fs.writeFileSync(path.join(fixture.evidence, 'scenario-report.json'), JSON.stringify(report, null, 2) + '\n'); }
    }
  }, 300000);
});
