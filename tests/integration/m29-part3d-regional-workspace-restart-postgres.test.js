'use strict';

const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createArchitectureFixture } = require('../helpers/m29-part1f-fixture');
const { startProcess } = require('../helpers/m29-part3d-process-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { createStoredLearningEvaluation } = require('../helpers/m29-part3c-learning-fixture');
const { EnterpriseRegionalExplanationRepository } = require('../../src/enterprise/regionalExplanationRepository');
const enabled = process.env.M19_PG_ADMIN_URL && process.env.M29_DISPOSABLE_RESTART === '1';
(enabled ? describe : describe.skip)('Mission29 3D genuine prior/current processes and owning evidence restart', () => {
  test('same-schema accepted655 rollback and current recovery retain BOTH companies current learning, regional sources and private ACLs', async () => {
    let f, server, guard, passed = false;
    const knownRegions = [];
    const proof = { writerOnly: true, fictionalOnly: true, mocks: false, groups: [], processes: [], audits: [], physicalRestart: false, privateMaterialCaptured: false };
    const request = (actor, endpoint, options) => server.request(actor, endpoint, options);
    async function stop() { if (server) { proof.processes.push(await server.stop()); server = null; } }
    async function rows() {
      const tables = ['canonical_job_outcome_graph_consents', 'canonical_job_outcome_graphs', 'canonical_job_outcome_graph_evaluations', 'canonical_forecast_paid_journey_runs_v1', 'canonical_forecast_run_currentness_events_v1', 'canonical_forecast_paid_journey_reviews_v1'];
      const result = (await f.owner.query(tables.map(table => `SELECT '${table}' AS source,id,organization_id,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS digest FROM public.${table} r`).join(' UNION ALL ') + ' ORDER BY source,id')).rows;
      const connection = await f.owner.connect();
      try {
        await connection.query('BEGIN READ ONLY');
        for (const expected of knownRegions) {
          await connection.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [expected.organizationId]);
          const found = (await connection.query("SELECT 'canonical_enterprise_region_revisions_v1' AS source,id,organization_id,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS digest FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 AND region_id=$2 ORDER BY id", [expected.organizationId, expected.regionId])).rows;
          expect(found.map(row => row.id).sort()).toEqual([...expected.ids].sort()); expect(found).toHaveLength(2); result.push(...found);
        }
      } finally { await connection.query('ROLLBACK'); connection.release(); }
      return result.sort((a, b) => a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
    }
    async function security() {
      return (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
        UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY kind,identity`)).rows;
    }
    async function exactAudit(actor, result, expectedStatus = 200) {
      let found = []; const requestId = expectedStatus === 404 ? result.body.error.requestId : result.body.requestId, deadline = Date.now() + 1250;
      expect(result.status).toBe(expectedStatus);
      expect([200, 404]).toContain(expectedStatus); expect(result.headers.get('x-request-id')).toBe(requestId);
      const requestedPath = '/api/enterprise/regional/explanations', recordedPath = expectedStatus === 404 ? '/api' : requestedPath;
      if (expectedStatus === 404) expect(result.body.error).toMatchObject({ code: 'not_found', message: 'Endpoint POST ' + requestedPath + ' not found.' });
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      do { found = (await f.owner.query("SELECT id,organization_id,user_id,action,entity_type,details FROM public.audit_logs WHERE details->>'requestId'=$1", [requestId])).rows;
        if (!found.length) await new Promise(resolve => setTimeout(resolve, 5));
      } while (!found.length && Date.now() < deadline);
      expect(found).toHaveLength(1); expect(found[0]).toMatchObject({ organization_id: actor.organizationId, user_id: actor.userId, action: 'POST ' + expectedStatus, entity_type: 'api_request', details: { requestId, afterState: { method: 'POST', path: recordedPath, status: expectedStatus } } });
      proof.audits.push({ id: found[0].id, company: actor.organizationId, actor: actor.userId, requestId, method: 'POST', requestedPath, recordedPath, status: expectedStatus }); return found[0].id;
    }
    async function unchanged(before, auditIds = []) {
      await guard.settled(); const after = await guard.snapshot(), added = [];
      expect(after.map(row => row.organizationId)).toEqual(before.map(row => row.organizationId));
      for (let index = 0; index < before.length; index++) {
        expect(after[index].rows.filter(row => row.ledger !== 'audit_logs')).toEqual(before[index].rows.filter(row => row.ledger !== 'audit_logs'));
        for (const row of before[index].rows.filter(row => row.ledger === 'audit_logs')) expect(after[index].rows.find(value => value.ledger === row.ledger && value.id === row.id)).toEqual(row);
        added.push(...after[index].rows.filter(row => row.ledger === 'audit_logs' && !before[index].rows.some(prior => prior.ledger === row.ledger && prior.id === row.id)).map(row => row.id));
      }
      expect(added.sort()).toEqual(auditIds.sort()); return after;
    }
    try {
      f = await createArchitectureFixture(); server = await startProcess(f, 'prior');
      expect((await request(null, '/dashboard/regional')).status).toBe(404); proof.groups.push('genuine prior655 has no3D page; existing3C APIs remain supported');
      const adapter = { get owner() { return f.owner; }, db: { getPool: () => f.runtime }, get origin() { return server.origin; }, json: request,
        fetchAs: (actor, endpoint, options = {}) => fetch(server.origin + endpoint, { ...options, headers: { ...actor.session.headers, ...options.headers } }) };
      const accounts = createNormalAccountClient(adapter), regions = createRegionClient(request), worlds = [];
      for (const label of ['A', 'B']) {
        const issued = await accounts.login(await f.actor('Fictional3D process ' + label)); expect(issued.status).toBe(200); const actor = issued.actor;
        const context = await request(actor, '/api/enterprise/context'); expect(context.status).toBe(200);
        let location;
        for (const action of ['create', 'activate']) {
          const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId: location?.locationId || crypto.randomUUID(), expected: location?.pin || { id: null, revision: 0, digest: null }, change: action === 'create' ? { name: 'Fictional process location ' + label, address: null } : {}, reason: 'Explicit fictional source review', profilePin: context.body.data.source.profilePin };
          const preview = await request(actor, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); expect(preview.status).toBe(200);
          const commit = await request(actor, '/api/enterprise/locations/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ ...body, review: { ...preview.body.data.review, confirmed: true } }) }); expect(commit.status).toBe(201); location = commit.body.data.receipt;
        }
        const draft = (await regions.apply(actor, 'create', null, { name: 'Fictional process region ' + label, overlapRule: 'allow_same_company', locations: [{ locationId: location.locationId, pin: location.pin }] })).receipt;
        const head = (await regions.apply(actor, 'activate', draft)).receipt, learning = await createStoredLearningEvaluation(adapter, actor);
        knownRegions.push({ organizationId: actor.organizationId, regionId: head.regionId, ids: [draft.pin.id, head.pin.id] });
        const side = { contract: 'northstar.enterprise.regional-read.v1', regions: [{ reference: { kind: 'region_identity', organizationId: actor.organizationId, id: head.regionId }, pin: head.pin }],
          window: { fromInclusive: new Date(Date.now() - 86400000).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z'), untilExclusive: new Date(Date.now()).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z') }, displayTimeZone: 'UTC' };
        worlds.push({ actor, learning, query: { contract: 'northstar.enterprise.regional-explanations.v1', left: side, right: JSON.parse(JSON.stringify(side)),
          learningEstimates: [{ reference: { kind: 'estimate_identity', organizationId: actor.organizationId, id: learning.estimateId } }], forecast: 'current_paid_journey', drilldowns: [{ reference: { kind: 'location_identity', organizationId: actor.organizationId, id: location.locationId }, pin: location.pin }] } });
      }
      guard = createCaseGuard({ get owner() { return f.owner; }, db: { getPool: () => f.runtime }, outbound: [] }, expect); await guard.initialize(); guard.add(...worlds.map(world => world.actor));
      let stored = await guard.snapshot(); const sources = await rows(), acl = await security(), ownership = await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor)));
      for (const world of worlds) expect(sources.filter(row => row.organization_id === world.actor.organizationId && row.source === 'canonical_job_outcome_graph_evaluations').map(row => row.id)).toEqual([world.learning.evaluation.id]);
      const model = world => request(world.actor, '/api/enterprise/regional/explanations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(world.query) });
      const priorAudits = [];
      for (const world of worlds) priorAudits.push(await exactAudit(world.actor, await model(world), 200));
      stored = await unchanged(stored, priorAudits); proof.groups.push('genuine accepted655 current292 process creates BOTH-company real M25 evaluations and canonical region/location histories; new3D page absent404 with existing3C POST200 with exactly2 attributable POST200 audits'); await stop();
      const facts = [];
      async function currentReads(first) {
        for (const asset of ['dashboard/regional.html', 'js/regional-workspace.js', 'js/regional-workspace-view.js', 'css/regional-workspace.css']) {
          const url = asset === 'dashboard/regional.html' ? '/dashboard/regional' : '/' + asset;
          const response = await request(null, url); expect(response.status).toBe(200);
          expect(crypto.createHash('sha256').update(response.bytes).digest('hex')).toBe(crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname, '../../public', asset))).digest('hex'));
        }
        proof.groups.push('fresh current canonical process serves exact3D page/controller/view/styles with no new SQL');
        const audits = [];
        for (const [index, world] of worlds.entries()) {
          const result = await model(world); expect(result.status).toBe(200); expect(result.body.data.actuals.left.metrics.location_lifecycle_records.value).toBe(2);
          expect(result.body.data.companyEvidence.learning[0]).toMatchObject({ state: 'available', pin: { id: world.learning.evaluation.id }, evaluation: world.learning.evaluation.evaluation });
          expect(result.body.data.drilldowns[0].records).toHaveLength(2); if (first) facts.push(result.body.data.factsDigest); else expect(result.body.data.factsDigest).toBe(facts[index]);
          const direct = await new EnterpriseRegionalExplanationRepository(f.runtime).explain({ organizationId: world.actor.organizationId, actorUserId: world.actor.userId, actorAccessRole: world.actor.role, authSessionId: world.actor.session.sessionId, csrfToken: world.actor.session.csrfToken }, world.query); expect(direct.factsDigest).toBe(facts[index]);
          audits.push(await exactAudit(world.actor, result));
        }
        stored = await unchanged(stored, audits); expect(await rows()).toEqual(sources); expect(await security()).toEqual(acl);
        expect(await Promise.all(worlds.map(world => f.ownershipSnapshot(world.actor)))).toEqual(ownership);
      }
      server = await startProcess(f, 'current'); await currentReads(true); proof.groups.push('genuine current process/repository reuse BOTH known stored M25 evaluations and source pins; exactly2 POST audits, no private/auth/business changes'); await stop();
      const rollbackAudits = [];
      server = await startProcess(f, 'prior'); for (const world of worlds) { rollbackAudits.push(await exactAudit(world.actor, await model(world), 200)); const existing = await request(world.actor, world.learning.graphRoot + '/evaluation'); expect(existing.status).toBe(200); expect(existing.body.data.current.id).toBe(world.learning.evaluation.id); }
      stored = await unchanged(stored, rollbackAudits); expect(await rows()).toEqual(sources); expect(await security()).toEqual(acl); proof.groups.push('genuine accepted655 same-schema rollback safely reads original owning evaluations and existing explanations; exactly2 attributable POST200 audits, no missing-SQL refusal invented'); await stop();
      await f.restartCluster(); proof.physicalRestart = true;
      server = await startProcess(f, 'current'); await currentReads(false); proof.groups.push('actual guarded PostgreSQL restart/current fresh process retains BOTH-company facts, owning rows, full ACL and ownership; exactly2 further POST audits');
      expect((await f.owner.query('SELECT count(*)::INTEGER AS count FROM public._migrations')).rows[0].count).toBe(292);
      proof.safeSourceRows = sources; proof.factsDigests = facts; proof.aclRecords = acl.length; proof.inheritedPrivateAclSubset = (await guard.acl()).length; proof.noNewMigration = true;
      await stop(); passed = true;
    } finally { try { await stop(); } finally { if (f) { try { fs.writeFileSync(path.join(f.evidence, 'part3d-regional-workspace-restart.json'), JSON.stringify({ ...proof, passed }, null, 2) + '\n', { flag: 'wx' }); } finally { await f.close(); } } } }
  }, 240000);
});
