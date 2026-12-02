'use strict';

const c = require('../../src/enterprise/regionalExplanationContract');
const r = require('../../src/enterprise/regionalReadContract');
const { aggregate } = require('../../src/enterprise/regionalReadEngine');
const { learningEvidence, forecastEvidence, compare, explain } = require('../../src/enterprise/regionalExplanationEngine');
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const pin = (n, revision = 1) => ({ id: id(n), revision, digest: 'a'.repeat(64) });
const clone = value => JSON.parse(JSON.stringify(value));
// Controlled owning-projection shapes; genuine persisted M25 cases are separate.
const learningDomains = ['labor', 'travel', 'equipment', 'materials', 'customer', 'scope', 'financial'];
function reviewProjection(required, evidence, items = []) {
  const domains = learningDomains.map(domain => ({ domain, required: required.includes(domain), nodeCount: evidence[domain]?.count || 0,
    nodeKinds: [...(evidence[domain]?.kinds || [])], status: evidence[domain]?.status || (required.includes(domain) ? 'missing' : 'not_required') }));
  const covered = domains.filter(row => row.required && row.status === 'covered').length, missing = domains.filter(row => row.status === 'missing').length;
  const complete = !missing && !items.length;
  return { freshness: { status: 'current' }, completeness: { complete, status: complete ? 'complete' : 'needs_attention', requiredDomainCount: required.length,
    coveredRequiredDomainCount: covered, missingRequiredDomainCount: missing },
  coverage: { requiredDomains: [...required], domains, nodeCount: domains.reduce((sum, row) => sum + row.nodeCount, 0), coveredDomainCount: domains.filter(row => row.nodeCount).length },
  conflicts: { status: items.length ? 'needs_review' : 'clear', count: items.length, items: items.map(clone) } };
}
const coveredScope = { count: 1, kinds: ['external_project'], status: 'covered' }, coveredFinancial = { count: 1, kinds: ['external_financial'], status: 'covered' };
const scopeConflict = { domain: 'scope', claimSlot: 'scope_delivery', nodeCount: 2, nodeKinds: ['external_project'], status: 'needs_review' };
function controlledReview(required, evidence, items = []) {
  const { learning, request } = material(); learning.current.requiredDomains = [...required]; learning.current.evaluation = reviewProjection(required, evidence, items);
  learning.history = [clone(learning.current)]; return { learning, reference: request.learningEstimates[0].reference };
}
function material() {
  const region = { reference: { kind: 'region_identity', organizationId: id(1), id: id(2) }, pin: pin(3) };
  const left = { contract: r.CONTRACT, regions: [region], window: { fromInclusive: '2026-11-01T00:00:00.000000Z', untilExclusive: '2026-11-02T00:00:00.000000Z' }, displayTimeZone: 'UTC' };
  const request = { contract: c.CONTRACT, left, right: clone(left), learningEstimates: [{ reference: { kind: 'estimate_identity', organizationId: id(1), id: id(8) } }], forecast: 'current_paid_journey',
    drilldowns: [{ reference: { kind: 'location_identity', organizationId: id(1), id: id(4) }, pin: pin(5, 2) }] };
  const pack = { sourceClockObservedAt: '2026-11-03T00:00:00.000000Z', regions: [{ regionId: id(2), pin: pin(3), state: 'available', locations: [{ locationId: id(4), pin: pin(5, 2) }] }],
    locations: [{ locationId: id(4), pin: pin(5, 2), total: 2, complete: true, records: [
      { pin: pin(5, 2), recordedAt: '2026-11-01T12:00:00.000000Z', action: 'activate' },
      { pin: pin(6), recordedAt: '2026-10-31T12:00:00.000000Z', action: 'create' }] }] };
  const actual = aggregate(left, pack);
  const learning = { activeConsent: true, current: { id: id(9), estimateId: id(8), revision: 1, graphId: id(10), graphRevision: 1, requiredDomains: ['scope'],
    evaluation: reviewProjection(['scope'], { labor: { count: 1, kinds: ['native_labor'], status: 'covered' }, scope: coveredScope, financial: coveredFinancial }),
    fresh: true, available: true, needsRefresh: false, digest: 'b'.repeat(64) }, history: [], total: 1, truncated: false };
  const forecast = { version: 'm26-paid-journey-v1', state: 'unavailable', reason: 'approved_price_settings_not_current', run: null, review: null,
    targetKey: 'revenue.approved_price_flow', syntheticImplementationEvidenceOnly: true, liveValidationAvailable: false, automaticActionAuthorized: false };
  learning.history = [clone(learning.current)];
  return { request, pack, actual, learning, forecast };
}
test('detached frozen typed scope does not grant regional attribution, effect authority or a new accepted operation alias', () => {
  const { request } = material(), normalized = c.normalize(request); request.drilldowns[0].pin.digest = 'f'.repeat(64);
  expect(normalized.drilldowns[0].pin.digest).toBe('a'.repeat(64)); expect(Object.isFrozen(normalized.left.window)).toBe(true);
  expect(c.operations()[0]).toMatchObject({ fixedRoles: ['owner', 'admin'], grantsAccess: false, forecastCalculationInvoked: false });
});
const invalidRequests = [
  ['omitted evidence', x => { delete x.learningEstimates; }], ['null evidence', x => { x.learningEstimates = null; }],
  ['undefined evidence', x => { x.learningEstimates = undefined; }], ['unknown version', x => { x.contract += '.next'; }],
  ['caller grant', x => { x.authorized = true; }], ['wildcard forecast', x => { x.forecast = '*'; }],
  ['fuzzy forecast', x => { x.forecast = 'Current_paid_journey'; }], ['foreign comparison', x => { x.right.regions[0].reference.organizationId = id(20); }],
  ['foreign learning', x => { x.learningEstimates[0].reference.organizationId = id(20); }], ['same UUID wrong learning kind', x => { x.learningEstimates[0].reference.kind = 'location_identity'; }],
  ['same UUID wrong drilldown kind', x => { x.drilldowns[0].reference.kind = 'estimate_identity'; }], ['duplicate estimate', x => { x.learningEstimates.push(clone(x.learningEstimates[0])); }],
  ['excessive learning', x => { x.learningEstimates = [8, 9, 10].map(n => ({ reference: { kind: 'estimate_identity', organizationId: id(1), id: id(n) } })); }],
  ['duplicate location', x => { x.drilldowns.push(clone(x.drilldowns[0])); }], ['omitted scope', x => { delete x.left.regions; }],
  ['unknown pin', x => { x.drilldowns[0].pin.revision = 0; }], ['live provider claim', x => { x.provider = 'verified'; }],
];
test.each(invalidRequests)('%s denies exactly', (_label, change) => { const { request } = material(); change(request); expect(() => c.normalize(request)).toThrow(c.EnterpriseRegionalExplanationError); });
test('accessors, sparse arrays and symbol fields cannot become trusted facts', () => {
  const { request } = material(); Object.defineProperty(request, 'forecast', { enumerable: true, get() { throw new Error('must not execute'); } });
  expect(() => c.normalize(request)).toThrow(c.EnterpriseRegionalExplanationError);
  const other = material().request; other.learningEstimates = Array(1); expect(() => c.normalize(other)).toThrow();
  const extra = material().request; extra[Symbol('grant')] = true; expect(() => c.normalize(extra)).toThrow();
});
test('actual count differences are descriptive and overlapping records are never added across sides', () => {
  const { actual } = material(), result = compare(actual, actual);
  expect(result.metrics.location_lifecycle_records).toMatchObject({ state: 'available', left: 1, right: 1, rightMinusLeft: 0, causalityEstablished: false });
  expect(result.overlappingWindows).toBe(true); expect(result.overlappingLocations).toHaveLength(1);
  expect(result.combinedTotal).toBeNull(); expect(result.actualVersusForecast.value).toBeNull();
});
test.each(['partial', 'unavailable'])('%s is not observed zero or a complete comparison', state => {
  const { actual } = material(), other = clone(actual); Object.values(other.metrics).forEach(row => { row.state = state; row.complete = false; row.value = null; });
  expect(compare(actual, other).metrics.location_lifecycle_records).toMatchObject({ state: 'unavailable', right: null, rightMinusLeft: null });
});
test('different duration or display timezone denies lifecycle comparison but retains window-independent member counts', () => {
  const { actual } = material(), other = clone(actual); other.window.untilExclusive = '2026-11-03T00:00:00.000000Z';
  expect(compare(actual, other).metrics.location_lifecycle_records.state).toBe('unavailable');
  expect(compare(actual, other).metrics.registered_member_locations.state).toBe('available');
  other.window = clone(actual.window); other.time.displayTimeZone = 'America/New_York'; expect(compare(actual, other).metrics.location_lifecycle_records.state).toBe('unavailable');
});
test('stored learning review reused verbatim and detached from causal/value/location ownership claims', () => {
  const { request, learning } = material(), value = learningEvidence(learning, request.learningEstimates[0].reference);
  expect(value.state).toBe('available'); expect(value.evaluation).toEqual(learning.current.evaluation);
  expect(value).toMatchObject({ coverageReviewOnly: true, regionalAttribution: 'unavailable', causalityEstablished: false, valuesReconciled: false });
});
test('missing consent, missing evaluation, stale evaluation and current incomplete coverage remain different', () => {
  const { request, learning } = material(), ref = request.learningEstimates[0].reference;
  expect(learningEvidence({ activeConsent: false, current: null, history: [], total: 0, truncated: false }, ref).reason).toBe('current_learning_consent_unavailable');
  const missing = clone(learning); missing.current = null; missing.total = 0; missing.history = []; expect(learningEvidence(missing, ref).reason).toBe('stored_evaluation_unavailable');
  const stale = clone(learning); Object.assign(stale.current, { fresh: false, available: false, needsRefresh: true, requiredDomains: [], evaluation: null });
  expect(learningEvidence(stale, ref)).toMatchObject({ state: 'stale', evaluation: null, requiredDomains: null });
  const incomplete = clone(learning); Object.assign(incomplete.current.evaluation.completeness, { complete: false, status: 'needs_attention', coveredRequiredDomainCount: 0, missingRequiredDomainCount: 1 });
  Object.assign(incomplete.current.evaluation.coverage.domains[5], { nodeCount: 0, nodeKinds: [], status: 'missing' });
  incomplete.current.evaluation.coverage.nodeCount = 2; incomplete.current.evaluation.coverage.coveredDomainCount = 2;
  expect(learningEvidence(incomplete, ref).state).toBe('insufficient');
});
test('current required overlap is insufficient, neither covered nor missing, and owning details remain verbatim', () => {
  const fx = controlledReview(['scope'], { scope: { count: 2, kinds: ['external_project'], status: 'needs_review' }, financial: coveredFinancial }, [scopeConflict]);
  const before = clone(fx.learning), result = learningEvidence(fx.learning, fx.reference);
  expect(result).toMatchObject({ state: 'insufficient', reason: 'owning_review_reports_overlapping_evidence', regionalAttribution: 'unavailable', causalityEstablished: false });
  expect(result.evaluation).toEqual(fx.learning.current.evaluation); expect(result.evaluation.completeness).toMatchObject({ requiredDomainCount: 1, coveredRequiredDomainCount: 0, missingRequiredDomainCount: 0 });
  expect(fx.learning).toEqual(before);
});
const materialConflicts = [
  { domain: 'materials', claimSlot: 'material_cost', nodeCount: 2, nodeKinds: ['imported_material_cost'], status: 'needs_review' },
  { domain: 'materials', claimSlot: 'material_quantity', nodeCount: 2, nodeKinds: ['imported_material_quantity'], status: 'needs_review' },
];
test('two conflicted claim slots in one required domain count as one review domain', () => {
  const fx = controlledReview(['materials'], { materials: { count: 4, kinds: ['imported_material_cost', 'imported_material_quantity'], status: 'needs_review' }, financial: coveredFinancial }, materialConflicts);
  const result = learningEvidence(fx.learning, fx.reference); expect(result.state).toBe('insufficient');
  expect(result.evaluation.conflicts.count).toBe(2); expect(result.evaluation.completeness).toMatchObject({ requiredDomainCount: 1, coveredRequiredDomainCount: 0, missingRequiredDomainCount: 0 });
});
test('mixed required covered, missing and conflicted domains preserve exact distinct-domain counts', () => {
  const fx = controlledReview(['equipment', 'labor', 'materials', 'scope'], { labor: { count: 1, kinds: ['native_labor'], status: 'covered' },
    materials: { count: 4, kinds: ['imported_material_cost', 'imported_material_quantity'], status: 'needs_review' }, scope: coveredScope, financial: coveredFinancial }, materialConflicts);
  expect(learningEvidence(fx.learning, fx.reference)).toMatchObject({ state: 'insufficient', reason: 'owning_review_reports_missing_or_overlapping_evidence',
    evaluation: { completeness: { requiredDomainCount: 4, coveredRequiredDomainCount: 2, missingRequiredDomainCount: 1 }, conflicts: { count: 2 } } });
});
test('optional overlap prevents complete review without inventing missing required coverage', () => {
  const fx = controlledReview(['financial'], { scope: { count: 2, kinds: ['external_project'], status: 'needs_review' }, financial: coveredFinancial }, [scopeConflict]);
  expect(learningEvidence(fx.learning, fx.reference)).toMatchObject({ state: 'insufficient', evaluation: { completeness: { requiredDomainCount: 1, coveredRequiredDomainCount: 1, missingRequiredDomainCount: 0 } } });
});
const invalidReviews = [
  ['covered count', e => { e.completeness.coveredRequiredDomainCount++; }], ['missing count', e => { e.completeness.missingRequiredDomainCount++; }],
  ['required count', e => { e.completeness.requiredDomainCount++; }], ['overlap called complete', e => { e.completeness.complete = true; e.completeness.status = 'complete'; }],
  ['conflict count', e => { e.conflicts.count++; }], ['clear conflicts with items', e => { e.conflicts.status = 'clear'; }],
  ['duplicate conflict slot', e => { e.conflicts.items.push(clone(e.conflicts.items[0])); e.conflicts.count++; }],
  ['unknown conflict slot', e => { e.conflicts.items[0].claimSlot = 'scopeDelivery'; }], ['foreign conflict domain', e => { e.conflicts.items[0].domain = 'financial'; }],
  ['wrong slot kind', e => { e.conflicts.items[0].nodeKinds = ['external_financial']; }], ['one-node conflict', e => { e.conflicts.items[0].nodeCount = 1; }],
  ['conflict exceeds domain', e => { e.conflicts.items[0].nodeCount = 3; }], ['unreported overlap', e => { e.conflicts.items = []; e.conflicts.count = 0; e.conflicts.status = 'clear'; }],
  ['required flag', e => { e.coverage.domains[5].required = false; }], ['overlap called covered', e => { e.coverage.domains[5].status = 'covered'; }],
  ['overlap called missing', e => { e.coverage.domains[5].status = 'missing'; }], ['missing domain row', e => { e.coverage.domains.splice(0, 1); }],
  ['duplicate domain', e => { e.coverage.domains[0] = clone(e.coverage.domains[1]); }], ['domain ordering', e => { e.coverage.domains.reverse(); }],
  ['duplicate kind', e => { e.coverage.domains[5].nodeKinds.push('external_project'); }], ['unknown kind', e => { e.coverage.domains[5].nodeKinds = ['project']; }],
  ['fractional domain count', e => { e.coverage.domains[5].nodeCount = 2.5; }], ['negative domain count', e => { e.coverage.domains[5].nodeCount = -1; }],
  ['aggregate node count', e => { e.coverage.nodeCount++; }], ['aggregate domain count', e => { e.coverage.coveredDomainCount++; }],
  ['required coverage mismatch', e => { e.coverage.requiredDomains = ['financial']; }],
];
test.each(invalidReviews)('malformed owning %s remains unavailable', (_label, mutate) => {
  const fx = controlledReview(['scope'], { scope: { count: 2, kinds: ['external_project'], status: 'needs_review' }, financial: coveredFinancial }, [clone(scopeConflict)]);
  mutate(fx.learning.current.evaluation); expect(() => learningEvidence(fx.learning, fx.reference)).toThrow(c.EnterpriseRegionalExplanationError);
});
test.each(['fresh', 'available', 'needsRefresh', 'digest', 'requiredDomains', 'evaluation'])('missing owning learning %s is unavailable', field => {
  const { request, learning } = material(); delete learning.current[field]; expect(() => learningEvidence(learning, request.learningEstimates[0].reference)).toThrow();
});
test('malformed partial learning material cannot become measured current coverage', () => {
  const { request, learning } = material(); delete learning.current.evaluation.coverage; expect(() => learningEvidence(learning, request.learningEstimates[0].reference)).toThrow();
});
test('genuine unavailable/ready forecast states do not become a zero forecast or assumed currentness', () => {
  const { forecast } = material(); expect(forecastEvidence(forecast, id(1))).toMatchObject({ state: 'unavailable', forecast: null, assumptions: { state: 'unavailable' } });
  forecast.state = 'ready'; forecast.reason = null; expect(forecastEvidence(forecast, id(1)).state).toBe('insufficient');
});
test.each(['version', 'run', 'review', 'state', 'automaticActionAuthorized', 'syntheticImplementationEvidenceOnly'])('missing forecast %s fails closed', field => {
  const { forecast } = material(); delete forecast[field]; expect(() => forecastEvidence(forecast, id(1))).toThrow();
});
test('authorized drilldown deduplicates records while foreign/current-pin mismatch denies rather than silently selecting', () => {
  const { request, actual, learning, forecast } = material();
  const result = explain(request, actual, actual, [learningEvidence(learning, request.learningEstimates[0].reference)], forecastEvidence(forecast, id(1)), {});
  expect(result.drilldowns[0].records).toHaveLength(2); expect(result.drilldowns[0].records[0]).toMatchObject({ inLeftWindow: true, inRightWindow: true });
  expect(result.companyEvidence.regionalAllocationPerformed).toBe(false); expect(result.grantsAccess).toBe(false); expect(Object.isFrozen(result.actuals.left)).toBe(true);
  const wrong = clone(request); wrong.drilldowns[0].reference.id = id(90); expect(() => explain(wrong, actual, actual, [], {}, {})).toThrow();
  wrong.drilldowns[0].reference.id = id(4); wrong.drilldowns[0].pin = pin(91); expect(() => explain(wrong, actual, actual, [], {}, {})).toThrow();
});
test('changing observation clocks preserves factsDigest while changed pinned facts do not', () => {
  const { request, actual } = material();
  const first = explain(request, actual, actual, [], {}, { observedAt: 'first' });
  const other = clone(actual); other.observation.sourceClockObservedAt = '2026-11-04T00:00:00.000000Z';
  const next = explain(request, other, other, [], {}, { observedAt: 'later' }); expect(next.factsDigest).toBe(first.factsDigest);
  const changed = clone(other); changed.scope.regions[0].pin.digest = 'c'.repeat(64); expect(explain(request, changed, changed, [], {}, {}).factsDigest).not.toBe(first.factsDigest);
});
function controlledCurrentForecast() {
  // Controlled projection shape, NOT a claimed issued SQL run/IdP/provider or
  // genuine canonical commercial-source eligibility proof.
  const envelope = material().forecast, hash = 'a'.repeat(64);
  return { ...envelope, state: 'current', reason: null, review: { availability: 'unavailable', reason: 'no_exact_receiving_adapter', requestReviewAvailable: true },
    run: { id: id(70), createdAt: '2026-11-01T00:00:00.000000Z', cutoffAt: '2026-11-01T00:00:00.000000Z',
      settings: { revision: 1, digest: hash }, source: { positionId: id(71), positionDigest: hash, sourceSnapshotDigest: hash, reportingWindowDigest: hash, featureSetDigest: hash,
        scope: 'northstar_supported_commercial_sources_at_capture', naturalHistoryValidated: false, wholeBusinessCoverageValidated: false },
      target: { key: 'revenue.approved_price_flow', definitionVersion: 'v1', semantic: 'future_human_approved_commercial_price_decisions' },
      horizon: { grain: 'month', startsAt: '2026-12-01T00:00:00.000000Z', endsAt: '2027-01-01T00:00:00.000000Z' },
      algorithm: { key: 'approved_price_carry_forward', version: 'm26-paid-approved-price-flow-v1', definitionDigest: hash, implementationDigest: hash, configurationDigest: hash },
      output: { predictionKind: 'deterministic_point', value: { amount: '0.00' }, unit: { key: 'money', currency: 'USD' }, digest: hash },
      explanation: { summary: 'Controlled stored-shape example', sourceCoverage: 'Current NorthStar-supported commercial records at capture time.',
        missingEvidence: ['natural_observation_history', 'empirical_calibration', 'whole_business_coverage', 'live_provider_validation'],
        doesNotMeasure: ['earned_revenue', 'cash', 'invoices', 'payments', 'collections'], digest: hash, customerSafe: true, advisoryOnly: true },
      receipt: { organizationId: id(1), digest: hash }, currentness: { state: 'unchanged_candidate', revision: 1, digest: hash, adviceDisplayAuthorized: false },
      review: { receiverAvailability: 'unavailable', receiverHref: null, receiverMutationCount: 0, history: [] }, automaticActionAuthorized: false, outboundCommunicationAuthorized: false } };
}
test('controlled current forecast shape reuses original stored money/output/explanation without advice, assumptions or regional allocation grants', () => {
  const raw = controlledCurrentForecast(), value = forecastEvidence(raw, id(1)); expect(value.state).toBe('available'); expect(value.forecast.output).toEqual(raw.run.output);
  expect(value.forecast.output.value.amount).toBe('0.00'); expect(value.forecast.explanation).toEqual(raw.run.explanation); expect(value.forecast.currentness.adviceDisplayAuthorized).toBe(false);
  expect(value).toMatchObject({ adviceDisplayAuthorized: false, forecastRecalculated: false, regionalAttribution: 'unavailable', assumptions: { state: 'unavailable', value: null } });
});
test.each([
  ['foreign receipt', x => { x.run.receipt.organizationId = id(99); }], ['missing amount', x => { x.run.output.value = null; }],
  ['unknown currency', x => { x.run.output.unit.currency = null; }], ['missing horizon', x => { delete x.run.horizon; }],
  ['reversed horizon', x => { x.run.horizon.endsAt = x.run.horizon.startsAt; }], ['advice grant', x => { x.run.currentness.adviceDisplayAuthorized = true; }],
  ['live claim', x => { x.liveValidationAvailable = true; }], ['effect grant', x => { x.automaticActionAuthorized = true; }],
  ['missing coverage', x => { delete x.run.source.wholeBusinessCoverageValidated; }], ['whole-business claim', x => { x.run.source.wholeBusinessCoverageValidated = true; }],
  ['missing limitations', x => { delete x.run.explanation.missingEvidence; }], ['earned-revenue implication', x => { x.run.explanation.doesNotMeasure = []; }],
])('controlled current %s cannot become authorized stored evidence', (_label, change) => { const raw = controlledCurrentForecast(); change(raw); expect(() => forecastEvidence(raw, id(1))).toThrow(); });
test('controlled stale currentness suppresses original numeric forecast rather than returning it as actual/current', () => {
  const raw = controlledCurrentForecast(); raw.run.currentness.state = 'stale'; raw.review.requestReviewAvailable = false;
  const value = forecastEvidence(raw, id(1)); expect(value).toMatchObject({ state: 'stale', forecast: null });
});
test('stored learning comparisons require identical current review requirements and never compare monetary outcomes', () => {
  const { request, actual, learning } = material(); const a = learningEvidence(learning, request.learningEstimates[0].reference);
  const b = clone(a); b.reference.id = id(11); b.pin.id = id(12);
  request.learningEstimates.push({ reference: b.reference });
  expect(explain(request, actual, actual, [a, b], {}, {}).companyEvidence.learningComparison).toMatchObject({ state: 'available', sameStoredCompletenessVerdict: true, causalOrValueComparison: false });
  const different = clone(b); different.requiredDomains = ['financial']; expect(explain(request, actual, actual, [a, different], {}, {}).companyEvidence.learningComparison.state).toBe('unavailable');
});

