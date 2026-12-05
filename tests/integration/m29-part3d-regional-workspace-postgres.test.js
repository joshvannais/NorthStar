'use strict';
const crypto = require('node:crypto');
const api = require('../../public/js/regional-workspace');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const enabled = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
enabled('Mission29 3D actual canonical cookie HTTP and restricted PostgreSQL workspace', () => {
  let f, accounts, regions, guard, a, b, admin, member, viewer, aLocation, aRegion, bRegion;
  const clients = [], endpoint = '/api/enterprise/regional/explanations';
  const definition = row => ({ name: 'Fictional duplicate regional name 北', overlapRule: 'allow_same_company', locations: [{ locationId: row.locationId, pin: row.pin }] });
  const iso = value => new Date(value).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z');
  function input(head = aRegion) { const leg = { regionIds: [head.regionId], fromInclusive: iso(Date.now() - 86400000), untilExclusive: iso(Date.now() - 5), displayTimeZone: 'UTC' }; return { left: leg, right: { ...leg }, learningEstimateIds: [] }; }
  async function client(actor, hook) {
    const response = await f.json(actor, '/api/auth/me'); expect(response.status).toBe(200);
    let account = response.body.account, currentActor = actor; const calls = [], audits = [];
    const controller = api.createController({ getAccount: () => account, getSessionMarker: () => currentActor.session.csrfToken, fetch: async (path, options) => {
      const result = await f.fetchAs(currentActor, path, options); calls.push({ path, method: options.method, status: result.status });
      if (options.method === 'POST') { const body = await result.clone().json(); audits.push({ actor: currentActor, requestId: body.requestId, status: result.status }); }
      return hook ? hook(path, result) : result;
    } }); clients.push(controller);
    return { controller, calls, audits, replace: (actor, value) => { currentActor = actor; account = value; } };
  }
  async function regionRows() {
    const connection = await f.owner.connect(), rows = [];
    try {
      await connection.query('BEGIN READ ONLY');
      for (const actor of [a, b]) {
        await connection.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [actor.organizationId]);
        const found = (await connection.query("SELECT id,organization_id,region_id,revision,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS digest FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 ORDER BY id", [actor.organizationId])).rows;
        expect(found.length).toBeGreaterThanOrEqual(2); rows.push(...found);
      }
      return rows;
    } finally { await connection.query('ROLLBACK'); connection.release(); }
  }
  async function unchanged(before, acl, source, audits) {
    await guard.settled(); expect(await guard.acl()).toEqual(acl); expect(await regionRows()).toEqual(source);
    const expected = [];
    for (const request of audits) {
      const rows = (await f.owner.query("SELECT id,organization_id,user_id,action,entity_type,details FROM public.audit_logs WHERE details->>'requestId'=$1", [request.requestId])).rows;
      expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ organization_id: request.actor.organizationId, user_id: request.actor.userId, action: 'POST ' + request.status, entity_type: 'api_request', details: { requestId: request.requestId, afterState: { method: 'POST', path: endpoint, status: request.status } } }); expected.push(rows[0].id);
    }
    const after = await guard.snapshot(), added = [];
    for (const [index, group] of before.entries()) {
      expect(after[index].organizationId).toBe(group.organizationId);
      expect(after[index].rows.filter(row => row.ledger !== 'audit_logs')).toEqual(group.rows.filter(row => row.ledger !== 'audit_logs'));
      for (const row of group.rows.filter(row => row.ledger === 'audit_logs')) expect(after[index].rows.find(value => value.ledger === row.ledger && value.id === row.id)).toEqual(row);
      added.push(...after[index].rows.filter(row => row.ledger === 'audit_logs' && !group.rows.some(prior => prior.ledger === row.ledger && prior.id === row.id)).map(row => row.id));
    }
    expect(added.sort()).toEqual(expected.sort());
  }
  beforeAll(async () => { f = await createEnterpriseUiFixture(); accounts = createNormalAccountClient(f); regions = createRegionClient(f.json); guard = createCaseGuard(f, expect); await guard.initialize(); }, 240000);
  afterAll(async () => { if (f) { try { await guard.settled(); expect(f.outbound).toEqual([]); } finally { await f.close(); } } }, 180000);
  beforeEach(async () => {
    await guard.before(); const rawA = await f.actor('Fictional3D A'), rawB = await f.actor('Fictional3D B');
    [a, b, admin, member, viewer] = (await Promise.all([rawA, rawB, ...await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional3D ' + role, { organizationId: rawA.organizationId, role })))].map(actor => accounts.login(actor)))).map(result => { expect(result.status).toBe(200); return result.actor; });
    guard.add(a, b); aLocation = await f.location(a, 'Private A source'); const other = await f.location(b, 'Private B source');
    aRegion = (await regions.apply(a, 'activate', (await regions.apply(a, 'create', null, definition(aLocation))).receipt)).receipt;
    bRegion = (await regions.apply(b, 'activate', (await regions.apply(b, 'create', null, definition(other))).receipt)).receipt;
  }, 30000);
  afterEach(async () => { clients.splice(0).forEach(controller => controller.destroy()); await guard.after(expect.getState().currentTestName); });
  test('normal owner/admin comparison and authorized drilldown use exact pins with no business/auth/private writes', async () => {
    const before = await guard.snapshot(), acl = await guard.acl(), source = await regionRows(), audits = [];
    for (const actor of [a, admin]) {
      const h = await client(actor); await h.controller.load(); expect(h.controller.getState().phase).toBe('ready');
      await h.controller.query(input()); expect(h.controller.getState().phase).toBe('result');
      expect(h.controller.getState().report.actuals.left.metrics.location_lifecycle_records.value).toBe(2);
      expect(h.controller.getState().report.companyEvidence.forecasting.state).toBe('unavailable');
      await h.controller.drilldown(aLocation.locationId); expect(h.controller.getState().report.drilldowns[0].records).toHaveLength(2); audits.push(...h.audits);
    }
    await unchanged(before, acl, source, audits);
  });
  test('member/viewer receive no regional catalogue or comparison disclosure while their own session stays valid', async () => {
    for (const actor of [member, viewer]) { const h = await client(actor); await h.controller.load(); expect(h.controller.getState()).toMatchObject({ phase: 'denied', catalogue: null, report: null }); expect(h.calls.map(row => row.path)).toEqual(['/api/auth/me']); expect((await f.json(actor, '/api/auth/me')).status).toBe(200); }
  });
  test('genuine empty catalogue differs from complete zero records and inactive mappings disclose no location counts', async () => {
    const emptyActor = (await accounts.login(await f.actor('Fictional3D empty'))).actor; const empty = await client(emptyActor); await empty.controller.load(); expect(empty.controller.getState().phase).toBe('empty');
    const h = await client(a); await h.controller.load(); const query = input(); query.left.fromInclusive = query.right.fromInclusive = '2020-01-01T00:00:00.000000Z'; query.left.untilExclusive = query.right.untilExclusive = '2020-01-02T00:00:00.000000Z';
    await h.controller.query(query); expect(h.controller.getState().report.actuals.left.metrics.location_lifecycle_records).toMatchObject({ state: 'available', value: 0, complete: true });
    await regions.apply(a, 'deactivate', aRegion); await h.controller.load(); const row = h.controller.getState().catalogue.regions.find(row => row.reference.id === aRegion.regionId); expect(row).toMatchObject({ state: 'inactive', usable: false }); expect(row).not.toHaveProperty('locations');
  });
  test('current region revision changes deny stale selections; refresh recovers exact new source', async () => {
    const h = await client(a); await h.controller.load(); const revised = (await regions.apply(a, 'revise', aRegion, { ...definition(aLocation), name: 'Explicit current successor' })).receipt;
    await h.controller.query(input()); expect(h.controller.getState()).toMatchObject({ phase: 'stale', report: null, catalogue: null });
    await h.controller.load(); await h.controller.query(input(revised)); expect(h.controller.getState().phase).toBe('result');
  });
  test('foreign/unknown learning and drilldown references do not leak names, counts or error details', async () => {
    const h = await client(a); await h.controller.load(); const query = input(); query.learningEstimateIds = [crypto.randomUUID()];
    await h.controller.query(query); expect(h.controller.getState()).toMatchObject({ phase: 'stale', report: null, catalogue: null });
    await h.controller.load(); await h.controller.query(input()); const count = h.calls.length; await h.controller.drilldown(crypto.randomUUID()); expect(h.controller.getState().report).toBe(null); expect(h.calls).toHaveLength(count);
    const foreign = await client(b); await foreign.controller.load(); await foreign.controller.query(input()); expect(foreign.controller.getState().report).toBe(null); expect(foreign.calls.some(row => row.path === endpoint)).toBe(false);
  });
  test('normally issued cross-company cookie replacement clears all old sources and refreshes the new company', async () => {
    const h = await client(a); await h.controller.load(); await h.controller.query(input()); expect(h.controller.getState().report).not.toBe(null);
    const other = (await f.json(b, '/api/auth/me')).body.account; h.replace(b, other); h.controller.invalidate(); expect(h.controller.getState().catalogue).toBe(null);
    await h.controller.load(); await h.controller.query(input(bRegion)); expect(h.controller.getState().report.actuals.left.scope.organizationId).toBe(b.organizationId);
  });
  test('real held response body followed by membership revocation cannot publish stale private evidence', async () => {
    let release, entered; const started = new Promise(resolve => { entered = resolve; });
    const h = await client(a, async (path, response) => path === endpoint ? { ok: response.ok, status: response.status, json: async () => { const body = await response.json(); entered(); await new Promise(resolve => { release = resolve; }); return body; } } : response);
    await h.controller.load(); const pending = h.controller.query(input()); await started;
    try { await f.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [a.organizationId, a.userId]); }
    finally { release(); }
    await pending;
    expect(h.controller.getState().report).toBe(null); expect(h.controller.getState().catalogue).toBe(null);
    expect((await f.json(a, '/api/auth/me')).status).toBe(403);
  });
});
