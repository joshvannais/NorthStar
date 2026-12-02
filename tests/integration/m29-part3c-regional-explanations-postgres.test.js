'use strict';

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { createStoredLearningEvaluation } = require('../helpers/m29-part3c-learning-fixture');
const c = require('../../src/enterprise/regionalExplanationContract');
const { EnterpriseRegionalExplanationRepository } = require('../../src/enterprise/regionalExplanationRepository');
const enabled = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
enabled('Mission29 3C actual restricted PostgreSQL, current owning evidence and ordinary cookie HTTP', () => {
  let f, accounts, regions, guard, a, b, admin, member, viewer, location, region, bRegion;
  const endpoint = '/api/enterprise/regional/explanations', scope = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
  const definition = row => ({ name: 'Fictional explanation region 北', overlapRule: 'allow_same_company', locations: [{ locationId: row.locationId, pin: row.pin }] });
  const readBody = (actor = a, selected = region) => ({ contract: 'northstar.enterprise.regional-read.v1', regions: [{ reference: { kind: 'region_identity', organizationId: actor.organizationId, id: selected.regionId }, pin: selected.pin }],
    window: { fromInclusive: new Date(Date.now() - 86400000).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z'), untilExclusive: new Date(Date.now() - 5).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z') }, displayTimeZone: 'UTC' });
  function body(actor = a, selected = region) { const left = readBody(actor, selected); return { contract: c.CONTRACT, left, right: JSON.parse(JSON.stringify(left)), learningEstimates: [], forecast: 'current_paid_journey', drilldowns: [] }; }
  const post = (actor, request, path = endpoint, headers = {}) => f.json(actor, path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(request) });
  const estimateRef = (actor, id) => ({ reference: { kind: 'estimate_identity', organizationId: actor.organizationId, id } });
  async function sourceRows() {
    const tables = ['canonical_job_outcome_graph_consents', 'canonical_job_outcome_graphs', 'canonical_job_outcome_graph_evaluations',
      'canonical_forecast_paid_journey_runs_v1', 'canonical_forecast_paid_journey_reviews_v1', 'canonical_forecast_run_currentness_events_v1', 'canonical_forecast_settings_revisions_v1'];
    return (await f.owner.query(tables.map(table => `SELECT '${table}' AS source,id,organization_id,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS digest FROM public.${table} r`).join(' UNION ALL ') + ' ORDER BY source,id')).rows;
  }
  async function heldForecast(actor, change) {
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let open = false, pending;
    try {
      await control.query('BEGIN'); open = true;
      const pid = (await control.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await control.query('LOCK TABLE public.canonical_forecast_settings_revisions_v1 IN ACCESS EXCLUSIVE MODE');
      pending = post(actor, body()); let waiting = [], deadline = Date.now() + 1400;
      do { waiting = (await observer.query("SELECT pid,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%canonical_forecast_paid_journey_v1_current%' ")).rows;
        if (!waiting.length) await new Promise(resolve => setTimeout(resolve, 5));
      } while (!waiting.length && Date.now() < deadline);
      expect(waiting).toHaveLength(1); expect(waiting[0].blockers).toContain(pid); await change(); await control.query('COMMIT'); open = false;
      return await pending;
    } finally { try { if (open) await control.query('ROLLBACK'); if (pending) await pending; } finally { control.release(); observer.release(); } }
  }
  beforeAll(async () => { f = await createEnterpriseUiFixture(); accounts = createNormalAccountClient(f); regions = createRegionClient(f.json); guard = createCaseGuard(f, expect); await guard.initialize(); }, 240000);
  afterAll(async () => { if (f) { try { await guard.settled(); expect(f.outbound).toEqual([]); } finally { await f.close(); } } }, 180000);
  beforeEach(async () => {
    await guard.before(); const rawA = await f.actor('Fictional3C A'), rawB = await f.actor('Fictional3C B');
    [a, b, admin, member, viewer] = (await Promise.all([rawA, rawB, ...await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional3C ' + role, { organizationId: rawA.organizationId, role })))].map(actor => accounts.login(actor)))).map(result => { expect(result.status).toBe(200); return result.actor; });
    guard.add(a, b); location = await f.location(a, 'Current canonical location'); const other = await f.location(b, 'Private company B location');
    const created = (await regions.apply(a, 'create', null, definition(location))).receipt; region = (await regions.apply(a, 'activate', created)).receipt;
    const createdB = (await regions.apply(b, 'create', null, definition(other))).receipt; bRegion = (await regions.apply(b, 'activate', createdB)).receipt;
  }, 30000);
  afterEach(async () => { await guard.after(expect.getState().currentTestName); });
  test('current source count comparison, same-region overlap and actual authorized drilldown execute without any owning-source writes', async () => {
    const request = body(); request.drilldowns = [{ reference: { kind: 'location_identity', organizationId: a.organizationId, id: location.locationId }, pin: location.pin }];
    const before = await sourceRows(); const response = await post(a, request); expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.get('vary')).toContain('Cookie');
    const data = response.body.data; expect(data.actuals.left.metrics.location_lifecycle_records.value).toBe(2); expect(data.comparison.metrics.location_lifecycle_records.rightMinusLeft).toBe(0);
    expect(data.drilldowns[0].records).toHaveLength(2); expect(data.companyEvidence.forecasting).toMatchObject({ state: 'unavailable', forecast: null });
    expect(data.observation).toMatchObject({ atomicCrossDomainSnapshotEstablished: false, regionalAndLearningEvidenceEqualAtSnapshots: true,
      forecasting: { availabilityRechecked: true, disclosedSourcePinsRevalidated: false, unavailableSourceVersionsClaimedEqual: false } });
    expect(await sourceRows()).toEqual(before);
    const repository = new EnterpriseRegionalExplanationRepository(f.db.getPool()); const result = await repository.explain(scope(a), request); expect(result.factsDigest).toBe(data.factsDigest);
    expect(await sourceRows()).toEqual(before);
  });
  test('real persisted200-record budget in either HTTP leg preserves known shared records in both windows without extra scanning or writes', async () => {
    const extra = await f.location(a, 'Fictional budget comparison member'), ordered = [location, extra].sort((x, y) => x.locationId.localeCompare(y.locationId));
    let busy = ordered[0]; const shared = ordered[1], profilePin = (await f.json(a, '/api/enterprise/context')).body.data.source.profilePin;
    const runtime = await f.db.getPool().connect();
    try {
      while (busy.pin.revision < 200) {
        const raw = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: busy.locationId, expected: busy.pin,
          change: { name: 'Fictional budget source revision ' + (busy.pin.revision + 1) }, reason: 'Explicit canonical local fixture review', profilePin };
        let open = false;
        try {
          await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); open = true;
          const args = [a.organizationId, a.userId, a.role, a.session.sessionId, a.session.csrfToken];
          const preview = (await runtime.query('SELECT public.canonical_enterprise_location_v1_preview($1,$2,$3,$4,$5,$6::JSONB) result', [...args, raw])).rows[0].result;
          busy = (await runtime.query('SELECT public.canonical_enterprise_location_v1_commit($1,$2,$3,$4,$5,$6,$7::JSONB) result', [...args, crypto.randomUUID(), { ...raw, review: { ...preview.review, confirmed: true } }])).rows[0].result.receipt;
          await runtime.query('COMMIT'); open = false;
        } finally { if (open) await runtime.query('ROLLBACK'); }
      }
    } finally { runtime.release(); }
    expect(busy.pin.revision).toBe(200); expect(shared.pin.revision).toBe(2);
    async function active(members) {
      const change = { name: 'Actual budget member selection', overlapRule: 'allow_same_company', locations: [...members].sort((x, y) => x.locationId.localeCompare(y.locationId)).map(row => ({ locationId: row.locationId, pin: row.pin })) };
      const made = (await regions.apply(a, 'create', null, change)).receipt; return (await regions.apply(a, 'activate', made)).receipt;
    }
    const broad = await active([busy, shared]), narrow = await active([shared]);
    const request = body(a, broad); request.right = readBody(a, narrow);
    // This is a fixture-selected request endpoint, not an MVCC commit cutoff.
    request.left.window.untilExclusive = (await f.owner.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS stamp")).rows[0].stamp;
    request.right.window = { ...request.left.window }; request.drilldowns = [{ reference: { kind: 'location_identity', organizationId: a.organizationId, id: shared.locationId }, pin: shared.pin }];
    async function oracle() {
      const client = await f.owner.connect();
      try {
        await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [a.organizationId]);
        return (await client.query(`SELECT location_id,id,revision,digest,action,xmin::TEXT AS row_version,
          to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
          recorded_at >= $3::TIMESTAMPTZ AND recorded_at < $4::TIMESTAMPTZ AS inside,
          encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS row_hash
          FROM public.canonical_enterprise_location_revisions_v1 r WHERE organization_id=$1 AND location_id=ANY($2::UUID[]) ORDER BY location_id,revision`,
        [a.organizationId, [busy.locationId, shared.locationId], request.left.window.fromInclusive, request.left.window.untilExclusive])).rows;
      } finally { await client.query('ROLLBACK'); client.release(); }
    }
    const rows = await oracle(), sharedRows = rows.filter(row => row.location_id === shared.locationId);
    expect(rows.filter(row => row.location_id === busy.locationId)).toHaveLength(200); expect(sharedRows).toHaveLength(2); expect(sharedRows.every(row => row.inside)).toBe(true);
    await guard.settled(); const before = await guard.snapshot(), acl = await guard.acl(), owning = await sourceRows(), audits = [], observations = [];
    for (const partialSide of ['left', 'right']) {
      const query = partialSide === 'left' ? request : { ...request, left: request.right, right: request.left };
      const response = await post(a, query); expect(response.status).toBe(200); const data = response.body.data, partial = data.actuals[partialSide], other = data.actuals[partialSide === 'left' ? 'right' : 'left'];
      expect(partial.coverage).toMatchObject({ recordBudget: 200, sourceRecordTotalForAvailableLocations: 202, uniqueRecordsScanned: 200, unscannedRecords: 2, complete: false });
      expect(partial.scope.locations.find(row => row.reference.id === shared.locationId)).toMatchObject({ scannedRecords: 0, sourceRecords: 2, complete: false });
      expect(partial.coverage.scannedRecordPins.every(row => row.locationId === busy.locationId)).toBe(true);
      expect(other.coverage).toMatchObject({ uniqueRecordsScanned: 2, unscannedRecords: 0, complete: true });
      expect(data.drilldowns[0].state).toBe('partial'); expect(data.drilldowns[0].records).toEqual([...sharedRows].reverse().map(row => ({ pin: { id: row.id, revision: row.revision, digest: row.digest }, recordedAt: row.recordedAt, action: row.action, inLeftWindow: true, inRightWindow: true })));
      expect(data.comparison.metrics.location_lifecycle_records).toMatchObject({ state: 'unavailable', left: null, right: null, rightMinusLeft: null });
      audits.push({ actor: a, result: response }); observations.push({ partialSide, partialCoverage: partial.coverage, otherCoverage: other.coverage, drilldown: data.drilldowns[0] });
    }
    const privatePositive = await post(b, body(b, bRegion)); expect(privatePositive.status).toBe(200); expect(privatePositive.body.data.actuals.left.metrics.location_lifecycle_records.value).toBe(2); audits.push({ actor: b, result: privatePositive });
    await guard.settled(); const allowedIds = [];
    for (const { actor, result } of audits) {
      const requestId = result.body.requestId; expect(result.headers.get('x-request-id')).toBe(requestId);
      const found = (await f.owner.query("SELECT id,organization_id,user_id,action,entity_type,details FROM public.audit_logs WHERE details->>'requestId'=$1", [requestId])).rows;
      expect(found).toHaveLength(1); expect(found[0]).toMatchObject({ organization_id: actor.organizationId, user_id: actor.userId, action: 'POST 200', entity_type: 'api_request', details: { requestId, afterState: { method: 'POST', path: endpoint, status: 200 } } }); allowedIds.push(found[0].id);
    }
    const after = await guard.snapshot(), added = [];
    expect(after.map(row => row.organizationId)).toEqual(before.map(row => row.organizationId));
    for (const [index, prior] of before.entries()) {
      expect(after[index].rows.filter(row => row.ledger !== 'audit_logs')).toEqual(prior.rows.filter(row => row.ledger !== 'audit_logs'));
      for (const row of prior.rows.filter(row => row.ledger === 'audit_logs')) expect(after[index].rows.find(value => value.ledger === row.ledger && value.id === row.id)).toEqual(row);
      added.push(...after[index].rows.filter(row => row.ledger === 'audit_logs' && !prior.rows.some(old => old.ledger === row.ledger && old.id === row.id)).map(row => row.id));
    }
    expect(added.sort()).toEqual(allowedIds.sort()); expect(await oracle()).toEqual(rows); expect(await guard.acl()).toEqual(acl); expect(await sourceRows()).toEqual(owning);
    if (process.env.M29_PART3C_BUDGET_PROOF) {
      const output = process.env.M29_PART3C_BUDGET_PROOF; expect(path.isAbsolute(output)).toBe(true); expect(path.basename(output)).toMatch(/^m29-part3c-[a-z0-9-]*budget[a-z0-9-]*\.json$/);
      fs.writeFileSync(output, JSON.stringify({ writerOnly: true, fictionalOnly: true, actualRestrictedPostgres: true, canonicalHttpWithNormallyIssuedCookie: true, sqlOrHttpResponseMocks: false,
        sourceSeed: 'existing runtime-role canonical290 preview/confirmed commit', sourceRowCounts: [200, 2], canonicalSharedRows: sharedRows, observations, exactNewRequestAudits: allowedIds,
        oldRowsAndPrivateAuthBusinessAndAclUnchanged: true, additionalProductHistoryQueries: false }, null, 2) + '\n', { flag: 'wx' });
    }
  }, 30000);
  test('genuine existing M25 current stored evaluation is reused exactly and remains explicitly company-estimate scoped', async () => {
    const evidence = await createStoredLearningEvaluation(f, a); const request = body(); request.learningEstimates = [estimateRef(a, evidence.estimateId)];
    const before = await sourceRows(); expect(before.filter(row => row.organization_id === a.organizationId && row.source === 'canonical_job_outcome_graph_evaluations')).toHaveLength(1);
    const response = await post(a, request); expect(response.status).toBe(200); const projected = response.body.data.companyEvidence.learning[0];
    expect(projected).toMatchObject({ state: 'available', regionalAttribution: 'unavailable', coverageReviewOnly: true, causalityEstablished: false });
    expect(projected.evaluation).toEqual(evidence.evaluation.evaluation); expect(projected.pin.id).toBe(evidence.evaluation.id); expect(await sourceRows()).toEqual(before);
  }, 30000);
  test('genuine required overlap, optional overlap and mixed required coverage stay current and insufficient without choosing a source or writing owning evidence', async () => {
    const evidence = await createStoredLearningEvaluation(f, a, { projectSources: 2 });
    const request = body(); request.learningEstimates = [estimateRef(a, evidence.estimateId)];
    const repository = new EnterpriseRegionalExplanationRepository(f.db.getPool());
    const cases = [
      { required: ['scope'], covered: 0, missing: 0, reason: 'owning_review_reports_overlapping_evidence' },
      { required: ['financial'], covered: 1, missing: 0, reason: 'owning_review_reports_overlapping_evidence' },
      { required: ['equipment', 'financial', 'scope'], covered: 1, missing: 1, reason: 'owning_review_reports_missing_or_overlapping_evidence' },
    ];
    for (const [index, expected] of cases.entries()) {
      if (index) {
        const reviewed = await f.json(a, evidence.graphRoot + '/evaluation', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
          body: JSON.stringify({ expectedGraphRevision: evidence.graph.revision, expectedGraphDigest: evidence.graph.digest, requiredDomains: expected.required,
            reason: 'Explicit local review of exact required coverage.', confirmed: true, confirmationVersion: 'm25-job-outcome-graph-evaluation-v1' }) });
        expect(reviewed.status).toBe(201);
      }
      const owning = await f.json(a, evidence.graphRoot + '/evaluation'); expect(owning.status).toBe(200); const current = owning.body.data.current;
      expect(current).toMatchObject({ fresh: true, available: true, needsRefresh: false, requiredDomains: expected.required,
        evaluation: { completeness: { complete: false, status: 'needs_attention', requiredDomainCount: expected.required.length,
          coveredRequiredDomainCount: expected.covered, missingRequiredDomainCount: expected.missing }, conflicts: { status: 'needs_review', count: 1 } } });
      expect(current.evaluation.coverage.domains.find(row => row.domain === 'scope')).toMatchObject({ status: 'needs_review', nodeCount: 2, required: expected.required.includes('scope') });
      expect(current.evaluation.conflicts.items[0]).toMatchObject({ domain: 'scope', claimSlot: 'scope_delivery', nodeCount: 2, nodeKinds: ['external_project'] });
      const before = await sourceRows(); await guard.settled(); const privateBefore = index ? null : await guard.snapshot(), acl = await guard.acl();
      const response = await post(a, request); expect(response.status).toBe(200); const projected = response.body.data.companyEvidence.learning[0];
      expect(projected).toMatchObject({ state: 'insufficient', reason: expected.reason, scope: 'explicit_company_estimate', regionalAttribution: 'unavailable',
        coverageReviewOnly: true, causalityEstablished: false, valuesReconciled: false, pin: { id: current.id, revision: current.revision, digest: current.digest, graphId: current.graphId, graphRevision: current.graphRevision } });
      expect(projected.requiredDomains).toEqual(expected.required); expect(projected.evaluation).toEqual(current.evaluation);
      const direct = await repository.explain(scope(a), request); expect(direct.companyEvidence.learning[0]).toEqual(projected);
      await guard.settled(); expect(await sourceRows()).toEqual(before); expect(await guard.acl()).toEqual(acl);
      if (!index) {
        const requestId = response.body.requestId; expect(response.headers.get('x-request-id')).toBe(requestId);
        const audits = (await f.owner.query("SELECT id,organization_id,user_id,action,entity_type,details FROM public.audit_logs WHERE details->>'requestId'=$1", [requestId])).rows;
        expect(audits).toHaveLength(1); expect(audits[0]).toMatchObject({ organization_id: a.organizationId, user_id: a.userId, action: 'POST 200', entity_type: 'api_request', details: { requestId, afterState: { method: 'POST', path: endpoint, status: 200 } } });
        const after = await guard.snapshot(), added = [];
        for (const [company, old] of privateBefore.entries()) {
          expect(after[company].organizationId).toBe(old.organizationId); expect(after[company].rows.filter(row => row.ledger !== 'audit_logs')).toEqual(old.rows.filter(row => row.ledger !== 'audit_logs'));
          for (const row of old.rows.filter(row => row.ledger === 'audit_logs')) expect(after[company].rows.find(value => value.ledger === row.ledger && value.id === row.id)).toEqual(row);
          added.push(...after[company].rows.filter(row => row.ledger === 'audit_logs' && !old.rows.some(rowBefore => rowBefore.ledger === row.ledger && rowBefore.id === row.id)).map(row => row.id));
        }
        expect(added).toEqual([audits[0].id]);
      }
    }
    const beforeDenied = await sourceRows(); expect((await post(member, request)).status).toBe(403);
    expect((await post(a, request, endpoint, { 'X-CSRF-Token': 'forged' })).status).toBe(403);
    const foreign = body(b, bRegion); foreign.learningEstimates = [estimateRef(b, evidence.estimateId)]; expect((await post(b, foreign)).status).toBe(404);
    expect(await sourceRows()).toEqual(beforeDenied);
  }, 30000);
  test('genuine owning consent revocation hides stored learning details; regrant cannot resurrect old review', async () => {
    const evidence = await createStoredLearningEvaluation(f, a), request = body(); request.learningEstimates = [estimateRef(a, evidence.estimateId)];
    expect((await post(a, request)).body.data.companyEvidence.learning[0].state).toBe('available');
    const update = async (action, expected) => { const result = await f.json(a, '/api/v1/learning/job-outcome-graph/consent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ action, expectedRevision: expected.revision, expectedDigest: expected.digest, reason: 'Explicit fictional evidence permission transition.', confirmed: true, confirmationVersion: 'm25-job-outcome-graph-consent-v1' }) }); expect(result.status).toBe(201); return result.body.data.consent; };
    const revoked = await update('revoke', evidence.graphConsent); const hidden = await post(a, request); expect(hidden.status).toBe(200); expect(hidden.body.data.companyEvidence.learning[0]).toMatchObject({ state: 'unavailable', evaluation: null, pin: null });
    await update('grant', revoked); const fresh = await post(a, request); expect(fresh.status).toBe(200); expect(fresh.body.data.companyEvidence.learning[0]).toMatchObject({ state: 'insufficient', reason: 'stored_evaluation_unavailable', evaluation: null });
  }, 30000);
  test('genuine source-consent change marks an existing evaluation stale and withholds its stored detail without recalculation', async () => {
    const evidence = await createStoredLearningEvaluation(f, a), request = body(); request.learningEstimates = [estimateRef(a, evidence.estimateId)];
    const revoked = await f.json(a, '/api/v1/learning/external-project-change-order-sources/' + evidence.sourceKey + '/consent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ action: 'revoke', expectedRevision: evidence.sourceConsent.revision, expectedDigest: evidence.sourceConsent.digest, reason: 'Revoke explicit fictional upstream evidence.', confirmed: true, confirmationVersion: 'm25-external-project-change-order-import-consent-v1' }) }); expect(revoked.status).toBe(201);
    const before = await sourceRows(), response = await post(a, request); expect(response.status).toBe(200);
    expect(response.body.data.companyEvidence.learning[0]).toMatchObject({ state: 'stale', pin: { id: evidence.evaluation.id }, evaluation: null, requiredDomains: null }); expect(await sourceRows()).toEqual(before);
  }, 30000);
  test('foreign and unknown estimates deny without a cross-company existence hint or automatic source adoption', async () => {
    const evidence = await createStoredLearningEvaluation(f, b), request = body(); request.learningEstimates = [estimateRef(a, evidence.estimateId)];
    const before = await sourceRows(), foreign = await post(a, request); expect(foreign.status).toBe(404); request.learningEstimates[0].reference.id = crypto.randomUUID();
    const unknown = await post(a, request); expect(unknown.status).toBe(404); expect(unknown.body.error).toEqual(foreign.body.error); expect(await sourceRows()).toEqual(before);
  }, 30000);
  test('normal four-role/current-cookie matrix and foreign region isolation preserve fixed authorities', async () => {
    expect((await post(admin, body())).status).toBe(200); expect((await post(member, body())).status).toBe(403); expect((await post(viewer, body())).status).toBe(403);
    expect((await post(b, body())).status).toBe(404); expect((await post(b, body(b, bRegion))).status).toBe(200);
    expect((await post(a, body(), endpoint, { 'X-CSRF-Token': 'forged' })).status).toBe(403);
  });
  test('unknown/stale/foreign location drilldowns never broaden accessible evidence', async () => {
    const request = body(); request.drilldowns = [{ reference: { kind: 'location_identity', organizationId: a.organizationId, id: crypto.randomUUID() }, pin: location.pin }];
    expect((await post(a, request)).status).toBe(404); request.drilldowns[0].reference.id = location.locationId; request.drilldowns[0].pin = { ...location.pin, digest: 'f'.repeat(64) };
    expect((await post(a, request)).status).toBe(409); request.drilldowns[0].reference.kind = 'estimate_identity'; expect((await post(a, request)).status).toBe(400);
  });
  test('current session revocation and a different same-actor issued session deny stale requests, with positive fresh recovery', async () => {
    const old = body(); expect((await post(a, old)).status).toBe(200); const fresh = await accounts.login(a); expect(fresh.status).toBe(200);
    await f.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='Explicit fictional3C revocation' WHERE id=$1", [a.session.sessionId]);
    expect((await post(a, old)).status).toBe(401); expect((await post(fresh.actor, old)).status).toBe(200);
  });
  test('raw case/slash aliases retain scoped strict body parser, duplicate-key denial, query denial and no-store CORS composition', async () => {
    const response = await post(a, body(), '/API/ENTERPRISE/REGIONAL/EXPLANATIONS/', { Origin: 'http://localhost:3000' }); expect(response.status).toBe(200);
    expect(response.headers.get('vary')).toContain('Origin'); expect(response.headers.get('vary')).toContain('Cookie'); expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect((await post(a, body(), endpoint + '?unknown=1')).status).toBe(400);
    const malformed = await f.fetchAs(a, endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"contract":"x","contract":"y"}' }); expect(malformed.status).toBe(400); expect(malformed.headers.get('cache-control')).toBe('no-store');
    expect((await f.fetchAs(a, endpoint, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
  });
  test('genuine unchanged M26 settings reader distinguishes ready/no saved run from a zero forecast, with READ ONLY no currentness events', async () => {
    const settings = { enabled: true, targets: ['revenue.approved_price_flow'], horizons: [{ grain: 'month', periods: 1 }], scenarioDisplay: 'deterministic_when_eligible', comparisonDisplay: 'none', alertDelivery: 'off', actionPolicy: 'review_required' };
    const saved = await f.json(a, '/api/v1/forecast/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ expectedRevision: 0, expectedDigest: null, settings }) }); expect(saved.status).toBe(201);
    const before = await sourceRows(), result = await post(a, body()); expect(result.status).toBe(200);
    expect(result.body.data.companyEvidence.forecasting).toMatchObject({ state: 'insufficient', reason: 'stored_paid_journey_run_unavailable', forecast: null });
    const client = await f.db.getPool().connect();
    try { await client.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
      expect((await client.query('SELECT public.canonical_forecast_paid_journey_v1_current($1,$2,$3,$4) result', [a.organizationId, a.userId, a.role, a.session.sessionId])).rows[0].result.state).toBe('ready');
      expect((await client.query("SELECT current_setting('transaction_read_only') value")).rows[0].value).toBe('on');
    } finally { await client.query('ROLLBACK'); client.release(); }
    expect(await sourceRows()).toEqual(before);
  });
  test('actual blocked owning-forecast read plus normal logout denies old session after wait and permits a new issued session', async () => {
    const before = await sourceRows(); const denied = await heldForecast(admin, async () => expect((await accounts.logout(admin)).status).toBe(200));
    expect(denied.status).toBe(403); expect(await sourceRows()).toEqual(before); const fresh = await accounts.login(admin); expect(fresh.status).toBe(200); expect((await post(fresh.actor, body())).status).toBe(200);
  });
  test('actual membership revocation during the owning-read wait cannot publish captured regional data', async () => {
    const before = await sourceRows(); const denied = await heldForecast(admin, () => f.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [admin.organizationId, admin.userId]));
    expect(denied.status).toBe(403); expect(await sourceRows()).toEqual(before); expect((await post(a, body())).status).toBe(200);
  });
  test('normal same-actor refresh during owning evidence wait rejects the old CSRF binding and permits the freshly issued binding', async () => {
    let fresh; const before = await sourceRows(); const denied = await heldForecast(admin, async () => { const result = await accounts.refresh(admin); expect(result.status).toBe(200); fresh = result.actor; });
    expect(denied.status).toBe(403); expect(await sourceRows()).toEqual(before); expect((await post(fresh, body())).status).toBe(200);
  });
  test('actual canonical location rename during owning evidence wait invalidates report pins; reviewed region repin recovers', async () => {
    const denied = await heldForecast(a, async () => { location = await f.transition(a, 'rename', location.locationId, location.pin, { name: 'Explicit current changed location' }); });
    expect(denied.status).toBe(409); region = (await regions.apply(a, 'revise', region, definition(location))).receipt; expect((await post(a, body())).status).toBe(200);
  });
  test('inactive regional sources remain unavailable instead of measured zero, without suppressing the separate owning-source boundary', async () => {
    region = (await regions.apply(a, 'deactivate', region)).receipt;
    const response = await post(a, body()); expect(response.status).toBe(200);
    expect(response.body.data.actuals.left.metrics.location_lifecycle_records).toMatchObject({ state: 'unavailable', value: null, knownValue: null });
    expect(response.body.data.comparison.metrics.location_lifecycle_records).toMatchObject({ state: 'unavailable', left: null, rightMinusLeft: null });
    region = (await regions.apply(a, 'activate', region)).receipt; expect((await post(a, body())).body.data.comparison.metrics.location_lifecycle_records.state).toBe('available');
  });
  test('genuine active empty region is a complete observed zero rather than unknown or unavailable source coverage', async () => {
    const draft = (await regions.apply(a, 'create', null, { name: 'Explicit empty current region', overlapRule: 'allow_same_company', locations: [] })).receipt;
    const empty = (await regions.apply(a, 'activate', draft)).receipt;
    const response = await post(a, body(a, empty)); expect(response.status).toBe(200);
    expect(response.body.data.actuals.left.metrics.location_lifecycle_records).toMatchObject({ state: 'available', value: 0, knownValue: 0, complete: true });
    expect(response.body.data.comparison.metrics.location_lifecycle_records).toMatchObject({ state: 'available', left: 0, right: 0, rightMinusLeft: 0 });
  });
  test('controlled SQL entry unavailability returns503 and exact entry restoration recovers in the same genuine app without pool replacement', async () => {
    const identity = 'public.canonical_forecast_paid_journey_v1_current(uuid,uuid,text,uuid)', signature = 'uuid,uuid,text,uuid';
    const before = (await f.owner.query('SELECT oid,prosrc,proacl::TEXT AS acl FROM pg_proc WHERE oid=$1::regprocedure', [identity])).rows[0]; const rows = await sourceRows();
    await f.owner.query('ALTER FUNCTION ' + identity + ' RENAME TO canonical_forecast_paid_journey_v1_current_unavailable_3c');
    try { expect((await post(a, body())).status).toBe(503); expect(await sourceRows()).toEqual(rows); }
    finally { await f.owner.query('ALTER FUNCTION public.canonical_forecast_paid_journey_v1_current_unavailable_3c(' + signature + ') RENAME TO canonical_forecast_paid_journey_v1_current'); }
    expect((await f.owner.query('SELECT oid,prosrc,proacl::TEXT AS acl FROM pg_proc WHERE oid=$1::regprocedure', [identity])).rows[0]).toEqual(before);
    expect((await post(a, body())).status).toBe(200); expect(await sourceRows()).toEqual(rows);
  });
  test('upstream forecast access remains mandatory in3C while inherited core regional safe reads remain available', async () => {
    await f.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.organizationId]);
    expect((await post(a, body())).status).toBe(403);
    const inherited = await f.json(a, '/api/enterprise/regional/read-model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body().left) }); expect(inherited.status).toBe(200);
  });
});
