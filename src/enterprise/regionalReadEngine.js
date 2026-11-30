'use strict';

const crypto = require('node:crypto');
const contract = require('./regionalReadContract');
function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
}
const digest = value => crypto.createHash('sha256').update(stable(value), 'utf8').digest('hex');
const same = (a, b) => stable(a) === stable(b);
function unavailable() { throw new contract.EnterpriseRegionalReadError(503); }
function count(value, unit, complete = true, knownValue = value) {
  return { state: complete ? 'available' : 'partial', value: complete ? value : null, knownValue,
    unit, currency: { state: 'not_applicable', code: null }, complete };
}
const UNSUPPORTED = Object.freeze([
  ['operational_jobs', 'src/scheduling/conflictRepository.js', 'legacy_business_profile_location_keys'],
  ['workforce_hours', 'src/workforce/repository.js', 'legacy_business_profile_home_location_keys'],
  ['financial_actuals', 'src/customerFinancial/numberingPolicyRepository.js', 'tenant_global_financial_ownership'],
  ['learning_forecast', 'migrations/225_canonical_forecast_constrained_capacity_v1.sql', 'no_accepted_canonical_location_attribution'],
]);
// This function accepts already-authorized server source packs. It computes
// facts, never authority: callers cannot use this projection as a read grant.
function aggregate(rawRequest, pack) {
  const request = contract.normalize(rawRequest); contract.assertCutoff(request, pack.sourceClockObservedAt);
  if (!Array.isArray(pack.regions) || pack.regions.length !== request.regions.length || !Array.isArray(pack.locations)) return unavailable();
  const locations = new Map(), recordRows = new Map(), regions = [], requested = new Map(request.regions.map(row => [row.reference.id, row]));
  for (const row of pack.locations) {
    const id = contract.uuid(row.locationId); contract.pin(row.pin);
    if (!Array.isArray(row.records) || !Number.isSafeInteger(row.total) || row.total !== row.pin.revision || typeof row.complete !== 'boolean') return unavailable();
    if (locations.has(id)) { if (!same(locations.get(id), row)) return unavailable(); else continue; }
    locations.set(id, row);
  }
  if (locations.size > contract.MAX_LOCATIONS) return unavailable();
  const regionIds = new Set(), used = new Set();
  for (const region of pack.regions) {
    const selected = requested.get(region.regionId);
    if (!selected || regionIds.has(region.regionId) || !same(selected.pin, region.pin) || !['available', 'unavailable'].includes(region.state) || !Array.isArray(region.locations)) return unavailable();
    regionIds.add(region.regionId);
    if (region.state === 'unavailable' && region.locations.length !== 0) return unavailable();
    const ids = new Set();
    for (const member of region.locations) {
      contract.uuid(member.locationId); contract.pin(member.pin);
      const location = locations.get(member.locationId);
      if (!location || !same(location.pin, member.pin) || ids.has(member.locationId)) return unavailable();
      ids.add(member.locationId); used.add(member.locationId);
    }
    regions.push({ reference: selected.reference, pin: selected.pin, state: region.state,
      unavailableReason: region.state === 'unavailable' ? 'region_or_pinned_sources_not_active_current' : null,
      locations: region.locations.map(member => ({ locationId: member.locationId, pin: member.pin })) });
  }
  if (used.size !== locations.size) return unavailable();
  let scanned = 0, knownTotal = 0, complete = true, duplicatesSuppressed = 0;
  const sourceLocations = [], from = contract.instant(request.window.fromInclusive), until = contract.instant(request.window.untilExclusive);
  const dayCounts = new Map(), actionCounts = new Map();
  for (const [locationId, location] of [...locations].sort(([a], [b]) => a.localeCompare(b))) {
    knownTotal += location.total; complete = complete && location.complete;
    const unique = new Map();
    for (const raw of location.records) {
      const row = contract.own(raw, ['pin', 'recordedAt', 'action']); contract.pin(row.pin); contract.instant(row.recordedAt);
      if (!['create', 'activate', 'deactivate', 'rename', 'correct', 'relocate', 'transfer'].includes(row.action) || row.pin.revision > location.pin.revision ||
          contract.instant(row.recordedAt) > contract.instant(pack.sourceClockObservedAt)) return unavailable();
      const moment = contract.instant(row.recordedAt), key = row.pin.id;
      const canonical = { locationId, pin: row.pin, recordedAt: row.recordedAt, action: row.action, includedInWindow: moment >= from && moment < until };
      if (recordRows.has(key)) {
        if (!same(recordRows.get(key), canonical)) return unavailable();
        duplicatesSuppressed++; continue;
      }
      if (unique.has(row.pin.revision)) return unavailable();
      unique.set(row.pin.revision, canonical); recordRows.set(key, canonical); scanned++;
      if (canonical.includedInWindow) {
        const day = contract.localDay(row.recordedAt, request.displayTimeZone);
        dayCounts.set(day, (dayCounts.get(day) || 0) + 1); actionCounts.set(row.action, (actionCounts.get(row.action) || 0) + 1);
      }
    }
    if (unique.size > location.total || location.complete !== (unique.size === location.total)) return unavailable();
    sourceLocations.push({ reference: { kind: 'location_identity', organizationId: request.regions[0].reference.organizationId, id: locationId },
      pin: location.pin, sourceRecords: location.total, scannedRecords: unique.size, complete: location.complete });
  }
  if (scanned > contract.MAX_RECORDS || knownTotal < scanned) return unavailable();
  const availableRegions = regions.filter(row => row.state === 'available').length;
  const allRegions = availableRegions === regions.length, anyRegions = availableRegions > 0;
  const knownWindow = [...dayCounts.values()].reduce((sum, value) => sum + value, 0);
  const metrics = {
    registered_member_locations: { ...count(locations.size, 'locations', allRegions, locations.size),
      basis: 'distinct_current_active_pinned_region_members', windowApplies: false },
    location_lifecycle_records: { ...count(knownWindow, 'records', allRegions && complete, knownWindow),
      basis: 'distinct_visible_location_lifecycle_records_in_requested_interval', windowApplies: true },
  };
  if (!anyRegions) Object.values(metrics).forEach(metric => { metric.state = 'unavailable'; metric.value = null; metric.knownValue = null; metric.complete = false; });
  const facts = { contract: contract.CONTRACT, state: !anyRegions ? 'unavailable' : allRegions && complete ? 'available' : 'partial',
    stateAppliesTo: 'canonical_location_evidence_only',
    interpretation: 'current_region_membership_over_location_history', historicalRegionalOwnershipEstablished: false,
    scope: { organizationId: request.regions[0].reference.organizationId, regions, locations: sourceLocations,
      distinctAvailableLocations: locations.size, overlappingMembershipsSuppressed: regions.reduce((sum, row) => sum + row.locations.length, 0) - locations.size },
    window: { ...request.window, rule: 'half_open_utc_microseconds', maximumElapsedDays: 366 },
    time: { sourceInstantTimeZone: 'UTC', displayTimeZone: request.displayTimeZone, businessTimeZone: { state: 'unavailable', value: null } },
    metrics, breakdownCoverage: { state: !anyRegions ? 'unavailable' : allRegions && complete ? 'available' : 'partial', complete: allRegions && complete,
      absentDayMeaning: allRegions && complete ? 'zero_within_pinned_sources' : 'unknown_not_zero' },
    dailyLifecycleRecords: !anyRegions ? null : [...dayCounts].sort(([a], [b]) => a.localeCompare(b)).map(([day, knownValue]) => ({ day, knownValue,
      value: allRegions && complete ? knownValue : null, complete: allRegions && complete, unit: 'records', currency: null })),
    actions: !anyRegions ? null : [...actionCounts].sort(([a], [b]) => a.localeCompare(b)).map(([action, knownValue]) => ({ action, knownValue,
      value: allRegions && complete ? knownValue : null, complete: allRegions && complete, unit: 'records', currency: null })),
    coverage: { complete: allRegions && complete, requestedRegions: regions.length, availableRegions, unavailableRegions: regions.length - availableRegions,
      sourceRecordTotalForAvailableLocations: knownTotal, uniqueRecordsScanned: scanned, unscannedRecords: knownTotal - scanned,
      recordBudget: contract.MAX_RECORDS, duplicateSourceRecordsSuppressed: duplicatesSuppressed,
      selectionOrder: 'location_uuid_ascending_then_revision_descending',
      scannedRecordPins: [...recordRows.values()].sort((a, b) => a.locationId.localeCompare(b.locationId) || b.pin.revision - a.pin.revision) },
    unsupported: UNSUPPORTED.map(([family, source, reason]) => ({ family, state: 'unavailable', value: null, unit: null,
      currency: { state: 'unavailable', code: null }, reason, provenance: { source, queried: false } })),
    grantsAccess: false, operationalScopeChanged: false, effectsExecuted: false };
  return contract.freeze({ ...facts, factsDigest: digest(facts), observation: { sourceClockObservedAt: pack.sourceClockObservedAt,
    sourceContracts: ['northstar.enterprise.region-definitions.v1', 'northstar.enterprise.location-lifecycle.v1'],
    clockObservationsAreCommitCutoffs: false, sourceVisibility: 'immutable_chains_visible_to_source_read_snapshot',
    authorityRevalidatedBeforePublication: false, continuousAuthorizationOrCancellationClaimed: false } });
}
module.exports = { stable, digest, same, aggregate };
