'use strict';

const c = require('../../src/enterprise/regionalReadContract');
const locationContract = require('../../src/enterprise/locationContract');
const { aggregate, digest } = require('../../src/enterprise/regionalReadEngine');
const id = value => '00000000-0000-4000-8000-' + String(value).padStart(12, '0');
const pin = (value, revision = 1) => ({ id: id(value), revision, digest: String(value % 10).repeat(64) });
const copy = value => JSON.parse(JSON.stringify(value));
const ref = value => ({ kind: 'region_identity', organizationId: id(1), id: id(value) });
function material() {
  const request = { contract: c.CONTRACT, regions: [{ reference: ref(11), pin: pin(21) }, { reference: ref(12), pin: pin(22) }],
    window: { fromInclusive: '2026-11-01T00:00:00.000000Z', untilExclusive: '2026-11-02T00:00:00.000000Z' }, displayTimeZone: 'America/New_York' };
  const first = { locationId: id(31), pin: pin(41, 2) }, shared = { locationId: id(32), pin: pin(42, 2) };
  const pack = { sourceClockObservedAt: '2026-11-03T00:00:00.000000Z', regions: [
    { regionId: id(11), pin: pin(21), state: 'available', locations: [first, shared] },
    { regionId: id(12), pin: pin(22), state: 'available', locations: [shared] },
  ], locations: [
    { ...copy(first), total: 2, complete: true, records: [{ pin: pin(41, 2), recordedAt: '2026-11-01T05:30:00.000000Z', action: 'activate' },
      { pin: pin(51), recordedAt: '2026-11-01T00:00:00.000000Z', action: 'create' }] },
    { ...copy(shared), total: 2, complete: true, records: [{ pin: pin(42, 2), recordedAt: '2026-11-01T06:30:00.000000Z', action: 'activate' },
      { pin: pin(52), recordedAt: '2026-11-02T00:00:00.000000Z', action: 'create' }] },
  ] };
  return { request, pack };
}
describe('Mission29 3B exact regional read contract and actual pure aggregation', () => {
  test('explicit immutable scope, closed operations and caller material never grant access', () => {
    const { request } = material(), result = c.normalize(request); expect(result).toEqual(request); expect(Object.isFrozen(result.regions[0].pin)).toBe(true);
    request.regions[0].pin.digest = 'f'.repeat(64); expect(result.regions[0].pin.digest).toBe('1'.repeat(64));
    expect(c.operations()).toEqual([{ method: 'POST', path: '/api/enterprise/regional/read-model', fixedRoles: ['owner', 'admin'],
      permissions: [{ resource: 'organization', action: 'read' }, { resource: 'settings', action: 'read' }], readOnly: true,
      readOnlyMeaning: 'business_auth_and_private_source_rows', inheritedRequestAuditAppends: true, currentCookieCsrfRequired: true, grantsAccess: false }]);
  });
  const requestFaults = [
    ['missing contract', r => { delete r.contract; }], ['unknown version', r => { r.contract += '.next'; }],
    ['extra material', r => { r.records = []; }], ['actor claim', r => { r.actor = id(2); }],
    ['omitted scope', r => { delete r.regions; }], ['null scope', r => { r.regions = null; }], ['empty scope', r => { r.regions = []; }],
    ['undefined scope', r => { r.regions = undefined; }], ['wildcard scope', r => { r.regions = '*'; }],
    ['too many regions', r => { r.regions = Array.from({ length: 9 }, (_, i) => ({ reference: ref(10 + i), pin: pin(20 + i) })); }],
    ['duplicate region', r => { r.regions[1] = copy(r.regions[0]); }], ['unsorted regions', r => { r.regions.reverse(); }],
    ['location kind with same UUID', r => { r.regions[0].reference.kind = 'location_identity'; }],
    ['foreign company', r => { r.regions[1].reference.organizationId = id(2); }], ['unknown reference field', r => { r.regions[0].reference.name = 'Owner'; }],
    ['uppercase UUID', r => { r.regions[0].reference.id = 'ABCDEF00-0000-4000-8000-000000000001'; }],
    ['undefined pin', r => { r.regions[0].pin = undefined; }], ['null pin', r => { r.regions[0].pin = null; }],
    ['extra pin', r => { r.regions[0].pin.current = true; }], ['zero revision', r => { r.regions[0].pin.revision = 0; }],
    ['fuzzy digest', r => { r.regions[0].pin.digest = 'a'.repeat(63) + '*'; }], ['missing window', r => { delete r.window; }],
    ['local input', r => { r.window.fromInclusive = '2026-11-01T01:30:00'; }],
    ['offset input', r => { r.window.fromInclusive = '2026-11-01T01:30:00.000000-04:00'; }],
    ['millisecond only', r => { r.window.fromInclusive = '2026-11-01T00:00:00.000Z'; }],
    ['invalid day', r => { r.window.fromInclusive = '2026-02-30T00:00:00.000000Z'; }],
    ['24 hour', r => { r.window.fromInclusive = '2026-10-31T24:00:00.000000Z'; }],
    ['leap second', r => { r.window.fromInclusive = '2026-10-31T23:59:60.000000Z'; }],
    ['zero year', r => { r.window.fromInclusive = '0000-11-01T00:00:00.000000Z'; }],
    ['empty interval', r => { r.window.untilExclusive = r.window.fromInclusive; }],
    ['reverse interval', r => { r.window.untilExclusive = '2026-10-31T00:00:00.000000Z'; }],
    ['367 elapsed days', r => { r.window = { fromInclusive: '2025-01-01T00:00:00.000000Z', untilExclusive: '2026-01-03T00:00:00.000000Z' }; }],
    ['undefined zone', r => { r.displayTimeZone = undefined; }], ['unknown zone', r => { r.displayTimeZone = 'Unknown/Nowhere'; }],
    ['offset zone', r => { r.displayTimeZone = '-04:00'; }], ['alias zone', r => { r.displayTimeZone = 'US/Eastern'; }],
    ['zone whitespace', r => { r.displayTimeZone = ' UTC'; }], ['zone case', r => { r.displayTimeZone = 'utc'; }],
    ['sparse array', r => { delete r.regions[0]; }], ['array property', r => { r.regions.owner = true; }],
    ['getter scope', r => { Object.defineProperty(r, 'regions', { enumerable: true, get: () => [] }); }],
    ['symbol field', r => { r[Symbol('authority')] = true; }], ['prototype claim', r => { Object.setPrototypeOf(r, { allowed: true }); }],
  ];
  test.each(requestFaults)('denies %s', (_name, mutate) => { const { request } = material(); mutate(request); expect(() => c.normalize(request)).toThrow(c.EnterpriseRegionalReadError); });
  test('exact microsecond half-open cutoff and 366 elapsed-day maximum retain independent controls', () => {
    expect(c.instant('2026-11-01T00:00:00.000001Z') - c.instant('2026-11-01T00:00:00.000000Z')).toBe(1n);
    const { request, pack } = material(); request.window = { fromInclusive: '2025-01-01T00:00:00.000000Z', untilExclusive: '2026-01-02T00:00:00.000000Z' };
    expect(c.normalize(request).window).toEqual(request.window); request.window.untilExclusive = '2026-01-02T00:00:00.000001Z'; expect(() => c.normalize(request)).toThrow();
    const current = material().request; expect(() => c.assertCutoff(current, current.window.untilExclusive)).not.toThrow();
    expect(() => c.assertCutoff(current, '2026-11-01T23:59:59.999999Z')).toThrow(); expect(() => aggregate(current, { ...pack, sourceClockObservedAt: current.window.fromInclusive })).toThrow();
  });
  test('overlapping regions count the same location and each immutable record once; no financial or ownership inference', () => {
    const { request, pack } = material(), result = aggregate(request, pack);
    expect(result.state).toBe('available'); expect(result.metrics.registered_member_locations.value).toBe(2); expect(result.scope.overlappingMembershipsSuppressed).toBe(1);
    expect(result.metrics.location_lifecycle_records.value).toBe(3); expect(result.coverage.uniqueRecordsScanned).toBe(4); expect(result.coverage.scannedRecordPins).toHaveLength(4);
    expect(result.dailyLifecycleRecords).toEqual([{ day: '2026-10-31', knownValue: 1, value: 1, complete: true, unit: 'records', currency: null },
      { day: '2026-11-01', knownValue: 2, value: 2, complete: true, unit: 'records', currency: null }]);
    expect(result.unsupported).toHaveLength(4); expect(result.unsupported.every(row => row.state === 'unavailable' && row.value === null && !row.provenance.queried)).toBe(true);
    expect(result.metrics.location_lifecycle_records.currency).toEqual({ state: 'not_applicable', code: null }); expect(result.historicalRegionalOwnershipEstablished).toBe(false);
    expect(result.metrics.registered_member_locations.windowApplies).toBe(false); expect(result.metrics.location_lifecycle_records.windowApplies).toBe(true);
    expect(result.coverage.scannedRecordPins.filter(row => row.includedInWindow)).toHaveLength(3);
    expect(result.observation.clockObservationsAreCommitCutoffs).toBe(false); expect(result.breakdownCoverage.absentDayMeaning).toBe('zero_within_pinned_sources');
    expect(result.grantsAccess).toBe(false); expect(result.effectsExecuted).toBe(false); expect(result.observation.authorityRevalidatedBeforePublication).toBe(false);
  });
  test('window inclusion uses microseconds rather than Date rounding; exact end is excluded', () => {
    const { request, pack } = material(); pack.locations[0].records[0].recordedAt = '2026-11-01T00:00:00.000001Z';
    request.window = { fromInclusive: '2026-11-01T00:00:00.000001Z', untilExclusive: '2026-11-01T00:00:00.000002Z' };
    expect(aggregate(request, pack).metrics.location_lifecycle_records.value).toBe(1);
    request.window.fromInclusive = '2026-11-01T00:00:00.000000Z'; request.window.untilExclusive = '2026-11-01T00:00:00.000001Z';
    expect(aggregate(request, pack).metrics.location_lifecycle_records.value).toBe(1);
  });
  const admittedActions = [
    ['create', { name: 'Explicit canonical location', address: null }], ['activate', {}], ['deactivate', {}],
    ['rename', { name: 'Explicit canonical renamed location' }],
    ['correct', { name: 'Explicit canonical correction', address: null, correctedRevision: pin(51) }],
    ['relocate', { address: 'Explicit fictional relocated address' }],
    ['transfer', { target: { locationId: id(32), pin: pin(42, 2) } }],
  ];
  test.each(admittedActions)('projects the exact admitted canonical %s action without authorizing a lifecycle transition', (action, change) => {
    const admitted = locationContract.normalize({ contract: locationContract.CONTRACT, action, locationId: id(31),
      expected: action === 'create' ? { id: null, revision: 0, digest: null } : pin(41, 2), change,
      reason: 'Closed existing lifecycle action domain', profilePin: { id: id(90), version: 'org-profile-v1', hash: 'a'.repeat(64) } });
    expect(admitted.action).toBe(action);
    const { request, pack } = material(), record = pack.locations[0].records[action === 'create' ? 1 : 0];
    record.action = admitted.action;
    const result = aggregate(request, pack);
    expect(result.state).toBe('available'); expect(result.metrics.location_lifecycle_records.value).toBe(3);
    expect(result.actions.find(row => row.action === action)).toMatchObject({ value: action === 'activate' ? 2 : 1, complete: true });
    expect(result.coverage.scannedRecordPins.find(row => row.pin.id === record.pin.id).action).toBe(action);
    expect(result.grantsAccess).toBe(false); expect(result.effectsExecuted).toBe(false);
  });
  test.each(['relocated', 'Relocate', 'relocate*', '*', null, undefined])('denies unadmitted action %s rather than treating it as relocation', action => {
    const { request, pack } = material(); pack.locations[0].records[0].action = action;
    let failure; try { aggregate(request, pack); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(c.EnterpriseRegionalReadError); expect(failure).toMatchObject({ status: 503 });
  });
  test('distinct actual UTC fold instants count independently and local gap/day transitions display correctly', () => {
    expect(c.localDay('2026-11-01T05:30:00.000000Z', 'America/New_York')).toBe('2026-11-01');
    expect(c.localDay('2026-11-01T06:30:00.000000Z', 'America/New_York')).toBe('2026-11-01');
    expect(c.localDay('2026-03-08T06:59:59.999999Z', 'America/New_York')).toBe('2026-03-08');
    expect(c.localDay('2026-03-08T07:00:00.000000Z', 'America/New_York')).toBe('2026-03-08');
    expect(c.localDay('1969-12-31T23:59:59.999999Z', 'UTC')).toBe('1969-12-31');
  });
  test('exact repeated material is suppressed and conflicting same-id source rows fail closed', () => {
    const { request, pack } = material(); pack.locations[0].records.push(copy(pack.locations[0].records[0]));
    expect(aggregate(request, pack).metrics.location_lifecycle_records.value).toBe(3); expect(aggregate(request, pack).coverage.duplicateSourceRecordsSuppressed).toBe(1);
    pack.locations[0].records.at(-1).action = 'rename'; expect(() => aggregate(request, pack)).toThrow();
  });
  test('bounded partial scan retains known values and source total, never inventing a complete window zero', () => {
    const { request, pack } = material(); pack.locations[0].records.pop(); pack.locations[0].complete = false;
    const result = aggregate(request, pack); expect(result.state).toBe('partial'); expect(result.metrics.registered_member_locations.value).toBe(2);
    expect(result.metrics.location_lifecycle_records).toMatchObject({ value: null, knownValue: 2, state: 'partial', complete: false });
    expect(result.coverage.unscannedRecords).toBe(1); expect(result.dailyLifecycleRecords[0].value).toBeNull();
    expect(result.breakdownCoverage.absentDayMeaning).toBe('unknown_not_zero');
  });
  test('known active empty membership is a measured zero; inactive/unavailable is null even when all source arrays are empty', () => {
    const { request, pack } = material(); pack.locations = []; pack.regions.forEach(row => { row.locations = []; });
    expect(aggregate(request, pack).metrics.location_lifecycle_records.value).toBe(0);
    pack.regions[0].state = 'unavailable'; const partial = aggregate(request, pack); expect(partial.state).toBe('partial'); expect(partial.metrics.location_lifecycle_records.value).toBeNull(); expect(partial.metrics.location_lifecycle_records.knownValue).toBe(0);
    pack.regions[1].state = 'unavailable'; const unknown = aggregate(request, pack); expect(unknown.state).toBe('unavailable'); expect(unknown.metrics.location_lifecycle_records.knownValue).toBeNull();
    expect(unknown.dailyLifecycleRecords).toBeNull(); expect(unknown.actions).toBeNull(); expect(unknown.breakdownCoverage.state).toBe('unavailable');
  });
  test('facts digest excludes observation clock and remains deterministic across input source order', () => {
    const { request, pack } = material(), first = aggregate(request, pack); pack.sourceClockObservedAt = '2026-11-04T00:00:00.000000Z'; pack.locations.reverse();
    expect(aggregate(request, pack).factsDigest).toBe(first.factsDigest); expect(digest({ b: 2, a: 1 })).toBe(digest({ a: 1, b: 2 }));
  });
  const sourceFaults = [
    ['missing regions', p => { delete p.regions; }], ['missing locations', p => { delete p.locations; }], ['omitted region', p => { p.regions.pop(); }],
    ['duplicate region', p => { p.regions[1] = copy(p.regions[0]); }], ['stale region pin', p => { p.regions[0].pin.revision++; }],
    ['unknown state', p => { p.regions[0].state = 'maybe'; }], ['missing location material', p => { p.locations.pop(); }],
    ['unrelated location', p => { p.locations.push({ ...copy(p.locations[0]), locationId: id(39) }); }],
    ['conflicting duplicate location', p => { p.locations.push({ ...copy(p.locations[0]), total: 1 }); }],
    ['duplicate membership', p => { p.regions[0].locations.push(copy(p.regions[0].locations[0])); }],
    ['stale location pin', p => { p.locations[0].pin.digest = 'f'.repeat(64); }],
    ['unknown total', p => { p.locations[0].total = null; }], ['false empty total', p => { p.locations[0].total = 0; }],
    ['invented total', p => { p.locations[0].total = 4; }], ['omitted complete', p => { delete p.locations[0].complete; }],
    ['false complete', p => { p.locations[0].records.pop(); }], ['false partial', p => { p.locations[0].complete = false; }],
    ['unknown action', p => { p.locations[0].records[0].action = 'cash'; }], ['future row', p => { p.locations[0].records[0].recordedAt = '2026-11-04T00:00:00.000000Z'; }],
    ['unknown record field', p => { p.locations[0].records[0].name = 'Private'; }], ['invalid row time', p => { p.locations[0].records[0].recordedAt = null; }],
    ['same revision distinct id', p => { p.locations[0].records[1].pin.revision = 2; }],
    ['cross location same record id', p => { p.locations[1].records[0].pin.id = p.locations[0].records[0].pin.id; }],
    ['unavailable membership leak', p => { p.regions[0].state = 'unavailable'; }],
  ];
  test.each(sourceFaults)('fails closed on %s', (_name, mutate) => { const { request, pack } = material(); mutate(pack); expect(() => aggregate(request, pack)).toThrow(); });
});
