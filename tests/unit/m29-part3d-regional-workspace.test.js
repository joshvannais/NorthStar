'use strict';
// Controlled transport/source packs exercise client state, not actual SQL or
// native rendering. Separate integration/browser suites own those claims.
const api = require('../../public/js/regional-workspace');
const locations = require('../../public/js/location-context');
const { aggregate } = require('../../src/enterprise/regionalReadEngine');
const { explain } = require('../../src/enterprise/regionalExplanationEngine');
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const pin = (n, revision = 1) => ({ id: id(n), revision, digest: 'a'.repeat(64) });
const copy = value => JSON.parse(JSON.stringify(value));
const account = () => ({ mode: 'paid', user: { id: id(1), status: 'active' }, organization: { id: id(2), name: 'Fictional company' }, membership: { id: id(3), role: 'owner', status: 'active' } });
function rawCatalogue() { return { contract: 'northstar.enterprise.region-definitions.v1', authority: { binding: 'b'.repeat(64) }, total: 1, truncated: false, overlapRule: 'allow_same_company', grantsAccess: false, operationalScopeChanged: false,
  regions: [{ reference: { kind: 'region_identity', organizationId: id(2), id: id(4) }, regionId: id(4), pin: pin(5), declaredState: 'active', effectiveState: 'active', sourceCurrent: true,
    evaluation: 'current_snapshot', definition: { name: 'Shared name <fictional>', overlapRule: 'allow_same_company', locations: [{ locationId: id(6), pin: pin(7, 2) }] }, grantsAccess: false, operationalScopeChanged: false }] }; }
const input = () => ({ left: { regionIds: [id(4)], fromInclusive: '2026-11-01T00:00:00.000001Z', untilExclusive: '2026-11-02T00:00:00.000001Z', displayTimeZone: 'UTC' },
  right: { regionIds: [id(4)], fromInclusive: '2026-11-01T00:00:00.000001Z', untilExclusive: '2026-11-02T00:00:00.000001Z', displayTimeZone: 'UTC' }, learningEstimateIds: [] });
