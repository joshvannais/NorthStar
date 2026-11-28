'use strict';
const ui = require('../../public/js/location-context');
const id = n => 'a2000000-0000-4000-8000-' + String(n).padStart(12, '0');
const clone = value => JSON.parse(JSON.stringify(value));
const account = () => ({ user: { id: id(1), status: 'active' }, organization: { id: id(2), name: 'Local company' }, membership: { id: id(3), role: 'owner', status: 'active' } });
const profile = () => ({ id: id(4), version: 'org-profile-v1', hash: 'c'.repeat(64) });
const provenance = declaration => ({ declarationId: declaration, declaredByActorId: id(1), declaredAt: '2026-11-28T16:00:00.000Z' });
function context() {
  return { contract: 'northstar.enterprise.context.v1', binding: 'a'.repeat(64), observedAt: '2026-11-28T16:00:00.000Z', actor: { id: id(1), role: 'owner' }, company: { organizationId: id(2) }, membership: { id: id(3) }, source: { kind: 'canonical_business_profile', profilePin: profile() },
    locations: [{ label: 'Headquarters', reference: { kind: 'legacy_location_reference', organizationId: id(2), locationKey: 'headquarters', profilePin: profile(), provenance: provenance(id(4)) } }], selectedLocation: null,
    canonicalContext: { contract: 'northstar.enterprise.canonical-location-context.v1', locations: [5, 7].map(n => ({ label: n === 5 ? 'Registered 北 · 🌲' : 'Other registered site', reference: { kind: 'location_identity', organizationId: id(2), id: id(n), provenance: provenance(id(n + 1)) }, pin: { id: id(n + 1), revision: 2, digest: 'd'.repeat(64) }, binding: String(n).repeat(64) })), total: 2, truncated: false, selectedLocation: null } };
}
function resolved(kind = 'canonical', index = 0) {
  const c = context(); if (kind === 'canonical') c.canonicalContext.selectedLocation = clone(c.canonicalContext.locations[index]); else c.selectedLocation = clone(c.locations[index]); return c;
}
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => ({ success: true, data }) });
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function harness(queue = [], options = {}) {
  let current = account(), serverAccount = null, marker = 's'.repeat(43); const calls = [], states = [];
  const controller = ui.createController({ ...options, getAccount: () => current, getSessionMarker: () => marker, onChange: state => states.push(state), fetch: async (url, options) => {
    calls.push({ url, options }); if (url === '/api/auth/me') return { ok: true, status: 200, json: async () => ({ account: serverAccount || current, requestId: 'local-fixture' }) };
    const next = queue.shift(); if (!next) throw new Error('Unprepared transport'); return typeof next === 'function' ? next(url, options) : next;
  } });
  return { controller, calls, states, queue, account: value => { current = value; }, serverAccount: value => { serverAccount = value; }, marker: value => { marker = value; } };
}
async function select(h, index = 0, kind = 'canonical') {
  h.queue.push(response(context())); await h.controller.load();
  h.queue.push(response(resolved(kind, index)), response(context()));
  return h.controller.select(kind === 'canonical' ? 'canonical:' + id(index ? 7 : 5) : 'legacy:headquarters');
}
function history() {
  return { history: [{ locationId: id(5), pin: { id: id(6), revision: 2, digest: 'd'.repeat(64) }, previous: { id: id(9), revision: 1, digest: 'e'.repeat(64) }, organizationRevision: 2, action: 'activate', name: 'Registered 北 · 🌲', address: null, state: 'active', reason: 'Reviewed explicit declaration', correctedRevisionId: null, transferTarget: null, profilePin: profile(), actorUserId: id(1), recordedAt: '2026-11-28T16:00:00.000123Z' }], total: 2, nextBeforeRevision: 2 };
}

