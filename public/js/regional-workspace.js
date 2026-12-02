(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NorthStarRegionalWorkspace = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  var CONTRACT = 'northstar.enterprise.regional-explanations.v1', READ = 'northstar.enterprise.regional-read.v1';
  var DEADLINE = 15000, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, HASH = /^[0-9a-f]{64}$/;
  function invalid() { throw new Error('Current regional evidence unavailable'); }
  function copy(value) { return JSON.parse(JSON.stringify(value)); }
  function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
  function id(value) { if (typeof value !== 'string' || !UUID.test(value)) return invalid(); return value; }
  function hash(value) { if (typeof value !== 'string' || !HASH.test(value)) return invalid(); return value; }
  function integer(value, max) { if (!Number.isSafeInteger(value) || value < 0 || value > max) return invalid(); return value; }
  function pin(value) { if (!value || !value.revision) return invalid(); return { id: id(value.id), revision: integer(value.revision, 2147483647), digest: hash(value.digest) }; }
  function same(a, b) {
    function stable(value) { if (!value || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'; return '{' + Object.keys(value).sort().map(function (key) { return JSON.stringify(key) + ':' + stable(value[key]); }).join(',') + '}'; }
    return stable(a) === stable(b);
  }
  function text(value, max) { if (typeof value !== 'string' || !value || [...value].length > max || /[\u0000-\u001f\u007f]/.test(value)) return invalid(); return value; }
  function instant(value) {
    if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(value) || value.startsWith('0000-')) return invalid();
    var whole = value.slice(0, 19), millis = Date.parse(whole + '.000Z');
    if (!Number.isFinite(millis) || new Date(millis).toISOString() !== whole + '.000Z') return invalid();
    return BigInt(millis) * 1000n + BigInt(value.slice(20, 26));
  }
  function identity(account) {
    if (!account || account.mode === 'demo' || account.user?.status !== 'active' || account.membership?.status !== 'active' || !['owner', 'admin', 'member', 'viewer'].includes(account.membership.role)) return invalid();
    return [id(account.user.id), id(account.organization?.id), id(account.membership.id), account.membership.role].join(':');
  }
  function reference(value, kind, company) {
    if (!value || value.kind !== kind || value.organizationId !== company) return invalid();
    return { kind: kind, organizationId: id(company), id: id(value.id) };
  }
  function catalogue(raw, account) {
    identity(account);
    if (!raw || raw.contract !== 'northstar.enterprise.region-definitions.v1' || raw.grantsAccess !== false || raw.operationalScopeChanged !== false || raw.overlapRule !== 'allow_same_company' || !Array.isArray(raw.regions) || raw.regions.length > 100 || typeof raw.truncated !== 'boolean') return invalid();
    hash(raw.authority?.binding); integer(raw.total, 2147483647);
    if (raw.regions.length !== Math.min(raw.total, 100) || raw.truncated !== (raw.total > raw.regions.length)) return invalid();
    var seen = new Set(), company = account.organization.id;
    return freeze({ truncated: raw.truncated, regions: raw.regions.map(function (row) {
      var ref = reference(row.reference, 'region_identity', company);
      if (row.regionId !== ref.id || seen.has(ref.id) || !['active', 'inactive', 'revoked'].includes(row.declaredState) || !['active', 'inactive', 'revoked', 'unavailable'].includes(row.effectiveState) || typeof row.sourceCurrent !== 'boolean' || row.evaluation !== 'current_snapshot' || row.grantsAccess !== false || row.operationalScopeChanged !== false || row.effectiveState !== (row.declaredState === 'active' && !row.sourceCurrent ? 'unavailable' : row.declaredState)) return invalid();
      seen.add(ref.id);
      if (!Array.isArray(row.definition?.locations) || row.definition.locations.length > 128 || row.definition.overlapRule !== 'allow_same_company') return invalid();
      // No location count/name is projected from an inactive or stale mapping.
      return { reference: ref, pin: pin(row.pin), name: text(row.definition.name, 160), state: row.effectiveState,
        usable: row.effectiveState === 'active' && row.sourceCurrent === true };
    }) });
  }
  function buildRequest(input, data, account) {
    identity(account);
    if (!['owner', 'admin'].includes(account.membership.role) || !data || !input) return invalid();
    function leg(value) {
      if (!value || !Array.isArray(value.regionIds) || value.regionIds.length < 1 || value.regionIds.length > 8 || new Set(value.regionIds).size !== value.regionIds.length) return invalid();
      var from = instant(value.fromInclusive), until = instant(value.untilExclusive);
      if (until <= from || until - from > 366n * 86400n * 1000000n) return invalid();
      var zone = text(value.displayTimeZone, 100);
      if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)*$/.test(zone) || new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone !== zone) return invalid();
      return { contract: READ, regions: value.regionIds.slice().sort().map(function (key) {
        var row = data.regions.find(function (row) { return row.reference.id === id(key); });
        if (!row || !row.usable) return invalid(); return { reference: row.reference, pin: row.pin };
      }), window: { fromInclusive: value.fromInclusive, untilExclusive: value.untilExclusive }, displayTimeZone: zone };
    }
    var estimates = input.learningEstimateIds || [];
    if (!Array.isArray(estimates) || estimates.length > 2 || new Set(estimates).size !== estimates.length) return invalid();
    return freeze(copy({ contract: CONTRACT, left: leg(input.left), right: leg(input.right),
      learningEstimates: estimates.slice().sort().map(function (value) { return { reference: { kind: 'estimate_identity', organizationId: account.organization.id, id: id(value) } }; }),
      forecast: 'current_paid_journey', drilldowns: [] }));
  }
  function validateReport(raw, request, company) {
    if (!raw || raw.contract !== CONTRACT || raw.grantsAccess !== false || raw.operationalScopeChanged !== false || raw.effectsExecuted !== false) return invalid();
    hash(raw.factsDigest);
    if (raw.observation?.atomicCrossDomainSnapshotEstablished !== false || raw.observation.clocksAreCommitCutoffs !== false || raw.observation.continuousAuthorizationOrCancellationClaimed !== false || raw.observation.regionalAndLearning?.sourcePinsRevalidated !== true || raw.observation.forecasting?.availabilityRechecked !== true) return invalid();
    [raw.observation.regionalAndLearning, raw.observation.forecasting].forEach(function (source) { instant(source.collectedAt); instant(source.validatedAt); });
    ['left', 'right'].forEach(function (side) {
      var report = raw.actuals?.[side], selected = request[side];
      if (!report || report.contract !== READ || !['available', 'partial', 'unavailable'].includes(report.state) || report.scope?.organizationId !== company || !Array.isArray(report.scope.regions) || !Array.isArray(report.scope.locations) || report.scope.locations.length > 128 || report.grantsAccess !== false || report.operationalScopeChanged !== false || report.effectsExecuted !== false) return invalid();
      if (!same(report.window && { fromInclusive: report.window.fromInclusive, untilExclusive: report.window.untilExclusive }, selected.window) || report.time?.displayTimeZone !== selected.displayTimeZone || report.window.rule !== 'half_open_utc_microseconds') return invalid();
      if (!same(report.scope.regions.map(function (r) { return { reference: reference(r.reference, 'region_identity', company), pin: pin(r.pin) }; }), selected.regions)) return invalid();
      var seen = new Set();
      report.scope.locations.forEach(function (row) { var ref = reference(row.reference, 'location_identity', company); if (seen.has(ref.id) || typeof row.complete !== 'boolean') return invalid(); seen.add(ref.id); pin(row.pin); integer(row.sourceRecords, 2147483647); integer(row.scannedRecords, 200); });
      ['registered_member_locations', 'location_lifecycle_records'].forEach(function (key) {
        var metric = report.metrics?.[key];
        if (!metric || !['available', 'partial', 'unavailable'].includes(metric.state) || typeof metric.complete !== 'boolean' || metric.currency?.state !== 'not_applicable' || metric.currency.code !== null || metric.unit !== (key === 'registered_member_locations' ? 'locations' : 'records')) return invalid();
        if (metric.state === 'available') { if (!metric.complete) return invalid(); integer(metric.value, 2147483647); }
        else if (metric.value !== null || metric.complete) return invalid();
        if (metric.knownValue !== null) integer(metric.knownValue, 2147483647);
      });
      var coverage = report.coverage;
      if (!coverage || typeof coverage.complete !== 'boolean' || coverage.recordBudget !== 200 || !Array.isArray(coverage.scannedRecordPins)) return invalid();
      ['requestedRegions', 'availableRegions', 'unavailableRegions', 'sourceRecordTotalForAvailableLocations', 'uniqueRecordsScanned', 'unscannedRecords'].forEach(function (key) { integer(coverage[key], Number.MAX_SAFE_INTEGER); });
      if (coverage.uniqueRecordsScanned > 200 || coverage.sourceRecordTotalForAvailableLocations !== coverage.uniqueRecordsScanned + coverage.unscannedRecords || coverage.requestedRegions !== selected.regions.length || coverage.availableRegions + coverage.unavailableRegions !== coverage.requestedRegions || coverage.complete !== (report.state === 'available')) return invalid();
      if (!report.breakdownCoverage || typeof report.breakdownCoverage.complete !== 'boolean' || report.breakdownCoverage.complete !== coverage.complete) return invalid();
      ['actions', 'dailyLifecycleRecords'].forEach(function (key) {
        var rows = report[key]; if (report.state === 'unavailable') { if (rows !== null) return invalid(); return; }
        if (!Array.isArray(rows) || rows.length > 400) return invalid();
        rows.forEach(function (row) { if (row.complete !== coverage.complete || row.unit !== 'records') return invalid(); integer(row.knownValue, 200); if (row.complete) integer(row.value, 200); else if (row.value !== null) return invalid();
          if (key === 'actions' ? !['create', 'activate', 'deactivate', 'rename', 'correct', 'relocate', 'transfer'].includes(row.action) : !/^\d{4}-\d{2}-\d{2}$/.test(row.day || '')) return invalid(); });
      });
    });
    ['registered_member_locations', 'location_lifecycle_records'].forEach(function (key) {
      var metric = raw.comparison?.metrics?.[key];
      if (!metric || !['available', 'unavailable'].includes(metric.state) || metric.interpretation !== 'descriptive_difference_only' || metric.causalityEstablished !== false) return invalid();
      if (metric.state === 'available') { integer(metric.left, 2147483647); integer(metric.right, 2147483647); if (metric.rightMinusLeft !== metric.right - metric.left) return invalid(); }
      else if (metric.left !== null || metric.right !== null || metric.rightMinusLeft !== null) return invalid();
    });
    if (raw.comparison.totalsAcrossSidesAdded !== false || raw.comparison.combinedTotal !== null || raw.companyEvidence?.regionalAllocationPerformed !== false || !Array.isArray(raw.companyEvidence.learning) || raw.companyEvidence.learning.length !== request.learningEstimates.length) return invalid();
    if (!raw.companyEvidence.learningComparison || !['available', 'unavailable'].includes(raw.companyEvidence.learningComparison.state) || raw.companyEvidence.learningComparison.causalOrValueComparison !== false) return invalid();
    if (raw.companyEvidence.learningComparison.state === 'available' && (raw.companyEvidence.learningComparison.sameReviewRequirements !== true || typeof raw.companyEvidence.learningComparison.sameStoredCompletenessVerdict !== 'boolean')) return invalid();
    raw.companyEvidence.learning.forEach(function (row, i) {
      reference(row.reference, 'estimate_identity', company);
      if (!same(row.reference, request.learningEstimates[i].reference) || !['available', 'insufficient', 'stale', 'unavailable'].includes(row.state) || row.regionalAttribution !== 'unavailable' || row.causalityEstablished !== false || row.valuesReconciled !== false) return invalid();
      if (row.pin !== null) { pin(row.pin); id(row.pin.graphId); integer(row.pin.graphRevision, 2147483647); }
      if (row.evaluation !== null) {
        if (!['available', 'insufficient'].includes(row.state) || !row.evaluation.completeness || !Array.isArray(row.evaluation.coverage?.domains) || row.evaluation.coverage.domains.length !== 7 || !Array.isArray(row.evaluation.conflicts?.items)) return invalid();
        ['requiredDomainCount', 'coveredRequiredDomainCount', 'missingRequiredDomainCount'].forEach(function (key) { integer(row.evaluation.completeness[key], 7); }); integer(row.evaluation.conflicts.count, 100);
        row.evaluation.coverage.domains.forEach(function (domain, index) { if (domain.domain !== ['labor', 'travel', 'equipment', 'materials', 'customer', 'scope', 'financial'][index] || !['missing', 'not_required', 'needs_review', 'covered'].includes(domain.status) || typeof domain.required !== 'boolean') return invalid(); });
      } else if (row.state === 'available') return invalid();
    });
    var forecast = raw.companyEvidence.forecasting;
    if (!forecast || !['available', 'insufficient', 'stale', 'unavailable'].includes(forecast.state) || forecast.regionalAttribution !== 'unavailable' || forecast.forecastRecalculated !== false || forecast.automaticActionAuthorized !== false || forecast.causalityEstablished !== false || forecast.assumptions?.state !== 'unavailable') return invalid();
    if (forecast.forecast !== null) {
      var value = forecast.forecast;
      if (forecast.state !== 'available' || !value.horizon || typeof value.cutoffAt !== 'string' || typeof value.horizon.startsAt !== 'string' || typeof value.horizon.endsAt !== 'string' || value.target?.key !== 'revenue.approved_price_flow' || value.target.semantic !== 'future_human_approved_commercial_price_decisions' || value.output?.predictionKind !== 'deterministic_point' || value.output.unit?.key !== 'money' || !/^[A-Z]{3}$/.test(value.output.unit.currency || '') || !/^(?:0|[1-9][0-9]{0,14})\.[0-9]{2}$/.test(value.output.value?.amount || '')) return invalid();
    }
    else if (forecast.state === 'available') return invalid();
    if (forecast.pin !== null) { id(forecast.pin.runId); hash(forecast.pin.receiptDigest); }
    if (!Array.isArray(raw.drilldowns) || raw.drilldowns.length !== request.drilldowns.length) return invalid();
    raw.drilldowns.forEach(function (row, index) {
      if (!same(reference(row.reference, 'location_identity', company), request.drilldowns[index].reference) || !same(pin(row.pin), request.drilldowns[index].pin) || !['available', 'partial'].includes(row.state) || !Array.isArray(row.records) || row.records.length > 400 || row.operatingRecordsAdopted !== false || row.historicalRegionalOwnershipEstablished !== false) return invalid();
      row.records.forEach(function (record) { pin(record.pin); instant(record.recordedAt); if (!['create', 'activate', 'deactivate', 'rename', 'correct', 'relocate', 'transfer'].includes(record.action) || typeof record.inLeftWindow !== 'boolean' || typeof record.inRightWindow !== 'boolean') return invalid(); });
    });
    return freeze(copy(raw));
  }
  function handoff(row) {
    return '/dashboard/settings#location-review=' + encodeURIComponent([id(row.reference.organizationId), id(row.reference.id), pin(row.pin).id, row.pin.revision, hash(row.pin.digest)].join(':'));
  }
  function createController(options) {
    var alive = true, generation = 0, pending = new Set(), requestBody = null, loadedCapture = null;
    var state = freeze({ phase: 'idle', account: null, catalogue: null, report: null });
    var timeout = options.requestTimeoutMs === undefined ? DEADLINE : options.requestTimeoutMs;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > DEADLINE) return invalid();
    function publish(patch) { state = freeze(Object.assign({}, state, patch)); if (alive && options.onChange) options.onChange(state); return state; }
    function cancel() { pending.forEach(function (stop) { stop(); }); pending.clear(); }
    function begin(phase, clear) { generation++; cancel(); if (clear) loadedCapture = null; return publish({ phase: phase, report: null, ...(clear ? { account: null, catalogue: null } : {}) }); }
    function capture() { var marker = options.getSessionMarker(); if (typeof marker !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(marker)) return invalid(); return { account: identity(options.getAccount()), marker: marker }; }
    function valid(token, captured) { return alive && token === generation && captured.account === identity(options.getAccount()) && captured.marker === options.getSessionMarker(); }
    async function read(token, captured, path, body, accountEnvelope) {
      var abort = new AbortController(), rejectWait;
      var stopped = new Promise(function (_, reject) { rejectWait = reject; });
      function stop() { abort.abort(); rejectWait(new Error('Regional request ended')); }
      var timer = setTimeout(stop, timeout); pending.add(stop);
      try {
        return await Promise.race([stopped, (async function () {
          var response = await options.fetch(path, { method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal: abort.signal,
            headers: body ? { 'Content-Type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
          if (!valid(token, captured)) return invalid();
          if (!response.ok) throw Object.assign(new Error('Regional request unavailable'), { status: response.status });
          var envelope = await response.json(); if (!valid(token, captured)) return invalid();
          if (accountEnvelope) { if (identity(envelope?.account) !== captured.account) return invalid(); return envelope.account; }
          if (envelope?.success !== true || !envelope.data) return invalid(); return envelope.data;
        })()]);
      } finally { clearTimeout(timer); pending.delete(stop); }
    }
    function failed(token, error) {
      if (!alive || token !== generation) return state;
      generation++; cancel(); requestBody = null; loadedCapture = null;
      return publish({ phase: [401, 403].includes(error?.status) ? 'denied' : [404, 409].includes(error?.status) ? 'stale' : error?.status === 400 ? 'invalid' : 'unavailable', account: null, catalogue: null, report: null });
    }
    async function load() {
      begin('loading', true); var token = generation; requestBody = null;
      try {
        var captured = capture(), account = await read(token, captured, '/api/auth/me', null, true);
        if (!['owner', 'admin'].includes(account.membership.role)) throw Object.assign(new Error('Regional access denied'), { status: 403 });
        var data = catalogue(await read(token, captured, '/api/enterprise/regions'), account);
        await read(token, captured, '/api/auth/me', null, true);
        if (!valid(token, captured)) return state; loadedCapture = captured;
        return publish({ phase: data.regions.length ? 'ready' : 'empty', account: copy(account), catalogue: data });
      } catch (error) { return failed(token, error); }
    }
    async function query(input, drilldown) {
      var account = state.account, data = state.catalogue, previousReport = state.report;
      var body;
      // Authority loss is separate from a correctable filter error. Even if a
      // mount event was missed, no old company/region names may remain visible.
      try { if (!account || !data || !loadedCapture || !valid(generation, loadedCapture) || identity(account) !== identity(options.getAccount())) return invalid(); }
      catch (_) { return failed(generation, { status: 403 }); }
      try {
        if (drilldown) {
          if (!requestBody || !previousReport) return invalid();
          var rows = previousReport.actuals.left.scope.locations.concat(previousReport.actuals.right.scope.locations).filter(function (row) { return row.reference.id === id(drilldown); });
          if (!rows.length || rows.some(function (row) { return !same(row.pin, rows[0].pin); })) return invalid();
          body = Object.assign({}, copy(requestBody), { drilldowns: [{ reference: rows[0].reference, pin: rows[0].pin }] });
        } else body = buildRequest(input, data, account);
      } catch (_) { begin('invalid', false); requestBody = null; return state; }
      begin('querying', false); var token = generation;
      try {
        var captured = capture(); await read(token, captured, '/api/auth/me', null, true);
        var report = validateReport(await read(token, captured, '/api/enterprise/regional/explanations', body), body, account.organization.id);
        var fresh = catalogue(await read(token, captured, '/api/enterprise/regions'), account);
        body.left.regions.concat(body.right.regions).forEach(function (selected) {
          var current = fresh.regions.find(function (row) { return row.reference.id === selected.reference.id; });
          if (!current || !current.usable || !same(current.pin, selected.pin)) throw Object.assign(new Error('Current region changed'), { status: 409 });
        });
        await read(token, captured, '/api/auth/me', null, true);
        if (!valid(token, captured)) return state; requestBody = freeze(copy(body));
        return publish({ phase: 'result', report: report });
      } catch (error) { return failed(token, error); }
    }
    return Object.freeze({ load: load, query: query, drilldown: function (value) { return query(null, value); }, getState: function () { return state; },
      edit: function () { requestBody = null; return begin(state.catalogue ? 'ready' : 'idle', false); },
      invalidate: function () { requestBody = null; return begin('idle', true); },
      destroy: function () { generation++; cancel(); requestBody = null; loadedCapture = null; alive = false; state = freeze({ phase: 'idle', account: null, catalogue: null, report: null }); return state; } });
  }
  return Object.freeze({ CONTRACT: CONTRACT, DEADLINE: DEADLINE, identity: identity, instant: instant, catalogue: catalogue,
    buildRequest: buildRequest, validateReport: validateReport, handoff: handoff, createController: createController });
});