function report(request) {
  const pack = { sourceClockObservedAt: '2026-11-03T00:00:00.000000Z', regions: [{ regionId: id(4), pin: pin(5), state: 'available', locations: [{ locationId: id(6), pin: pin(7, 2) }] }],
    locations: [{ locationId: id(6), pin: pin(7, 2), total: 2, complete: true, records: [{ pin: pin(8), recordedAt: '2026-11-01T00:00:00.000001Z', action: 'create' }, { pin: pin(7, 2), recordedAt: '2026-11-02T00:00:00.000001Z', action: 'activate' }] }] };
  return explain(request, aggregate(request.left, pack), aggregate(request.right, pack), [],
    { state: 'unavailable', reason: 'stored_paid_journey_run_unavailable', regionalAttribution: 'unavailable', forecastRecalculated: false, automaticActionAuthorized: false, causalityEstablished: false, assumptions: { state: 'unavailable', value: null }, pin: null, forecast: null },
    { atomicCrossDomainSnapshotEstablished: false, clocksAreCommitCutoffs: false, continuousAuthorizationOrCancellationClaimed: false,
      regionalAndLearning: { sourcePinsRevalidated: true, collectedAt: '2026-11-03T00:00:00.000001Z', validatedAt: '2026-11-03T00:00:00.000002Z' },
      forecasting: { availabilityRechecked: true, collectedAt: '2026-11-03T00:00:00.000001Z', validatedAt: '2026-11-03T00:00:00.000002Z' } });
}
function harness(work, timeout = 1000) {
  let currentAccount = account(), marker = 'm'.repeat(40); const calls = [];
  const fetch = async (path, options) => { calls.push({ path, options }); if (work) { const result = await work(path, options); if (result) return result; }
    const body = path === '/api/auth/me' ? { account: currentAccount } : { success: true, data: path === '/api/enterprise/regions' ? rawCatalogue() : report(JSON.parse(options.body)) };
    return { ok: true, status: 200, json: async () => body }; };
  const controller = api.createController({ fetch, getAccount: () => currentAccount, getSessionMarker: () => marker, requestTimeoutMs: timeout });
  return { controller, calls, marker: value => { marker = value; }, account: value => { currentAccount = value; } };
}
describe('Mission29 3D closed request and evidence projections', () => {
  test('pins exact choices and retains half-open microseconds without browser authority', () => {
    const data = api.catalogue(rawCatalogue(), account()), body = api.buildRequest(input(), data, account());
    expect(body.left.window).toEqual({ fromInclusive: input().left.fromInclusive, untilExclusive: input().left.untilExclusive });
    expect(body.left.regions[0].pin).toEqual(pin(5)); expect(body.drilldowns).toEqual([]); expect(body.forecast).toBe('current_paid_journey');
    expect(api.validateReport(report(body), body, id(2)).actuals.left.metrics.location_lifecycle_records.value).toBe(1);
  });
  test('semantically equal PostgreSQL JSONB pin property order preserves legitimate drilldown', () => {
    const body = copy(api.buildRequest(input(), api.catalogue(rawCatalogue(), account()), account()));
    body.drilldowns = [{ reference: { kind: 'location_identity', organizationId: id(2), id: id(6) }, pin: { id: id(7), digest: 'a'.repeat(64), revision: 2 } }];
    expect(api.validateReport(report(body), body, id(2)).drilldowns[0].records).toHaveLength(2);
  });
  test.each(['member', 'viewer'])('fixed %s has no client query affordance', role => { const actor = account(); actor.membership.role = role; expect(() => api.buildRequest(input(), api.catalogue(rawCatalogue(), actor), actor)).toThrow(); });
  test.each([
    value => { value.left.regionIds = []; }, value => { value.left.regionIds = [id(4), id(4)]; }, value => { value.left.regionIds = [id(99)]; },
    value => { value.left.fromInclusive = '2026-02-30T00:00:00.000000Z'; }, value => { value.left.fromInclusive = '2026-11-01T00:00:00.000Z'; },
    value => { value.left.untilExclusive = value.left.fromInclusive; }, value => { value.left.untilExclusive = '2028-11-01T00:00:00.000001Z'; },
    value => { value.right.displayTimeZone = 'america/new_york'; }, value => { value.learningEstimateIds = [id(9), id(9)]; }, value => { value.learningEstimateIds = ['foreign label']; }
  ])('invalid/ambiguous filter %# fails before transport', mutate => { const value = input(); mutate(value); expect(() => api.buildRequest(value, api.catalogue(rawCatalogue(), account()), account())).toThrow(); });
  test.each([
    raw => { raw.total = undefined; }, raw => { raw.regions[0].reference.organizationId = id(90); }, raw => { raw.regions.push(copy(raw.regions[0])); raw.total = 2; },
    raw => { raw.regions[0].sourceCurrent = undefined; }, raw => { raw.regions[0].effectiveState = 'draft'; }, raw => { raw.regions[0].definition.name = ''; }, raw => { raw.truncated = true; },
    raw => { raw.total = 2; raw.truncated = true; }
  ])('unavailable catalogue shape %# is not an empty success', mutate => { const raw = rawCatalogue(); mutate(raw); expect(() => api.catalogue(raw, account())).toThrow(); });
  test.each(['inactive', 'revoked', 'unavailable'])('%s choices have no location disclosure or query grant', state => {
    const raw = rawCatalogue(); raw.regions[0].declaredState = state === 'unavailable' ? 'active' : state; raw.regions[0].effectiveState = state; raw.regions[0].sourceCurrent = state !== 'unavailable';
    const data = api.catalogue(raw, account()); expect(data.regions[0]).not.toHaveProperty('locations'); expect(data.regions[0].usable).toBe(false); expect(() => api.buildRequest(input(), data, account())).toThrow();
  });
  test('handoff carries exact typed identity and pin, never a label, binding or grant', () => {
    const row = { reference: { organizationId: id(2), id: id(6) }, pin: pin(7, 2) }, path = api.handoff(row);
    expect(path.startsWith('/dashboard/settings#location-review=')).toBe(true);
    expect(locations.parseHandoff(path.slice(path.indexOf('#')))).toEqual({ company: id(2), locationId: id(6), pin: pin(7, 2) });
    expect(locations.parseHandoff('#unrelated')).toBe(null);
    for (const value of ['#location-review=%ZZ', '#location-review=unknown', path.slice(path.indexOf('#')).replace('2%3A', '02%3A')]) expect(() => locations.parseHandoff(value)).toThrow();
  });
  test.each([
    raw => { delete raw.actuals.left.metrics; }, raw => { delete raw.actuals.right.coverage; }, raw => { delete raw.actuals.left.actions; },
    raw => { raw.actuals.left.scope.locations[0].reference.organizationId = id(90); }, raw => { raw.actuals.left.window.untilExclusive = '2026-11-02T00:00:00.000000Z'; },
    raw => { raw.actuals.left.coverage.unscannedRecords = 1; }, raw => { raw.actuals.right.metrics.location_lifecycle_records.value = null; },
    raw => { raw.comparison.metrics.location_lifecycle_records.rightMinusLeft = 99; }, raw => { raw.companyEvidence.learning = undefined; },
    raw => { delete raw.companyEvidence.forecasting.assumptions; }, raw => { raw.observation.atomicCrossDomainSnapshotEstablished = true; }, raw => { raw.effectsExecuted = true; },
    raw => { delete raw.observation.regionalAndLearning.validatedAt; }, raw => { raw.observation.forecasting.collectedAt = 'not a source observation'; }
  ])('missing/malformed result %# never becomes a measured zero', mutate => {
    const body = api.buildRequest(input(), api.catalogue(rawCatalogue(), account()), account()), raw = copy(report(body)); mutate(raw); expect(() => api.validateReport(raw, body, id(2))).toThrow();
  });
});
describe('Mission29 3D generation, body deadline and session isolation', () => {
  test.each(['missing account', 'different company', 'different role', 'same actor new session'])('pre-transport %s clears prior account/catalogue without relying on mount events', async action => {
    const h = harness(); await h.controller.load();
    if (action === 'missing account') h.account(null);
    else if (action === 'same actor new session') h.marker('n'.repeat(40));
    else { const actor = account(); if (action === 'different company') actor.organization.id = id(90); else actor.membership.role = 'viewer'; h.account(actor); }
    const count = h.calls.length; await h.controller.query(input());
    expect(h.controller.getState()).toMatchObject({ account: null, catalogue: null, report: null }); expect(h.calls).toHaveLength(count); h.controller.destroy();
  });
  test('complete controlled request uses only existing relative endpoints and fresh before/after identity', async () => {
    const h = harness(); await h.controller.load(); expect(h.controller.getState().phase).toBe('ready'); await h.controller.query(input());
    expect(h.controller.getState().phase).toBe('result'); expect(h.calls.map(row => row.path)).toEqual(['/api/auth/me', '/api/enterprise/regions', '/api/auth/me', '/api/auth/me', '/api/enterprise/regional/explanations', '/api/enterprise/regions', '/api/auth/me']);
    expect(h.calls.every(row => row.options.cache === 'no-store' && row.options.credentials === 'same-origin')).toBe(true);
    await h.controller.drilldown(id(6)); expect(h.controller.getState().report.drilldowns[0].records).toHaveLength(2); h.controller.destroy();
  });
  test.each([400, 401, 403, 404, 409, 429, 500, 503])('HTTP%s clears all private result/catalogue state', async status => {
    let deny = false; const h = harness(async path => deny && path.includes('/explanations') ? { ok: false, status } : null);
    await h.controller.load(); deny = true; await h.controller.query(input()); const state = h.controller.getState(); expect(state.report).toBe(null); expect(state.catalogue).toBe(null); expect(state.account).toBe(null); h.controller.destroy();
  });
  test.each(['headers', 'body'])('bounded non-cooperative %s timeout settles and clears', async stage => {
    const h = harness(async path => path === '/api/enterprise/regions' ? stage === 'headers' ? new Promise(() => {}) : { ok: true, json: () => new Promise(() => {}) } : null, 20);
    await h.controller.load(); expect(h.controller.getState().phase).toBe('unavailable'); h.controller.destroy();
  });
  test.each(['edit', 'invalidate', 'destroy', 'same actor session', 'different company'])('late JSON cannot publish after %s', async action => {
    let release, entered; const started = new Promise(resolve => { entered = resolve; });
    const h = harness(async (path, options) => path.includes('/explanations') ? { ok: true, json: () => { entered(); return new Promise(resolve => { release = () => resolve({ success: true, data: report(JSON.parse(options.body)) }); }); } } : null);
    await h.controller.load(); const pending = h.controller.query(input()); await started;
    if (action === 'same actor session') h.marker('n'.repeat(40)); else if (action === 'different company') { const actor = account(); actor.organization.id = id(99); h.account(actor); } else h.controller[action]();
    release(); await pending; expect(h.controller.getState().report).toBe(null); h.controller.destroy();
  });
});