// Valid bounded source packs go through the actual immutable3B aggregate and
// the actual3C explanation engine. These are pure projection fixtures, not SQL
// responses, a new source authority or a claim of additional history reads.
function boundedDrilldown({ leftScan = 'full', rightScan = 'full', leftScope = true, rightScope = true,
  leftWindow = { fromInclusive: '2026-11-01T00:00:00.000000Z', untilExclusive: '2026-11-02T00:00:00.000000Z' },
  rightWindow = clone(leftWindow), stamps = ['2026-11-01T12:00:00.000000Z'], displayTimeZone = 'UTC' } = {}) {
  const shared = { locationId: id(20), pin: pin(2000 + stamps.length, stamps.length), total: stamps.length,
    complete: true, records: stamps.map((recordedAt, index) => ({ pin: pin(2001 + index, index + 1), recordedAt, action: index ? 'rename' : 'create' })).reverse() };
  const leg = (regionId, window) => ({ contract: r.CONTRACT, regions: [{ reference: { kind: 'region_identity', organizationId: id(1), id: id(regionId) }, pin: pin(100 + regionId) }], window, displayTimeZone });
  const request = { contract: c.CONTRACT, left: leg(2, leftWindow), right: leg(4, rightWindow), learningEstimates: [], forecast: 'current_paid_journey',
    drilldowns: [{ reference: { kind: 'location_identity', organizationId: id(1), id: shared.locationId }, pin: shared.pin }] };
  function pack(regionId, scoped, scan) {
    const records = scan === 'full' ? shared.records : scan === 'mixed' ? shared.records.slice(0, 1) : [];
    const locations = scoped ? [{ ...shared, records, complete: records.length === shared.total }] : [];
    const busyCount = scan === 'budget' ? 200 : scan === 'mixed' ? 199 : 0;
    if (scoped && busyCount) locations.unshift({ locationId: id(10), pin: pin(1000 + busyCount, busyCount), total: busyCount, complete: true,
      records: Array.from({ length: busyCount }, (_, index) => ({ pin: pin(1000 + busyCount - index, busyCount - index),
        recordedAt: '2026-11-01T12:00:00.000000Z', action: index === busyCount - 1 ? 'create' : 'rename' })) });
    return { sourceClockObservedAt: '2026-11-03T00:00:00.000000Z',
      regions: [{ regionId: id(regionId), pin: pin(100 + regionId), state: 'available', locations: locations.map(row => ({ locationId: row.locationId, pin: row.pin })) }], locations };
  }
  const leftPack = pack(2, leftScope, leftScan), rightPack = pack(4, rightScope, rightScan);
  const left = aggregate(request.left, leftPack), right = aggregate(request.right, rightPack);
  const run = () => explain(request, left, right, [], forecastEvidence(material().forecast, id(1)), {});
  return { request, leftPack, rightPack, left, right, shared, run };
}

