'use strict';
// Actual fictional M25 import/consent/match/graph/evaluation writes through
// unchanged owning HTTP contracts. No SQL response replacement or provider.
const crypto = require('node:crypto'), assert = require('node:assert/strict');
const { ingestLead } = require('../../src/services/canonicalGraphService');
async function createStoredLearningEvaluation(f, actor, options = {}) {
  assert(Object.keys(options).every(key => ['projectSources', 'requiredDomains'].includes(key)));
  const projectSources = options.projectSources === undefined ? 1 : options.projectSources;
  assert(Number.isSafeInteger(projectSources) && projectSources >= 1 && projectSources <= 3);
  const key = crypto.randomUUID();
  const result = await ingestLead(f.db.getPool(), {
    tenantContext: { organizationId: actor.organizationId, trusted: true }, idempotencyKey: key, sourceVersion: 'm29-3c-fictional-learning-fixture-v1',
    external: { customerId: key, callId: key, transcriptId: key, communicationId: key, appointmentId: key },
    customer: { name: 'Fictional learning customer', phone: '+15555550100', email: key + '@example.test', address: { line1: '1 Fictional Way', city: 'Boston', state: 'MA', postalCode: '02108' } },
    transcript: [{ turnId: 'scope', speaker: 'customer', text: 'I need a 100-foot cedar fence.' }],
    facts: [{ variable: 'linearFeet', normalizedValue: 100, evidenceText: '100-foot', speaker: 'customer', evidenceTurnId: 'scope', confidence: 1 }],
    service: { key: 'fence', scope: { jobType: 'replace', linearFeet: 100, height: 6, material: 'cedar', removalRequired: true, gates: [{ type: 'walk' }], permitsRequired: true } },
    businessProfile: actor.profile, businessProfileVersion: actor.profile.version,
  });
  assert.equal(result.status, 201); const estimateId = result.body.ids.estimate;
  const post = async (url, body) => { const response = await f.json(actor, url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
    assert([200, 201].includes(response.status), 'Owning fictional M25 fixture request failed: ' + url + ' ' + JSON.stringify(response.body)); return response.body.data; };
  const projects = [];
  for (let index = 0; index < projectSources; index++) {
  const sourceKey = index ? 'region.evidence.' + index : 'region.evidence', projectReference = 'project-' + key + (index ? '-' + index : '');
  const root = '/api/v1/learning/external-project-change-order-sources/' + sourceKey;
  const consent = (await post(root + '/consent', { action: 'grant', expectedRevision: 0, expectedDigest: 'none', reason: 'Use explicit fictional project scope evidence.', confirmed: true, confirmationVersion: 'm25-external-project-change-order-import-consent-v1' })).consent;
  await post(root + '/batches', { schemaVersion: 'm25-external-project-change-order-v1', mode: 'historical_backfill', expectedConsentRevision: consent.revision, expectedConsentDigest: consent.digest,
    cursorBefore: null, cursorAfter: null, complete: true, records: [{ externalRecordId: 'record-' + key, externalVersion: 1, state: 'active', recordType: 'project',
      customerReference: 'customer-' + key, jobReference: 'job-' + key, estimateReference: 'estimate-' + key, projectReference, changeOrderReference: null, recordState: 'completed',
      originalContract: { status: 'recorded', amount: '1000.00', currency: 'USD' }, currentContract: { status: 'recorded', amount: '1100.00', currency: 'USD' }, changeOrderValue: null,
      occurredAt: '2026-09-15T12:00:00.000Z', endedAt: '2026-09-15T20:00:00.000Z', timeZone: 'America/New_York', evidenceClass: 'provider_recorded',
      providerEvidenceDigest: crypto.createHash('sha256').update('fictional-local-' + key).digest('hex'), sourceUpdatedAt: '2026-09-15T21:00:00.000Z' }],
    reason: 'Import fictional reviewed project evidence locally.', confirmed: true, confirmationVersion: 'm25-external-project-change-order-import-batch-v1' });
  const matchRoot = '/api/v1/learning/external-business-sources/project_change_order/' + sourceKey;
  const match = (await f.json(actor, matchRoot + '/matches')).body.data;
  const target = match.estimateTargets.find(row => row.targetId === estimateId), source = match.references.find(row => row.referenceKind === 'project' && row.externalReference === projectReference);
  assert(target && source);
  await post(matchRoot + '/matches', { action: 'link', referenceKind: 'project', externalReference: projectReference, targetKind: 'estimate', targetId: estimateId,
    expectedRevision: 0, expectedDigest: 'none', expectedSourceDigest: source.sourceDigest, expectedTargetDigest: target.digest, reason: 'Link exact fictional project evidence.', confirmed: true, confirmationVersion: 'm25-external-business-reference-match-v1' });
  const outcomeRoot = '/api/v1/learning/external-project-outcome-sources/' + sourceKey;
  const purpose = (await post(outcomeRoot + '/consent', { action: 'grant', expectedRevision: 0, expectedDigest: 'none', reason: 'Use reviewed fictional project outcomes.', confirmed: true, confirmationVersion: 'm25-external-project-outcome-consent-v1' })).consent;
  const observation = (await post(outcomeRoot + '/outcomes', { estimateId, projectReference, expectedConsentRevision: purpose.revision, expectedConsentDigest: purpose.digest,
    reason: 'Record reviewed fictional outcome.', confirmed: true, confirmationVersion: 'm25-external-project-outcome-observation-v1' })).observation;
  projects.push({ sourceKey, projectReference, sourceConsent: consent, node: { nodeKind: 'external_project', observationId: observation.id, locator: { sourceKey, projectReference } } });
  }
  // The owning graph requires at least two distinct observations. Add the
  // unchanged financial import/outcome lane, not a fabricated second graph node.
  const financialSource = 'region.financial', financialRoot = '/api/v1/learning/external-financial-sources/' + financialSource;
  const financialConsent = (await post(financialRoot + '/consent', { action: 'grant', expectedRevision: 0, expectedDigest: 'none', reason: 'Use fictional financial evidence for coverage only.', confirmed: true, confirmationVersion: 'm25-external-financial-import-consent-v1' })).consent;
  const token = value => 'ref_' + crypto.createHash('sha256').update(financialSource + ':' + key + ':' + value).digest('hex');
  const financialRecord = (id, basis, amount) => ({ externalRecordId: token(id), externalVersion: 1, state: 'active', recordType: 'accounting_entry', customerReference: token('customer'), jobReference: token('job'), estimateReference: token('estimate'), executionReference: null, projectReference: null, changeOrderReference: null, invoiceReference: null, paymentReference: null, collectionReference: null, accountingReference: token(id), recordState: 'posted', amountClaim: { status: 'recorded', amount, currency: 'USD', basis }, occurredAt: '2026-09-15T12:00:00.000Z', timeZone: 'America/New_York', evidenceClass: 'provider_recorded', providerEvidenceDigest: crypto.createHash('sha256').update('fictional-' + id + key).digest('hex'), sourceUpdatedAt: '2026-09-15T17:00:00.000Z' });
  await post(financialRoot + '/batches', { schemaVersion: 'm25-external-financial-evidence-v1', mode: 'historical_backfill', expectedConsentRevision: financialConsent.revision, expectedConsentDigest: financialConsent.digest, cursorBefore: null, cursorAfter: null, complete: true, records: [financialRecord('revenue', 'revenue', '1000.00'), financialRecord('cost', 'direct_cost', '400.00')], reason: 'Import local fictional coverage evidence.', confirmed: true, confirmationVersion: 'm25-external-financial-import-batch-v1' });
  const financialMatchRoot = '/api/v1/learning/external-business-sources/financial/' + financialSource;
  for (const id of ['revenue', 'cost']) {
    const matches = (await f.json(actor, financialMatchRoot + '/matches')).body.data;
    const financialTarget = matches.estimateTargets.find(row => row.targetId === estimateId), financialReference = matches.references.find(row => row.referenceKind === 'accounting_entry' && row.externalReference === token(id)); assert(financialTarget && financialReference);
    await post(financialMatchRoot + '/matches', { action: 'link', referenceKind: 'accounting_entry', externalReference: token(id), targetKind: 'estimate', targetId: estimateId, expectedRevision: 0, expectedDigest: 'none', expectedSourceDigest: financialReference.sourceDigest, expectedTargetDigest: financialTarget.digest, reason: 'Link exact fictional coverage evidence.', confirmed: true, confirmationVersion: 'm25-external-business-reference-match-v1' });
  }
  const financialOutcomeRoot = '/api/v1/learning/external-financial-outcome-sources/' + financialSource;
  const financialPurpose = (await post(financialOutcomeRoot + '/consent', { action: 'grant', expectedRevision: 0, expectedDigest: 'none', reason: 'Use reviewed fictional financial outcomes.', confirmed: true, confirmationVersion: 'm25-external-financial-outcome-consent-v1' })).consent;
  const financialObservation = (await post(financialOutcomeRoot + '/outcomes', { estimateId, expectedConsentRevision: financialPurpose.revision, expectedConsentDigest: financialPurpose.digest, reason: 'Record fictional coverage outcome.', confirmed: true, confirmationVersion: 'm25-external-financial-outcome-observation-v1' })).observation;
  const graphConsent = (await post('/api/v1/learning/job-outcome-graph/consent', { action: 'grant', expectedRevision: 0, expectedDigest: 'none',
    reason: 'Review explicit connected fictional outcomes.', confirmed: true, confirmationVersion: 'm25-job-outcome-graph-consent-v1' })).consent;
  const graphRoot = '/api/v1/learning/estimates/' + estimateId + '/job-outcome-graph';
  const graph = (await post(graphRoot, { expectedConsentRevision: graphConsent.revision, expectedConsentDigest: graphConsent.digest,
    nodes: [...projects.map(project => project.node), { nodeKind: 'external_financial', observationId: financialObservation.id, locator: { sourceKey: financialSource } }], reason: 'Connect exact current fictional scope outcome.', confirmed: true, confirmationVersion: 'm25-job-outcome-graph-v1' })).graph;
  const evaluation = (await post(graphRoot + '/evaluation', { expectedGraphRevision: graph.revision, expectedGraphDigest: graph.digest, requiredDomains: options.requiredDomains === undefined ? ['scope'] : options.requiredDomains,
    reason: 'Review exact fictional scope evidence coverage.', confirmed: true, confirmationVersion: 'm25-job-outcome-graph-evaluation-v1' })).evaluation;
  assert.equal(evaluation.fresh, true); if (projectSources === 1 && !options.requiredDomains) assert.equal(evaluation.evaluation.completeness.complete, true);
  return { estimateId, graphRoot, graphConsent, graph, evaluation, sourceKey: projects[0].sourceKey, projectReference: projects[0].projectReference, sourceConsent: projects[0].sourceConsent };
}
module.exports = { createStoredLearningEvaluation };
