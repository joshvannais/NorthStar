(function (global) {
  'use strict';
  var doc = global.document, workspace = doc.getElementById('permissionsWorkspace'); if (!workspace) return;
  var status = doc.getElementById('permissionsStatus'), reviewArea = doc.getElementById('permissionsReview'), historyArea = doc.getElementById('permissionsHistory');
  // Express accepts case variants and a trailing slash for the mounted shell.
  // Classify the segment-bounded account-free namespace BEFORE even reading
  // private client globals, rather than treating a noncanonical spelling as paid.
  var demo = /^\/demo(?:\/|$)/i.test(global.location.pathname);
  doc.getElementById('permissionsRegionalLink').href = demo ? '/demo/regional' : '/dashboard/regional';
  doc.getElementById('permissionsSettingsLink').href = demo ? '/demo/settings' : '/dashboard/settings'; doc.getElementById('permissionsTeamLink').href = demo ? '/demo/team' : '/dashboard/team';
  if (demo) {
    doc.body.classList.add('pa-demo');
    doc.getElementById('permissionsAccount').textContent = 'Public demo · private permissions administration unavailable';
    doc.getElementById('permissionsCompany').textContent = '';
    status.textContent = 'The isolated public demo has no paid account, enterprise membership or assurance authority. This shared page does not read or change private roles, assignments, sessions or policies.';
    workspace.replaceChildren(); reviewArea.replaceChildren(); historyArea.replaceChildren();
    workspace.hidden = true; reviewArea.hidden = true; historyArea.hidden = true;
    doc.getElementById('permissionsRefresh').hidden = true; doc.querySelector('.pa-sections').hidden = true; return;
  }
  var api = global.NorthStarPermissionsAdmin, session = global.NorthStarAccountSession; if (!api || !session) return;
  var lastData = null, controller, active = true, markerAtLoad = null, reviewTimer = null, sequence = 0, loadGeneration = 0;
  function node(tag, text, className) { var value = doc.createElement(tag); if (text !== undefined && text !== null) value.textContent = String(text); if (className) value.className = className; return value; }
  function button(text, work) { var value = node('button', text); value.type = 'button'; value.addEventListener('click', work); return value; }
  function marker() { var values = doc.cookie.split(';').map(function (part) { return part.trim(); }).filter(function (part) { return part.slice(0, part.indexOf('=')) === 'northstar_csrf'; }); if (values.length !== 1) return null; try { return decodeURIComponent(values[0].slice(values[0].indexOf('=') + 1)); } catch (_) { return null; } }
  function facts(parent, rows) { var list = node('dl', null, 'pa-facts'); rows.forEach(function (pair) { if (pair[1] === undefined || pair[1] === null) return; list.append(node('dt', pair[0]), node('dd', pair[1])); }); parent.append(list); }
  function reference(parent, text) { parent.append(node('p', text, 'pa-reference')); }
  function message(parent, text) { parent.append(node('p', text, 'pa-note')); }
  function section(id, title, note) { var value = node('section', null, 'pa-panel'); value.id = id; var heading = node('h2', title); heading.id = id + 'Heading'; value.setAttribute('aria-labelledby', heading.id); value.append(heading); message(value, note); workspace.append(value); return value; }
  function field(form, label, type, value, full) {
    var wrapper = node('div', null, 'pa-field' + (full ? ' pa-full' : '')), control = node(type === 'textarea' ? 'textarea' : type === 'select' ? 'select' : 'input'), name = 'pa-field-' + (++sequence);
    if (!['textarea', 'select'].includes(type)) control.type = type || 'text'; control.id = name;
    var caption = node('label', label); caption.htmlFor = name; wrapper.append(caption, control); form.append(wrapper);
    if (value !== undefined && value !== null) control.value = value;
    return control;
  }
  function choice(select, value, text) { var option = node('option', text); option.value = value; select.append(option); }
  function check(parent, text, value) { var label = node('label', null, 'pa-check'), control = node('input'); control.type = 'checkbox'; control.value = value || ''; label.append(control, node('span', text)); parent.append(label); return control; }
  function operationName(requirement) {
    var operation = requirement.operation;
    if (operation.path === '/api/enterprise/context') return 'Read company location choices';
    if (operation.path.includes('context/resolve')) return 'Resolve an explicitly selected location';
    if (operation.path.endsWith('/history')) return 'Read registered location history';
    if (operation.method === 'GET') return 'Read registered locations';
    return (operation.path.endsWith('/preview') ? 'Preview ' : 'Commit ') + operation.action + ' location change';
  }
  function requirements(parent, rows, title, preselected) {
    var set = node('fieldset', null, 'pa-full'), controls = []; set.append(node('legend', title));
    rows.forEach(function (item, index) { var input = check(set, operationName(item) + ' · ' + item.capability.resource + '.' + item.capability.action + ' · ' + item.scope, String(index)); input.checked = Boolean(preselected?.includes(index)); controls.push(input); }); parent.append(set);
    var read = function () { return controls.flatMap(function (input, index) { return input.checked ? [index] : []; }); }; read.controls = controls; return read;
  }
  function newForm(parent, name, kind, read) {
    var form = node('form', null, 'pa-form'); form.setAttribute('aria-label', name); parent.append(form);
    var reason = field(form, 'Reason for this reviewed change', 'textarea', '', true); reason.required = true; reason.maxLength = 2000;
    var actions = node('div', null, 'pa-actions pa-full'), preview = node('button', 'Review consequences'); preview.type = 'submit'; actions.append(preview); form.append(actions);
    form.addEventListener('input', function () { controller.edit(); }); form.addEventListener('change', function () { controller.edit(); });
    form.addEventListener('submit', function (event) { event.preventDefault(); if (!form.reportValidity()) return; try { controller.preview(kind, Object.assign(read(), { reason: reason.value })); } catch (_) { status.textContent = 'Select exact current evidence and complete every required field before review.'; } });
    return { form: form, reason: reason, actions: actions, finish: function () { form.append(reason.closest('.pa-field'), actions); } };
  }
  function selectedText(parent, select, rows, key, label) {
    var full = node('p', '', 'pa-reference'); parent.append(full);
    function show() { var item = rows.find(function (row) { return row[key] === select.value; }); full.textContent = item ? label(item) : 'No current record selected.'; }
    select.addEventListener('change', show); show();
  }
  function pinText(value) { return value ? 'revision ' + value.revision + ' · ' + value.id + ' · digest ' + value.digest : 'No history yet'; }
  function scopeText(scope) { return scope?.kind === 'company' ? 'Company administrative scope' : scope?.kind === 'locations' ? 'Registered locations: ' + scope.locationIds.join(', ') : 'Scope unavailable'; }
  function proposalSummary(parent, proposal) {
    if (!proposal) return;
    facts(parent, [['Issuer assignment', proposal.issuerAssignment?.assignmentId], ['Recipient', proposal.recipient?.actorUserId], ['Recipient membership', proposal.recipient?.membershipId], ['Recipient assignment', proposal.recipient?.assignmentId],
      ['Required distinct approvals', proposal.threshold], ['Scope', scopeText(proposal.scope)], ['Expiry (UTC)', proposal.expiresAt], ['Operation', proposal.operation?.method + ' ' + proposal.operation?.path + ' · ' + proposal.operation?.action]]);
    (proposal.approvers || []).forEach(function (person) { reference(parent, 'Eligible approver ' + person.actorUserId + ' · membership ' + person.membershipId + ' · assignment ' + person.assignmentId); });
    // The accepted ticket stores only the typed location lifecycle request,
    // never an adapter assertion or credential. Text rendering preserves its
    // exact reviewed source/target pins without interpreting it as HTML.
    var details = node('details'), content = node('pre', JSON.stringify(proposal.request, null, 2), 'pa-reference'); details.append(node('summary', 'Exact original location request and source pins'), content); parent.append(details);
  }
  function record(parent, item, kind) {
    var title = item.definition?.name || item.assignmentId || item.delegationId || item.action || 'Policy revision';
    parent.append(node('h3', title));
    reference(parent, item.roleId || item.assignmentId || item.delegationId || item.subjectUserId || item.pin?.id || 'Proposed definition');
    facts(parent, [['State', item.state], ['Action', item.action], ['Definition version', item.definitionVersion], ['Recorded at (UTC)', item.recordedAt],
      ['Actor', item.actorUserId], ['Reason', item.reason], ['Recipient', item.grant?.actorUserId || item.proposal?.recipient?.actorUserId],
      ['Scope', item.grant ? scopeText(item.grant.scope) : item.proposal ? scopeText(item.proposal.scope) : null], ['Expires at (UTC)', item.grant?.expiresAt || item.proposal?.expiresAt],
      ['Approval threshold', item.proposal?.threshold]]);
    reference(parent, pinText(item.pin));
    var entries = item.definition?.requirements || item.grant?.requirements;
    if (Array.isArray(entries)) { var details = node('details'), summary = node('summary', 'Exact operation requirements (' + entries.length + ')'), list = node('ul'); entries.forEach(function (requirement) { list.append(node('li', operationName(requirement) + ' · ' + requirement.capability.resource + '.' + requirement.capability.action)); }); details.append(summary, list); parent.append(details); }
    if (item.definition?.adapterId) facts(parent, [['Adapter', item.definition.adapterId], ['Adapter version', item.definition.adapterVersion], ['Audience', item.definition.audience],
      ['Minimum adapter-attested factors', item.definition.requirements.minimumFactors], ['Federation required', String(item.definition.requirements.requireFederation)], ['Maximum authentication age (seconds)', item.definition.requirements.maxAuthenticationAgeSeconds], ['Challenge lifetime (seconds)', item.definition.requirements.challengeLifetimeSeconds]]);
    if (kind === 'recovery') message(parent, 'This record does not revive authority, cancel an in-flight operation, or reverse an external effect.');
    if (item.proposal) proposalSummary(parent, item.proposal);
  }
  function historyLookup(parent, kind) {
    var form = node('form', null, 'pa-form'), input = field(form, 'Exact ' + kind + ' ID for history', 'text', '', true); input.required = true; input.pattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    var submit = node('button', 'Read exact history'); submit.type = 'submit'; form.append(submit); form.addEventListener('submit', function (event) { event.preventDefault(); if (form.reportValidity()) controller.history(kind, input.value); }); parent.append(form);
  }
  function records(parent, data, key, kind) {
    if (!data) { message(parent, 'Current evidence unavailable. Refresh to try again; no previous result is treated as current.'); return; }
    var rows = data[key] || [];
    message(parent, rows.length + ' current records returned' + (data.truncated ? ' · bounded catalogue; more records exist and are not shown. Use an exact ID to read authorized history.' : '.') + ' State is historical evidence; current permission is checked at each use.');
    var list = node('ol', null, 'pa-list'), shown = 0, more = button('Show more returned records', append);
    function append() { rows.slice(shown, shown + 25).forEach(function (item) { var card = node('li', null, 'pa-card'); record(card, item, kind); card.append(button('Read history', function () { controller.history(kind, item.roleId || item.assignmentId || item.delegationId); })); list.append(card); }); shown = Math.min(rows.length, shown + 25); more.hidden = shown >= rows.length; }
    parent.append(list, more); append(); if (!rows.length) message(parent, 'No records in this authorized view.'); historyLookup(parent, kind);
  }
  function rolesPanel(data, owner, administrative) {
    var area = section('rolesSection', 'Role definitions', 'Definitions describe bounded operations. They do not replace owner, admin, member or viewer, and do not assign access. Revising an active definition makes it draft and can make dependent assignments unavailable at later use.');
    if (!administrative) { message(area, 'Company role definitions are restricted to owner and admin review. Your own assignments appear below.'); return; }
    records(area, data.roles, 'roles', 'role'); if (!owner || !data.roles) { message(area, 'Only an owner can change role definitions.'); return; }
    var action, selected, name, selectedRequirements, editor = newForm(area, 'Role definition change', 'role', function () { return { action: action.value, id: selected.value, name: name.value, requirements: selectedRequirements() }; });
    action = field(editor.form, 'Role action', 'select'); ['create', 'revise', 'review', 'activate', 'revoke'].forEach(function (value) { choice(action, value, value[0].toUpperCase() + value.slice(1)); });
    selected = field(editor.form, 'Existing role (not needed for create)', 'select'); choice(selected, '', 'Choose an existing definition'); data.roles.roles.forEach(function (item) { choice(selected, item.roleId, item.roleId + ' · ' + item.definition.name + ' · ' + item.state); }); selectedText(area, selected, data.roles.roles, 'roleId', function (item) { return item.definition.name + ' · ' + item.roleId + ' · ' + pinText(item.pin); });
    name = field(editor.form, 'Custom definition name (create or revise)', 'text'); name.maxLength = 160;
    selectedRequirements = requirements(editor.form, data.roles.supportedRequirements || [], 'Exact operations for create or revise', []);
    selected.addEventListener('change', function () { var item = data.roles.roles.find(function (row) { return row.roleId === selected.value; }); if (!item) return; name.value = item.definition.name; selectedRequirements.controls.forEach(function (input, index) { input.checked = item.definition.requirements.some(function (requirement) { return JSON.stringify(requirement) === JSON.stringify(data.roles.supportedRequirements[index]); }); }); controller.edit(); });
    editor.finish();
  }
  function subjectPicker(area, data) {
    var form = node('form', null, 'pa-form'), subject = field(form, 'Exact company user ID', 'text', data.subject?.subject?.userId || '', true); subject.required = true;
    var submit = node('button', 'Load exact current subject'); submit.type = 'submit'; form.append(submit); form.addEventListener('submit', function (event) { event.preventDefault(); if (form.reportValidity()) controller.lookupSubject(subject.value); }); area.append(form);
    if (data.subject) { facts(area, [['Current subject', data.subject.subject.userId], ['Membership', data.subject.subject.membershipId], ['Fixed role', data.subject.subject.role], ['Membership state', data.subject.subject.membershipStatus]]); reference(area, 'Current subject pin: ' + data.subject.subject.pin); }
  }
  function assignmentsPanel(data, owner, administrative) {
    var area = section('assignmentsSection', 'Scoped assignments', 'Assignments retain exact actor, membership, active role revision, operation requirements, scope and expiry. They never change a fixed role, waive an upstream gate, or filter legacy operational records.');
    records(area, data.assignments, 'assignments', 'assignment');
    if (!owner || !data.roles || !data.assignments) { message(area, administrative ? 'Only an owner can grant or revoke assignments.' : 'This is your own assignment view. Company-wide assignment administration is unavailable.'); return; }
    subjectPicker(area, data);
    var action, existing, role, expires, scope, checkedLocations = [], getRequirements, requirementHost;
    var editor = newForm(area, 'Scoped assignment change', 'assignment', function () { return { action: action.value, id: existing.value, roleId: role.value, subjectUserId: data.subject?.subject.userId,
      expiresAt: expires.value, scope: scope.value, locationIds: checkedLocations.filter(function (input) { return input.checked; }).map(function (input) { return input.value; }), requirements: getRequirements() }; });
    action = field(editor.form, 'Assignment action', 'select'); choice(action, 'grant', 'Grant a new assignment'); choice(action, 'revoke', 'Revoke an existing assignment');
    existing = field(editor.form, 'Existing assignment to revoke', 'select'); choice(existing, '', 'Choose exact assignment'); data.assignments.assignments.forEach(function (item) { choice(existing, item.assignmentId, item.assignmentId + ' · ' + item.state + ' · ' + item.grant.actorUserId); });
    role = field(editor.form, 'Active custom role for a new grant', 'select'); choice(role, '', 'Choose exact active revision'); data.roles.roles.filter(function (item) { return item.state === 'active'; }).forEach(function (item) { choice(role, item.roleId, item.roleId + ' · ' + item.definition.name); }); selectedText(area, role, data.roles.roles, 'roleId', function (item) { return item.definition.name + ' · ' + item.roleId + ' · ' + pinText(item.pin); });
    expires = field(editor.form, 'New grant expiry (UTC, YYYY-MM-DDTHH:MM:SS.000Z)', 'text'); expires.placeholder = '2026-12-01T17:00:00.000Z';
    scope = field(editor.form, 'Administrative scope for new grant', 'select'); choice(scope, 'company', 'Company'); choice(scope, 'locations', 'Explicit registered locations');
    var locations = node('fieldset', null, 'pa-full'); locations.append(node('legend', 'Registered locations only')); var choices = data.context?.canonicalContext;
    (choices?.locations || []).forEach(function (item) { checkedLocations.push(check(locations, item.reference.id + ' · ' + item.label, item.reference.id)); }); editor.form.append(locations);
    if (choices?.truncated) message(locations, 'Only the bounded returned locations can be selected here. This is not the complete location catalogue.');
    if (!choices) message(locations, 'Current registered location choices are unavailable. Refresh before reviewing a location-scoped grant.');
    else if (!choices.locations.length) message(locations, 'No registered locations were returned. Business Profile offices are separate legacy references and are not adopted into assignment scope.');
    requirementHost = node('div', null, 'pa-full'); editor.form.append(requirementHost); getRequirements = function () { return []; };
    role.addEventListener('change', function () { requirementHost.replaceChildren(); var selected = data.roles.roles.find(function (item) { return item.roleId === role.value; }); getRequirements = requirements(requirementHost, selected?.definition.requirements || [], 'Explicit subset of this exact role revision', []); controller.edit(); });
    editor.finish();
  }
  function delegationsPanel(data, administrative) {
    var area = section('delegationsSection', 'Delegation approvals', 'A distinct current approver may review a supported ticket. Issuer and executor self-approval is denied. A threshold cannot waive the original operating review, assignment, assurance or effect gates. This page approves, rejects or cancels supported tickets; it does not execute their operations.');
    if (!administrative) { message(area, 'Delegation review is restricted to supported owner/admin participants.'); return; }
    records(area, data.delegations, 'delegations', 'delegation'); if (!data.delegations) return;
    var action, selected, editor = newForm(area, 'Delegation decision', 'delegation', function () { return { action: action.value, id: selected.value }; });
    action = field(editor.form, 'Ticket decision', 'select'); choice(action, 'approve', 'Approve as a distinct current approver'); choice(action, 'reject', 'Reject as a current approver'); choice(action, 'cancel', 'Cancel as the current issuer');
    selected = field(editor.form, 'Exact visible ticket', 'select'); choice(selected, '', 'Choose current ticket'); data.delegations.delegations.forEach(function (item) { choice(selected, item.delegationId, item.delegationId + ' · ' + item.state); });
    message(area, 'Eligibility is recomputed on the server. A visible ticket does not mean you may approve, reject or cancel it. Ticket creation and operating execution are outside this administration page.');
    editor.finish();
  }
  function policyPanel(data, owner, administrative) {
    var area = section('policySection', 'Assurance policy', 'Policy records provider-independent requirements. Actual identity-provider setup, live federation and MFA efficacy are not demonstrated by a policy, an adapter label or a saved receipt. Existing safe access and account recovery remain available.');
    if (data.assurance) { facts(area, [['This session', data.assurance.status], ['Adapter available for this bounded path', data.assurance.adapterAvailable === true ? 'Available controlled adapter; not live provider evidence' : 'Unavailable'], ['Returned session evidence records (at most 100)', data.assurance.evidence.length]]); message(area, 'This bounded history count is not a current assurance grant or a complete provider audit.'); if (data.assurance.policy) record(area, data.assurance.policy, 'policy'); }
    else message(area, 'Current own-session assurance evidence unavailable.');
    if (!administrative) { message(area, 'Administrative reviewer notes and policy history are restricted to owner/admin. No step-up is fabricated in this browser.'); return; }
    if (data.policy?.policy) record(area, data.policy.policy, 'policy'); else message(area, 'No current policy is returned.');
    area.append(button('Read policy history', function () { controller.history('policy'); }));
    if (!owner || !data.policy) { message(area, 'Only an owner can change the policy.'); return; }
    var action, adapter, audience, factors, federation, age, lifetime;
    var editor = newForm(area, 'Assurance policy change', 'policy', function () { return { action: action.value, adapterId: adapter.value, audience: audience.value,
      minimumFactors: Number(factors.value), requireFederation: federation.checked, maxAuthenticationAgeSeconds: Number(age.value), challengeLifetimeSeconds: Number(lifetime.value) }; });
    var current = data.policy.policy?.definition;
    action = field(editor.form, 'Policy action', 'select'); choice(action, 'set', 'Set reviewed requirements'); choice(action, 'disable', 'Disable this bounded assurance policy');
    adapter = field(editor.form, 'Exact configured adapter ID', 'text', current?.adapterId || ''); audience = field(editor.form, 'Exact configured audience', 'text', current?.audience || '');
    factors = field(editor.form, 'Minimum adapter-attested factor kinds (2–3)', 'number', current?.requirements.minimumFactors || 2); factors.min = '2'; factors.max = '3';
    age = field(editor.form, 'Maximum authentication age in seconds (1–3600)', 'number', current?.requirements.maxAuthenticationAgeSeconds || 300); age.min = '1'; age.max = '3600';
    lifetime = field(editor.form, 'Challenge lifetime in seconds (1–300)', 'number', current?.requirements.challengeLifetimeSeconds || 120); lifetime.min = '1'; lifetime.max = '300';
    federation = check(editor.form, 'Require adapter-attested federation', 'federation'); federation.checked = current?.requirements.requireFederation === true;
    message(area, 'No credentials, keys, trust anchors, assertions or provider configuration can be entered here. The production adapter registry is empty by default. A policy may be reviewed while its adapter is unavailable; enforcing the new assured path still fails closed.');
    editor.finish();
  }
  function securityPanel(data, owner, administrative) {
    var area = section('securitySection', 'Security and bounded recovery', 'Core own-session security is available in every paid tier. Restoration retains the same fixed role, never revives old sessions or refresh material, and requires a new normal login. Assignment recovery creates a separately reviewed new grant; it never resurrects old authority.');
    if (administrative) subjectPicker(area, data);
    else if (data.mine) { facts(area, [['Your user ID', data.mine.subject.userId], ['Fixed role', data.mine.subject.role], ['Membership state', data.mine.subject.membershipStatus]]); }
    var target = data.subject || data.mine; if (!target) { message(area, 'Current subject evidence unavailable.'); return; }
    if (!owner && target.subject.userId !== data.account.user.id) { message(area, 'This subject is available for authorized review only. Your fixed role does not permit changing another person’s sessions or membership. Refresh to return to your own security controls.'); area.append(button('Read subject recovery history', function () { controller.history('recovery', target.subject.userId); })); return; }
    var action, sessions = [], assignment, expires;
    var editor = newForm(area, 'Security recovery change', 'recovery', function () { return { action: action.value, subjectUserId: target.subject.userId, sessionIds: sessions.filter(function (input) { return input.checked; }).map(function (input) { return input.value; }), assignmentId: assignment?.value, expiresAt: expires?.value }; });
    action = field(editor.form, 'Security action', 'select'); choice(action, 'revoke_sessions', 'Revoke exact selected sessions (keep this acting session)');
    if (owner) { choice(action, 'revoke_membership', 'Revoke a distinct non-owner membership'); choice(action, 'restore_membership', 'Restore an exact attributable non-owner revocation'); choice(action, 'recover_assignment', 'Review a new replacement for a revoked or expired assignment'); }
    var list = node('fieldset', null, 'pa-full'); list.append(node('legend', 'Exact visible session selection'));
    target.sessions.forEach(function (item) { var acting = item.id === target.actingSessionId, input = check(list, item.id + (acting ? ' · THIS ACTING SESSION — stays open' : '') + ' · ' + item.status + ' · created ' + item.createdAt + ' · access expires ' + item.accessExpiresAt, item.id); input.dataset.acting = String(acting); input.disabled = acting; sessions.push(input); }); editor.form.append(list);
    message(list, target.sessionsTruncated ? 'Only 32 returned sessions are shown. Additional sessions are not silently selected.' : target.sessionDisclosure === 'not_disclosed' ? 'Session details are not disclosed for this subject.' : 'The server denies revoking your acting session or unsupported owner-session management. No session is selected automatically.');
    if (owner) { assignment = field(editor.form, 'Exact old assignment for a NEW bounded replacement', 'select'); choice(assignment, '', 'Choose assignment for the loaded subject'); (data.assignments?.assignments || []).filter(function (item) { return item.grant.actorUserId === target.subject.userId; }).forEach(function (item) { choice(assignment, item.assignmentId, item.assignmentId + ' · ' + item.state + ' · expires ' + item.grant.expiresAt); }); expires = field(editor.form, 'Replacement expiry (UTC, maximum 24 hours)', 'text'); expires.placeholder = '2026-12-01T17:00:00.000Z'; }
    area.append(button('Read subject recovery history', function () { controller.history('recovery', target.subject.userId); }));
    if (!owner) message(area, 'Membership changes and assignment recovery require owner authority. Owner promotion, demotion, transfer and revocation are unsupported.');
    editor.finish();
  }
  function renderWorkspace(data) {
    workspace.replaceChildren(); workspace.hidden = !data.account; if (!data.account) return;
    var owner = data.account.membership.role === 'owner', administrative = ['owner', 'admin'].includes(data.account.membership.role);
    rolesPanel(data, owner, administrative); assignmentsPanel(data, owner, administrative); delegationsPanel(data, administrative); policyPanel(data, owner, administrative); securityPanel(data, owner, administrative);
  }
  function requestSummary(parent, body) {
    facts(parent, [['Action', body.action], ['Role', body.roleId], ['Assignment', body.assignmentId], ['Delegation', body.delegationId], ['Subject', body.subjectUserId], ['Membership', body.subjectMembershipId], ['Reason', body.reason], ['Current revision', body.expected?.revision], ['Review expires at (UTC)', body.reviewExpiresAt]]);
    if (body.definition) record(parent, { definition: body.definition }, body.contract.includes('assurance') ? 'policy' : 'role');
    if (body.grant) { facts(parent, [['Recipient', body.grant.actorUserId], ['Membership', body.grant.membershipId], ['Role', body.grant.roleId], ['Scope', scopeText(body.grant.scope)], ['Expires at (UTC)', body.grant.expiresAt]]); reference(parent, 'Role ' + pinText(body.grant.rolePin)); var list = node('ul'); body.grant.requirements.forEach(function (item) { list.append(node('li', operationName(item))); }); parent.append(list); }
    if (body.sessionIds?.length) body.sessionIds.forEach(function (value) { reference(parent, 'Selected session: ' + value); });
    if (body.source) facts(parent, [['Recovery source', body.source.kind], ['Old assignment', body.source.assignmentId], ['NEW assignment', body.source.replacementAssignmentId], ['New expiry (UTC)', body.source.expiresAt], ['Revocation revision', body.source.pin?.revision]]);
  }
  function renderReview(state) {
    clearTimeout(reviewTimer); reviewArea.replaceChildren(); reviewArea.hidden = !state.review && !state.receipt;
    if (state.receipt) { var done = node('h2', state.receipt.replayed ? 'Current request receipt recovered' : 'Change recorded'); done.id = 'permissionsReviewHeading'; done.tabIndex = -1; reviewArea.append(done); record(reviewArea, state.receipt.value, state.receipt.kind); message(reviewArea, 'Prior read results have been cleared. Refresh current evidence before another change. A recorded receipt does not grant access or prove a provider effect.'); done.focus(); return; }
    if (!state.review) return;
    var prepared = state.review, title = node('h2', 'Review exact consequences'); title.id = 'permissionsReviewHeading'; title.tabIndex = -1; reviewArea.append(title); requestSummary(reviewArea, prepared.body);
    if (prepared.plan.consequence) message(reviewArea, prepared.plan.consequence);
    if (prepared.kind === 'role') message(reviewArea, 'Definitions alone do not grant access. Revocation or revision can make dependent assignments unavailable on later use. Historical versions remain attributable.');
    if (prepared.kind === 'assignment') message(reviewArea, 'This exact scoped grant or revocation is reevaluated at each mounted use. It changes no fixed membership role or historical record ownership.');
    if (prepared.kind === 'recovery') message(reviewArea, 'Old session and refresh material will not revive after membership restoration. A replacement assignment has a new identity and needs its own explicit original assignment review. No in-flight cancellation or external effect reversal is claimed.');
    if (prepared.kind === 'delegation') { proposalSummary(reviewArea, prepared.plan.proposal); message(reviewArea, 'This decision does not execute the operation. Distinct current approvals and every original operating gate remain required.'); }
    message(reviewArea, 'Review is valid only for this unchanged current session and request, for at most four minutes. Changing any field or refreshing discards it.'); reference(reviewArea, 'Review digest: ' + prepared.review.digest);
    var confirmed = check(reviewArea, 'I reviewed the exact identities, scope, expiry and consequences above.', 'confirmed'), assignmentConfirmed = null;
    if (prepared.assignmentReview) { reviewArea.append(node('h3', 'Original assignment review for the new replacement')); requestSummary(reviewArea, prepared.plan.assignmentBody); reference(reviewArea, 'Original assignment review digest: ' + prepared.assignmentReview.digest); assignmentConfirmed = check(reviewArea, 'I separately confirm the original assignment review for this NEW replacement grant.', 'assignment-confirmed'); }
    var actions = node('div', null, 'pa-actions'), save = button('Confirm reviewed change', function () { controller.commit(confirmed.checked, assignmentConfirmed?.checked === true); }); save.disabled = true;
    function enable() { save.disabled = !confirmed.checked || Boolean(assignmentConfirmed && !assignmentConfirmed.checked); }
    confirmed.addEventListener('change', enable); assignmentConfirmed?.addEventListener('change', enable);
    actions.append(save, button('Discard review', function () { controller.edit(); })); reviewArea.append(actions); title.focus();
    reviewTimer = setTimeout(function () { controller.invalidate(); status.textContent = 'This review expired. Refresh current evidence and review again.'; }, Math.max(1, prepared.expiresAt - Date.now()));
  }
  function renderHistory(state) {
    historyArea.replaceChildren(); historyArea.hidden = !state.history; if (!state.history) return;
    var title = node('h2', 'Attributed ' + state.history.kind + ' history'); title.id = 'permissionsHistoryHeading'; title.tabIndex = -1; historyArea.append(title);
    message(historyArea, 'Newest authorized revisions first. Rows are evidence at their recorded time, not reusable grants. An older page does not represent current state.');
    if (!state.history.rows.length) message(historyArea, 'No authorized history rows were returned for this page.');
    state.history.rows.forEach(function (item) { var card = node('article', null, 'pa-card'); record(card, item, state.history.kind); historyArea.append(card); });
    if (state.history.next && state.history.next > 1) historyArea.append(button('Read older revisions', function () { controller.history(state.history.kind, state.history.id, state.history.next); }));
    else if (state.history.truncated) message(historyArea, 'This bounded history response is partial. Refresh or use an exact authorized cursor.'); title.focus();
  }
  function render(state) {
    var texts = { idle: 'Current evidence cleared. Refresh to continue.', loading: 'Checking current account and permissions…', 'loading-subject': 'Checking exact subject and history…', 'loading-history': 'Reading authorized history…', ready: 'Current evidence loaded. Review is required before each change.', previewing: 'Recomputing current authority and consequences…', review: 'Review the exact proposed change below. Nothing has been committed.', committing: 'Submitting the explicitly confirmed request. Do not submit it again.', saved: 'Change recorded. Refresh to inspect current state.', denied: 'Access denied or session changed. Prior private results have been cleared. Sign in or refresh current access.', changed: 'Current authority or source changed. Nothing is assumed current; refresh and review again.', unavailable: 'Current evidence is unavailable. Refresh to try again.' };
    status.textContent = state.phase === 'invalid' ? 'This request has invalid or unsupported fields. Refresh current evidence, choose the exact supported values and review again.' : texts[state.phase] || 'Current evidence unavailable.';
    if (state.outcomeUncertain) status.textContent += ' The submitted outcome is unknown. No automatic retry was made. Refresh and inspect attributed history before proposing another change.';
    if (state.phase === 'ready' && Object.keys(state.errors).length) status.textContent += ' Some sections are unavailable: ' + Object.keys(state.errors).join(', ') + '.';
    if (lastData !== state.data) { lastData = state.data; renderWorkspace(state.data); }
    var busy = ['loading', 'loading-subject', 'loading-history', 'previewing', 'committing'].includes(state.phase);
    workspace.setAttribute('aria-busy', String(busy)); workspace.querySelectorAll('input,select,textarea,button').forEach(function (input) { input.disabled = busy || input.dataset.acting === 'true'; });
    doc.getElementById('permissionsRefresh').disabled = state.phase === 'committing';
    if (state.data.account) { doc.getElementById('permissionsAccount').textContent = state.data.account.organization.name + ' · fixed role: ' + state.data.account.membership.role; doc.getElementById('permissionsCompany').textContent = 'Company ' + state.data.account.organization.id + ' · actor ' + state.data.account.user.id + ' · membership ' + state.data.account.membership.id; }
    else { doc.getElementById('permissionsAccount').textContent = 'No current company evidence displayed.'; doc.getElementById('permissionsCompany').textContent = ''; }
    renderReview(state); renderHistory(state);
  }
  global.NavComponent?.init('settings');
  controller = api.createController({ fetch: session.fetch, getAccount: session.getAccount, getSessionMarker: marker, uuid: function () { return global.crypto.randomUUID(); }, onChange: render });
  // Exact subject/history lookups are edits too. Their fields must invalidate
  // an existing review just as a role, scope, policy or reason change does.
  ['input', 'change'].forEach(function (name) { workspace.addEventListener(name, function () { controller.edit(); }); });
  doc.getElementById('permissionsRefresh').addEventListener('click', load);
  async function load(forceCurrent) {
    if (!active) return;
    var token = ++loadGeneration, startingMarker = marker(), timer;
    markerAtLoad = startingMarker; controller.invalidate(); status.textContent = 'Checking current account and permissions…';
    try {
      // Refresh the protected shared account projection through its established
      // API, without cancelling someone else's shared request. Our bounded wait
      // and generation fence prevent late completion from reviving this view.
      await Promise.race([session.load(forceCurrent !== false), new Promise(function (_, reject) { timer = setTimeout(function () { reject(new Error('Current account deadline')); }, api.DEADLINE); })]);
      if (!active || token !== loadGeneration || startingMarker !== marker() || doc.visibilityState === 'hidden') return;
      await controller.load();
    } catch (_) { if (active && token === loadGeneration) { controller.invalidate(); status.textContent = 'Current evidence is unavailable. Sign in or refresh to try again.'; } }
    finally { clearTimeout(timer); }
  }
  global.addEventListener('northstar:account', function () { markerAtLoad = marker(); controller.invalidate(); });
  global.addEventListener('northstar:auth-generation', function () { loadGeneration++; controller.invalidate(); });
  global.addEventListener('pagehide', function () { active = false; loadGeneration++; controller.invalidate(); });
  global.addEventListener('pageshow', function (event) { active = true; if (event.persisted) load(); });
  doc.addEventListener('visibilitychange', function () { if (doc.visibilityState === 'hidden') { loadGeneration++; controller.invalidate(); } else if (active) load(); });
  // A same-actor session/CSRF replacement need not change account labels. This
  // marker is closure-only continuity, never displayed, persisted or authority.
  var poll = setInterval(function () { if (active && markerAtLoad !== marker()) { markerAtLoad = marker(); loadGeneration++; controller.invalidate(); } }, 500);
  global.addEventListener('unload', function () { clearInterval(poll); clearTimeout(reviewTimer); controller.destroy(); });
  // Initial navigation/guard share the established pending account load. A
  // competing forced initial load could publish after our fresh controller
  // read and clear an otherwise valid new page. Explicit refresh/return paths
  // force current account evidence, and the controller always owns a fresh GET.
  load(false);
})(window);