test.each(['left', 'right'])('%s exhausting200 records cannot turn unscanned shared history into outside-window evidence', side => {
  const fx = boundedDrilldown({ leftScan: side === 'left' ? 'budget' : 'full', rightScan: side === 'right' ? 'budget' : 'full' });
  const partial = fx[side], before = JSON.stringify([fx.left, fx.right]), model = fx.run();
  expect(partial.coverage).toMatchObject({ recordBudget: 200, uniqueRecordsScanned: 200, unscannedRecords: 1, complete: false });
  expect(partial.scope.locations.find(row => row.reference.id === fx.shared.locationId)).toMatchObject({ sourceRecords: 1, scannedRecords: 0, complete: false });
  expect(model.drilldowns[0]).toMatchObject({ state: 'partial', records: [{ inLeftWindow: true, inRightWindow: true }] });
  expect(model.drilldowns[0].records).toHaveLength(1); expect(model.comparison.metrics.location_lifecycle_records.state).toBe('unavailable');
  expect(JSON.stringify([fx.left, fx.right])).toBe(before);
});

test.each(['left', 'right'])('%s empty partial scan remains unknown coverage while the other known record retains both window memberships', side => {
  const fx = boundedDrilldown({ leftScan: side === 'left' ? 'empty' : 'full', rightScan: side === 'right' ? 'empty' : 'full' });
  expect(fx[side].coverage).toMatchObject({ uniqueRecordsScanned: 0, unscannedRecords: 1, complete: false });
  expect(fx[side].metrics.location_lifecycle_records).toMatchObject({ state: 'partial', value: null, knownValue: 0, complete: false });
  expect(fx.run().drilldowns[0]).toMatchObject({ state: 'partial', records: [{ inLeftWindow: true, inRightWindow: true }] });
  expect(fx[side].coverage.scannedRecordPins).toEqual([]);
});

