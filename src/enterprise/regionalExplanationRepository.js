'use strict';

const { performance } = require('node:perf_hooks');
const c = require('./regionalExplanationContract');
const { freeze } = require('./regionalReadContract');
const { digest } = require('./regionalReadEngine');
const { EnterpriseRegionalReadRepository } = require('./regionalReadRepository');
const { learningEvidence, forecastEvidence, explain } = require('./regionalExplanationEngine');
const CLOCK = `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed`;
function changed() { throw new c.EnterpriseRegionalExplanationError(409, 'enterprise_regional_explanations_changed'); }
class EnterpriseRegionalExplanationRepository {
  constructor(pool) { this.read = new EnterpriseRegionalReadRepository(pool); }
  async regionalAndLearning(input, request) {
    return this.read.transaction(async query => {
      const left = await this.read.heads(query, input, request.left);
      const right = await this.read.heads(query, input, request.right);
      const learning = [];
      for (const selected of request.learningEstimates) {
        const raw = (await query('SELECT public.canonical_job_outcome_graph_evaluation_read($1,$2,$3,$4,$5) result',
          [...this.read.args(input), selected.reference.id])).rows[0]?.result;
        learning.push(learningEvidence(raw, selected.reference));
      }
      return { heads: [left.fingerprint, right.fingerprint], learning,
        observedAt: (await query(CLOCK)).rows[0].observed };
    });
  }
  async forecasting(input) {
    // The owning 258 -> 234 reader requires READ COMMITTED. Keep this
    // observation separate from the regional/M25 snapshot; 256's mutating
    // currentness/list/compare readers are deliberately never invoked.
    const client = await this.read.requirePool().connect(); let discard = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      await client.query("SET LOCAL lock_timeout='2000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
      const deadline = performance.now() + 10000;
      const query = async (sql, args) => {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining < 1) throw new c.EnterpriseRegionalExplanationError();
        await client.query("SELECT set_config('statement_timeout',$1,true)", [remaining + 'ms']);
        return client.query(sql, args);
      };
      await this.read.session(query, input);
      const raw = (await query('SELECT public.canonical_forecast_paid_journey_v1_current($1,$2,$3,$4) result', this.read.args(input))).rows[0]?.result;
      const evidence = forecastEvidence(raw, input.organizationId);
      await this.read.session(query, input);
      const observedAt = (await query(CLOCK)).rows[0].observed;
      await client.query('COMMIT'); return { evidence, observedAt };
    } catch (error) { try { await client.query('ROLLBACK'); } catch (_rollbackError) { discard = true; } throw error; }
    finally { client.release(discard); }
  }
  async explain(input, raw) {
    const request = c.normalize(raw);
    if (request.left.regions[0].reference.organizationId !== input.organizationId) throw new c.EnterpriseRegionalExplanationError(404);
    try {
      const first = await this.regionalAndLearning(input, request);
      const forecast = await this.forecasting(input);
      const left = await this.read.read(input, request.left);
      const right = await this.read.read(input, request.right);
      const finalForecast = await this.forecasting(input);
      if (digest(forecast.evidence) !== digest(finalForecast.evidence)) return changed();
      const final = await this.regionalAndLearning(input, request);
      if (digest({ heads: first.heads, learning: first.learning }) !== digest({ heads: final.heads, learning: final.learning })) return changed();
      return explain(request, left, right, final.learning, finalForecast.evidence, freeze({
        regionalAndLearning: { collectedAt: first.observedAt, validatedAt: final.observedAt,
          boundary: 'final_fresh_repeatable_read_read_only_snapshot_acquisition', sourcePinsRevalidated: true },
        forecasting: { collectedAt: forecast.observedAt, validatedAt: finalForecast.observedAt,
          boundary: 'sequential_owning_read_committed_read_only_observation', availabilityRechecked: true,
          disclosedSourcePinsRevalidated: finalForecast.evidence.pin !== null,
          unavailableSourceVersionsClaimedEqual: false,
          currentnessMeaning: 'owning_reader_current_during_its_validation_call' },
        atomicCrossDomainSnapshotEstablished: false, clocksAreCommitCutoffs: false,
        continuousAuthorizationOrCancellationClaimed: false, regionalAndLearningEvidenceEqualAtSnapshots: true,
        forecastingEvidenceEqualAtOwningObservations: true }));
    } catch (error) { throw c.failure(error); }
  }
}
module.exports = { EnterpriseRegionalExplanationRepository };
