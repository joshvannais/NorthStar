'use strict';

const db = require('../db');
const c = require('./assignmentContract');
const { EnterpriseContextRepository } = require('./contextRepository');
function failure(error) {
  if (error instanceof c.EnterpriseAssignmentError) return error;
  const status = error?.code === '42501' ? 403 : error?.code === 'P0002' ? 404 :
    ['40001', '40P01', '23505'].includes(error?.code) ? 409 :
      ['22023', '22P02', '23514', '22003', '22P05', '22007', '22008'].includes(error?.code) ? 400 :
        error?.code === '54000' ? 429 : [400, 401, 403, 404, 409].includes(error?.status) ? error.status : 503;
  return new c.EnterpriseAssignmentError(status, status === 409 ? 'enterprise_assignment_changed' : 'enterprise_assignment_unavailable');
}
class EnterpriseAssignmentRepository {
  constructor(pool) { this.pool = pool || null; }
  requirePool() {
    const pool = this.pool || (db.isAvailable() ? db.getPool() : null);
    if (!pool) throw new c.EnterpriseAssignmentError(503); return pool;
  }
  args(input) { return [input.organizationId, input.actorUserId, input.actorAccessRole, input.authSessionId]; }
  async transaction(write, work) {
    let client;
    try {
      client = await this.requirePool().connect();
      await client.query(write ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='10000ms'");
      await client.query("SET LOCAL lock_timeout='2000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (error) {
      let discard = false;
      try { if (client) await client.query('ROLLBACK'); } catch (_error) { discard = true; }
      if (client) { client.release(discard); client = null; }
      throw error;
    } finally { if (client) client.release(); }
  }
  async retry(write, work) {
    for (let attempt = 0; attempt < (write ? 2 : 1); attempt++) {
      try { return await this.transaction(write, work); }
      catch (error) { if (write && attempt === 0 && ['40001', '40P01', '23505'].includes(error?.code)) continue; throw failure(error); }
    }
    throw new c.EnterpriseAssignmentError(503);
  }
  async read(input, assignmentId = null, mode = 'all', beforeRevision = null) {
    return this.retry(false, async client => (await client.query('SELECT public.canonical_enterprise_assignment_v1_read($1,$2,$3,$4,$5,$6,$7) result',
      [...this.args(input), assignmentId, mode, beforeRevision])).rows[0].result);
  }
  async preview(input, raw) {
    const body = c.normalize(raw);
    return this.retry(false, async client => (await client.query('SELECT public.canonical_enterprise_assignment_v1_preview($1,$2,$3,$4,$5,$6::jsonb) result',
      [...this.args(input), input.csrfToken, body])).rows[0].result);
  }
  async commit(input, raw, requestKey) {
    const body = c.normalize(raw, true), key = c.uuid(requestKey);
    return this.retry(true, async client => (await client.query('SELECT public.canonical_enterprise_assignment_v1_commit($1,$2,$3,$4,$5,$6,$7::jsonb) result',
      [...this.args(input), input.csrfToken, key, body])).rows[0].result);
  }
  async use(input, raw, requestKey = null) {
    const body = c.normalizeUse(raw), index = c.indexFor(body.operation);
    const write = index > 4 && body.operation.path.endsWith('/commit');
    if (!write && requestKey !== null) throw new c.EnterpriseAssignmentError(400, 'enterprise_assignment_invalid');
    const key = write ? c.uuid(requestKey) : null;
    return this.retry(write, async client => {
      const execute = async () => (await client.query('SELECT public.canonical_enterprise_assignment_v1_use($1,$2,$3,$4,$5,$6,$7::jsonb) result',
        [...this.args(input), input.csrfToken, key, body])).rows[0].result;
      const initial = await execute();
      if (index > 2) return initial;
      // Same actual MVCC transaction: no check-then-open-a-different-snapshot gap.
      const context = await new EnterpriseContextRepository().readWithClient(client,
        { organizationId: input.organizationId, actorUserId: input.actorUserId, sessionId: input.authSessionId },
        index === 0 ? undefined : body.request, index === 2);
      const current = await execute(); // Rechecks real time expiry before returning.
      return { ...current, data: context, operationExecuted: true };
    });
  }
}

module.exports = { EnterpriseAssignmentRepository, failure };