test('two empty partial scans preserve missing history instead of fabricating a drilldown record', () => {
  const fx = boundedDrilldown({ leftScan: 'empty', rightScan: 'empty' });
  expect(fx.run().drilldowns[0]).toMatchObject({ state: 'partial', records: [] });
  expect(fx.left.coverage.unscannedRecords).toBe(1); expect(fx.right.coverage.unscannedRecords).toBe(1);
});

test.each(['left', 'right'])('a known record does not gain %s leg membership when the location is absent from that authorized scope', absent => {
  const fx = boundedDrilldown({ leftScope: absent !== 'left', rightScope: absent !== 'right' }), model = fx.run();
  expect(fx[absent].scope.locations).toEqual([]); expect(fx[absent].coverage).toMatchObject({ complete: true, uniqueRecordsScanned: 0, unscannedRecords: 0 });
  expect(model.drilldowns[0]).toMatchObject({ state: 'available', records: [{ inLeftWindow: absent !== 'left', inRightWindow: absent !== 'right' }] });
  expect(model.drilldowns[0].records).toHaveLength(1);
});

test('no matching authorized leg and stale pins still deny before temporal inference', () => {
  const absent = boundedDrilldown({ leftScope: false, rightScope: false }); let denied;
  try { absent.run(); } catch (error) { denied = error; } expect(denied).toMatchObject({ name: 'EnterpriseRegionalExplanationError', status: 404 });
  const stale = boundedDrilldown({ leftScan: 'budget' }); stale.request.drilldowns[0].pin = { ...stale.shared.pin, digest: 'f'.repeat(64) }; denied = null;
  try { stale.run(); } catch (error) { denied = error; } expect(denied).toMatchObject({ name: 'EnterpriseRegionalExplanationError', status: 409 });
});

