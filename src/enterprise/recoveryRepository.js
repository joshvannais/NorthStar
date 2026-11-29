'use strict';
const db = require('../db'), c = require('./recoveryContract');
function failure(error) {
  if (error instanceof c.EnterpriseRecoveryError) return error;
  const status = error?.code === '42501' ? 403 : error?.code === 'P0002' ? 404 : ['40001', '40P01', '23505'].includes(error?.code) ? 409 :
    ['22023', '22P02', '23514', '22003', '22P05', '22007', '22008'].includes(error?.code) ? 400 : error?.code === '54000' ? 429 : 503;
  return new c.EnterpriseRecoveryError(status, status === 409 ? 'enterprise_recovery_changed' : 'enterprise_recovery_unavailable');
}
class EnterpriseRecoveryRepository {
  constructor(pool) { this.pool = pool || null; }
  async transaction(write, work) {
    let client;
    try {
      const pool = this.pool || (db.isAvailable() ? db.getPool() : null); if (!pool) throw new c.EnterpriseRecoveryError(503);
      client = await pool.connect(); await client.query(write ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'"); await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (error) {
      let discard = false; try { if (client) await client.query('ROLLBACK'); } catch (_error) { discard = true; }
      if (client) { client.release(discard); client = null; } throw error;
    } finally { if (client) client.release(); }
  }
  async run(write, work) {
    for (let attempt = 0; attempt < (write ? 2 : 1); attempt++) {
      try { return await this.transaction(write, work); }
      catch (error) { if (write && attempt === 0 && ['40001', '40P01', '23505'].includes(error?.code)) continue; throw failure(error); }
    }
    throw new c.EnterpriseRecoveryError(503);
  }
  args(input) { return [input.organizationId, input.actorUserId, input.actorAccessRole, input.authSessionId]; }
  read(input, subjectId, mode = 'subject', beforeRevision = null) {
    return this.run(false, async client => (await client.query('SELECT public.canonical_enterprise_recovery_v1_read($1,$2,$3,$4,$5,$6,$7) result', [...this.args(input), c.uuid(subjectId), mode, beforeRevision])).rows[0].result);
  }
  preview(input, raw) {
    const body = c.normalize(raw);
    return this.run(false, async client => (await client.query('SELECT public.canonical_enterprise_recovery_v1_preview($1,$2,$3,$4,$5,$6::jsonb) result', [...this.args(input), input.csrfToken, body])).rows[0].result);
  }
  commit(input, raw, key) {
    const body = c.normalize(raw, true), requestKey = c.uuid(key);
    return this.run(true, async client => (await client.query('SELECT public.canonical_enterprise_recovery_v1_commit($1,$2,$3,$4,$5,$6,$7::jsonb) result', [...this.args(input), input.csrfToken, requestKey, body])).rows[0].result);
  }
}
module.exports = { EnterpriseRecoveryRepository, failure };
