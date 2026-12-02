'use strict';

const crypto = require('node:crypto');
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
  test('genuine existing M25 current stored evaluation is reused exactly and remains explicitly company-estimate scoped', async () => {
    const evidence = await createStoredLearningEvaluation(f, a); const request = body(); request.learningEstimates = [estimateRef(a, evidence.estimateId)];
    const before = await sourceRows(); expect(before.filter(row => row.organization_id === a.organizationId && row.source === 'canonical_job_outcome_graph_evaluations')).toHaveLength(1);
    const response = await post(a, request); expect(response.status).toBe(200); const projected = response.body.data.companyEvidence.learning[0];
    expect(projected).toMatchObject({ state: 'available', regionalAttribution: 'unavailable', coverageReviewOnly: true, causalityEstablished: false });
    expect(projected.evaluation).toEqual(evidence.evaluation.evaluation); expect(projected.pin.id).toBe(evidence.evaluation.id); expect(await sourceRows()).toEqual(before);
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
