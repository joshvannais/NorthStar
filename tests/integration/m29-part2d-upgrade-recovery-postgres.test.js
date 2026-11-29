'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { provisionDurableSession } = require('../helpers/account-session-fixture');
const { createDelegationClient, empty } = require('../helpers/m29-part2d-delegation-client');
const { startAcceptedPriorProcess, verifyPriorSource } = require('../helpers/m29-part2d-prior-source');
const assignments = require('../../src/enterprise/assignmentContract'), roles = require('../../src/enterprise/customRoleContract');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip, ROOT = path.resolve(__dirname, '../..');
actual('Mission29 2D actual accepted03a prior-process upgrade and protected missing293 recovery', () => {
  test('nonempty old288/292 histories survive real prior/current process transition, explicit governance and current-source recovery', async () => {
    const priorEvidence = { present: Object.hasOwn(process.env, 'M29_PART1F_EVIDENCE_DIR'), value: process.env.M29_PART1F_EVIDENCE_DIR };
    if (priorEvidence.present && priorEvidence.value) process.env.M29_PART1F_EVIDENCE_DIR = path.resolve(priorEvidence.value) + '-part2d';
    let f, server, prior, successful = false; const proof = { independent: false, fictionalOnly: true, groups: [], priorProcesses: [], currentProcesses: [], physicalRestart: false };
    async function additional(owner, label) {
      const userId = crypto.randomUUID();
      await f.owner.query("INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,$3,$4,'local-only','admin','active')", [userId, owner.organizationId, label, userId + '@example.test']);
      const session = await provisionDurableSession(f.owner, { organizationId: owner.organizationId, userId, role: 'admin' }); return { organizationId: owner.organizationId, userId, role: 'admin', session };
    }
    async function scoped(table, actor) {
      const dbClient = await f.owner.connect();
      try {
        await dbClient.query('BEGIN READ ONLY'); const guc = table.includes('_delegation_') ? 'northstar.enterprise_delegation_company_id' : table.includes('_assignment_') ? 'northstar.enterprise_assignment_company_id' : table.includes('_role_') ? 'northstar.enterprise_role_company_id' : 'northstar.enterprise_company_id';
        await dbClient.query('SELECT set_config($1,$2,true)', [guc, actor.organizationId]);
        return (await dbClient.query('SELECT to_jsonb(r) AS value FROM public.' + table + ' r WHERE organization_id=$1 ORDER BY recorded_at,id', [actor.organizationId])).rows;
      } finally { await dbClient.query('ROLLBACK'); dbClient.release(); }
    }
    async function both(table, worlds, count, ids = null) {
      const result = [];
      for (let index = 0; index < worlds.length; index++) { const rows = await scoped(table, worlds[index].owner); expect(rows).toHaveLength(count); expect(rows.every(row => row.value.organization_id === worlds[index].owner.organizationId)).toBe(true); if (ids) expect(rows.at(-1).value.id).toBe(ids[index]); result.push(rows); }
      return result;
    }
    const request = (actor, url, options) => server.request(actor, url, options);
    const post = (actor, url, body, key = null) => request(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
    const client = createDelegationClient(request);
    async function location(owner) {
      const locationId = crypto.randomUUID();
      async function transition(action, expected, change) {
        const context = await request(owner, '/api/enterprise/context'); expect(context.status).toBe(200);
        const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected, change, reason: 'Explicit genuine prior source location', profilePin: context.body.data.source.profilePin };
        const preview = await post(owner, '/api/enterprise/locations/preview', body); expect(preview.status).toBe(200);
        const result = await post(owner, '/api/enterprise/locations/commit', { ...body, review: { ...preview.body.data.review, confirmed: true } }, crypto.randomUUID()); expect(result.status).toBe(201); return result.body.data.receipt;
      }
      const created = await transition('create', empty(), { name: 'Preserved actual03a source', address: null }); return transition('activate', created.pin, {});
    }
    async function oldScopedRename(world) {
      const context = await request(world.executor, '/api/enterprise/context'), current = await request(world.executor, '/api/enterprise/assignments/mine'); expect(context.status).toBe(200); expect(current.status).toBe(200);
      const core = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: world.location.locationId, expected: world.location.pin,
        change: { name: 'Actual accepted03a scoped predecessor' }, reason: 'Prior292 immutable positive receipt', profilePin: context.body.data.source.profilePin };
      const preview = await post(world.executor, '/api/enterprise/locations/preview', core); expect(preview.status).toBe(200);
      const packet = { contract: assignments.USE, assignmentId: world.assignments.executor.assignmentId, expected: world.assignments.executor.pin, authorityBinding: current.body.data.authority.binding,
        scope: world.assignments.executor.grant.scope, operation: roles.catalogue()[12].operation, request: { ...core, review: { ...preview.body.data.review, confirmed: true } } };
      const result = await post(world.executor, '/api/enterprise/assignments/use', packet, crypto.randomUUID()); expect(result.status).toBe(201); world.location = result.body.data.data.receipt; world.target = world.location; return result.body.data;
    }
    try {
      proof.priorSource = verifyPriorSource(); f = await createArchitectureFixture();
      const owners = [await f.actor('Actual accepted03a private A'), await f.actor('Actual accepted03a private B')], worlds = [];
      for (const owner of owners) worlds.push({ owner, executor: await additional(owner, 'Prior current executor'), approvers: [await additional(owner, 'Prior distinct approver')] });
      prior = await startAcceptedPriorProcess(f); server = prior;
      expect((await request(owners[0], '/api/enterprise/delegations/mine')).status).toBe(404);
      const oldHistory = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
      expect(oldHistory).toHaveLength(288); expect(oldHistory.at(-1).filename).toBe('292_enterprise_scoped_assignments_v1.sql');
      expect(oldHistory.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(proof.priorSource.root, 'migrations')).map(row => [row.file, row.digest]));
      const oldReceipts = [];
      for (const world of worlds) {
        world.role = await client.activeRole(world.owner); world.location = await location(world.owner);
        world.assignments = { owner: await client.assign(world.owner, world.owner, world.role), executor: await client.assign(world.owner, world.executor, world.role), approvers: [await client.assign(world.owner, world.approvers[0], world.role)] };
        oldReceipts.push(await oldScopedRename(world));
      }
      const oldAssignment = await both('canonical_enterprise_assignment_revisions_v1', worlds, 3), oldUse = await both('canonical_enterprise_assignment_uses_v1', worlds, 1, oldReceipts.map(row => row.useReceipt.id));
      const oldLocation = await both('canonical_enterprise_location_revisions_v1', worlds, 3, worlds.map(world => world.location.pin.id)), oldRole = await both('canonical_enterprise_role_revisions_v1', worlds, 3, worlds.map(world => world.role.pin.id));
      const ownership = await Promise.all(owners.map(owner => f.ownershipSnapshot(owner))); expect(ownership.every(value => Object.values(value).every(rows => rows.length > 0))).toBe(true);
      proof.groups.push('genuine clean accepted03a/treecc2 canonical process creates exact288/292 history and real nonempty A+B assignments3+3/use1+1/location3+3/role3+3, all seven ownership tables positive');
      proof.priorProcesses.push(await prior.stop()); prior = null; server = null;
      server = await f.startServer(); proof.currentProcesses.push({ pid: server.pid, nonce: server.nonce, source: server.source });
      const upgraded = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
      expect(upgraded).toHaveLength(289); expect(upgraded.slice(0, 288)).toEqual(oldHistory); expect(upgraded.at(-1).filename).toBe('293_enterprise_delegation_approval_governance_v1.sql');
      expect(upgraded.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(ROOT, 'migrations')).map(row => [row.file, row.digest]));
      for (const owner of owners) { const mine = await request(owner, '/api/enterprise/delegations/mine'); expect(mine.status).toBe(200); expect(mine.body.data.delegations).toEqual([]); }
      expect(await both('canonical_enterprise_assignment_revisions_v1', worlds, 3)).toEqual(oldAssignment); expect(await both('canonical_enterprise_assignment_uses_v1', worlds, 1)).toEqual(oldUse);
      expect(await both('canonical_enterprise_location_revisions_v1', worlds, 3)).toEqual(oldLocation); expect(await both('canonical_enterprise_role_revisions_v1', worlds, 3)).toEqual(oldRole);
      expect(await Promise.all(owners.map(owner => f.ownershipSnapshot(owner)))).toEqual(ownership);
      proof.groups.push('genuine current canonical process upgrades288→289 with exact historical bytes and no implicit delegation, approval, assignment, ownership adoption or fixed-role change');
      const completed = [];
      for (const world of worlds) {
        const issued = (await client.apply(world.owner, 'issue', null, await client.intent(world))).ticket, ready = (await client.apply(world.approvers[0], 'approve', issued)).ticket;
        completed.push(await client.apply(world.executor, 'execute', ready));
      }
      const governanceRows = await both('canonical_enterprise_delegation_revisions_v1', worlds, 3, completed.map(row => row.ticket.pin.id));
      const useRows = await both('canonical_enterprise_assignment_uses_v1', worlds, 2), locationRows = await both('canonical_enterprise_location_revisions_v1', worlds, 4, completed.map(row => row.result.body.data.operation.data.receipt.pin.id));
      expect(useRows.map(rows => rows.slice(0, 1))).toEqual(oldUse); expect(locationRows.map(rows => rows.slice(0, 3))).toEqual(oldLocation);
      expect(await both('canonical_enterprise_assignment_revisions_v1', worlds, 3)).toEqual(oldAssignment); expect(await both('canonical_enterprise_role_revisions_v1', worlds, 3)).toEqual(oldRole);
      for (let index = 0; index < worlds.length; index++) expect(governanceRows[index].at(-1).value.use_receipt_id).toBe(completed[index].result.body.data.operation.useReceipt.id);
      proof.groups.push('explicit reviewed distinct-actor threshold and separate original confirmation perform actual293→292→290 effects, governance3+3/use2+2/location4+4 with known attributable IDs');
      await server.stop(); server = null;
      if (process.env.M29_PART2D_PHYSICAL_RESTART === '1') {
        expect(process.env.M29_DISPOSABLE_RESTART).toBe('1'); await f.restartCluster(); proof.physicalRestart = true;
        expect(await both('canonical_enterprise_delegation_revisions_v1', worlds, 3)).toEqual(governanceRows); expect(await both('canonical_enterprise_assignment_uses_v1', worlds, 2)).toEqual(useRows);
        proof.groups.push('guarded actual disposable postmaster stop/start preserves nonempty both-company governance, use provenance and stored ownership');
      }
      const denied = await startAcceptedPriorProcess(f, { expectMissing293: true }); expect(denied.startupDenied).toBe(true); expect(denied.childExitCode).toBe(1); proof.priorProcesses.push(denied);
      expect((await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows).toEqual(upgraded);
      expect(await both('canonical_enterprise_delegation_revisions_v1', worlds, 3)).toEqual(governanceRows); expect(await both('canonical_enterprise_assignment_uses_v1', worlds, 2)).toEqual(useRows);
      expect(await both('canonical_enterprise_location_revisions_v1', worlds, 4)).toEqual(locationRows); expect(await both('canonical_enterprise_role_revisions_v1', worlds, 3)).toEqual(oldRole);
      proof.groups.push('actual accepted03a prior canonical process with fresh normally protected runtime denies missing293 before startup/mutation; expected childExit1 is recorded, not a green old-image rollback');
      server = await f.startServer(); proof.currentProcesses.push({ pid: server.pid, nonce: server.nonce, source: server.source });
      expect(new Set(proof.currentProcesses.map(row => row.nonce)).size).toBe(2);
      for (let index = 0; index < worlds.length; index++) {
        const recovered = await client.post(worlds[index].executor, '/api/enterprise/delegations/commit', completed[index].committed, completed[index].key); expect(recovered.status).toBe(200);
        expect(recovered.body.data.receipt).toEqual(completed[index].ticket); expect(recovered.body.data.operation.useReceipt).toEqual(completed[index].result.body.data.operation.useReceipt);
      }
      expect(await both('canonical_enterprise_delegation_revisions_v1', worlds, 3)).toEqual(governanceRows); expect(await both('canonical_enterprise_assignment_uses_v1', worlds, 2)).toEqual(useRows);
      expect(await both('canonical_enterprise_location_revisions_v1', worlds, 4)).toEqual(locationRows); expect(await both('canonical_enterprise_assignment_revisions_v1', worlds, 3)).toEqual(oldAssignment);
      expect(await Promise.all(owners.map(owner => f.ownershipSnapshot(owner)))).toEqual(ownership);
      proof.groups.push('second genuine current canonical process recovers same cookies, exact current approvals and immutable execution receipts without another effect or ownership mutation');
      proof.migrations = { before: 288, after: 289, latest: 293, no294: true, exactNamesAndChecksums: true };
      proof.governanceHistory = governanceRows; proof.useHistory = useRows; proof.assignmentHistory = oldAssignment; proof.locationHistory = locationRows; proof.roleHistory = oldRole;
      proof.seedBoundary = 'Stored fixture-v1 estimate amount/currency proves ownership persistence only, not valid financial calculation or execution.';
      await server.stop(); server = null; successful = true;
    } finally {
      const failures = [], finish = async work => { try { await work(); } catch (error) { failures.push(error); } };
      try {
        if (prior) await finish(() => prior.stop()); if (server && server !== prior) await finish(() => server.stop());
        if (f) { await finish(() => f.close()); proof.observations = f.observations; proof.successful = successful; await finish(async () => fs.writeFileSync(path.join(f.evidence, 'part2d-upgrade-proof.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })); }
      } finally { if (priorEvidence.present) process.env.M29_PART1F_EVIDENCE_DIR = priorEvidence.value; else delete process.env.M29_PART1F_EVIDENCE_DIR; }
      if (failures.length) throw new AggregateError(failures, 'Every2D fixture cleanup stage was attempted');
    }
  }, 300000);
});
