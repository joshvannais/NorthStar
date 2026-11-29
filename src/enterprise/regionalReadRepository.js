'use strict';

const db = require('../db');
const { performance } = require('node:perf_hooks');
const credentials = require('../auth/credentials');
const regionContract = require('./regionContract');
const locationContract = require('./locationContract');
const contract = require('./regionalReadContract');
const { same, digest, aggregate } = require('./regionalReadEngine');
function failure(error) {
  if (error instanceof contract.EnterpriseRegionalReadError) return error;
  const status = error && error.code === '42501' ? 403 : error && error.code === 'P0002' ? 404 :
    error && ['40001', '40P01', '55P03'].includes(error.code) ? 409 :
      error && ['22023', '22P02', '23514', '22003', '22P05'].includes(error.code) ? 400 : 503;
  return new contract.EnterpriseRegionalReadError(status, status === 409 ? 'enterprise_regional_read_changed' : 'enterprise_regional_read_unavailable');
}
function changed() { throw new contract.EnterpriseRegionalReadError(409, 'enterprise_regional_read_changed'); }
function unavailable() { throw new contract.EnterpriseRegionalReadError(503); }
class EnterpriseRegionalReadRepository {
  constructor(pool) { this.pool = pool || null; }
  requirePool() {
    const pool = this.pool || (db.isAvailable() ? db.getPool() : null);
    if (!pool) return unavailable(); return pool;
  }
  args(input) { return [input.organizationId, input.actorUserId, input.actorAccessRole, input.authSessionId]; }
  async transaction(work) {
    let client;
    try {
      client = await this.requirePool().connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL lock_timeout='2000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
      const deadline = performance.now() + 10000;
      const query = async (sql, args) => {
        const remaining = Math.ceil(deadline - performance.now()); if (remaining < 1) return unavailable();
        await client.query("SELECT set_config('statement_timeout',$1,true)", [remaining + 'ms']);
        return client.query(sql, args);
      };
      const result = await work(query); await client.query('COMMIT'); return result;
    } catch (error) {
      let discard = false; try { if (client) await client.query('ROLLBACK'); } catch (_rollbackError) { discard = true; }
      if (client) { client.release(discard); client = null; } throw error;
    } finally { if (client) client.release(); }
  }
  async session(query, input) {
    // The admitted region READ entry checks exact current identity but does not
    // require CSRF. This query additionally preserves POST's current token gate
    // inside each snapshot, without changing auth or any SQL grant.
    if (typeof input.csrfToken !== 'string' || input.csrfToken.length < 1) throw new contract.EnterpriseRegionalReadError(403);
    const result = await query(`SELECT 1 AS current FROM public.auth_sessions WHERE id=$1 AND user_id=$2 AND organization_id=$3
      AND status='active' AND revoked_at IS NULL AND access_expires_at>clock_timestamp() AND refresh_expires_at>clock_timestamp()
      AND csrf_token_hash=$4`, [input.authSessionId, input.actorUserId, input.organizationId, credentials.hashToken(input.csrfToken)]);
    if (result.rows.length !== 1) throw new contract.EnterpriseRegionalReadError(403);
  }
  async heads(query, input, request) {
    await this.session(query, input);
    const rows = [], memberIds = new Set(); let authority = null;
    for (const selected of request.regions) {
      const result = (await query('SELECT public.canonical_enterprise_region_v1_read($1,$2,$3,$4,$5,$6,$7) result',
        [...this.args(input), selected.reference.id, 'history', null])).rows[0]?.result;
      if (!result || result.contract !== regionContract.CONTRACT || result.authority?.contract !== regionContract.AUTHORITY ||
          !Array.isArray(result.history) || result.history.length < 1 || !Number.isSafeInteger(result.total) || result.total < 1 ||
          result.grantsAccess !== false || result.operationalScopeChanged !== false) return unavailable();
      const head = result.history[0];
      if (head.regionId !== selected.reference.id || !same(head.reference, selected.reference) || !same(head.pin, selected.pin)) return changed();
      if (!['active', 'inactive', 'revoked'].includes(head.declaredState) || head.evaluation !== 'historical_not_current' ||
          head.pin.revision !== result.total || typeof result.authority.binding !== 'string') return unavailable();
      if (authority && !same(authority, result.authority)) return changed();
      authority = result.authority;
      const definition = regionContract.definition(head.definition);
      rows.push({ regionId: head.regionId, pin: head.pin, declaredState: head.declaredState,
        sourceProfilePin: head.sourceProfilePin, definition });
      if (head.declaredState === 'active' && same(head.sourceProfilePin, authority.profilePin)) {
        for (const member of definition.locations) memberIds.add(member.locationId);
      }
    }
    if (memberIds.size > contract.MAX_LOCATIONS) return contract.invalid();
    const heads = new Map();
    for (const id of [...memberIds].sort()) {
      const result = (await query('SELECT public.canonical_enterprise_location_v1_read($1,$2,$3,$4,$5,$6,$7) result',
        [...this.args(input), id, 'catalogue', null])).rows[0]?.result;
      if (!result || !Array.isArray(result.locations) || result.total !== 1 || result.locations.length !== 1 || result.truncated !== false) return unavailable();
      const head = result.locations[0];
      if (head.locationId !== id || !['active', 'inactive', 'transferred'].includes(head.state)) return unavailable();
      locationContract.pin(head.pin); heads.set(id, { locationId: id, pin: head.pin, state: head.state });
    }
    const regions = rows.map(row => {
      const available = row.declaredState === 'active' && same(row.sourceProfilePin, authority.profilePin) && row.definition.locations.every(member => {
        const head = heads.get(member.locationId); return head && head.state === 'active' && same(head.pin, member.pin);
      });
      return { regionId: row.regionId, pin: row.pin, state: available ? 'available' : 'unavailable',
        locations: available ? row.definition.locations : [] };
    });
    // The fingerprint covers all selected source heads, including unavailable
    // ones. Returning to old content under a new immutable revision still differs.
    const fingerprint = digest({ authority, rows, heads: [...heads.values()] });
    const used = new Set(regions.flatMap(row => row.locations.map(member => member.locationId)));
    return { regions, locations: [...heads.values()].filter(row => used.has(row.locationId)), fingerprint };
  }
  async read(input, raw) {
    const request = contract.normalize(raw);
    if (request.regions.some(row => row.reference.organizationId !== input.organizationId)) throw new contract.EnterpriseRegionalReadError(404);
    try {
      const pack = await this.transaction(async query => {
        const sourceClockObservedAt = (await query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff`)).rows[0].cutoff;
        contract.assertCutoff(request, sourceClockObservedAt);
        const sources = await this.heads(query, input, request);
        const locations = []; let budget = contract.MAX_RECORDS;
        for (const head of sources.locations.sort((a, b) => a.locationId.localeCompare(b.locationId))) {
          const records = []; let cursor = null, expectedRevision = head.pin.revision;
          while (budget > 0 && expectedRevision > 0) {
            const result = (await query('SELECT public.canonical_enterprise_location_v1_read($1,$2,$3,$4,$5,$6,$7) result',
              [...this.args(input), head.locationId, 'history', cursor])).rows[0]?.result;
            if (!result || result.total !== head.pin.revision || !Array.isArray(result.history) || result.history.length !== Math.min(100, expectedRevision)) return unavailable();
            for (const row of result.history) {
              locationContract.pin(row.pin); contract.instant(row.recordedAt);
              if (row.locationId !== head.locationId || row.pin.revision !== expectedRevision || (cursor === null && expectedRevision === head.pin.revision && !same(row.pin, head.pin))) return unavailable();
              expectedRevision--;
              if (budget > 0) { records.push({ pin: row.pin, recordedAt: row.recordedAt, action: row.action }); budget--; }
            }
            if (result.nextBeforeRevision !== (expectedRevision > 0 ? expectedRevision + 1 : null)) return unavailable();
            cursor = result.nextBeforeRevision;
          }
          locations.push({ locationId: head.locationId, pin: head.pin, records, total: head.pin.revision,
            complete: records.length === head.pin.revision });
        }
        return { ...sources, locations, sourceClockObservedAt };
      });
      // Validate in a snapshot acquired after collection. Commits absent from
      // that final snapshot are outside this read's authorization boundary;
      // neither a wall-clock commit cutoff nor cancellation is established.
      const current = await this.transaction(async query => {
        const validationClockObservedAt = (await query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff`)).rows[0].cutoff;
        return { ...await this.heads(query, input, request), validationClockObservedAt };
      });
      if (current.fingerprint !== pack.fingerprint) return changed();
      const result = aggregate(request, pack);
      return contract.freeze({ ...result, observation: { ...result.observation, authorityRevalidatedBeforePublication: true,
        validationBoundary: 'fresh_read_only_snapshot_acquisition_after_source_collection', validationClockObservedAt: current.validationClockObservedAt,
        continuousAuthorizationOrCancellationClaimed: false } });
    } catch (error) { throw failure(error); }
  }
}
module.exports = { EnterpriseRegionalReadRepository, failure };