describe('Mission29 1E actual typed context and controller', () => {
  test('ordinary unique names retain their raw label and cross-kind group names stay separate', () => {
    const raw = context(); raw.canonicalContext.locations[0].label = 'Headquarters';
    const choices = ui.validateContext(raw, account()).choices, shown = ui.presentChoices(choices);
    expect(shown.map(row => row.label)).toEqual(choices.map(row => row.label));
    expect(shown.every(row => !row.disambiguated)).toBe(true); expect(Object.isFrozen(shown)).toBe(true);
  });
  test.each(['exact', 'NFC', 'whitespace', 'case'])('duplicate %s display names get stable distinct identity codes without changing raw API values', variant => {
    const raw = context(), rows = raw.canonicalContext.locations;
    rows[0].label = variant === 'NFC' ? 'Café site' : 'Shared registered name';
    rows[1].label = variant === 'NFC' ? 'Cafe\u0301 site' : variant === 'whitespace' ? 'Shared  registered\u00a0name' : variant === 'case' ? 'SHARED REGISTERED NAME' : rows[0].label;
    const choices = ui.validateContext(raw, account()).choices, before = JSON.stringify(choices), requests = choices.map(ui.requestFor), shown = ui.presentChoices(choices);
    const registered = shown.filter(row => row.kind === 'canonical');
    expect(new Set(registered.map(row => row.label)).size).toBe(2); expect(registered.every(row => row.disambiguated && row.label.startsWith(row.referenceCode + ' · '))).toBe(true);
    expect(registered.map(row => row.rawLabel)).toEqual(rows.map(row => row.label));
    expect(ui.presentChoices([...choices].reverse()).slice().reverse()).toEqual(shown);
    expect(JSON.stringify(choices)).toBe(before); expect(choices.map(ui.requestFor)).toEqual(requests);
  });
  test.each(['canonical', 'legacy'])('colliding shortened %s references expand to the exact full identity independent of ordering', kind => {
    const raw = context(), identities = kind === 'canonical' ? ['a4000000-1111-4000-8000-000000001111', 'a4000000-2222-4000-8000-000000001111'] : ['OfficeAA.middle-one.ZZZZZZZZ', 'OfficeAA.middle-two.ZZZZZZZZ'];
    if (kind === 'canonical') raw.canonicalContext.locations.forEach((row, index) => { row.reference.id = identities[index]; row.label = 'Shared name'; });
    else { raw.locations.push(clone(raw.locations[0])); raw.locations.forEach((row, index) => { row.reference.locationKey = identities[index]; row.label = 'Headquarters'; }); }
    const choices = ui.validateContext(raw, account()).choices, shown = ui.presentChoices(choices).filter(row => row.kind === kind);
    expect(shown.map(row => row.referenceCode)).toEqual(identities); expect(shown.every(row => row.expanded)).toBe(true);
    expect(new Set(shown.map(row => row.label)).size).toBe(2); expect(shown.every(Object.isFrozen)).toBe(true);
    expect(ui.presentChoices([...choices].reverse()).slice().reverse()).toEqual(ui.presentChoices(choices));
  });
  test('a literal raw name resembling a decorated duplicate cannot collide with its visible label', () => {
    const raw = context(), other = clone(raw.canonicalContext.locations[0]);
    raw.canonicalContext.locations.forEach(row => { row.label = 'Shared name'; });
    const decorated = ui.presentChoices(ui.validateContext(raw, account()).choices).find(row => row.kind === 'canonical').label;
    other.reference.id = id(90); other.label = decorated; raw.canonicalContext.locations.push(other); raw.canonicalContext.total++;
    const shown = ui.presentChoices(ui.validateContext(raw, account()).choices).filter(row => row.kind === 'canonical');
    expect(new Set(shown.map(row => row.label)).size).toBe(3); expect(shown.every(row => row.disambiguated)).toBe(true);
  });
  test('copies exact distinct office/canonical references and creates only matching versioned read-only selection requests', () => {
    const raw = context(), parsed = ui.validateContext(raw, account()); raw.canonicalContext.locations[0].label = 'mutated';
    expect(parsed.choices.map(c => c.kind)).toEqual(['legacy', 'canonical', 'canonical']);
    expect(parsed.choices[1].label).toBe('Registered 北 · 🌲'); expect(Object.isFrozen(parsed.choices[1].reference.provenance)).toBe(true);
    expect(ui.requestFor(parsed.choices[0])).toMatchObject({ path: '/api/enterprise/context/resolve', body: { contract: 'northstar.enterprise.context.v1', location: { kind: 'legacy_location_reference', locationKey: 'headquarters' } } });
    expect(ui.requestFor(parsed.choices[1])).toMatchObject({ path: '/api/enterprise/context/resolve-canonical', body: { contract: 'northstar.enterprise.canonical-location-context.v1', location: { reference: { kind: 'location_identity' }, pin: { revision: 2 } } } });
    expect(parsed.selected).toBeNull();
  });
  test.each(['contract', 'binding', 'observedAt', 'actor', 'company', 'membership', 'source', 'locations', 'selectedLocation', 'canonicalContext'])('invalid presence/value for %s never becomes a usable context', key => {
    for (const value of ['missing', null, undefined]) { if (key === 'selectedLocation' && value === null) continue; const c = context(); if (value === 'missing') delete c[key]; else c[key] = value; expect(() => ui.validateContext(c, account())).toThrow(); }
  });
  test.each([
    c => { c.actor.id = id(99); }, c => { c.actor.role = 'admin'; }, c => { c.company.organizationId = id(99); }, c => { c.membership.id = id(99); },
    c => { c.source.profilePin.hash = null; }, c => { c.source.profilePin.version = 'org-profile-v0'; }, c => { c.observedAt = '2026-02-30T16:00:00.000Z'; },
    c => { c.canonicalContext.contract = 'unknown'; }, c => { c.canonicalContext.total = 1; }, c => { c.canonicalContext.truncated = true; },
    c => { c.canonicalContext.locations[0].reference.organizationId = id(99); }, c => { c.canonicalContext.locations[0].pin.id = id(99); },
    c => { c.canonicalContext.locations[0].pin.revision = 0; }, c => { c.canonicalContext.locations[0].pin.digest = 'D'.repeat(64); },
    c => { c.canonicalContext.locations[0].reference.provenance.declaredAt = 'invalid'; }, c => { c.canonicalContext.locations[0].label = '\ud800'; },
    c => { c.canonicalContext.locations[0].label = 'x'.repeat(161); }, c => { c.canonicalContext.locations.push(clone(c.canonicalContext.locations[0])); c.canonicalContext.total++; },
    c => { c.locations[0].reference.kind = 'location_identity'; }, c => { c.locations[0].reference.profilePin.id = id(99); },
    c => { c.locations[0].reference.provenance.declaredByActorId = id(99); }, c => { c.locations[0].reference.locationKey = '*'; },
    c => { c.locations.push(clone(c.locations[0])); }, c => { delete c.canonicalContext.locations[0]; }, c => { c.canonicalContext.locations.extra = true; },
    c => { c.unrequestedGrant = true; }, c => { c.actor.grant = true; },
  ])('rejects malformed, foreign, ambiguous or conflicting source case %#', mutate => { const c = context(); mutate(c); expect(() => ui.validateContext(c, account())).toThrow(); });
  test('rejects source getters without invoking them and rejects inactive/demo/foreign account identity', () => {
    const c = context(); let calls = 0; Object.defineProperty(c, 'binding', { enumerable: true, get() { calls++; return 'a'.repeat(64); } });
    expect(() => ui.validateContext(c, account())).toThrow(); expect(calls).toBe(0);
    for (const mutate of [a => { a.mode = 'demo'; }, a => { a.user.status = 'pending'; }, a => { a.membership.status = 'revoked'; }, a => { a.organization.id = id(99); }, a => { a.membership.role = '*'; }]) { const a = account(); mutate(a); expect(() => ui.validateContext(context(), a)).toThrow(); }
  });
  test('empty registered scope retains explicit office references; bounded canonical availability remains partial', () => {
    const empty = context(); empty.canonicalContext.locations = []; empty.canonicalContext.total = 0;
    const result = ui.validateContext(empty, account()); expect(result.canonicalTotal).toBe(0); expect(result.choices).toHaveLength(1); expect(result.selected).toBeNull();
    const partial = context(); partial.canonicalContext.total = 2000; partial.canonicalContext.truncated = true;
    expect(ui.validateContext(partial, account())).toMatchObject({ canonicalTotal: 2000, canonicalShown: 2, truncated: true });
  });
  test.each(['canonical', 'legacy'])('stable explicit %s selection is fresh, remains selected on benign reload, and clear restores no default', async kind => {
    const h = harness(); await select(h, 0, kind); expect(h.controller.getState().selected.kind).toBe(kind);
    expect(h.calls.filter(c => c.options.method === 'POST')).toHaveLength(1);
    expect(h.calls.every(c => c.options.cache === 'no-store')).toBe(true);
    h.queue.push(response(context())); await h.controller.load(); expect(h.controller.getState().selected.kind).toBe(kind);
    h.controller.reset(); expect(h.controller.getState().selected).toBeNull(); expect(h.controller.getState().context.selected).toBeNull();
  });
  test('history requires a positive canonical selection, re-resolves both sides of real history and clears before pending work', async () => {
    const h = harness(); await select(h); h.queue.push(response(resolved()), response(history()), response(context()));
    await h.controller.history(); expect(h.controller.getState().history.rows).toHaveLength(1);
    expect(h.states.some(s => s.phase === 'history-loading' && s.context === null && s.selected === null && s.history === null)).toBe(true);
    expect(h.calls.at(-2).url).toBe('/api/enterprise/locations/' + id(5) + '/history');
    h.controller.reset(); expect(h.controller.getState().history).toBeNull();
  });
  test.each([400, 401, 403, 409, 503])('a %s response clears private selection/history and explicit recovery never restores it automatically', async status => {
    const h = harness(); await select(h); h.queue.push(response({}, status)); await h.controller.history();
    expect(h.controller.getState()).toMatchObject({ phase: [401, 403].includes(status) ? 'denied' : 'unavailable', context: null, selected: null, history: null });
    h.queue.push(response(context())); await h.controller.load(); expect(h.controller.getState().selected).toBeNull();
  });
  test.each(['reset', 'invalidate', 'destroy', 'account'])('late initial response.json cannot restore values after %s', async action => {
    const body = deferred(), entered = deferred(), h = harness([{ ok: true, status: 200, json() { entered.resolve(); return body.promise; } }]);
    const pending = h.controller.load(); await entered.promise;
    if (action === 'account') h.account({ ...account(), organization: { id: id(99) } }); else h.controller[action]();
    body.resolve({ success: true, data: context() }); await pending; expect(h.controller.getState().context).toBeNull(); expect(h.controller.getState().selected).toBeNull();
  });
  test('a delayed older load body cannot replace a new successful context or a later denial', async () => {
    const body = deferred(), entered = deferred(), h = harness([{ ok: true, json() { entered.resolve(); return body.promise; } }]);
    const older = h.controller.load(); await entered.promise; h.queue.push(response(context())); await h.controller.load();
    h.queue.push(response({}, 403)); await h.controller.load(); body.resolve({ success: true, data: context() }); await older;
    expect(h.controller.getState()).toMatchObject({ phase: 'denied', context: null, selected: null, history: null });
  });
  test.each(['reset', 'invalidate', 'destroy'])('late selection response.json stays cancelled after %s', async action => {
    const h = harness([response(context())]); await h.controller.load(); const body = deferred(), entered = deferred();
    h.queue.push({ ok: true, json() { entered.resolve(); return body.promise; } }); const pending = h.controller.select('canonical:' + id(5)); await entered.promise;
    expect(h.controller.getState().selected).toBeNull(); h.controller[action](); body.resolve({ success: true, data: resolved() }); await pending;
    expect(h.controller.getState().selected).toBeNull(); expect(h.calls).toHaveLength(3);
  });
  test('late history body cannot restore another selection after reset and a complete new selection', async () => {
    const h = harness(); await select(h); const body = deferred(), entered = deferred();
    h.queue.push(response(resolved()), { ok: true, json() { entered.resolve(); return body.promise; } });
    const older = h.controller.history(); await entered.promise; h.controller.reset();
    await select(h, 1); body.resolve({ success: true, data: history() }); await older;
    expect(h.controller.getState().selected.key).toBe('canonical:' + id(7)); expect(h.controller.getState().history).toBeNull();
  });
  test.each(['load', 'select', 'history'])('same-actor changed session marker denies a late %s JSON body without requiring an account event', async action => {
    const h = harness(); if (action === 'select') { h.queue.push(response(context())); await h.controller.load(); } if (action === 'history') { await select(h); h.queue.push(response(resolved())); }
    const held = deferred(), entered = deferred(); h.queue.push({ ok: true, json() { entered.resolve(); return held.promise; } });
    const pending = action === 'load' ? h.controller.load() : action === 'select' ? h.controller.select('canonical:' + id(5)) : h.controller.history();
    await entered.promise; h.marker('t'.repeat(43)); held.resolve({ success: true, data: action === 'load' ? context() : action === 'select' ? resolved() : history() }); await pending;
    expect(h.controller.getState()).toMatchObject({ context: null, selected: null, history: null });
    h.queue.push(response(context())); await h.controller.load(); expect(h.controller.getState().selected).toBeNull(); expect(h.controller.getState().context).not.toBeNull();
  });
  test.each([null, undefined, '', 'short', 'x'.repeat(513), 'x'.repeat(32) + ';other=cookie'])('missing/ambiguous or malformed local session marker %# cannot publish a context', async marker => {
    const h = harness([response(context())]); h.marker(marker); await h.controller.load(); expect(h.controller.getState().context).toBeNull(); expect(h.calls).toHaveLength(0);
  });
  test.each(['binding', 'pin', 'label', 'missing'])('a changed %s between successful resolve and fresh discovery withholds the selection', async changed => {
    const h = harness([response(context())]); await h.controller.load(); const fresh = context();
    if (changed === 'binding') fresh.binding = 'f'.repeat(64); if (changed === 'pin') fresh.canonicalContext.locations[0].pin.digest = 'f'.repeat(64);
    if (changed === 'label') fresh.canonicalContext.locations[0].label = 'Changed'; if (changed === 'missing') { fresh.canonicalContext.locations.shift(); fresh.canonicalContext.total--; }
    h.queue.push(response(resolved()), response(fresh)); await h.controller.select('canonical:' + id(5)); expect(h.controller.getState()).toMatchObject({ phase: 'unavailable', context: null, selected: null });
  });
  test('wrong kind, implicit defaults, unrequested selection and foreign history fail closed', async () => {
    const h = harness([response(resolved())]); await h.controller.load(); expect(h.controller.getState().context).toBeNull();
    h.queue.push(response(context())); await h.controller.load(); await h.controller.select('*'); expect(h.controller.getState().selected).toBeNull();
    const choice = ui.validateContext(context(), account()).choices[1], foreign = history(); foreign.history[0].locationId = id(99);
    expect(() => ui.historyRows(foreign, choice)).toThrow(); const stale = history(); stale.history[0].pin.digest = 'f'.repeat(64); expect(() => ui.historyRows(stale, choice)).toThrow();
  });
  test.each(['headers', 'body'])('never-settling %s reaches a bounded unavailable state, aborts and permits explicit recovery', async kind => {
    const never = () => new Promise(() => {}), h = harness([kind === 'headers' ? never : { ok: true, status: 200, json: never }], { requestTimeoutMs: 20 });
    await h.controller.load(); expect(h.controller.getState()).toMatchObject({ phase: 'unavailable', context: null, selected: null, history: null });
    expect(h.calls.find(call => call.url === '/api/enterprise/context').options.signal.aborted).toBe(true);
    h.queue.push(response(context())); await h.controller.load(); expect(h.controller.getState().phase).toBe('ready');
  });
  test.each(['reset', 'invalidate', 'destroy'])('%s aborts and settles never-headers/body work without waiting for its deadline', async action => {
    for (const kind of ['headers', 'body']) {
      const entered = deferred(), never = () => new Promise(() => {}), h = harness([kind === 'headers' ? () => { entered.resolve(); return never(); } : { ok: true, json() { entered.resolve(); return never(); } }]);
      const pending = h.controller.load(); await entered.promise; h.controller[action](); await pending;
      expect(h.controller.getState().context).toBeNull(); expect(h.calls.at(-1).options.signal.aborted).toBe(true);
    }
  });
  test('repeated refresh cancels each prior never-settling request, leaving no growing set of active reads', async () => {
    const h = harness(), work = [], signals = [];
    for (let index = 0; index < 5; index++) {
      const entered = deferred(); h.queue.push((_url, options) => { signals.push(options.signal); entered.resolve(); return new Promise(() => {}); });
      work.push(h.controller.load()); await entered.promise;
      expect(signals.filter(signal => !signal.aborted)).toHaveLength(1);
    }
    h.controller.reset(); await Promise.all(work); expect(signals.every(signal => signal.aborted)).toBe(true);
  });
  test.each([0, -1, null, false, '20', 12001, NaN, Infinity])('invalid or extended deadline %# cannot silently weaken the default', deadline => {
    expect(() => harness([], { requestTimeoutMs: deadline })).toThrow(); expect(ui.REQUEST_TIMEOUT_MS).toBe(12000);
  });
  test('a fresh changed account tuple fails closed without replacing the shared account client or fetching context', async () => {
    const h = harness(); h.serverAccount({ ...account(), organization: { id: id(99) } }); await h.controller.load();
    expect(h.controller.getState().context).toBeNull(); expect(h.calls.map(call => call.url)).toEqual(['/api/auth/me']);
  });
});