test('a partial199-plus1 scan and a full scan deduplicate known pins without promoting scan completeness', () => {
  const fx = boundedDrilldown({ leftScan: 'mixed', stamps: ['2026-11-01T01:00:00.000000Z', '2026-11-01T02:00:00.000000Z'] }), model = fx.run();
  expect(fx.left.coverage).toMatchObject({ uniqueRecordsScanned: 200, unscannedRecords: 1, complete: false });
  expect(model.drilldowns[0].state).toBe('partial'); expect(model.drilldowns[0].records).toHaveLength(2);
  expect(new Set(model.drilldowns[0].records.map(row => row.pin.id)).size).toBe(2);
  expect(model.drilldowns[0].records.map(row => [row.inLeftWindow, row.inRightWindow])).toEqual([[true, true], [true, true]]);
});

test('contradictory metadata for a repeated immutable pin still fails closed', () => {
  const fx = boundedDrilldown({ leftScan: 'mixed', stamps: ['2026-11-01T01:00:00.000000Z', '2026-11-01T02:00:00.000000Z'] });
  fx.rightPack.locations[0].records[0] = { ...fx.rightPack.locations[0].records[0], recordedAt: '2026-11-01T02:00:00.000001Z' };
  const conflict = aggregate(fx.request.right, fx.rightPack); let denied;
  try { explain(fx.request, fx.left, conflict, [], {}, {}); } catch (error) { denied = error; }
  expect(denied).toMatchObject({ name: 'EnterpriseRegionalExplanationError', status: 503 });
});

