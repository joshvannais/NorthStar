'use strict';

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRecoveryClient } = require('../helpers/m29-part2f-recovery-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { createStoredLearningEvaluation } = require('../helpers/m29-part3c-learning-fixture');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { oracle, scopedRows, catalogue, snapshotTimings } = require('../helpers/m29-part3e-regional-oracle');
const { aggregate } = require('../../src/enterprise/regionalReadEngine');
const enabled = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const READ = '/api/enterprise/regional/read-model', EXPLAIN = '/api/enterprise/regional/explanations';
const iso = date => date.toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z');

enabled('Mission29 3E actual canonical regional correctness and company isolation gate', () => {
  let f, accounts, recovery, regions, guard, a, b, admin, member, viewer, one, shared, privateLocation, broad, narrow, privateRegion, window;
  let previous = null, baselineCatalogue, boundaryWork = null; const companies = [], proof = [], boundaries = [];
  const definition = (members, name = 'Same fictional regional display name') => ({ name, overlapRule: 'allow_same_company', locations: [...members].sort((x, y) => x.locationId.localeCompare(y.locationId)).map(row => ({ locationId: row.locationId, pin: row.pin })) });
  async function active(actor, members) { const made = (await regions.apply(actor, 'create', null, definition(members))).receipt; return (await regions.apply(actor, 'activate', made)).receipt; }
  function body(actor = a, selected = [broad, narrow], zone = 'UTC', interval = window) { return { contract: 'northstar.enterprise.regional-read.v1', regions: [...selected].sort((x, y) => x.regionId.localeCompare(y.regionId)).map(row => ({ reference: { kind: 'region_identity', organizationId: actor.organizationId, id: row.regionId }, pin: row.pin })), window: { ...interval }, displayTimeZone: zone }; }
  function explanation(actor = a, selected = [broad]) { const left = body(actor, selected); return { contract: 'northstar.enterprise.regional-explanations.v1', left, right: JSON.parse(JSON.stringify(left)), learningEstimates: [], forecast: 'current_paid_journey', drilldowns: [] }; }
  const post = (actor, request, endpoint = READ, headers = {}) => f.json(actor, endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(request) });
  async function rows(actor, locationIds, zone = 'UTC') {
    const client = await f.owner.connect();
    try { await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [actor.organizationId]);
      return (await client.query(`SELECT id,location_id AS "locationId",revision,digest,action,
        to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
        to_char(recorded_at AT TIME ZONE $3,'YYYY-MM-DD') AS "localDay",xmin::TEXT AS row_version,
        encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS row_hash
        FROM public.canonical_enterprise_location_revisions_v1 r WHERE organization_id=$1 AND location_id=ANY($2::UUID[]) ORDER BY location_id,revision DESC`, [actor.organizationId, locationIds, zone])).rows;
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  function assertOracle(data, source, ids, interval = window) {
    const expected = oracle(source, ids, interval);
    expect(data.metrics.registered_member_locations.value).toBe(expected.locations);
    expect(data.metrics.location_lifecycle_records.value).toBe(expected.included);
    expect(data.coverage.uniqueRecordsScanned).toBe(expected.scanned);
    expect(data.dailyLifecycleRecords.map(row => ({ day: row.day, value: row.value }))).toEqual(expected.days);
    expect(data.coverage.scannedRecordPins.filter(row => row.includedInWindow).map(row => row.pin.id).sort()).toEqual(expected.includedIds);
    expect(data.grantsAccess).toBe(false); expect(data.effectsExecuted).toBe(false);
  }
  async function readOnly(work) {
    await guard.settled(); const before = await scopedRows(f, [a.organizationId, b.organizationId]), acl = await catalogue(f), requests = [];
    const request = async (actor, value, endpoint = READ, headers = {}, auditPath = endpoint) => { const response = await post(actor, value, endpoint, headers); requests.push({ actor, response, endpoint, auditPath }); return response; };
    await work(request); await guard.settled(); const after = await scopedRows(f, [a.organizationId, b.organizationId]);
    expect(after.tables).toEqual(before.tables); expect(await catalogue(f)).toEqual(acl);
    const allowed = new Map(requests.map(row => [row.response.body.requestId, row])); let audits = 0;
    for (const prior of before.groups) {
      const next = after.groups.find(row => row.organizationId === prior.organizationId); expect(next).toBeDefined();
      expect(next.rows.filter(row => row.ledger !== 'audit_logs')).toEqual(prior.rows.filter(row => row.ledger !== 'audit_logs'));
      for (const old of prior.rows.filter(row => row.ledger === 'audit_logs')) expect(next.rows.find(row => row.ledger === old.ledger && row.id === old.id)).toEqual(old);
      const added = next.rows.filter(row => row.ledger === 'audit_logs' && !prior.rows.some(old => old.ledger === row.ledger && old.id === row.id));
      for (const row of added) {
        const raw = (await f.owner.query('SELECT organization_id,user_id,action,entity_type,details FROM public.audit_logs WHERE id=$1', [row.id])).rows[0];
        const source = allowed.get(raw.details.requestId); expect(source).toBeDefined();
        expect(raw).toMatchObject({ organization_id: source.actor.organizationId, user_id: source.actor.userId, action: 'POST ' + source.response.status, entity_type: 'api_request', details: { requestId: source.response.body.requestId, afterState: { method: 'POST', path: source.auditPath, status: source.response.status } } }); audits++;
      }
    }
    for (const row of requests.filter(row => row.response.status === 200)) {
      expect(row.response.headers.get('x-request-id')).toBe(row.response.body.requestId);
      const found = (await f.owner.query("SELECT count(*)::INTEGER AS count FROM public.audit_logs WHERE organization_id=$1 AND user_id=$2 AND details->>'requestId'=$3 AND action='POST 200'", [row.actor.organizationId, row.actor.userId, row.response.body.requestId])).rows[0].count;
      expect(found).toBe(1);
    }
    proof.push({ case: expect.getState().currentTestName, scopedTables: before.tables.length, companies: before.groups.map(row => ({ id: row.organizationId, positiveRows: row.rows.length })), allPriorBusinessAuthPrivateRowsAndXminHashesPreserved: true, allPriorAuditRowsPreserved: true, exactAttributableNewAudits: audits, catalogueAndRolesPreserved: true });
  }
  beforeAll(async () => { f = await createEnterpriseUiFixture(); accounts = createNormalAccountClient(f); recovery = createRecoveryClient(f.json); regions = createRegionClient(f.json); guard = createCaseGuard(f, expect); baselineCatalogue = await catalogue(f); }, 240000);
  afterAll(async () => {
    if (f) try { if (boundaryWork) await boundaryWork; await guard.settled(); expect(f.outbound).toEqual([]);
      if (process.env.M29_PART3E_CASE_PROOF) { const target = process.env.M29_PART3E_CASE_PROOF; expect(path.isAbsolute(target)).toBe(true); expect(path.basename(target)).toMatch(/^m29-part3e-[a-z0-9-]+\.json$/);
        fs.writeFileSync(target, JSON.stringify({ writerOnly: true, fictionalOnly: true, actualRestrictedPostgres: true, ordinaryIssuedCookiesAndSupportedHttp: true, sqlOrHttpResponseMocks: false, secretMaterialCaptured: false, cases: proof, boundaries, snapshotTimings: snapshotTimings(f), pendingBoundaryWork: boundaryWork === null ? 0 : 1 }, null, 2) + '\n', { flag: 'wx' }); }
    } finally { await f.close(); }
  }, 180000);
  beforeEach(async () => {
    expect(boundaryWork).toBeNull(); await guard.settled(); expect(await catalogue(f)).toEqual(baselineCatalogue); if (previous) expect(await scopedRows(f, companies)).toEqual(previous);
    const rawA = await f.actor('Fictional3E A'), rawB = await f.actor('Fictional3E B');
    const actors = [rawA, rawB, ...await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional3E ' + role, { organizationId: rawA.organizationId, role })))];
    [a, b, admin, member, viewer] = (await Promise.all(actors.map(actor => accounts.login(actor)))).map(result => { expect(result.status).toBe(200); return result.actor; });
    companies.push(a.organizationId, b.organizationId);
    one = await f.location(a, 'Same fictional location display name'); shared = await f.location(a, 'Same fictional location display name'); privateLocation = await f.location(b, 'Same fictional location display name');
    broad = await active(a, [one, shared]); narrow = await active(a, [shared]); privateRegion = await active(b, [privateLocation]);
    const stamp = (await f.owner.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS stamp")).rows[0].stamp;
    window = { fromInclusive: iso(new Date(Date.now() - 86400000)), untilExclusive: stamp };
    expect(await rows(a, [one.locationId, shared.locationId])).toHaveLength(4); expect(await rows(b, [privateLocation.locationId])).toHaveLength(2);
    const positive = await scopedRows(f, [a.organizationId, b.organizationId]);
    for (const actor of [a, b]) { const group = positive.groups.find(row => row.organizationId === actor.organizationId); expect(group.rows.filter(row => row.ledger === 'canonical_enterprise_region_revisions_v1').length).toBe(actor === a ? 4 : 2); }
  }, 30000);
  afterEach(() => {
    expect(boundaryWork).toBeNull(); const name = expect.getState().currentTestName, started = Date.now();
    boundaryWork = (async () => { await guard.settled(); expect(f.outbound).toEqual([]); expect(await catalogue(f)).toEqual(baselineCatalogue);
      const next = await scopedRows(f, companies); if (previous) for (const old of previous.groups) expect(next.groups.find(row => row.organizationId === old.organizationId)).toEqual(old);
      boundaries.push({ case: name, companies: next.groups.length, scopedTables: next.tables.length, priorNonemptyRows: previous ? previous.groups.reduce((sum, row) => sum + row.rows.length, 0) : 0, priorRowsAndXminHashesExact: true, fullCatalogueAndOwnRolesExact: true, pendingClientsAndVerifications: 0, durationMs: Date.now() - started }); previous = next;
    })(); return boundaryWork.finally(() => { boundaryWork = null; });
  });
  test('SQL row-set oracle disproves summing overlapping region subtotals and preserves all source pins', async () => {
    const source = await rows(a, [one.locationId, shared.locationId]);
    await readOnly(async request => { const response = await request(a, body()); expect(response.status).toBe(200); assertOracle(response.body.data, source, [one.locationId, shared.locationId]);
      expect(response.body.data.metrics.location_lifecycle_records.value).toBe(4); expect(response.body.data.scope.overlappingMembershipsSuppressed).toBe(1);
      const alone = await request(a, body(a, [narrow])); expect(alone.status).toBe(200); expect(alone.body.data.metrics.location_lifecycle_records.value).toBe(2);
      expect(response.body.data.metrics.location_lifecycle_records.value).not.toBe(4 + 2); });
  });
  test('actual immutable timestamps retain an exact one-microsecond half-open interval in three display zones', async () => {
    const source = await rows(a, [one.locationId, shared.locationId]), target = source[0].recordedAt;
    const until = (await f.owner.query("SELECT to_char(($1::TIMESTAMPTZ+INTERVAL '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS stamp", [target])).rows[0].stamp;
    const interval = { fromInclusive: target, untilExclusive: until };
    await readOnly(async request => { for (const zone of ['UTC', 'America/New_York', 'Pacific/Kiritimati']) { const response = await request(a, body(a, [broad, narrow], zone, interval)); expect(response.status).toBe(200); assertOracle(response.body.data, await rows(a, [one.locationId, shared.locationId], zone), [one.locationId, shared.locationId], interval); }
    });
  });
  test('actual PostgreSQL DST calendar oracle validates controlled source packs without backdating persisted histories', async () => {
    const instants = ['2026-11-01T03:59:59.999999Z', '2026-11-01T04:00:00.000000Z', '2026-11-01T05:30:00.000000Z', '2026-11-01T06:30:00.000000Z', '2026-03-08T06:59:59.999999Z', '2026-03-08T07:00:00.000000Z'];
    const sql = (await f.owner.query("SELECT value,to_char(value::TIMESTAMPTZ AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS day FROM unnest($1::TEXT[]) value", [instants])).rows;
    expect(sql.map(row => row.day)).toEqual(['2026-10-31', '2026-11-01', '2026-11-01', '2026-11-01', '2026-03-08', '2026-03-08']);
    const head = { ...one.pin, revision: 6 }, ordered = [...sql].sort((x, y) => x.value.localeCompare(y.value));
    const controlled = { sourceClockObservedAt: '2027-01-01T00:00:00.000000Z', regions: [{ regionId: broad.regionId, pin: broad.pin, state: 'available', locations: [{ locationId: one.locationId, pin: head }] }], locations: [{ locationId: one.locationId, pin: head, total: 6, complete: true, records: ordered.map((row, index) => ({ pin: index === ordered.length - 1 ? head : { id: crypto.randomUUID(), revision: index + 1, digest: 'a'.repeat(64) }, recordedAt: row.value, action: index ? 'rename' : 'create' })) }] };
    const interval = { fromInclusive: '2026-01-01T00:00:00.000000Z', untilExclusive: '2027-01-01T00:00:00.000000Z' }, result = aggregate(body(a, [broad], 'America/New_York', interval), controlled);
    expect(result.dailyLifecycleRecords.map(row => [row.day, row.value])).toEqual([['2026-03-08', 2], ['2026-10-31', 1], ['2026-11-01', 3]]);
    proof.push({ case: expect.getState().currentTestName, actualPostgresCalendarOracle: true, controlledProjectionPacks: true, persistedHistoricalRowsClaimed: false });
  });
  test('complete empty, inactive unavailable and mixed partial regions remain distinct', async () => {
    const empty = await active(a, []), inactive = (await regions.apply(a, 'deactivate', narrow)).receipt;
    await readOnly(async request => { const zero = await request(a, body(a, [empty])); expect(zero.status).toBe(200); expect(zero.body.data).toMatchObject({ state: 'available', metrics: { registered_member_locations: { value: 0 }, location_lifecycle_records: { value: 0 } } });
      const unavailable = await request(a, body(a, [inactive])); expect(unavailable.status).toBe(200); expect(unavailable.body.data).toMatchObject({ state: 'unavailable', metrics: { location_lifecycle_records: { value: null, knownValue: null } } });
      const partial = await request(a, body(a, [broad, inactive])); expect(partial.status).toBe(200); expect(partial.body.data).toMatchObject({ state: 'partial', metrics: { location_lifecycle_records: { value: null, knownValue: 4 } } }); });
  });
  test('fixed roles, CSRF and foreign or unknown region identities never disclose private counts or labels', async () => {
    await readOnly(async request => { expect((await request(admin, body())).status).toBe(200); expect((await request(member, body(), READ, {}, '/api')).status).toBe(403); expect((await request(viewer, body(), READ, {}, '/api')).status).toBe(403);
      expect((await request(a, body(), READ, { 'X-CSRF-Token': 'forged' }, '/api')).status).toBe(403);
      const foreign = await request(b, body()); expect(foreign.status).toBe(404);
      const unknown = body(b, [privateRegion]); unknown.regions[0].reference.id = crypto.randomUUID(); const absent = await request(b, unknown); expect(absent.status).toBe(404); expect(absent.body.error).toEqual(foreign.body.error);
      expect(JSON.stringify(foreign.body.error)).not.toContain(one.locationId); const own = await request(b, body(b, [privateRegion])); expect(own.status).toBe(200); expect(own.body.data.metrics.location_lifecycle_records.value).toBe(2); });
  });
  test('both genuine M25 evaluations remain company-estimate context and never pool into a regional actual', async () => {
    const left = await createStoredLearningEvaluation(f, a), right = await createStoredLearningEvaluation(f, b);
    await readOnly(async request => { for (const [actor, selected, evidence, count] of [[a, broad, left, 4], [b, privateRegion, right, 2]]) {
      const query = explanation(actor, [selected]); query.learningEstimates = [{ reference: { kind: 'estimate_identity', organizationId: actor.organizationId, id: evidence.estimateId } }];
      const response = await request(actor, query, EXPLAIN); expect(response.status).toBe(200); expect(response.body.data.actuals.left.metrics.location_lifecycle_records.value).toBe(count);
      expect(response.body.data.companyEvidence.learning[0]).toMatchObject({ state: 'available', pin: { id: evidence.evaluation.id }, regionalAttribution: 'unavailable', evaluation: evidence.evaluation.evaluation }); expect(response.body.data.companyEvidence.regionalAllocationPerformed).toBe(false);
      query.learningEstimates[0].reference.id = actor === a ? right.estimateId : left.estimateId; const hidden = await request(actor, query, EXPLAIN); expect(hidden.status).toBe(404);
      query.learningEstimates[0].reference.id = crypto.randomUUID(); const absent = await request(actor, query, EXPLAIN); expect(absent.status).toBe(404); expect(absent.body.error).toEqual(hidden.body.error);
    } });
  }, 30000);
  test('authorized location drilldown preserves exact known records while foreign and unknown identities have the same private denial', async () => {
    const source = await rows(a, [shared.locationId]), query = explanation(); query.right = body(a, [narrow]);
    query.drilldowns = [{ reference: { kind: 'location_identity', organizationId: a.organizationId, id: shared.locationId }, pin: shared.pin }];
    await readOnly(async request => {
      const own = await request(a, query, EXPLAIN); expect(own.status).toBe(200); expect(own.body.data.drilldowns[0].records.map(row => row.pin.id).sort()).toEqual(source.map(row => row.id).sort());
      query.drilldowns = [{ reference: { kind: 'location_identity', organizationId: a.organizationId, id: privateLocation.locationId }, pin: privateLocation.pin }];
      const foreign = await request(a, query, EXPLAIN); expect(foreign.status).toBe(404); query.drilldowns[0].reference.id = crypto.randomUUID();
      const unknown = await request(a, query, EXPLAIN); expect(unknown.status).toBe(404); expect(unknown.body.error).toEqual(foreign.body.error);
      expect(JSON.stringify(foreign.body.error)).not.toContain(privateLocation.locationId);
    });
  });
  test('ordinary reviewed membership revoke and restore never revive old issued cookies or refresh material', async () => {
    expect((await post(admin, body())).status).toBe(200);
    const revoked = await recovery.apply(a, 'revoke_membership', admin); expect((await post(admin, body())).status).toBe(401);
    const loginDenied = await accounts.login(admin); expect(loginDenied.status).toBe(403); expect(loginDenied.body.code).toBe('account_inactive');
    await recovery.apply(a, 'restore_membership', admin, { source: { kind: 'membership_revocation', pin: revoked.result.receipt.pin } });
    expect((await post(admin, body())).status).toBe(401); const stale = await accounts.refresh(admin); expect(stale.status).toBe(403); expect(stale.body.code).toBe('csrf_invalid');
    const fresh = await accounts.login(admin); expect(fresh.status).toBe(200); await readOnly(async request => { expect((await request(fresh.actor, body())).status).toBe(200); });
  });
  test('ordinary reviewed revocation wins an observed in-flight owning-read wait and prevents publication', async () => {
    const sourceA = await rows(a, [one.locationId, shared.locationId]), sourceB = await rows(b, [privateLocation.locationId]), acl = await catalogue(f);
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let open = false, pending, revoked;
    try { await control.query('BEGIN'); open = true; const pid = (await control.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await control.query('LOCK TABLE public.canonical_forecast_settings_revisions_v1 IN ACCESS EXCLUSIVE MODE'); pending = post(admin, explanation(), EXPLAIN);
      const deadline = Date.now() + 1400; let waiting = [];
      do { waiting = (await observer.query("SELECT pid,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%canonical_forecast_paid_journey_v1_current%' ")).rows; if (!waiting.length) await new Promise(resolve => setTimeout(resolve, 5)); } while (!waiting.length && Date.now() < deadline);
      expect(waiting).toHaveLength(1); expect(waiting[0].blockers).toContain(pid);
      revoked = await recovery.apply(a, 'revoke_membership', admin); await control.query('COMMIT'); open = false;
      const denied = await pending; expect(denied.status).toBe(403); expect(denied.body.data).toBeUndefined(); expect((await post(admin, body())).status).toBe(401);
      proof.push({ case: expect.getState().currentTestName, actualObservedBlockers: waiting, ordinaryReviewedRevokeStatus: 201, pendingReadStatus: denied.status, publicationDenied: true, cancellationOrExternalReversalClaimed: false });
    } finally { if (open) await control.query('ROLLBACK'); if (pending) await pending; observer.release(); control.release(); }
    await recovery.apply(a, 'restore_membership', admin, { source: { kind: 'membership_revocation', pin: revoked.result.receipt.pin } }); const fresh = await accounts.login(admin); expect(fresh.status).toBe(200); expect((await post(fresh.actor, explanation(), EXPLAIN)).status).toBe(200);
    expect(await rows(a, [one.locationId, shared.locationId])).toEqual(sourceA); expect(await rows(b, [privateLocation.locationId])).toEqual(sourceB); expect(await catalogue(f)).toEqual(acl);
  });
});
