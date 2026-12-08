'use strict';

const { aggregate } = require('../../src/enterprise/regionalReadEngine');
const { oracle } = require('../helpers/m29-part3e-regional-oracle');
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const pin = (n, revision = 1) => ({ id: id(n), revision, digest: (n % 16).toString(16).repeat(64) });
const clone = value => JSON.parse(JSON.stringify(value));
function material(stamps, zone = 'UTC', window = { fromInclusive: '2026-11-01T00:00:00.000000Z', untilExclusive: '2026-11-02T00:00:00.000000Z' }) {
  const current = pin(100, stamps.length), member = { locationId: id(30), pin: current };
  const records = stamps.map((stamp, index) => ({ pin: index === stamps.length - 1 ? current : pin(101 + index, index + 1), recordedAt: stamp[0], action: index ? 'rename' : 'create' }));
  const request = { contract: 'northstar.enterprise.regional-read.v1', regions: [10, 11].map(n => ({ reference: { kind: 'region_identity', organizationId: id(1), id: id(n) }, pin: pin(n + 10) })), window, displayTimeZone: zone };
  const pack = { sourceClockObservedAt: '2027-01-01T00:00:00.000000Z', regions: request.regions.map(row => ({ regionId: row.reference.id, pin: row.pin, state: 'available', locations: [clone(member)] })),
    locations: [{ ...member, total: stamps.length, complete: true, records }] };
  const rows = records.map((row, index) => ({ id: row.pin.id, locationId: member.locationId, recordedAt: row.recordedAt, action: row.action, localDay: stamps[index][1] }));
  return { request, pack, rows, member };
}
function check(value) {
  const expected = oracle(value.rows, [value.member.locationId], value.request.window), result = aggregate(value.request, value.pack);
  expect(result.metrics.registered_member_locations.value).toBe(expected.locations);
  expect(result.metrics.location_lifecycle_records.value).toBe(expected.included);
  expect(result.coverage.uniqueRecordsScanned).toBe(expected.scanned);
  expect(result.dailyLifecycleRecords.map(row => ({ day: row.day, value: row.value }))).toEqual(expected.days);
  expect(result.coverage.scannedRecordPins.filter(row => row.includedInWindow).map(row => row.pin.id).sort()).toEqual(expected.includedIds);
  expect(result.scope.overlappingMembershipsSuppressed).toBe(1);
  expect(result.grantsAccess).toBe(false); expect(result.effectsExecuted).toBe(false);
  return result;
}
describe('Mission29 3E independent controlled aggregation counterexamples', () => {
  test('fall-back repeated local hour is two records, with exact local midnight and microsecond cutoffs', () => {
    const v = material([['2026-11-01T03:59:59.999999Z', '2026-10-31'], ['2026-11-01T04:00:00.000000Z', '2026-11-01'],
      ['2026-11-01T05:30:00.000000Z', '2026-11-01'], ['2026-11-01T06:30:00.000000Z', '2026-11-01'], ['2026-11-02T05:00:00.000000Z', '2026-11-02']], 'America/New_York',
    { fromInclusive: '2026-11-01T04:00:00.000000Z', untilExclusive: '2026-11-02T05:00:00.000000Z' });
    expect(check(v).metrics.location_lifecycle_records.value).toBe(3);
  });
  test('spring-forward local day is23 elapsed hours, not a fixed24-hour bucket', () => {
    const v = material([['2026-03-08T04:59:59.999999Z', '2026-03-07'], ['2026-03-08T05:00:00.000000Z', '2026-03-08'],
      ['2026-03-08T06:59:59.999999Z', '2026-03-08'], ['2026-03-08T07:00:00.000000Z', '2026-03-08'], ['2026-03-09T04:00:00.000000Z', '2026-03-09']], 'America/New_York',
    { fromInclusive: '2026-03-08T05:00:00.000000Z', untilExclusive: '2026-03-09T04:00:00.000000Z' });
    expect(check(v).metrics.location_lifecycle_records.value).toBe(3);
  });
  test.each([['Pacific/Kiritimati', '2026-11-01'], ['Pacific/Pago_Pago', '2026-10-31']])('date-line calendar %s never alters UTC inclusion', (zone, day) => {
    expect(check(material([['2026-11-01T00:00:00.000001Z', day]], zone)).metrics.location_lifecycle_records.value).toBe(1);
  });
  test.each([['2026-10-31T23:59:59.999999Z', 0], ['2026-11-01T00:00:00.000000Z', 1], ['2026-11-01T00:00:00.000001Z', 1], ['2026-11-02T00:00:00.000000Z', 0]])('half-open boundary %s has independent membership %i', (stamp, expected) => {
    const day = stamp.slice(0, 10); expect(check(material([[stamp, day]])).metrics.location_lifecycle_records.value).toBe(expected);
  });
  test('repeated source row and overlapping region membership each suppress once without suppressing actual distinct records', () => {
    const v = material([['2026-11-01T00:00:00.000000Z', '2026-11-01'], ['2026-11-01T00:00:00.000001Z', '2026-11-01']]);
    v.pack.locations[0].records.push(clone(v.pack.locations[0].records[0])); v.rows.push(clone(v.rows[0]));
    const result = check(v); expect(result.coverage.duplicateSourceRecordsSuppressed).toBe(1);
  });
  test('available empty membership is a measured zero; unavailable membership is never zero', () => {
    const v = material([['2026-11-01T00:00:00.000000Z', '2026-11-01']]); v.pack.locations = []; v.pack.regions.forEach(row => { row.locations = []; });
    const empty = aggregate(v.request, v.pack); expect(empty.state).toBe('available'); expect(empty.metrics.location_lifecycle_records.value).toBe(0);
    v.pack.regions.forEach(row => { row.state = 'unavailable'; });
    const unavailable = aggregate(v.request, v.pack); expect(unavailable.state).toBe('unavailable'); expect(unavailable.metrics.location_lifecycle_records.value).toBeNull(); expect(unavailable.dailyLifecycleRecords).toBeNull();
  });
  test('a zero-row partial scan has unknown history, not an empty complete history', () => {
    const v = material([['2026-11-01T00:00:00.000000Z', '2026-11-01']]); v.pack.locations[0].records = []; v.pack.locations[0].complete = false;
    const result = aggregate(v.request, v.pack); expect(result.state).toBe('partial'); expect(result.metrics.registered_member_locations.value).toBe(1);
    expect(result.metrics.location_lifecycle_records).toMatchObject({ value: null, knownValue: 0, complete: false }); expect(result.breakdownCoverage.absentDayMeaning).toBe('unknown_not_zero');
  });
  test('unsupported operating and financial measures have no numeric or currency inference', () => {
    const result = check(material([['2026-11-01T00:00:00.000000Z', '2026-11-01']]));
    expect(result.unsupported).toHaveLength(4); for (const row of result.unsupported) expect(row).toMatchObject({ state: 'unavailable', value: null, currency: { state: 'unavailable', code: null }, provenance: { queried: false } });
    expect(result.historicalRegionalOwnershipEstablished).toBe(false); expect(result.observation.clockObservationsAreCommitCutoffs).toBe(false);
  });
  test.each(['action', 'time', 'location'])('contradictory repeated immutable ID %s fails closed', kind => {
    const v = material([['2026-11-01T00:00:00.000000Z', '2026-11-01']]), row = clone(v.pack.locations[0].records[0]);
    if (kind === 'action') row.action = 'transfer'; if (kind === 'time') row.recordedAt = '2026-11-01T00:00:00.000001Z';
    if (kind === 'location') { const other = { ...clone(v.pack.locations[0]), locationId: id(31) }; v.pack.locations.push(other); v.pack.regions[0].locations.push({ locationId: other.locationId, pin: other.pin }); }
    else v.pack.locations[0].records.push(row);
    expect(() => aggregate(v.request, v.pack)).toThrow();
  });
});