const microWindows = [
  ['identical', ['000000', '000004'], ['000000', '000004'], [[false, false], [true, true], [true, true], [true, true], [true, true], [false, false], [false, false], [false, false]], true],
  ['disjoint-touching', ['000000', '000003'], ['000003', '000006'], [[false, false], [true, false], [true, false], [true, false], [false, true], [false, true], [false, true], [false, false]], false],
  ['overlapping', ['000000', '000004'], ['000002', '000006'], [[false, false], [true, false], [true, false], [true, true], [true, true], [false, true], [false, true], [false, false]], true],
];
test.each(microWindows.flatMap(row => ['full', 'left-budget', 'right-budget'].map(scan => [row[0], scan, row])))('%s windows / %s preserve exact scoped half-open microsecond membership', (_label, scan, [, left, right, expected, overlapping]) => {
  const instant = micros => '2026-11-01T00:00:00.' + micros + 'Z';
  const stamps = ['2026-10-31T23:59:59.999999Z', ...['000000', '000001', '000002', '000003', '000004', '000005', '000006'].map(instant)];
  const fx = boundedDrilldown({ leftScan: scan === 'left-budget' ? 'budget' : 'full', rightScan: scan === 'right-budget' ? 'budget' : 'full', stamps,
    leftWindow: { fromInclusive: instant(left[0]), untilExclusive: instant(left[1]) }, rightWindow: { fromInclusive: instant(right[0]), untilExclusive: instant(right[1]) }, displayTimeZone: 'America/New_York' });
  const model = fx.run(), drilldown = model.drilldowns[0]; expect(drilldown.records).toHaveLength(stamps.length);
  for (const [index, stamp] of stamps.entries()) { const row = drilldown.records.find(value => value.recordedAt === stamp); expect([row.inLeftWindow, row.inRightWindow]).toEqual(expected[index]); }
  expect(model.comparison.overlappingWindows).toBe(overlapping); expect(drilldown.state).toBe(scan === 'full' ? 'available' : 'partial');
  expect(model.comparison.metrics.location_lifecycle_records.state).toBe(scan === 'full' ? 'available' : 'unavailable');
  expect(fx.left.coverage.uniqueRecordsScanned).toBe(scan === 'left-budget' ? 200 : stamps.length);
  expect(fx.right.coverage.uniqueRecordsScanned).toBe(scan === 'right-budget' ? 200 : stamps.length);
});
