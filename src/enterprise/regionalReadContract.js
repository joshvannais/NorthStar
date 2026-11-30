'use strict';

const region = require('./regionContract');
const CONTRACT = 'northstar.enterprise.regional-read.v1';
const MAX_REGIONS = 8, MAX_LOCATIONS = 128, MAX_RECORDS = 200;
const MAX_WINDOW_MICROS = 366n * 86400n * 1000000n;
class EnterpriseRegionalReadError extends Error {
  constructor(status, code = 'enterprise_regional_read_unavailable') {
    super('Regional evidence is unavailable. Refresh the current company, region and location sources.');
    this.name = 'EnterpriseRegionalReadError'; this.status = status; this.code = code;
  }
}
function invalid() { throw new EnterpriseRegionalReadError(400, 'enterprise_regional_read_invalid'); }
function checked(work) { try { return work(); } catch (_error) { return invalid(); } }
const own = (value, fields) => checked(() => region.own(value, fields));
const uuid = value => checked(() => region.uuid(value));
const pin = value => checked(() => region.pin(value));
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function array(value, maximum, minimum = 0) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < minimum || value.length > maximum ||
      Reflect.ownKeys(value).length !== value.length + 1) return invalid();
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
    return descriptor.value;
  });
}
// Source instants retain PostgreSQL's microseconds. Date is used only for
// calendar validation and display; never for the interval comparison itself.
function instant(value) {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(value) || value.startsWith('0000-')) return invalid();
  const whole = value.slice(0, 19), millis = Date.parse(whole + '.000Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== whole + '.000Z') return invalid();
  return BigInt(millis) * 1000n + BigInt(value.slice(20, 26));
}
function timeZone(value) {
  return checked(() => {
    if (typeof value !== 'string' || value.length > 100 || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)*$/.test(value)) return invalid();
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    if (canonical !== value) return invalid();
    return value;
  });
}
function normalize(raw) {
  const value = own(raw, ['contract', 'regions', 'window', 'displayTimeZone']);
  if (value.contract !== CONTRACT) return invalid();
  const regions = array(value.regions, MAX_REGIONS, 1).map(rawRow => {
    const row = own(rawRow, ['reference', 'pin']), ref = own(row.reference, ['kind', 'organizationId', 'id']);
    if (ref.kind !== 'region_identity') return invalid();
    return { reference: { kind: ref.kind, organizationId: uuid(ref.organizationId), id: uuid(ref.id) }, pin: pin(row.pin) };
  });
  if (regions.some((row, index) => index > 0 && row.reference.id <= regions[index - 1].reference.id) ||
      regions.some(row => row.reference.organizationId !== regions[0].reference.organizationId)) return invalid();
  const window = own(value.window, ['fromInclusive', 'untilExclusive']);
  const from = instant(window.fromInclusive), until = instant(window.untilExclusive);
  if (until <= from || until - from > MAX_WINDOW_MICROS) return invalid();
  return freeze({ contract: CONTRACT, regions, window: { fromInclusive: window.fromInclusive, untilExclusive: window.untilExclusive },
    displayTimeZone: timeZone(value.displayTimeZone) });
}
function assertCutoff(request, cutoff) {
  if (instant(request.window.untilExclusive) > instant(cutoff)) return invalid();
}
function localDay(value, zone) {
  const micros = instant(value), milliseconds = micros >= 0n ? micros / 1000n : (micros - 999n) / 1000n;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone(zone), year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(Number(milliseconds)));
  const get = kind => parts.find(part => part.type === kind).value;
  return get('year').padStart(4, '0') + '-' + get('month') + '-' + get('day');
}
function operations() {
  return freeze([{ method: 'POST', path: '/api/enterprise/regional/read-model', fixedRoles: ['owner', 'admin'],
    permissions: [{ resource: 'organization', action: 'read' }, { resource: 'settings', action: 'read' }],
    readOnly: true, readOnlyMeaning: 'business_auth_and_private_source_rows', inheritedRequestAuditAppends: true,
    currentCookieCsrfRequired: true, grantsAccess: false }]);
}
// A closed read contract; this does not extend capability-contract.v1, assignment
// scopes, commercial entitlements or any operating mutation authority.
module.exports = { CONTRACT, MAX_REGIONS, MAX_LOCATIONS, MAX_RECORDS, MAX_WINDOW_MICROS, EnterpriseRegionalReadError,
  invalid, own, uuid, pin, freeze, array, instant, timeZone, normalize, assertCutoff, localDay, operations };
