(function (global) {
  'use strict';
  var doc = global.document, filters = doc.getElementById('regionalFilters'), results = doc.getElementById('regionalResults');
  if (!filters || !results) return;
  var status = doc.getElementById('regionalStatus'), refresh = doc.getElementById('regionalRefresh');
  // Namespace classification precedes loading/reading ANY private session or
  // navigation module. Express accepts case variants and a trailing slash.
  if (/^\/demo(?:\/|$)/i.test(global.location.pathname)) {
    doc.body.classList.add('rw-demo');
    doc.getElementById('regionalSettingsLink').href = '/demo/settings';
    doc.getElementById('regionalPermissionsLink').href = '/demo/permissions';
    doc.getElementById('regionalAccount').textContent = 'Public demo · private regional evidence unavailable';
    status.textContent = 'This isolated demo has no enterprise company, region or location authority. No paid session, private evidence or regional comparison is requested.';
    refresh.hidden = true; filters.hidden = results.hidden = true; return;
  }
  var api = global.NorthStarRegionalWorkspace, controller, session, active = true, loading = 0, markerAtLoad = null, lastCatalogue = null, lastReport = null;
  var form, inputs = {}, focusResult = false, poll;
  function node(tag, value, className) { var element = doc.createElement(tag); if (value !== undefined && value !== null) element.textContent = String(value); if (className) element.className = className; return element; }
  function note(parent, value) { parent.append(node('p', value, 'rw-note')); }
  function facts(parent, rows) { var list = node('dl', null, 'rw-facts'); rows.forEach(function (pair) { if (pair[1] === undefined || pair[1] === null) return; list.append(node('dt', pair[0]), node('dd', pair[1])); }); parent.append(list); }
  function button(parent, label, work) { var value = node('button', label); value.type = 'button'; value.addEventListener('click', work); parent.append(value); return value; }
  function marker() { var values = doc.cookie.split(';').map(function (value) { return value.trim(); }).filter(function (value) { return value.slice(0, value.indexOf('=')) === 'northstar_csrf'; }); if (values.length !== 1) return null; try { return decodeURIComponent(values[0].slice(values[0].indexOf('=') + 1)); } catch (_) { return null; } }
  function field(parent, label, placeholder) { var wrap = node('label', null, 'rw-field'), value = node('input'); value.type = 'text'; value.autocomplete = 'off'; value.spellcheck = false; if (placeholder) value.placeholder = placeholder; wrap.append(node('span', label), value); parent.append(wrap); return value; }
  function regionName(row) { return row.name + ' · ' + row.reference.id; }
  function renderFilters(data) {
    filters.replaceChildren(); filters.hidden = !data; inputs = {}; form = null;
    if (!data) return;
    var heading = node('h2', 'Comparison filters'); heading.id = 'regionalFiltersHeading'; filters.append(heading);
    note(filters, 'Choose 1–8 current regions on each side. Full references distinguish duplicate names. Inactive, revoked or changed mappings cannot be selected. Region membership never grants location access.');
    if (data.truncated) note(filters, 'This catalogue is bounded and partial. Additional authorized definitions were not returned. Nothing outside the returned choices is selected.');
    if (!data.regions.length) { note(filters, 'No authorized region definitions were returned. This is an empty catalogue, not evidence of zero operational activity. Ask your company owner to set up a current region, then refresh this page.'); return; }
    form = node('form'); form.noValidate = true;
    var grid = node('div', null, 'rw-grid'); form.append(grid);
    ['left', 'right'].forEach(function (side) {
      var group = node('fieldset'), title = side === 'left' ? 'Left comparison' : 'Right comparison'; group.append(node('legend', title)); grid.append(group);
      var checks = [];
      data.regions.forEach(function (row) {
        var label = node('label', null, 'rw-check'), check = node('input'); check.type = 'checkbox'; check.value = row.reference.id; check.disabled = !row.usable; check.dataset.unavailable = String(!row.usable);
        label.append(check, node('span', regionName(row) + ' · ' + row.state)); group.append(label); checks.push(check);
      });
      var from = field(group, 'From, inclusive (UTC, six fractional digits)', '2026-11-01T00:00:00.000000Z');
      var until = field(group, 'Until, exclusive (UTC, six fractional digits)', '2026-12-01T00:00:00.000000Z');
      var zone = field(group, 'Display time zone (exact IANA name)', 'UTC'); zone.value = 'UTC';
      inputs[side] = { checks: checks, from: from, until: until, zone: zone };
      note(group, 'Maximum 366 elapsed days; the upper bound must not be in the future. Display time zone groups source dates only. Business time zone is unavailable. Instants retain all six microsecond digits.');
    });
    var evidence = node('fieldset'); evidence.append(node('legend', 'Optional company learning context'));
    inputs.learning = field(evidence, 'Up to two exact authorized estimate UUIDs, separated by a comma', 'Leave empty to request no learning estimates');
    note(evidence, 'Use an estimate reference you are authorized to read. The server rechecks each reference. Learning and forecasts are company evidence and are not allocated to these regions.'); form.append(evidence);
    var actions = node('div', null, 'rw-actions'), submit = node('button', 'Compare current evidence'); submit.type = 'submit'; actions.append(submit); button(actions, 'Clear filters and results', function () { form.reset(); inputs.left.zone.value = inputs.right.zone.value = 'UTC'; controller.edit(); }); form.append(actions);
    ['input', 'change'].forEach(function (name) { form.addEventListener(name, function () { controller.edit(); }); });
    form.addEventListener('submit', function (event) {
      event.preventDefault(); var input = { learningEstimateIds: inputs.learning.value.trim() ? inputs.learning.value.split(',').map(function (value) { return value.trim(); }) : [] };
      ['left', 'right'].forEach(function (side) { var values = inputs[side]; input[side] = { regionIds: values.checks.filter(function (check) { return check.checked && !check.disabled; }).map(function (check) { return check.value; }), fromInclusive: values.from.value, untilExclusive: values.until.value, displayTimeZone: values.zone.value }; });
      focusResult = true; controller.query(input);
    }); filters.append(form);
  }
  var names = { registered_member_locations: 'Registered member locations', location_lifecycle_records: 'Location lifecycle records' };
  function metricText(metric) { return metric.state === 'available' ? metric.value + ' ' + metric.unit : metric.state === 'partial' && metric.knownValue !== null ? 'Partial · at least ' + metric.knownValue + ' known ' + metric.unit + '; total unavailable' : 'Unavailable · no measured value'; }
  function reportSide(parent, title, report) {
    var card = node('section', null, 'rw-card'); card.append(node('h3', title + ' · ' + report.state));
    facts(card, [['From inclusive (UTC)', report.window.fromInclusive], ['Until exclusive (UTC)', report.window.untilExclusive], ['Display time zone', report.time.displayTimeZone], ['Business time zone', 'Unavailable'], ['Member locations', metricText(report.metrics.registered_member_locations)], ['Lifecycle records', metricText(report.metrics.location_lifecycle_records)], ['Source coverage', report.coverage.uniqueRecordsScanned + ' scanned; ' + report.coverage.unscannedRecords + ' unscanned; budget 200'], ['Completeness', report.coverage.complete ? 'Complete for these pinned sources' : 'Partial or unavailable; missing evidence is unknown']]);
    note(card, 'Current regional membership over location history does not establish historical regional ownership. Locations and lifecycle records are different units; currency is not applicable.');
    var details = node('details'); details.append(node('summary', 'Pinned regional sources'));
    report.scope.regions.forEach(function (row) { note(details, 'Region ' + row.reference.id + ' · revision ' + row.pin.revision + ' · ' + row.state); details.append(node('p', 'Source ' + row.pin.id + ' · ' + row.pin.digest, 'rw-reference')); }); card.append(details);
    if (report.actions !== null) {
      var list = node('ul'); report.actions.forEach(function (row) { list.append(node('li', row.action + ': ' + (row.complete ? row.value : 'at least ' + row.knownValue) + ' records' + (row.complete ? '' : ' · partial'))); });
      var breakdown = node('details'); breakdown.append(node('summary', 'Lifecycle action and daily coverage'), list);
      if (!report.dailyLifecycleRecords.length) note(breakdown, report.breakdownCoverage.complete ? 'No lifecycle records in this interval within the complete pinned sources.' : 'No scanned records in this interval; unscanned dates are unknown.');
      report.dailyLifecycleRecords.forEach(function (row) { note(breakdown, row.day + ': ' + (row.complete ? row.value : 'at least ' + row.knownValue) + ' records' + (row.complete ? '' : ' · partial')); }); card.append(breakdown);
    }
    parent.append(card);
  }
  var reasons = {
    stored_evaluation_unavailable: 'No stored evaluation is available.', current_learning_consent_unavailable: 'Current learning consent is unavailable.',
    owning_learning_evidence_not_current: 'The owning learning evidence is stale.', owning_review_reports_missing_evidence: 'The owning review reports missing required evidence.',
    owning_review_reports_overlapping_evidence: 'The owning review reports conflicting evidence. No source was chosen.', owning_review_reports_missing_or_overlapping_evidence: 'The owning review reports missing and conflicting evidence.',
    stored_paid_journey_run_unavailable: 'No stored paid-journey forecast is available.', owning_forecast_evidence_not_current: 'The owning forecast evidence is stale.'
  };
  function renderReport(report) {
    results.replaceChildren(); results.hidden = !report; if (!report) return;
    var title = node('h2', 'Regional comparison'); title.id = 'regionalResultsHeading'; title.tabIndex = -1; results.append(title);
    note(results, 'Evidence observed for this request. Refresh or compare again to check current access and sources. Each leg scans at most 200 records; an exhausted scan remains partial.');
    var grid = node('div', null, 'rw-grid'); reportSide(grid, 'Left', report.actuals.left); reportSide(grid, 'Right', report.actuals.right); results.append(grid);
    Object.keys(names).forEach(function (key) { var metric = report.comparison.metrics[key]; facts(results, [[names[key] + ' · right minus left', metric.state === 'available' ? metric.rightMinusLeft + ' ' + metric.unit : 'Unavailable: incomplete or incomparable source basis']]); });
    note(results, 'Descriptive differences only. Overlapping memberships and repeated records are deduplicated within each side. The two sides are never added together. Different elapsed windows or display time zones cannot produce a lifecycle-count difference.');
    var learning = node('section', null, 'rw-card'); learning.append(node('h3', 'Company learning evidence'));
    if (!report.companyEvidence.learning.length) note(learning, 'No learning estimates were requested; this is not a measured empty learning history.');
    report.companyEvidence.learning.forEach(function (row) {
      learning.append(node('p', 'Estimate ' + row.reference.id, 'rw-reference')); note(learning, row.state + (row.reason ? ' · ' + (reasons[row.reason] || 'Owning evidence is unavailable at this request.') : ' · stored current owning review'));
      if (row.pin) learning.append(node('p', 'Stored review ' + row.pin.id + ' · revision ' + row.pin.revision + ' · ' + row.pin.digest, 'rw-reference'));
      if (row.evaluation) {
        facts(learning, [['Required domains', row.evaluation.completeness.requiredDomainCount], ['Covered required domains', row.evaluation.completeness.coveredRequiredDomainCount], ['Missing required domains', row.evaluation.completeness.missingRequiredDomainCount], ['Conflicting claim slots', row.evaluation.conflicts.count]]);
        row.evaluation.coverage.domains.forEach(function (domain) { note(learning, domain.domain + ' · ' + domain.status + (domain.required ? ' · required' : ' · optional')); });
      }
    });
    var comparison = report.companyEvidence.learningComparison;
    note(learning, comparison.state === 'available' ? 'The two current stored reviews have identical requirements. Their completeness verdicts are ' + (comparison.sameStoredCompletenessVerdict ? 'the same.' : 'different.') : 'Learning comparison unavailable: two current stored evaluations with identical requirements are required.');
    note(learning, 'This is stored evidence coverage, not causal or value comparison. Regional attribution is unavailable.'); results.append(learning);
    var forecast = report.companyEvidence.forecasting, forecastArea = node('section', null, 'rw-card'); forecastArea.append(node('h3', 'Company forecast and assumptions'));
    note(forecastArea, forecast.state + (forecast.reason ? ' · ' + (reasons[forecast.reason] || 'The owning forecast reader has no supported current output for this request.') : ' · stored owning forecast'));
    if (forecast.pin) forecastArea.append(node('p', 'Forecast run ' + forecast.pin.runId + ' · receipt ' + forecast.pin.receiptDigest, 'rw-reference'));
    if (forecast.forecast) {
      facts(forecastArea, [['Stored cutoff', forecast.forecast.cutoffAt], ['Horizon begins', forecast.forecast.horizon.startsAt], ['Horizon ends', forecast.forecast.horizon.endsAt]]);
      facts(forecastArea, [['Stored forecast: future human-approved commercial price decisions', forecast.forecast.output.value.amount + ' ' + forecast.forecast.output.unit.currency], ['Prediction', 'Deterministic point; empirical uncertainty interval unavailable']]);
      note(forecastArea, 'Stored supported commercial evidence only; no regional allocation, earned-revenue/cash/invoice/payment/collection measure, empirical calibration or live provider validation is established.');
    }
    note(forecastArea, 'Assumptions: unavailable. There is no separate authenticated assumption manifest. No new forecast was calculated, and actual regional counts cannot be reconciled with this company forecast.'); results.append(forecastArea);
    var locations = node('section', null, 'rw-card'); locations.append(node('h3', 'Authorized location handoffs'));
    var byId = new Map(); report.actuals.left.scope.locations.concat(report.actuals.right.scope.locations).forEach(function (row) { byId.set(row.reference.id, row); });
    if (!byId.size) note(locations, 'No available authorized location sources were returned for this comparison. This does not measure other locations.');
    Array.from(byId.values()).sort(function (a, b) { return a.reference.id.localeCompare(b.reference.id); }).forEach(function (row) {
      var card = node('article', null, 'rw-card'); card.append(node('p', 'Registered location ' + row.reference.id, 'rw-reference')); note(card, 'Revision ' + row.pin.revision + ' · ' + (row.complete ? 'complete pinned scan' : 'partial pinned scan'));
      var actions = node('div', null, 'rw-actions'); button(actions, 'Read this location in both windows', function () { focusResult = true; controller.drilldown(row.reference.id); });
      var link = node('a', 'Open current location review in Settings'); link.href = api.handoff(row); link.tabIndex = 0; actions.append(link); card.append(actions); locations.append(card);
    }); results.append(locations);
    report.drilldowns.forEach(function (row) {
      var area = node('section', null, 'rw-card'); area.append(node('h3', 'Location lifecycle drilldown · ' + row.state)); area.append(node('p', row.reference.id, 'rw-reference'));
      note(area, 'Known source records from both bounded scans, deduplicated. Window flags use exact timestamps and authorized leg membership, even when a leg did not scan this record. Partial scans remain partial.');
      var list = node('ol'); row.records.forEach(function (record) { list.append(node('li', 'Revision ' + record.pin.revision + ' · ' + record.action + ' · ' + record.recordedAt + ' · left: ' + (record.inLeftWindow ? 'inside' : 'outside') + ' · right: ' + (record.inRightWindow ? 'inside' : 'outside'))); }); area.append(list); if (!row.records.length) note(area, 'No known scanned rows; this is not a claim of no historical records.'); results.append(area);
    });
    var observations = node('details'); observations.append(node('summary', 'Source observation boundaries and exact result identity'));
    facts(observations, [['Regional / learning collected', report.observation.regionalAndLearning.collectedAt], ['Regional / learning validated', report.observation.regionalAndLearning.validatedAt], ['Forecast collected', report.observation.forecasting.collectedAt], ['Forecast validated', report.observation.forecasting.validatedAt], ['Facts digest', report.factsDigest]]);
    note(observations, 'Regional/learning uses a final fresh repeatable-read read-only snapshot. Forecasting uses separate owning read-committed read-only observations. This is not one atomic cross-domain snapshot or an all-commits-through timestamp. Digests and links are not access grants.'); results.append(observations);
    if (focusResult) { focusResult = false; title.focus(); }
  }
  function render(state) {
    var messages = { idle: 'Evidence cleared. Refresh current access to continue.', loading: 'Checking current company, session and authorized region definitions…', ready: 'Choose exact current regions and intervals, then compare.', empty: 'No authorized region definitions were returned.', querying: 'Reading and revalidating selected evidence. Previous results have been cleared.', result: 'Comparison observed. Inspect each source and its coverage below.', invalid: 'Check the exact region selections, UUIDs, UTC instants and time zone. No comparison is displayed.', denied: 'Access denied or session changed. Previous private evidence has been cleared. Sign in or refresh after access is restored.', stale: 'Selected authority or source is no longer current. Refresh and select the current sources again.', unavailable: 'Current evidence could not be verified. Refresh to try again; no missing value is treated as zero.' };
    status.textContent = messages[state.phase] || messages.unavailable; doc.getElementById('regionalAccount').textContent = state.account ? state.account.organization.name + ' · fixed role: ' + state.account.membership.role : 'No current company evidence displayed.';
    doc.getElementById('regionalCompany').textContent = state.account ? 'Company ' + state.account.organization.id + ' · actor ' + state.account.user.id : '';
    if (lastCatalogue !== state.catalogue) { lastCatalogue = state.catalogue; renderFilters(state.catalogue); }
    if (lastReport !== state.report) { lastReport = state.report; renderReport(state.report); }
    var busy = ['loading', 'querying'].includes(state.phase); filters.setAttribute('aria-busy', String(busy)); results.setAttribute('aria-busy', String(busy));
    filters.querySelectorAll('input,button').forEach(function (value) { value.disabled = busy || value.dataset.unavailable === 'true'; });
    if (!busy && focusResult && state.phase !== 'result') { focusResult = false; status.tabIndex = -1; status.focus(); }
  }
  function script(path) { return new Promise(function (resolve, reject) { var element = doc.createElement('script'), timer = setTimeout(function () { reject(new Error('Workspace module deadline')); }, api.DEADLINE); element.src = path; element.onload = function () { clearTimeout(timer); resolve(); }; element.onerror = function () { clearTimeout(timer); reject(new Error('Workspace module unavailable')); }; doc.head.append(element); }); }
  async function load(force) {
    if (!active || !controller) return; var token = ++loading, startingMarker = marker(), timer; controller.invalidate(); markerAtLoad = startingMarker;
    try {
      await Promise.race([session.load(force !== false), new Promise(function (_, reject) { timer = setTimeout(function () { reject(new Error('Current account deadline')); }, api.DEADLINE); })]);
      if (active && token === loading && startingMarker === marker() && doc.visibilityState !== 'hidden') await controller.load();
    } catch (_) { if (active && token === loading) { controller.invalidate(); status.textContent = 'Current access is unavailable. Sign in or refresh to try again.'; } } finally { clearTimeout(timer); }
  }
  async function start() {
    try {
      await script('/js/auth-session.js'); if (!active) return; session = global.NorthStarAccountSession; if (!session) throw new Error('Session module unavailable');
      controller = api.createController({ fetch: session.fetch, getAccount: session.getAccount, getSessionMarker: marker, onChange: render });
      await script('/js/command-center-contract.js?v=demo-nav-11-20260915'); await script('/js/nav-component.js?v=demo-nav-11-20260915');
      if (!active) return; global.NavComponent?.init('regional'); refresh.addEventListener('click', function () { load(); });
      global.addEventListener('northstar:account', function () { controller.invalidate(); });
      global.addEventListener('northstar:auth-generation', function () { loading++; controller.invalidate(); });
      poll = setInterval(function () { if (active && markerAtLoad !== marker()) { markerAtLoad = marker(); loading++; controller.invalidate(); } }, 500);
      load(false);
    } catch (_) { status.textContent = 'Workspace modules are unavailable. Reload this page to recover.'; }
  }
  global.addEventListener('pagehide', function () { active = false; loading++; controller?.invalidate(); });
  global.addEventListener('pageshow', function (event) { active = true; if (event.persisted) load(); });
  doc.addEventListener('visibilitychange', function () { if (doc.visibilityState === 'hidden') { loading++; controller?.invalidate(); } else if (active) load(); });
  global.addEventListener('unload', function () { clearInterval(poll); controller?.destroy(); });
  start();
})(window);
