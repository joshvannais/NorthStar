(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NorthStarPermissionsAdmin = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  var DEADLINE = 12000, REVIEW_MS = 240000;
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  var HASH = /^[0-9a-f]{64}$/;
  var EMPTY = Object.freeze({ id: null, revision: 0, digest: null });
  var ENDPOINTS = Object.freeze({ role: '/api/enterprise/roles', assignment: '/api/enterprise/assignments',
    policy: '/api/enterprise/assurance/policy', recovery: '/api/enterprise/recovery', delegation: '/api/enterprise/delegations' });
  var REVIEWS = Object.freeze({ role: 'northstar.enterprise.custom-role-review.v1', assignment: 'northstar.enterprise.assignment-review.v1',
    policy: 'northstar.enterprise.assurance-policy-review.v1', recovery: 'northstar.enterprise.access-recovery-review.v1', delegation: 'northstar.enterprise.delegation-review.v1' });
  function invalid() { throw new Error('Refresh the current evidence and review the exact request again.'); }
  function id(value) { if (typeof value !== 'string' || !UUID.test(value)) return invalid(); return value; }
  function hash(value) { if (typeof value !== 'string' || !HASH.test(value)) return invalid(); return value; }
  function copy(value) { return JSON.parse(JSON.stringify(value)); }
  function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
  function pin(value) { if (!value || !Number.isSafeInteger(value.revision) || value.revision < 1 || value.revision > 2147483647) return invalid(); return { id: id(value.id), revision: value.revision, digest: hash(value.digest) }; }
  function identity(account) {
    if (!account || account.mode === 'demo' || account.user?.status !== 'active' || account.membership?.status !== 'active' ||
      !['owner', 'admin', 'member', 'viewer'].includes(account.membership.role)) return invalid();
    return [id(account.user.id), id(account.organization?.id), id(account.membership.id), account.membership.role].join(':');
  }
  function row(rows, key, value) { id(value); var matches = (rows || []).filter(function (item) { return item[key] === value; }); if (matches.length !== 1) return invalid(); return matches[0]; }
  function reason(value) { if (typeof value !== 'string' || !value.trim() || value.trim() !== value || [...value].length > 2000) return invalid(); return value; }
  function instant(value) { if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return invalid(); return value; }
  function selectedRequirements(requirements, indices) {
    if (!Array.isArray(indices) || !indices.length || indices.length > 19 || indices.some(function (n, i) { return !Number.isInteger(n) || n < 0 || n >= requirements.length || (i && indices[i - 1] >= n); })) return invalid();
    return indices.map(function (index) { return copy(requirements[index]); });
  }
  function requirementsPresent(rows) {
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 19) return invalid();
    rows.forEach(function (entry) { if (!entry || typeof entry.operation?.method !== 'string' || typeof entry.operation?.path !== 'string' || (entry.operation?.action !== null && typeof entry.operation?.action !== 'string') ||
      typeof entry.capability?.resource !== 'string' || typeof entry.capability?.action !== 'string' || typeof entry.scope !== 'string') return invalid(); });
  }
  function policyPresent(value) {
    if (value === null) return;
    if (!value || !['active', 'disabled'].includes(value.state) || typeof value.definition?.adapterId !== 'string' || typeof value.definition?.audience !== 'string' || value.definition.adapterVersion !== 1 ||
      !Number.isInteger(value.definition.requirements?.minimumFactors) || typeof value.definition.requirements?.requireFederation !== 'boolean' || !Number.isInteger(value.definition.requirements?.maxAuthenticationAgeSeconds) || !Number.isInteger(value.definition.requirements?.challengeLifetimeSeconds)) return invalid();
    pin(value.pin);
  }
  // These are requests for the accepted server contracts. Nothing in this
  // projection authorizes an operation or changes a person's fixed access role.
  function buildRequest(kind, input, data, account, uuid, now) {
    identity(account); var owner = account.membership.role === 'owner', current, body;
    if (!ENDPOINTS[kind] || !input || typeof uuid !== 'function') return invalid();
    if (['role', 'assignment', 'policy'].includes(kind) && !owner) return invalid();
    if (kind === 'role') {
      if (!['create', 'revise', 'review', 'activate', 'revoke'].includes(input.action) || !data.roles) return invalid();
      current = input.action === 'create' ? null : row(data.roles.roles, 'roleId', input.id);
      body = { contract: 'northstar.enterprise.custom-role-lifecycle.v1', action: input.action, roleId: current ? current.roleId : id(uuid()), expected: current ? pin(current.pin) : EMPTY,
        definition: ['create', 'revise'].includes(input.action) ? { name: input.name, capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: selectedRequirements(data.roles.supportedRequirements, input.requirements) } : null,
        reason: reason(input.reason), authorityBinding: hash(data.roles.authority.binding) };
    } else if (kind === 'assignment') {
      if (!['grant', 'revoke'].includes(input.action) || !data.assignments) return invalid();
      current = input.action === 'revoke' ? row(data.assignments.assignments, 'assignmentId', input.id) : null;
      var grant = null;
      if (!current) {
        var subject = data.subject?.subject, role = row(data.roles?.roles, 'roleId', input.roleId);
        if (!subject || subject.userId !== input.subjectUserId || subject.membershipStatus !== 'active' || role.state !== 'active') return invalid();
        var scope = { kind: 'company' };
        if (input.scope === 'locations') {
          if (!Array.isArray(input.locationIds) || !input.locationIds.length || input.locationIds.length > 32 || new Set(input.locationIds).size !== input.locationIds.length) return invalid();
          var available = data.context?.canonicalContext?.locations || [];
          scope = { kind: 'locations', locationIds: input.locationIds.map(function (value) { id(value); if (!available.some(function (location) { return location.reference.id === value; })) return invalid(); return value; }).sort() };
        } else if (input.scope !== 'company') return invalid();
        grant = { actorUserId: id(subject.userId), membershipId: id(subject.membershipId), roleId: role.roleId, rolePin: pin(role.pin),
          requirements: selectedRequirements(role.definition.requirements, input.requirements), scope: scope, expiresAt: instant(input.expiresAt) };
      }
      body = { contract: 'northstar.enterprise.assignment-lifecycle.v1', action: input.action, assignmentId: current ? current.assignmentId : id(uuid()), expected: current ? pin(current.pin) : EMPTY,
        grant: grant, reason: reason(input.reason), authorityBinding: hash(data.assignments.authority.binding) };
    } else if (kind === 'policy') {
      if (!data.policy || !['set', 'disable'].includes(input.action)) return invalid();
      body = { contract: 'northstar.enterprise.assurance-policy.v1', action: input.action, expected: data.policy.policy ? pin(data.policy.policy.pin) : EMPTY,
        definition: input.action === 'set' ? { adapterId: input.adapterId, adapterVersion: 1, audience: input.audience, requirements: { minimumFactors: input.minimumFactors,
          requireFederation: input.requireFederation, maxAuthenticationAgeSeconds: input.maxAuthenticationAgeSeconds, challengeLifetimeSeconds: input.challengeLifetimeSeconds } } : null,
        authorityBinding: hash(data.policy.authority.binding), reason: reason(input.reason) };
    } else if (kind === 'delegation') {
      if (!['owner', 'admin'].includes(account.membership.role) || !['approve', 'reject', 'cancel'].includes(input.action) || !data.delegations) return invalid();
      current = row(data.delegations.delegations, 'delegationId', input.id);
      body = { contract: 'northstar.enterprise.delegation-governance.v1', action: input.action, delegationId: current.delegationId, expected: pin(current.pin), proposal: null,
        reason: reason(input.reason), authorityBinding: hash(data.delegations.authority.binding) };
    } else {
      current = data.subject || data.mine;
      if (!current || input.subjectUserId !== current.subject.userId || !['revoke_sessions', 'revoke_membership', 'restore_membership', 'recover_assignment'].includes(input.action)) return invalid();
      if (input.action !== 'revoke_sessions' && !owner) return invalid();
      if (input.action === 'revoke_sessions' && input.subjectUserId !== account.user.id && !owner) return invalid();
      var source = null;
      if (input.action === 'restore_membership') {
        var latest = data.subjectHistory?.items?.[0]; if (!latest || latest.subjectUserId !== input.subjectUserId || latest.action !== 'revoke_membership') return invalid();
        source = { kind: 'membership_revocation', pin: pin(latest.pin) };
      }
      if (input.action === 'recover_assignment') {
        var old = row(data.assignments?.assignments, 'assignmentId', input.assignmentId);
        if (old.grant.actorUserId !== input.subjectUserId) return invalid();
        source = { kind: 'assignment', assignmentId: old.assignmentId, expected: pin(old.pin), replacementAssignmentId: id(uuid()), expiresAt: instant(input.expiresAt) };
      }
      var sessions = input.action === 'revoke_sessions' ? input.sessionIds : [];
      if (!Array.isArray(sessions) || sessions.length > 32 || (input.action === 'revoke_sessions' && !sessions.length) || new Set(sessions).size !== sessions.length) return invalid();
      body = { contract: 'northstar.enterprise.access-recovery.v1', action: input.action, subjectUserId: id(current.subject.userId), subjectMembershipId: id(current.subject.membershipId),
        subjectPin: hash(current.subject.pin), expected: current.expected, sessionIds: sessions.map(id).sort(), source: source, reason: reason(input.reason), authorityBinding: hash(current.authority.binding),
        reviewExpiresAt: new Date(Math.floor(now / 1000) * 1000 + REVIEW_MS).toISOString() };
    }
    return freeze(copy(body));
  }
  function validateSection(name, data, account) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return invalid();
    if (['roles', 'assignments', 'delegations', 'policy', 'assurance', 'mine', 'subject'].includes(name)) hash(data.authority?.binding);
    var collection = { roles: ['roles', 'roleId'], assignments: ['assignments', 'assignmentId'], delegations: ['delegations', 'delegationId'] }[name];
    if (collection) {
      if (!Array.isArray(data[collection[0]]) || data[collection[0]].length > 1000 || typeof data.truncated !== 'boolean' || !Number.isSafeInteger(data.total) || data.total < data[collection[0]].length || data.truncated !== (data.total > data[collection[0]].length)) return invalid();
      var seen = new Set(); data[collection[0]].forEach(function (item) {
        id(item[collection[1]]); pin(item.pin); if (seen.has(item[collection[1]]) || typeof item.state !== 'string') return invalid(); seen.add(item[collection[1]]);
        if (name === 'roles') { if (typeof item.definition?.name !== 'string') return invalid(); requirementsPresent(item.definition.requirements); }
        if (name === 'assignments') { id(item.grant?.actorUserId); requirementsPresent(item.grant?.requirements); if (!['company', 'locations'].includes(item.grant?.scope?.kind)) return invalid(); instant(item.grant?.expiresAt); }
      });
    }
    if (name === 'roles') { if (!Array.isArray(data.supportedRequirements) || data.supportedRequirements.length !== 19) return invalid(); requirementsPresent(data.supportedRequirements); }
    if (name === 'policy') { if (!Object.hasOwn(data, 'policy')) return invalid(); policyPresent(data.policy); }
    if (name === 'assurance' && (data.contract !== 'northstar.enterprise.assurance.v1' || !Array.isArray(data.evidence) || data.evidence.length > 100 || typeof data.adapterAvailable !== 'boolean' ||
      !Object.hasOwn(data, 'policy') || !['unconfigured', 'policy_disabled', 'adapter_unavailable', 'step_up_required'].includes(data.status))) return invalid();
    if (name === 'assurance') { policyPresent(data.policy); data.evidence.forEach(function (entry) { id(entry?.challengeId); pin(entry?.pin); if (!['challenge', 'evidence'].includes(entry.kind)) return invalid(); }); }
    if (name === 'context') {
      var context = data.canonicalContext;
      if (!context || !Array.isArray(context.locations) || context.locations.length > 1000 || typeof context.truncated !== 'boolean' || !Number.isSafeInteger(context.total) || context.total < context.locations.length || context.truncated !== (context.total > context.locations.length) || data.company?.organizationId !== account?.organization.id) return invalid();
      var seenLocations = new Set(); context.locations.forEach(function (location) { var key = id(location.reference?.id); if (seenLocations.has(key) || location.reference?.kind !== 'location_identity' || location.reference.organizationId !== account.organization.id || typeof location.label !== 'string') return invalid(); seenLocations.add(key); pin(location.pin); });
    }
    if (['mine', 'subject'].includes(name)) { id(data.subject?.userId); id(data.subject?.membershipId); hash(data.subject?.pin); if (!Array.isArray(data.sessions) || data.sessions.length > 32) return invalid(); if (data.actingSessionId !== undefined) id(data.actingSessionId); }
    return freeze(copy(data));
  }
  function createController(options) {
    var generation = 0, alive = true, pending = new Set(), reviewCapture = null;
    var timeout = options.requestTimeoutMs === undefined ? DEADLINE : options.requestTimeoutMs;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > DEADLINE) return invalid();
    var state = freeze({ phase: 'idle', data: {}, errors: {}, review: null, receipt: null, history: null });
    function publish(patch) { state = freeze(Object.assign({}, state, patch)); if (alive && options.onChange) options.onChange(state); return state; }
    function capture() { var marker = options.getSessionMarker(); if (typeof marker !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(marker)) return invalid(); return { account: identity(options.getAccount()), marker: marker }; }
    function valid(token, captured) { return alive && token === generation && captured.account === identity(options.getAccount()) && captured.marker === options.getSessionMarker(); }
    function cancel() { pending.forEach(function (entry) { entry(); }); pending.clear(); }
    function begin(phase, clear) { generation++; cancel(); reviewCapture = null; publish({ phase: phase, review: null, receipt: null, history: null, ...(clear ? { data: {}, errors: {} } : {}) }); return generation; }
    function invalidate() { begin('idle', true); return state; }
    async function request(token, captured, path, body, key, accountEnvelope) {
      var abort = new AbortController(), rejectWait;
      var cancelled = new Promise(function (_, reject) { rejectWait = reject; });
      function stop() { abort.abort(); rejectWait(new Error('Request ended before its outcome was established.')); }
      var timer = setTimeout(stop, timeout); pending.add(stop);
      try {
        return await Promise.race([cancelled, (async function () {
          var response = await options.fetch(path, { method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal: abort.signal,
            headers: body ? { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
          if (!valid(token, captured)) return invalid();
          if (!response.ok) throw Object.assign(new Error('Request unavailable'), { status: response.status });
          var envelope = await response.json(); if (!valid(token, captured)) return invalid();
          if (accountEnvelope) { if (!envelope || identity(envelope.account) !== captured.account) return invalid(); return envelope.account; }
          if (envelope?.success !== true || !envelope.data || typeof envelope.data !== 'object') return invalid(); return envelope.data;
        })()]);
      } finally { clearTimeout(timer); pending.delete(stop); }
    }
    function failed(token, error, mutation) {
      if (!alive || token !== generation) return state;
      generation++; cancel(); reviewCapture = null;
      return publish({ phase: [401, 403].includes(error?.status) ? 'denied' : error?.status === 409 ? 'changed' : error?.status === 400 ? 'invalid' : 'unavailable', data: {}, errors: {}, review: null, receipt: null, history: null,
        outcomeUncertain: mutation === true && !error?.status });
    }
    async function load() {
      var token = begin('loading', true);
      try {
        var captured = capture(), account = await request(token, captured, '/api/auth/me', null, null, true), role = account.membership.role;
        var endpoints = { mine: '/api/enterprise/recovery/mine', assurance: '/api/enterprise/assurance/session', assignments: '/api/enterprise/assignments/' + (['owner', 'admin'].includes(role) ? '' : 'mine') };
        if (['owner', 'admin'].includes(role)) Object.assign(endpoints, { roles: '/api/enterprise/roles', policy: '/api/enterprise/assurance/policy', delegations: '/api/enterprise/delegations/' + (role === 'owner' ? '' : 'mine'), context: '/api/enterprise/context' });
        var data = {}, errors = {};
        await Promise.all(Object.keys(endpoints).map(async function (name) {
          try { data[name] = validateSection(name, await request(token, captured, endpoints[name]), account); }
          catch (error) { if ([401, 403].includes(error?.status)) throw error; errors[name] = error?.status === 409 ? 'changed' : 'unavailable'; }
        }));
        if (!valid(token, captured)) return state; data.account = copy(account); if (data.mine) data.subject = data.mine;
        return publish({ phase: 'ready', data: data, errors: errors, outcomeUncertain: false });
      } catch (error) { return failed(token, error); }
    }
    async function lookupSubject(value) {
      var token = begin('loading-subject', false);
      try {
        var captured = capture(), target = id(value), own = target === options.getAccount().user.id;
        var subject = validateSection('subject', await request(token, captured, own ? '/api/enterprise/recovery/mine' : '/api/enterprise/recovery/subjects/' + target));
        if (subject.subject.userId !== target) return invalid();
        var history = await request(token, captured, '/api/enterprise/recovery/subjects/' + target + '/history');
        if (!valid(token, captured) || history.subjectUserId !== target || !Array.isArray(history.items)) return invalid();
        return publish({ phase: 'ready', data: Object.assign({}, state.data, { subject: subject, subjectHistory: freeze(copy(history)) }) });
      } catch (error) { return failed(token, error); }
    }
    async function history(kind, value, before) {
      var token = begin('loading-history', false);
      try {
        var captured = capture(), path;
        if (kind === 'policy') path = ENDPOINTS.policy + '/history';
        else if (kind === 'recovery') path = ENDPOINTS.recovery + '/subjects/' + id(value) + '/history';
        else if (['role', 'assignment', 'delegation'].includes(kind)) path = ENDPOINTS[kind] + '/' + id(value) + '/history';
        else return invalid();
        if (before !== undefined && before !== null) { if (!Number.isSafeInteger(before) || before < 1) return invalid(); path += '?beforeRevision=' + before; }
        var result = await request(token, captured, path), rows = result.history || result.items;
        if (!Array.isArray(rows) || rows.length > 100) return invalid();
        if (!valid(token, captured)) return state;
        return publish({ phase: 'ready', history: { kind: kind, id: value || null, rows: copy(rows), before: before || null, truncated: result.truncated === true, next: result.nextBeforeRevision || (rows.length === 100 ? rows[rows.length - 1].pin?.revision : null) } });
      } catch (error) { return failed(token, error); }
    }
    async function preview(kind, input) {
      var token = begin('previewing', false);
      try {
        var captured = capture(), body;
        try { body = buildRequest(kind, input, state.data, options.getAccount(), options.uuid, (options.now || Date.now)()); }
        catch (_) { throw Object.assign(new Error('Exact request fields are invalid or unsupported'), { status: 400 }); }
        var result = await request(token, captured, ENDPOINTS[kind] + '/preview', body);
        if (!valid(token, captured) || !result.review || result.review.contract !== REVIEWS[kind] || result.review.confirmed !== false || result.plan?.contract !== REVIEWS[kind]) return invalid();
        if (kind === 'recovery' && body.action === 'recover_assignment' && (!result.assignmentReview || result.assignmentReview.contract !== REVIEWS.assignment || result.assignmentReview.confirmed !== false || !result.plan.assignmentBody?.grant)) return invalid();
        hash(result.review.digest);
        var now = (options.now || Date.now)(); reviewCapture = captured;
        return publish({ phase: 'review', review: { kind: kind, body: body, review: copy(result.review), assignmentReview: result.assignmentReview || null,
          plan: copy(result.plan), key: id(options.uuid()), expiresAt: now + REVIEW_MS }, outcomeUncertain: false });
      } catch (error) { return failed(token, error); }
    }
    async function commit(confirmed, assignmentConfirmed) {
      var prepared = state.review, captured = reviewCapture;
      if (confirmed !== true || !prepared || !captured || (prepared.assignmentReview && assignmentConfirmed !== true)) return state;
      var token = ++generation, submitted = false; cancel(); publish({ phase: 'committing', review: null, receipt: null });
      try {
        if (!valid(token, captured) || (options.now || Date.now)() >= prepared.expiresAt) throw Object.assign(new Error('Review no longer current'), { status: 409 });
        var body = Object.assign({}, prepared.body, { review: Object.assign({}, prepared.review, { confirmed: true }) });
        if (prepared.kind === 'recovery') body.assignmentReview = prepared.assignmentReview ? Object.assign({}, prepared.assignmentReview, { confirmed: true }) : null;
        if (prepared.kind === 'delegation') body.operationReview = null;
        submitted = true;
        var result = await request(token, captured, ENDPOINTS[prepared.kind] + '/commit', body, prepared.key);
        if (!valid(token, captured) || !result.receipt) return invalid();
        reviewCapture = null;
        // A receipt is historical evidence. Discard every prior read projection
        // before a new load; it never becomes a reusable grant or automatic retry.
        return publish({ phase: 'saved', data: {}, errors: {}, receipt: { kind: prepared.kind, value: copy(result.receipt), replayed: result.replayed === true }, history: null, outcomeUncertain: false });
      } catch (error) { return failed(token, error, submitted); }
    }
    return Object.freeze({ load: load, lookupSubject: lookupSubject, history: history, preview: preview, commit: commit, getState: function () { return state; },
      edit: function () { generation++; cancel(); reviewCapture = null; return publish({ phase: 'ready', review: null, receipt: null, history: null }); }, invalidate: invalidate,
      destroy: function () { invalidate(); alive = false; } });
  }
  return Object.freeze({ createController: createController, buildRequest: buildRequest, identity: identity, pin: pin, id: id, instant: instant, ENDPOINTS: ENDPOINTS, DEADLINE: DEADLINE });
});
