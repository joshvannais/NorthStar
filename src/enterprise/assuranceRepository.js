'use strict';

const db = require('../db'), c = require('./assuranceContract'), adapters = require('./assuranceAdapter');
function failure(error) {
  if (error instanceof c.EnterpriseAssuranceError) return error;
  const status = error?.code === '42501' ? 403 : error?.code === 'P0002' ? 404 : ['40001', '40P01', '23505'].includes(error?.code) ? 409 :
    ['22023', '22P02', '23514', '22003', '22P05', '22007', '22008'].includes(error?.code) ? 400 : error?.code === '54000' ? 429 : 503;
  return new c.EnterpriseAssuranceError(status, status === 409 ? 'enterprise_assurance_changed' : 'enterprise_assurance_unavailable');
}
class EnterpriseAssuranceRepository {
  constructor(pool, registry) { this.pool = pool || null; this.registry = registry || adapters.createAssuranceAdapterRegistry(); if (!adapters.isAssuranceAdapterRegistry(this.registry)) throw new c.EnterpriseAssuranceError(503); }
  args(input) { return [input.organizationId, input.actorUserId, input.actorAccessRole, input.authSessionId]; }
  async transaction(write, work) {
    let client;
    try {
      const pool = this.pool || (db.isAvailable() ? db.getPool() : null); if (!pool) throw new c.EnterpriseAssuranceError(503);
      client = await pool.connect(); await client.query(write ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'"); await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
      const value = await work(client); await client.query('COMMIT'); return value;
    } catch (error) {
      let discard = false; try { if (client) await client.query('ROLLBACK'); } catch (_error) { discard = true; }
      if (client) { client.release(discard); client = null; } throw error;
    } finally { if (client) client.release(); }
  }
  async run(write, work) {
    for (let attempt = 0; attempt < (write ? 2 : 1); attempt++) {
      try { return await work(); } catch (error) { if (write && attempt === 0 && ['40001', '40P01', '23505'].includes(error?.code)) continue; throw failure(error); }
    }
    throw new c.EnterpriseAssuranceError(503);
  }
  async read(input, mode = 'session', beforeRevision = null) {
    return this.run(false, () => this.transaction(false, async client => {
      const result = (await client.query('SELECT public.canonical_enterprise_assurance_v1_read($1,$2,$3,$4,$5,$6) result', [...this.args(input), mode, beforeRevision])).rows[0].result;
      if (mode === 'session') {
        const descriptor = result.trust?.adapter, installed = descriptor ? this.registry.describe(descriptor.adapterId) : null;
        result.adapterAvailable = result.controlledTrustAvailable === true && installed !== null && c.canonicalJSON(installed) === c.canonicalJSON(descriptor);
        result.status = !result.policy ? 'unconfigured' : result.policy.state !== 'active' ? 'policy_disabled' : !result.adapterAvailable ? 'adapter_unavailable' : 'step_up_required';
      }
      return result;
    }));
  }
  async policyPreview(input, raw) {
    const body = c.policy(raw);
    return this.run(false, () => this.transaction(false, async client => (await client.query('SELECT public.canonical_enterprise_assurance_v1_policy_preview($1,$2,$3,$4,$5,$6::jsonb) result', [...this.args(input), input.csrfToken, body])).rows[0].result));
  }
  async policyCommit(input, raw, key) {
    const body = c.policy(raw, true), requestKey = c.uuid(key);
    return this.run(true, () => this.transaction(true, async client => (await client.query('SELECT public.canonical_enterprise_assurance_v1_policy_commit($1,$2,$3,$4,$5,$6,$7::jsonb) result', [...this.args(input), input.csrfToken, requestKey, body])).rows[0].result));
  }
  async challenge(input, raw, key) {
    const body = c.challenge(raw), requestKey = c.uuid(key);
    return this.run(true, async () => {
      const session = await this.read(input); if (!session.adapterAvailable || !session.trust?.adapter) throw new c.EnterpriseAssuranceError(503);
      const snapshot = this.registry.capture(session.trust.adapter.adapterId);
      if (c.canonicalJSON(this.registry.descriptor(snapshot)) !== c.canonicalJSON(session.trust.adapter)) throw new c.EnterpriseAssuranceError(503);
      return this.transaction(true, async client => {
        this.registry.assertCurrent(snapshot);
        const result = (await client.query('SELECT public.canonical_enterprise_assurance_v1_challenge($1,$2,$3,$4,$5,$6,$7::jsonb) result', [...this.args(input), input.csrfToken, requestKey, body])).rows[0].result;
        this.registry.assertCurrent(snapshot); return result;
      });
    });
  }
  async context(client, input, action, key, body, facts) {
    return (await client.query('SELECT public.canonical_enterprise_assurance_v1_verification_context($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) result', [...this.args(input), input.csrfToken, action, key, body, facts])).rows[0].result;
  }
  async attested(input, raw, key, action) {
    const body = action === 'complete' ? c.complete(raw) : c.execution(raw, action === 'execute'), requestKey = action === 'preview_execute' ? null : c.uuid(key);
    const facts = c.facts({ authenticatedAt: body.assertion.payload.authenticatedAt, expiresAt: body.assertion.payload.expiresAt, federated: body.assertion.payload.federated, factorKinds: body.assertion.payload.factorKinds });
    const write = action !== 'preview_execute';
    return this.run(write, async () => {
      const snapshot = this.registry.capture(body.assertion.payload.challenge.adapter.adapterId);
      const initial = await this.transaction(false, client => this.context(client, input, action, requestKey, body, facts));
      const proof = await this.registry.verify(snapshot, body.assertion, { action, challenge: initial.challenge, evidencePin: initial.evidencePin, requestKey, request: body });
      this.registry.assertCurrent(snapshot);
      return this.transaction(write, async client => {
        const current = await this.context(client, input, action, requestKey, body, facts); this.registry.assertCurrent(snapshot);
        const mac = this.registry.signBridge(proof, current.bridgeDocument), method = action === 'complete' ? 'complete' : action === 'execute' ? 'execute' : 'use_preview';
        let result;
        // The bearer MAC is an ephemeral bound SQL parameter only. It never
        // enters HTTP, persisted request documents, errors or logging.
        if (write) result = (await client.query('SELECT public.canonical_enterprise_assurance_v1_' + method + '($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9) result', [...this.args(input), input.csrfToken, requestKey, body, proof.facts, mac])).rows[0].result;
        else result = (await client.query('SELECT public.canonical_enterprise_assurance_v1_use_preview($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8) result', [...this.args(input), input.csrfToken, body, proof.facts, mac])).rows[0].result;
        this.registry.assertCurrent(snapshot);
        await this.context(client, input, action, requestKey, body, facts); this.registry.assertCurrent(snapshot);
        return result;
      });
    });
  }
  complete(input, raw, key) { return this.attested(input, raw, key, 'complete'); }
  usePreview(input, raw) { return this.attested(input, raw, null, 'preview_execute'); }
  execute(input, raw, key) { return this.attested(input, raw, key, 'execute'); }
}
module.exports = { EnterpriseAssuranceRepository, failure };
