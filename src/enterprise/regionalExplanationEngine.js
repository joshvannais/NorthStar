'use strict';

const c = require('./regionalExplanationContract');
const read = require('./regionalReadContract');
const { digest, same } = require('./regionalReadEngine');
const { verifiedJourney } = require('../forecasting/forecastPaidJourneyRepository');
const HEX = /^[0-9a-f]{64}$/;
function unavailable() { throw new c.EnterpriseRegionalExplanationError(); }
// Closed projection vocabulary from owning124/125, not a new evaluation or
// source-selection algorithm. Check its stored domain/slot/count coherence.
const LEARNING_CLAIMS = {
  labor: { labor_work: ['imported_labor', 'native_labor'] }, travel: { travel_route: ['imported_travel'] },
  equipment: { equipment_use: ['imported_asset', 'native_equipment'] },
  materials: { material_cost: ['imported_material_cost'], material_quantity: ['imported_material_quantity', 'native_material'] },
  customer: { customer_response: ['external_customer'] }, scope: { scope_delivery: ['external_project'] },
  financial: { financial_actuals: ['external_financial'] },
};
function coherentLearningCoverage(evaluation, requiredDomains) {
  const domains = Object.keys(LEARNING_CLAIMS), coverage = evaluation.coverage, conflicts = evaluation.conflicts, completeness = evaluation.completeness;
  const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 100;
  const kinds = (values, allowed) => Array.isArray(values) && values.length <= allowed.length &&
    values.every((kind, index) => allowed.includes(kind) && (!index || kind > values[index - 1]));
  if (!coverage || !Array.isArray(coverage.domains) || coverage.domains.length !== domains.length ||
      !same(coverage.requiredDomains, requiredDomains) || !count(coverage.nodeCount) || coverage.nodeCount < 2 ||
      !count(coverage.coveredDomainCount) || coverage.coveredDomainCount < 2 || coverage.coveredDomainCount > domains.length ||
      !conflicts || !Array.isArray(conflicts.items) || !count(conflicts.count) || conflicts.count !== conflicts.items.length ||
      conflicts.status !== (conflicts.count ? 'needs_review' : 'clear')) return false;
  const slots = domains.flatMap(domain => Object.keys(LEARNING_CLAIMS[domain]).sort().map(slot => domain + '/' + slot)), bySlot = new Map();
  let previous = -1;
  for (const item of conflicts.items) {
    if (!item || typeof item !== 'object') return false;
    const key = item.domain + '/' + item.claimSlot, ordinal = slots.indexOf(key), allowed = LEARNING_CLAIMS[item.domain]?.[item.claimSlot];
    if (!allowed || ordinal <= previous || item.status !== 'needs_review' || !count(item.nodeCount) || item.nodeCount < 2 ||
        !kinds(item.nodeKinds, allowed) || !item.nodeKinds.length || item.nodeKinds.length > item.nodeCount) return false;
    previous = ordinal; bySlot.set(key, item);
  }
  let nodes = 0, occupiedDomains = 0, covered = 0, missing = 0, reviewRequired = 0;
  for (const [index, domain] of domains.entries()) {
    const row = coverage.domains[index], claims = LEARNING_CLAIMS[domain], allowed = Object.values(claims).flat(), required = requiredDomains.includes(domain);
    if (!row || row.domain !== domain || row.required !== required || !count(row.nodeCount) || !kinds(row.nodeKinds, allowed) ||
        Boolean(row.nodeCount) !== Boolean(row.nodeKinds.length) || row.nodeKinds.length > row.nodeCount) return false;
    let slotNodes = 0, needsReview = false;
    for (const [slot, members] of Object.entries(claims)) {
      const present = row.nodeKinds.filter(kind => members.includes(kind)), conflict = bySlot.get(domain + '/' + slot);
      if (conflict) {
        if (!same(conflict.nodeKinds, present)) return false;
        slotNodes += conflict.nodeCount; needsReview = true;
      } else { if (present.length > 1) return false; slotNodes += present.length; }
    }
    if (slotNodes !== row.nodeCount || row.status !== (!row.nodeCount ? required ? 'missing' : 'not_required' : needsReview ? 'needs_review' : 'covered')) return false;
    nodes += row.nodeCount; if (row.nodeCount) occupiedDomains++;
    if (required) { if (!row.nodeCount) missing++; else if (needsReview) reviewRequired++; else covered++; }
  }
  // Conflicts count claim slots; completeness counts distinct required domains.
  return nodes === coverage.nodeCount && occupiedDomains === coverage.coveredDomainCount &&
    completeness.requiredDomainCount === requiredDomains.length && completeness.coveredRequiredDomainCount === covered &&
    completeness.missingRequiredDomainCount === missing && covered + missing + reviewRequired === requiredDomains.length &&
    completeness.complete === (missing === 0 && conflicts.count === 0);
}
function learningEvidence(raw, reference) {
  if (!raw || typeof raw.activeConsent !== 'boolean' || !Array.isArray(raw.history) || raw.history.length > 20 ||
      !Number.isSafeInteger(raw.total) || raw.total < 0 || raw.history.length !== Math.min(raw.total, 20) || raw.truncated !== (raw.total > 20) ||
      (raw.current === null) !== (raw.total === 0) || raw.total > 0 && raw.history[0]?.id !== raw.current?.id) return unavailable();
  const base = { reference, scope: 'explicit_company_estimate', regionalAttribution: 'unavailable',
    regionalAttributionReason: 'no_accepted_canonical_location_attribution', source: 'canonical_job_outcome_graph_evaluation_read',
    coverageReviewOnly: true, causalityEstablished: false, valuesReconciled: false };
  if (!raw.activeConsent) {
    if (raw.current !== null || raw.history.length !== 0 || raw.total !== 0 || raw.truncated) return unavailable();
    return { ...base, state: 'unavailable', reason: 'current_learning_consent_unavailable', pin: null, evaluation: null, requiredDomains: null };
  }
  if (raw.current === null) return { ...base, state: 'insufficient', reason: 'stored_evaluation_unavailable', pin: null, evaluation: null, requiredDomains: null };
  const current = raw.current;
  try { read.uuid(current.id); read.uuid(current.graphId); } catch (_error) { return unavailable(); }
  if (current.estimateId !== reference.id || !Number.isSafeInteger(current.revision) || current.revision < 1 ||
      !Number.isSafeInteger(current.graphRevision) || current.graphRevision < 1 || !HEX.test(current.digest || '') ||
      typeof current.fresh !== 'boolean' || current.available !== current.fresh || current.needsRefresh !== !current.fresh ||
      !Array.isArray(current.requiredDomains)) return unavailable();
  const pin = { id: current.id, revision: current.revision, digest: current.digest, graphId: current.graphId, graphRevision: current.graphRevision };
  if (!current.fresh) {
    if (current.evaluation !== null || current.requiredDomains.length) return unavailable();
    return { ...base, state: 'stale', reason: 'owning_learning_evidence_not_current', pin, evaluation: null, requiredDomains: null };
  }
  const evaluation = current.evaluation;
  if (!evaluation || typeof evaluation !== 'object' || typeof evaluation.completeness?.complete !== 'boolean' ||
      !['complete', 'needs_attention'].includes(evaluation.completeness.status) ||
      evaluation.completeness.complete !== (evaluation.completeness.status === 'complete') ||
      !Array.isArray(current.requiredDomains) || current.requiredDomains.length < 1 || current.requiredDomains.length > 7 ||
      current.requiredDomains.some((domain, index) => !['labor', 'travel', 'equipment', 'materials', 'customer', 'scope', 'financial'].includes(domain) || index && domain <= current.requiredDomains[index - 1])) return unavailable();
  if (evaluation.freshness?.status !== 'current' || !coherentLearningCoverage(evaluation, current.requiredDomains)) return unavailable();
  return { ...base, state: evaluation.completeness.complete ? 'available' : 'insufficient',
    reason: evaluation.completeness.complete ? null : evaluation.conflicts.count ?
      evaluation.completeness.missingRequiredDomainCount ? 'owning_review_reports_missing_or_overlapping_evidence' : 'owning_review_reports_overlapping_evidence' : 'owning_review_reports_missing_evidence', pin,
    requiredDomains: current.requiredDomains, evaluation };
}
function forecastEvidence(raw, organizationId) {
  const value = verifiedJourney(raw, organizationId);
  const base = { scope: 'company_supported_commercial_sources', regionalAttribution: 'unavailable',
    regionalAttributionReason: 'no_accepted_canonical_location_attribution', source: 'canonical_forecast_paid_journey_v1_current',
    syntheticImplementationEvidenceOnly: true, liveValidationAvailable: false, causalityEstablished: false,
    naturalHistoryValidated: false, wholeBusinessCoverageValidated: false,
    forecastRecalculated: false, adviceDisplayAuthorized: false, automaticActionAuthorized: false };
  if (value.state !== 'current') return { ...base, state: value.state === 'ready' ? 'insufficient' : 'unavailable',
    reason: value.reason || 'stored_paid_journey_run_unavailable', pin: null, forecast: null, assumptions: { state: 'unavailable', value: null } };
  const run = value.run;
  if (run.source?.scope !== 'northstar_supported_commercial_sources_at_capture' || run.source.naturalHistoryValidated !== false ||
      run.source.wholeBusinessCoverageValidated !== false || typeof run.explanation?.sourceCoverage !== 'string' ||
      !same(run.explanation.missingEvidence, ['natural_observation_history', 'empirical_calibration', 'whole_business_coverage', 'live_provider_validation']) ||
      !same(run.explanation.doesNotMeasure, ['earned_revenue', 'cash', 'invoices', 'payments', 'collections'])) return unavailable();
  if (run.horizon?.grain !== 'month' || !Number.isFinite(Date.parse(run.horizon.startsAt)) || !Number.isFinite(Date.parse(run.horizon.endsAt)) ||
      Date.parse(run.horizon.startsAt) >= Date.parse(run.horizon.endsAt) || !Number.isFinite(Date.parse(run.cutoffAt))) return unavailable();
  if (run.currentness.state !== 'unchanged_candidate') return { ...base, state: 'stale', reason: 'owning_forecast_evidence_not_current',
    pin: { runId: run.id, receiptDigest: run.receipt.digest }, forecast: null, assumptions: { state: 'unavailable', value: null } };
  return { ...base, state: 'available', reason: null,
    pin: { runId: run.id, receiptDigest: run.receipt.digest, currentnessDigest: run.currentness.digest,
      settings: run.settings, source: run.source, algorithm: run.algorithm, outputDigest: run.output.digest, explanationDigest: run.explanation.digest },
    // Stored owning output and explanation only; review history/actor details
    // and mutation affordances do not belong to this explanatory projection.
    forecast: { target: run.target, cutoffAt: run.cutoffAt, horizon: run.horizon, currentness: run.currentness, output: run.output,
      explanation: run.explanation, uncertainty: { state: 'unavailable', reason: 'empirical_calibration_unavailable', interval: null } },
    assumptions: { state: 'unavailable', value: null, reason: 'no_separate_authenticated_assumption_manifest',
      storedExplanationIsAssumptionManifest: false } };
}
function compare(left, right) {
  const duration = value => read.instant(value.window.untilExclusive) - read.instant(value.window.fromInclusive);
  const overlap = read.instant(left.window.fromInclusive) < read.instant(right.window.untilExclusive) && read.instant(right.window.fromInclusive) < read.instant(left.window.untilExclusive);
  const metrics = {};
  for (const key of ['registered_member_locations', 'location_lifecycle_records']) {
    const a = left.metrics[key], b = right.metrics[key];
    const eligible = a.state === 'available' && b.state === 'available' && a.complete && b.complete &&
      [a.value, b.value].every(value => Number.isSafeInteger(value) && value >= 0) &&
      a.unit === (key === 'registered_member_locations' ? 'locations' : 'records') && a.currency?.state === 'not_applicable' && a.currency.code === null &&
      a.basis === b.basis && a.unit === b.unit && same(a.currency, b.currency) &&
      (key === 'registered_member_locations' || duration(left) === duration(right) && left.time.displayTimeZone === right.time.displayTimeZone);
    metrics[key] = { state: eligible ? 'available' : 'unavailable', reason: eligible ? null : 'incomplete_or_incomparable_source_basis',
      left: eligible ? a.value : null, right: eligible ? b.value : null, rightMinusLeft: eligible ? b.value - a.value : null,
      unit: a.unit, currency: a.currency, interpretation: 'descriptive_difference_only', causalityEstablished: false };
  }
  const leftIds = new Set(left.scope.locations.map(row => row.reference.id));
  return { metrics, overlappingWindows: overlap, overlappingLocations: right.scope.locations.filter(row => leftIds.has(row.reference.id)).map(row => row.reference),
    combinedTotal: null, totalsAcrossSidesAdded: false, actualVersusForecast: { state: 'unavailable', value: null,
      reason: 'regional_location_counts_and_company_approved_price_forecast_have_different_scope_semantic_and_units' } };
}
function explain(rawRequest, left, right, learning, forecast, observation) {
  const request = c.normalize(rawRequest);
  const leftFrom = read.instant(request.left.window.fromInclusive), leftUntil = read.instant(request.left.window.untilExclusive);
  const rightFrom = read.instant(request.right.window.fromInclusive), rightUntil = read.instant(request.right.window.untilExclusive);
  const drilldowns = request.drilldowns.map(selected => {
    const a = left.scope.locations.find(row => same(row.reference, selected.reference));
    const b = right.scope.locations.find(row => same(row.reference, selected.reference));
    if (!a && !b) throw new c.EnterpriseRegionalExplanationError(404);
    if ([a, b].filter(Boolean).some(row => !same(row.pin, selected.pin))) throw new c.EnterpriseRegionalExplanationError(409, 'enterprise_regional_explanations_changed');
    const rows = new Map();
    for (const report of [left, right]) for (const record of report.coverage.scannedRecordPins.filter(row => row.locationId === selected.reference.id)) {
      const previous = rows.get(record.pin.id);
      if (previous && (!same(previous.pin, record.pin) || previous.recordedAt !== record.recordedAt || previous.action !== record.action)) return unavailable();
      rows.set(record.pin.id, previous || { pin: record.pin, recordedAt: record.recordedAt, action: record.action });
    }
    // A known record can come from either bounded scan. Its timestamp and the
    // leg's authorized location membership determine interval membership;
    // an unscanned source does not establish that it is outside that window.
    const records = [...rows.values()].map(record => {
      const moment = read.instant(record.recordedAt);
      return { ...record, inLeftWindow: Boolean(a) && moment >= leftFrom && moment < leftUntil,
        inRightWindow: Boolean(b) && moment >= rightFrom && moment < rightUntil };
    }).sort((x, y) => y.pin.revision - x.pin.revision);
    return { reference: selected.reference, pin: selected.pin, state: [a, b].filter(Boolean).every(row => row.complete) ? 'available' : 'partial',
      records, source: 'authorized_canonical_location_history',
      historicalRegionalOwnershipEstablished: false, operatingRecordsAdopted: false };
  });
  const learningComparison = learning.length === 2 && learning.every(row => ['available', 'insufficient'].includes(row.state) && row.evaluation) &&
    same(learning[0].requiredDomains, learning[1].requiredDomains) ? { state: 'available',
      sameReviewRequirements: true, sameStoredCompletenessVerdict: learning[0].evaluation.completeness.complete === learning[1].evaluation.completeness.complete,
      interpretation: 'stored_evidence_coverage_verdicts_only', causalOrValueComparison: false } :
    { state: 'unavailable', reason: 'two_current_stored_evaluations_with_identical_requirements_required', causalOrValueComparison: false };
  const facts = { contract: c.CONTRACT, actuals: { left, right }, comparison: compare(left, right),
    companyEvidence: { regionalAllocationPerformed: false, learning, learningComparison, forecasting: forecast }, drilldowns,
    explanationBoundary: { newForecastCalculated: false, causalInferencePerformed: false, businessValueReconciliationPerformed: false,
      assumptionsInferred: false, sourceLocationOwnershipInferred: false }, grantsAccess: false, operationalScopeChanged: false, effectsExecuted: false };
  const { observation: _leftObservation, ...leftFacts } = left;
  const { observation: _rightObservation, ...rightFacts } = right;
  return read.freeze({ ...facts, factsDigest: digest({ ...facts, actuals: { left: leftFacts, right: rightFacts } }), observation });
}
module.exports = { learningEvidence, forecastEvidence, compare, explain };
