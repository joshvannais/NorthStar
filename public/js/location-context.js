(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NorthStarLocationContext = api;
})(typeof window === 'undefined' ? null : window, function (global) {
  'use strict';
  var CONTEXT = 'northstar.enterprise.context.v1';
  var CANONICAL = 'northstar.enterprise.canonical-location-context.v1';
  var REQUEST_TIMEOUT_MS = 12000;
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  var HASH = /^[0-9a-f]{64}$/;
  function invalid() { throw new Error('Location context unavailable'); }
  function own(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        [Object.prototype, null].indexOf(Object.getPrototypeOf(value)) < 0 || Reflect.ownKeys(value).length !== keys.length) return invalid();
    var result = {};
    keys.forEach(function (key) {
      var descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) return invalid();
      result[key] = descriptor.value;
    });
    return result;
  }
  function id(value) { if (typeof value !== 'string' || !UUID.test(value)) return invalid(); return value; }
  function hash(value) { if (typeof value !== 'string' || value.length !== 64 || !HASH.test(value)) return invalid(); return value; }
  function integer(value, minimum) { if (!Number.isSafeInteger(value) || value < minimum || value > 2147483647) return invalid(); return value; }
  function text(value, maximum) {
    if (typeof value !== 'string' || !value || !value.isWellFormed() || Array.from(value).length > maximum || /[\u0000-\u001f\u007f]/.test(value)) return invalid();
    return value;
  }
  function instant(value, microseconds) {
    if (typeof value !== 'string' || !(microseconds ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/).test(value)) return invalid();
    var normalized = microseconds ? value.slice(0, 23) + 'Z' : value;
    if (!Number.isFinite(Date.parse(normalized)) || new Date(normalized).toISOString() !== normalized) return invalid(); return value;
  }
  function pin(value) { var p = own(value, ['id', 'revision', 'digest']); return Object.freeze({ id: id(p.id), revision: integer(p.revision, 1), digest: hash(p.digest) }); }
  function profile(value) {
    var p = own(value, ['id', 'version', 'hash']);
    if (typeof p.version !== 'string' || p.version.length > 100 || !/^org-profile-v[1-9][0-9]*$/.test(p.version)) return invalid();
    return Object.freeze({ id: id(p.id), version: p.version, hash: hash(p.hash) });
  }
  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function list(value, minimum) {
    if (!Array.isArray(value) || value.length < minimum || value.length > 1000 || Reflect.ownKeys(value).length !== value.length + 1) return invalid();
    return Array.from({ length: value.length }, function (_, index) {
      var d = Object.getOwnPropertyDescriptor(value, String(index)); if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) return invalid(); return d.value;
    });
  }
  function accountIdentity(account) {
    if (!account || account.mode === 'demo' || !account.user || account.user.status !== 'active' || !account.organization ||
        !account.membership || account.membership.status !== 'active' || ['owner', 'admin', 'member', 'viewer'].indexOf(account.membership.role) < 0) return invalid();
    return Object.freeze({ actor: id(account.user.id), company: id(account.organization.id), membership: id(account.membership.id), role: account.membership.role });
  }
  function reference(value, kind, identity, source) {
    var r = own(value, kind === 'canonical' ? ['kind', 'organizationId', 'id', 'provenance'] : ['kind', 'organizationId', 'locationKey', 'profilePin', 'provenance']);
    if (r.kind !== (kind === 'canonical' ? 'location_identity' : 'legacy_location_reference') || r.organizationId !== identity.company) return invalid();
    var p = own(r.provenance, ['declarationId', 'declaredByActorId', 'declaredAt']);
    var result = { kind: r.kind, organizationId: identity.company };
    if (kind === 'canonical') result.id = id(r.id);
    else {
      if (typeof r.locationKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(r.locationKey)) return invalid();
      result.locationKey = r.locationKey; result.profilePin = profile(r.profilePin);
      if (!same(result.profilePin, source) || p.declarationId !== source.id || p.declaredByActorId !== identity.actor) return invalid();
    }
    result.provenance = Object.freeze({ declarationId: id(p.declarationId), declaredByActorId: id(p.declaredByActorId), declaredAt: instant(p.declaredAt, false) });
    return Object.freeze(result);
  }
  function validateContext(raw, account) {
    var identity = accountIdentity(account);
    var data = own(raw, ['contract', 'binding', 'observedAt', 'actor', 'company', 'membership', 'source', 'locations', 'selectedLocation', 'canonicalContext']);
    var actor = own(data.actor, ['id', 'role']), company = own(data.company, ['organizationId']), membership = own(data.membership, ['id']);
    var source = own(data.source, ['kind', 'profilePin']);
    if (data.contract !== CONTEXT || actor.id !== identity.actor || actor.role !== identity.role || company.organizationId !== identity.company ||
        membership.id !== identity.membership || source.kind !== 'canonical_business_profile') return invalid();
    var currentProfile = profile(source.profilePin), binding = hash(data.binding), observedAt = instant(data.observedAt, false), seen = new Set();
    var choices = list(data.locations, 1).map(function (entry) {
      var row = own(entry, ['label', 'reference']), ref = reference(row.reference, 'legacy', identity, currentProfile), key = 'legacy:' + ref.locationKey;
      if (seen.has(key.toLowerCase())) return invalid(); seen.add(key.toLowerCase());
      return Object.freeze({ key: key, kind: 'legacy', label: text(row.label, 500), reference: ref, binding: binding });
    });
    var canonical = own(data.canonicalContext, ['contract', 'locations', 'total', 'truncated', 'selectedLocation']);
    var canonicalRows = list(canonical.locations, 0), total = integer(canonical.total, 0);
    if (canonical.contract !== CANONICAL || typeof canonical.truncated !== 'boolean' || total < canonicalRows.length || canonical.truncated !== (total > canonicalRows.length)) return invalid();
    canonicalRows.forEach(function (entry) {
      var row = own(entry, ['label', 'reference', 'pin', 'binding']), ref = reference(row.reference, 'canonical', identity, currentProfile), revision = pin(row.pin), key = 'canonical:' + ref.id;
      if (seen.has(key) || ref.provenance.declarationId !== revision.id) return invalid(); seen.add(key);
      choices.push(Object.freeze({ key: key, kind: 'canonical', label: text(row.label, 160), reference: ref, pin: revision, binding: hash(row.binding) }));
    });
    var selected = null;
    if (data.selectedLocation !== null && canonical.selectedLocation !== null) return invalid();
    if (data.selectedLocation !== null) {
      var legacy = own(data.selectedLocation, ['label', 'reference']);
      var legacyRef = reference(legacy.reference, 'legacy', identity, currentProfile);
      selected = choices.find(function (choice) { return choice.key === 'legacy:' + legacyRef.locationKey && choice.label === legacy.label && same(choice.reference, legacyRef); });
      if (!selected) return invalid();
    }
    if (canonical.selectedLocation !== null) {
      var canonicalSelected = own(canonical.selectedLocation, ['label', 'reference', 'pin', 'binding']);
      var canonicalRef = reference(canonicalSelected.reference, 'canonical', identity, currentProfile), selectedPin = pin(canonicalSelected.pin);
      selected = choices.find(function (choice) { return choice.key === 'canonical:' + canonicalRef.id && choice.label === canonicalSelected.label &&
        same(choice.reference, canonicalRef) && same(choice.pin, selectedPin) && choice.binding === canonicalSelected.binding; });
      if (!selected) return invalid();
    }
    return Object.freeze({ identity: identity, profile: currentProfile, binding: binding, observedAt: observedAt,
      choices: Object.freeze(choices), canonicalTotal: total, canonicalShown: canonicalRows.length, truncated: canonical.truncated, selected: selected });
  }
  function requestFor(choice) {
    return choice.kind === 'canonical' ? { path: '/api/enterprise/context/resolve-canonical', body: { contract: CANONICAL, binding: choice.binding, location: { reference: choice.reference, pin: choice.pin } } } :
      { path: '/api/enterprise/context/resolve', body: { contract: CONTEXT, binding: choice.binding, location: choice.reference } };
  }
  // Fragment data is a request intent, never a stored selection or authority.
  // It must match a freshly authorized current canonical choice at the target.
  function parseHandoff(value) {
    if (typeof value !== 'string' || value.indexOf('#location-review=') !== 0) return null;
    var parts;
    try { parts = decodeURIComponent(value.slice('#location-review='.length)).split(':'); } catch (_) { return invalid(); }
    if (parts.length !== 5 || !/^[1-9][0-9]*$/.test(parts[3]) || String(Number(parts[3])) !== parts[3]) return invalid();
    return Object.freeze({ company: id(parts[0]), locationId: id(parts[1]), pin: pin({ id: parts[2], revision: Number(parts[3]), digest: parts[4] }) });
  }
  // Presentation only: retain raw server labels/references for all matching.
  // Codes derive from identity, never display order or a name-uniqueness rule.
  function presentChoices(choices) {
    function visibleName(value) { return value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase(); }
    var names = new Map(), codes = new Map();
    var entries = choices.map(function (choice) {
      var full = choice.kind === 'canonical' ? choice.reference.id : choice.reference.locationKey;
      var code = full.length > 18 ? full.slice(0, 8) + '…' + full.slice(-8) : full;
      var nameKey = choice.kind + '\u0000' + visibleName(choice.label);
      var codeKey = choice.kind + '\u0000' + code;
      names.set(nameKey, (names.get(nameKey) || 0) + 1);
      if (!codes.has(codeKey)) codes.set(codeKey, new Set()); codes.get(codeKey).add(full);
      return { choice: choice, full: full, short: code, nameKey: nameKey, codeKey: codeKey };
    });
    var displayed = new Set(), conflictingKinds = new Set();
    entries.forEach(function (entry) {
      entry.code = codes.get(entry.codeKey).size > 1 ? entry.full : entry.short;
      entry.disambiguated = names.get(entry.nameKey) > 1;
      var label = entry.disambiguated ? entry.code + ' · ' + entry.choice.label : entry.choice.label;
      var key = entry.choice.kind + '\u0000' + visibleName(label);
      if (displayed.has(key)) conflictingKinds.add(entry.choice.kind); displayed.add(key);
    });
    return Object.freeze(entries.map(function (entry) {
      // A literal name may itself resemble a decorated option. In that rare
      // case prefix every shown choice in its group; unique codes are then an
      // unambiguous delimiter before the unchanged raw label.
      var disambiguated = entry.disambiguated || conflictingKinds.has(entry.choice.kind);
      return Object.freeze({ key: entry.choice.key, kind: entry.choice.kind, rawLabel: entry.choice.label,
        label: disambiguated ? entry.code + ' · ' + entry.choice.label : entry.choice.label,
        referenceCode: entry.code, fullReference: entry.full, disambiguated: disambiguated,
        expanded: disambiguated && entry.code !== entry.short });
    }));
  }
  function matchesChoice(a, b) { return Boolean(a && b && a.key === b.key && a.label === b.label && a.binding === b.binding && same(a.pin, b.pin)); }
  function historyRows(raw, choice, before) {
    var data = own(raw, ['history', 'total', 'nextBeforeRevision']), total = integer(data.total, 1);
    var entries = list(data.history, 0); if (entries.length > 100 || total !== choice.pin.revision || (!before && !entries.length) || (before && before > choice.pin.revision)) return invalid();
    var previous = before || choice.pin.revision + 1;
    var result = entries.map(function (entry) {
      var r = own(entry, ['locationId', 'pin', 'previous', 'organizationRevision', 'action', 'name', 'address', 'state', 'reason', 'correctedRevisionId', 'transferTarget', 'profilePin', 'actorUserId', 'recordedAt']);
      var revision = pin(r.pin); if (r.locationId !== choice.reference.id || revision.revision !== previous - 1 ||
          ['create', 'activate', 'deactivate', 'rename', 'correct', 'relocate', 'transfer'].indexOf(r.action) < 0 || ['active', 'inactive', 'transferred'].indexOf(r.state) < 0) return invalid();
      previous = revision.revision; integer(r.organizationRevision, 1); id(r.actorUserId); profile(r.profilePin);
      if (r.address !== null) text(r.address, 500);
      return Object.freeze({ pin: revision, action: r.action, name: text(r.name, 160), state: r.state,
        reason: text(r.reason, 2000), recordedAt: instant(r.recordedAt, true) });
    });
    if (!before && (!same(result[0].pin, choice.pin) || result[0].state !== 'active')) return invalid();
    var next = data.nextBeforeRevision === null ? null : integer(data.nextBeforeRevision, 1);
    var expectedNext = result.length && result[result.length - 1].pin.revision > 1 ? result[result.length - 1].pin.revision : null;
    if (next !== expectedNext) return invalid();
    return Object.freeze({ rows: Object.freeze(result), total: total, next: next });
  }
  function createController(options) {
    var generation = 0, alive = true, context = null, selected = null;
    var timeout = options.requestTimeoutMs === undefined ? REQUEST_TIMEOUT_MS : options.requestTimeoutMs;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > REQUEST_TIMEOUT_MS || typeof AbortController !== 'function') return invalid();
    var pending = new Set();
    var state = Object.freeze({ phase: 'idle', context: null, selected: null, history: null });
    function publish(phase, history) {
      state = Object.freeze({ phase: phase, context: context, selected: selected, history: history || null });
      if (alive && options.onChange) options.onChange(state); return state;
    }
    function cancelPending() { pending.forEach(function (entry) { entry.cancel(); }); pending.clear(); }
    function begin(phase) { generation++; cancelPending(); context = null; selected = null; publish(phase); return generation; }
    function marker() {
      var value = typeof options.getSessionMarker === 'function' ? options.getSessionMarker() : null;
      if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(value)) return invalid(); return value;
    }
    // Closure-only continuity comparison, never returned in state or used as
    // API authority. It catches same-actor session/CSRF swaps without an event.
    function capture() { return { account: accountIdentity(options.getAccount()), marker: marker() }; }
    function valid(token, identity) { return alive && token === generation && same(accountIdentity(options.getAccount()), identity.account) && marker() === identity.marker; }
    async function read(token, identity, path, body, field) {
      var abort = new AbortController(), rejectCancellation;
      var cancelled = new Promise(function (_, reject) { rejectCancellation = reject; });
      var entry = { cancel: function () { abort.abort(); rejectCancellation(new Error('Location request cancelled')); } };
      var timer = setTimeout(function () { abort.abort(); rejectCancellation(new Error('Location request deadline reached')); }, timeout);
      pending.add(entry);
      try {
        return await Promise.race([cancelled, (async function () {
          var request = body ? { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { method: 'GET', cache: 'no-store' };
          request.signal = abort.signal;
          var response = await options.fetch(path, request);
          if (!valid(token, identity)) throw new Error('Superseded');
          if (!response.ok) throw Object.assign(new Error('Unavailable'), { status: response.status });
          var result = await response.json();
          if (!valid(token, identity)) throw new Error('Superseded');
          if (field === 'account') {
            // The established /api/auth/me envelope intentionally has no
            // success flag. Keep its exact existing response contract.
            var accountEnvelope = own(result, ['account', 'requestId']); text(accountEnvelope.requestId, 200); return accountEnvelope.account;
          }
          if (!result || result.success !== true || !result.data) return invalid(); return result.data;
        })()]);
      } finally { clearTimeout(timer); pending.delete(entry); }
    }
    function fail(token, error) {
      if (!alive || token !== generation) return state;
      generation++; cancelPending(); context = null; selected = null;
      return publish(error && [401, 403].indexOf(error.status) >= 0 ? 'denied' : 'unavailable');
    }
    async function load() {
      var prior = context, requested = selected, token = begin('loading');
      try {
        var identity = capture();
        // The widget owns and can abort this fresh account read. It never
        // publishes/cancels the globally shared auth client's account load.
        var currentAccount = await read(token, identity, '/api/auth/me', null, 'account');
        if (!same(accountIdentity(currentAccount), identity.account)) return invalid();
        var fresh = validateContext(await read(token, identity, '/api/enterprise/context'), options.getAccount());
        if (!valid(token, identity) || fresh.selected !== null) return invalid();
        context = fresh;
        if (requested && prior && prior.binding === fresh.binding) selected = fresh.choices.find(function (choice) { return matchesChoice(choice, requested); }) || null;
        return publish(selected ? 'selected' : 'ready');
      } catch (error) { return fail(token, error); }
    }
    async function resolve(choice, token, identity) {
      var request = requestFor(choice), resolved = validateContext(await read(token, identity, request.path, request.body), options.getAccount());
      if (!resolved.selected || !matchesChoice(resolved.selected, choice)) return invalid(); return resolved;
    }
    async function freshSelection(choice, token, identity, resolved) {
      var fresh = validateContext(await read(token, identity, '/api/enterprise/context'), options.getAccount());
      var current = fresh.choices.find(function (entry) { return matchesChoice(entry, choice); });
      if (!current || fresh.binding !== resolved.binding || fresh.selected !== null) return invalid(); return { context: fresh, selected: current };
    }
    async function select(key) {
      var choice = context && context.choices.find(function (entry) { return entry.key === key; }), token = begin('selecting');
      try {
        if (!choice) return invalid(); var identity = capture();
        var resolved = await resolve(choice, token, identity), fresh = await freshSelection(choice, token, identity, resolved);
        if (!valid(token, identity)) return state; context = fresh.context; selected = fresh.selected; return publish('selected');
      } catch (error) { return fail(token, error); }
    }
    async function history(before) {
      var choice = selected, token = begin('history-loading');
      try {
        if (!choice || choice.kind !== 'canonical') return invalid(); if (before !== undefined && before !== null) integer(before, 1);
        var identity = capture(), resolved = await resolve(choice, token, identity);
        var data = historyRows(await read(token, identity, '/api/enterprise/locations/' + choice.reference.id + '/history' + (before ? '?beforeRevision=' + before : '')), choice, before);
        var fresh = await freshSelection(choice, token, identity, resolved);
        if (!valid(token, identity)) return state; context = fresh.context; selected = fresh.selected; return publish('history-ready', data);
      } catch (error) { return fail(token, error); }
    }
    return Object.freeze({ load: load, select: select, history: history, getState: function () { return state; },
      reset: function () { generation++; cancelPending(); selected = null; return publish(context ? 'ready' : 'idle'); },
      invalidate: function (phase) { generation++; cancelPending(); context = null; selected = null; return publish(phase === 'loading' ? 'loading' : 'idle'); },
      destroy: function () { generation++; cancelPending(); context = null; selected = null; alive = false; return publish('idle'); } });
  }
  var mounted = null;
  function mount(options) {
    if (!global || !global.document || mounted || ['command-center', 'business-profile', 'settings'].indexOf(options.activePage) < 0 ||
        !/^\/dashboard(?:\/|$)/.test(global.location.pathname) || (global.NorthStarDemoRuntime && global.NorthStarDemoRuntime.active)) return mounted;
    var session = global.NorthStarAccountSession, doc = global.document, main = doc.querySelector('main.main-content');
    if (!main || !session || typeof session.fetch !== 'function' || typeof session.getAccount !== 'function' || typeof session.load !== 'function') return null;
    var existing = doc.getElementById('northstar-location-context');
    if (existing) { mounted = existing.northstarLocationReview || null; return mounted; }
    var startup = doc.getElementById('northstar-location-context-startup'), recoverFocus = Boolean(startup && startup.contains(doc.activeElement)); if (startup) startup.remove();
    function element(tag, textValue, className) { var node = doc.createElement(tag); if (textValue) node.textContent = textValue; if (className) node.className = className; return node; }
    var section = element('section', '', 'northstar-location-context'); section.id = 'northstar-location-context'; section.setAttribute('aria-labelledby', 'locationContextHeading');
    var heading = element('h2', 'Location context'); heading.id = 'locationContextHeading';
    var top = element('div', '', 'location-context-top'), identityLabel = element('p', 'Company workspace', 'location-context-company');
    var status = element('p', 'Checking location context…', 'location-context-status'); status.id = 'locationContextStatus'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); status.setAttribute('aria-atomic', 'true');
    var refresh = element('button', 'Refresh locations', 'location-context-button'); refresh.type = 'button';
    var title = element('div'); title.append(identityLabel, heading); top.append(title, refresh);
    var note = element('p', 'Choose a location for administrative review on this page. Jobs, customers and financial records keep their existing scope.', 'location-context-note'); note.id = 'locationContextNote';
    var controls = element('div', '', 'location-context-controls'), label = element('label', 'Location to review'); label.htmlFor = 'locationContextSelect';
    var select = element('select'); select.id = 'locationContextSelect'; select.setAttribute('aria-describedby', 'locationContextStatus locationContextNote');
    var reset = element('button', 'Clear selection', 'location-context-button'); reset.type = 'button';
    var history = element('button', 'View location history', 'location-context-button'); history.type = 'button'; history.hidden = true;
    var selectedLabel = element('p', '', 'location-context-selected'), selectedReference = element('p', '', 'location-context-reference'), checked = element('p', '', 'location-context-note');
    var fullChoices = element('div', '', 'location-context-full-choices'); fullChoices.hidden = true;
    var availability = element('p', '', 'location-context-note');
    var links = element('div', '', 'location-context-links');
    [['Business Profile offices', '/dashboard/business-profile?section=headquarters#section-headquarters'], ['Company settings', '/dashboard/settings']].forEach(function (item) { var link = element('a', item[0]); link.href = item[1]; links.append(link); });
    var historyArea = element('div', '', 'location-context-history'); historyArea.hidden = true;
    var historyTitle = element('h3', 'Location history'), historyCount = element('p', '', 'location-context-note'), historyList = element('ol'); historyTitle.tabIndex = -1;
    var older = element('button', 'Older revisions', 'location-context-button'); older.type = 'button'; older.hidden = true;
    historyArea.append(historyTitle, historyCount, historyList, older); controls.append(label, select, reset, history);
    var handoffArea = element('div', '', 'location-context-handoff');
    var handoffRequest = null;
    function readHandoff() { try { handoffRequest = parseHandoff(global.location.hash); } catch (_) { handoffRequest = 'invalid'; } }
    readHandoff();
    section.append(top, note, status, handoffArea, controls, fullChoices, availability, selectedLabel, selectedReference, checked, links, historyArea);
    main.insertBefore(section, main.firstChild);
    // These controls own only this review. Do not dirty a surrounding editor.
    ['input', 'change'].forEach(function (name) { section.addEventListener(name, function (event) { event.stopPropagation(); }); });
    function sessionMarker() {
      var values = doc.cookie.split(';').map(function (part) { return part.trim(); }).filter(function (part) { return part.slice(0, part.indexOf('=')) === 'northstar_csrf'; });
      if (values.length !== 1) return null;
      try { return decodeURIComponent(values[0].slice(values[0].indexOf('=') + 1)); } catch (_error) { return null; }
    }
    var controller = createController({ fetch: session.fetch, getAccount: session.getAccount, getSessionMarker: sessionMarker, onChange: render });
    var optionKeys = [], historyCursor = null, focusAfterSelection = false, focusAfterHistory = false, active = true;
    function render(state) {
      var pending = ['loading', 'selecting', 'history-loading'].indexOf(state.phase) >= 0;
      section.dataset.state = state.phase; section.setAttribute('aria-busy', String(pending));
      select.disabled = pending || !state.context; reset.disabled = !state.selected && !pending; history.hidden = !state.selected || state.selected.kind !== 'canonical' || ['owner', 'admin'].indexOf(state.context.identity.role) < 0;
      selectedLabel.textContent = ''; selectedReference.textContent = ''; fullChoices.replaceChildren(); fullChoices.hidden = true;
      checked.textContent = ''; availability.textContent = ''; historyArea.hidden = true; historyList.replaceChildren(); historyCount.textContent = ''; older.hidden = true; historyCursor = null;
      handoffArea.replaceChildren(); handoffArea.hidden = !handoffRequest;
      select.replaceChildren(); optionKeys = [];
      var placeholder = element('option', pending ? 'Checking locations…' : 'Choose a location'); placeholder.value = ''; select.append(placeholder);
      identityLabel.textContent = 'Company workspace';
      status.textContent = pending ? 'Checking location context. Previous selection and history are cleared.' :
        state.phase === 'denied' ? 'Location access is unavailable for this account. Refresh after access is restored.' :
          state.phase === 'unavailable' ? 'Locations could not be verified. Refresh locations to try again. Reload this page if your account access changed.' :
            state.phase === 'idle' ? 'Location context was cleared. Refresh locations to continue.' : 'Locations checked. Selection applies only to this page’s administrative review.';
      if (state.context) {
        var presentation = presentChoices(state.context.choices);
        var account = session.getAccount(); if (account && account.organization && typeof account.organization.name === 'string') identityLabel.textContent = account.organization.name.slice(0, 500) || 'Company workspace';
        ['canonical', 'legacy'].forEach(function (kind) {
          var group = element('optgroup'); group.label = kind === 'canonical' ? 'Registered locations' : 'Business Profile offices';
          presentation.filter(function (choice) { return choice.kind === kind; }).forEach(function (choice) {
            var option = element('option', choice.label); option.value = String(optionKeys.length); optionKeys.push(choice.key); option.selected = Boolean(state.selected && state.selected.key === choice.key); group.append(option);
          }); if (group.children.length) select.append(group);
        });
        var expanded = presentation.filter(function (choice) { return choice.expanded; });
        if (expanded.length) {
          fullChoices.hidden = false;
          fullChoices.append(element('p', 'Some references are long. These wrapped choices show each full reference before you select it.', 'location-context-note'));
          expanded.forEach(function (choice) {
            var button = element('button', '', 'location-context-button location-context-full-choice'); button.type = 'button';
            button.append(element('span', (choice.kind === 'canonical' ? 'Registered location · ' : 'Profile office · ') + choice.fullReference, 'location-context-reference'), element('span', choice.rawLabel));
            button.addEventListener('click', function () { chooseKey(choice.key); }); fullChoices.append(button);
          });
        }
        availability.textContent = state.context.canonicalTotal === 0 ? 'No active registered locations. Existing Business Profile offices remain separate and available for reference review.' :
          state.context.truncated ? 'Showing ' + state.context.canonicalShown + ' of ' + state.context.canonicalTotal + ' active registered locations. This list is partial; no other location is selected.' :
            state.context.canonicalTotal + ' active registered location' + (state.context.canonicalTotal === 1 ? '' : 's') + '. Profile offices remain separate references.';
        checked.textContent = 'Last checked ' + new Date(state.context.observedAt).toLocaleString() + '. Refresh to check for changes.';
      }
      if (handoffRequest) {
        var requestedChoice = state.context && handoffRequest !== 'invalid' && state.context.identity.company === handoffRequest.company && state.context.choices.find(function (choice) { return choice.kind === 'canonical' && choice.reference.id === handoffRequest.locationId && same(choice.pin, handoffRequest.pin); });
        handoffArea.append(element('p', requestedChoice ? 'The requested location matches a current authorized source. Confirm a new administrative review here; no operational scope will change.' : pending ? 'Checking the requested location against current access…' : 'The requested location cannot be verified for this current session and source. No requested reference or hidden location details are displayed.', 'location-context-note'));
        if (requestedChoice && !pending) {
          var accept = element('button', 'Review requested location', 'location-context-button'); accept.type = 'button';
          accept.addEventListener('click', function () { var key = requestedChoice.key; handoffRequest = null; chooseKey(key); }); handoffArea.append(accept);
        }
      }
      if (state.selected) {
        var selectedPresentation = presentation.find(function (choice) { return choice.key === state.selected.key; });
        selectedLabel.textContent = (state.selected.kind === 'canonical' ? 'Registered location: ' : 'Profile office reference: ') + selectedPresentation.label;
        if (selectedPresentation.disambiguated) selectedReference.textContent = 'Full reference: ' + selectedPresentation.fullReference;
      }
      if (state.history) {
        historyArea.hidden = false; historyCount.textContent = 'Showing ' + state.history.rows.length + ' of ' + state.history.total + ' immutable revisions.';
        state.history.rows.forEach(function (row) {
          var item = element('li'), line = element('strong', 'Revision ' + row.pin.revision + ' · ' + row.action + ' · ' + row.state), name = element('p', row.name), reason = element('p', row.reason), time = element('p', new Date(row.recordedAt).toLocaleString(), 'location-context-note'); item.append(line, name, reason, time); historyList.append(item);
        }); historyCursor = state.history.next; older.hidden = historyCursor === null;
      }
      if (!pending && focusAfterSelection) { focusAfterSelection = false; select.focus({ preventScroll: true }); }
      if (!pending && focusAfterHistory) { focusAfterHistory = false; (state.history ? historyTitle : refresh).focus({ preventScroll: true }); }
      if (!pending && recoverFocus) { recoverFocus = false; refresh.focus({ preventScroll: true }); }
    }
    function revalidate() {
      if (!active || doc.visibilityState === 'hidden') return controller.invalidate();
      return controller.load();
    }
    function clear() { focusAfterSelection = focusAfterHistory = false; return controller.reset(); }
    function chooseKey(key) { focusAfterSelection = true; controller.select(key); }
    select.addEventListener('change', function () { var key = optionKeys[Number(select.value)]; if (select.value === '' || !key) return clear(); chooseKey(key); });
    reset.addEventListener('click', clear);
    refresh.addEventListener('click', function () { focusAfterSelection = focusAfterHistory = false; revalidate(); });
    history.addEventListener('click', function () { focusAfterHistory = true; controller.history(); }); older.addEventListener('click', function () { focusAfterHistory = true; controller.history(historyCursor); });
    global.addEventListener('northstar:account', function () { focusAfterSelection = focusAfterHistory = false; controller.invalidate(); });
    global.addEventListener('northstar:auth-generation', function () { focusAfterSelection = focusAfterHistory = false; controller.invalidate(); });
    global.addEventListener('hashchange', function () { var priorIntent = handoffRequest; readHandoff(); if (!priorIntent && !handoffRequest) return; focusAfterSelection = focusAfterHistory = false; controller.invalidate(); if (active && doc.visibilityState !== 'hidden') controller.load(); });
    global.addEventListener('pagehide', function () { active = false; focusAfterSelection = focusAfterHistory = false; controller.invalidate(); });
    global.addEventListener('pageshow', function (event) { active = true; if (event.persisted) revalidate(); });
    doc.addEventListener('visibilitychange', function () { if (doc.visibilityState === 'hidden') { focusAfterSelection = focusAfterHistory = false; controller.invalidate(); } else if (active) revalidate(); });
    mounted = Object.freeze({ refresh: revalidate, clear: clear });
    Object.defineProperty(section, 'northstarLocationReview', { value: mounted });
    if (doc.visibilityState !== 'hidden') controller.load(); return mounted;
  }
  return Object.freeze({ REQUEST_TIMEOUT_MS: REQUEST_TIMEOUT_MS, validateContext: validateContext, presentChoices: presentChoices, accountIdentity: accountIdentity, requestFor: requestFor,
    historyRows: historyRows, parseHandoff: parseHandoff, createController: createController, mount: mount });
});
