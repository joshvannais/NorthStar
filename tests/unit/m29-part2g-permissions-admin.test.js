'use strict';
const crypto = require('node:crypto'), ui = require('../../public/js/permissions-admin');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const roles = require('../../src/enterprise/customRoleContract'), assignments = require('../../src/enterprise/assignmentContract'), delegation = require('../../src/enterprise/delegationContract'), assurance = require('../../src/enterprise/assuranceContract'), recovery = require('../../src/enterprise/recoveryContract');
const id = n => 'a2000000-0000-4000-8000-' + String(n).padStart(12, '0'), digest = 'a'.repeat(64), pin = () => ({ id: id(5), revision: 1, digest });
const account = role => ({ user: { id: id(1), status: 'active' }, organization: { id: id(2), name: 'Fictional company' }, membership: { id: id(3), status: 'active', role: role || 'owner' } });
const authority = () => ({ binding: digest });
const role = () => ({ roleId: id(4), pin: pin(), state: 'active', definition: { name: 'Field reviewer', capabilityContract: require('../../src/enterprise/capabilityContract').CONTRACT, requirements: roles.catalogue() } });
function data() {
  const subject = { userId: id(7), membershipId: id(8), role: 'member', membershipStatus: 'active', pin: digest };
  return { roles: { authority: authority(), roles: [role()], supportedRequirements: roles.catalogue(), truncated: false, total: 1 }, assignments: { authority: authority(), assignments: [{ assignmentId: id(9), pin: pin(), state: 'revoked', grant: { actorUserId: id(7), requirements: roles.catalogue(), scope: { kind: 'company' }, expiresAt: '2030-01-01T00:00:00.000Z' } }], truncated: false, total: 1 },
    delegations: { authority: authority(), delegations: [{ delegationId: id(10), pin: pin(), state: 'issued' }], truncated: false, total: 1 }, policy: { authority: authority(), policy: null }, assurance: { contract: 'northstar.enterprise.assurance.v1', authority: authority(), status: 'unconfigured', evidence: [], policy: null, adapterAvailable: false },
    mine: { authority: authority(), subject: { ...subject, userId: id(1) }, expected: { id: null, revision: 0, digest: null }, sessions: [] },
    subject: { authority: authority(), subject, expected: { id: null, revision: 0, digest: null }, sessions: [] }, subjectHistory: { items: [{ subjectUserId: id(7), action: 'revoke_membership', pin: pin() }] },
    context: { canonicalContext: { locations: [{ reference: { id: id(11) } }], truncated: false } } };
}
const basic = { action: 'create', name: 'Field reviewer', requirements: [0, 6, 8], reason: 'Reviewed explicit local authority' };
function build(kind, input, source = data(), actor = account()) { return ui.buildRequest(kind, input, source, actor, crypto.randomUUID, Date.now()); }
const reply = value => ({ ok: true, status: 200, json: async () => ({ success: true, data: value }) });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function harness(options = {}) {
  let actor = account(), marker = 'x'.repeat(43), clock = Date.now(); const calls = [], overrides = new Map(), source = data();
  const byPath = { '/api/enterprise/roles': source.roles, '/api/enterprise/assignments/': source.assignments, '/api/enterprise/delegations/': source.delegations, '/api/enterprise/recovery/mine': source.mine,
    '/api/enterprise/assurance/session': source.assurance, '/api/enterprise/assurance/policy': source.policy, '/api/enterprise/context': source.context };
  const controller = ui.createController({ getAccount: () => actor, getSessionMarker: () => marker, uuid: crypto.randomUUID, now: () => clock, ...options,
    fetch: async (url, request) => { calls.push({ url, request }); if (overrides.has(url)) return overrides.get(url)(request);
      if (url === '/api/auth/me') return { ok: true, status: 200, json: async () => ({ account: actor, requestId: 'fictional' }) };
      if (url.endsWith('/preview')) return reply({ plan: { contract: roles.REVIEW, consequence: 'Definition history only' }, review: { contract: roles.REVIEW, digest, confirmed: false } });
      if (url.endsWith('/commit')) return reply({ receipt: { roleId: id(12), pin: pin() }, replayed: false });
      return reply(byPath[url]); } });
  return { controller, calls, source, overrides, setActor: value => { actor = value; }, setMarker: value => { marker = value; }, advance: ms => { clock += ms; } };
}
describe('Mission29 2G requests compose actual accepted contracts without creating grants', () => {
  test.each(roles.ACTIONS)('role %s uses the accepted closed contract', action => { const body = build('role', { ...basic, action, id: id(4) }); expect(roles.normalize(body)).toEqual(body); expect(Object.isFrozen(body)).toBe(true); });
  test.each(['approve', 'reject', 'cancel'])('delegation %s retains null operationReview and no execute packet', action => { const body = build('delegation', { action, id: id(10), reason: basic.reason }); expect(delegation.normalize(body)).toEqual(body); expect(body.proposal).toBeNull(); });
  test('assignment grant pins exact active role/recipient and canonical location references', () => {
    const body = build('assignment', { action: 'grant', roleId: id(4), subjectUserId: id(7), requirements: [8, 10], scope: 'locations', locationIds: [id(11)], expiresAt: '2030-01-01T00:00:00.000Z', reason: basic.reason });
    expect(assignments.normalize(body)).toEqual(body); expect(body.grant.membershipId).toBe(id(8)); expect(body.grant.rolePin).toEqual(pin());
  });
  test('revoke cannot replace a grant', () => { const body = build('assignment', { action: 'revoke', id: id(9), reason: basic.reason }); expect(assignments.normalize(body)).toEqual(body); expect(body.grant).toBeNull(); });
  test.each(['set', 'disable'])('policy %s stays separate from adapter availability or provider proof', action => {
    const source = data(); if (action === 'disable') source.policy.policy = { pin: pin() };
    const body = build('policy', { action, adapterId: 'controlled.local', audience: 'northstar.local', minimumFactors: 2, requireFederation: false, maxAuthenticationAgeSeconds: 300, challengeLifetimeSeconds: 120, reason: basic.reason }, source);
    expect(assurance.policy(body)).toEqual(body); expect(body).not.toHaveProperty('assertion');
  });
  test.each(recovery.ACTIONS)('recovery %s uses exact attribution and new replacement identity', action => {
    const body = build('recovery', { action, subjectUserId: id(7), sessionIds: [id(13)], assignmentId: id(9), expiresAt: '2030-01-01T00:00:00.000Z', reason: basic.reason });
    expect(recovery.normalize(body)).toEqual(body); if (action === 'recover_assignment') expect(body.source.replacementAssignmentId).not.toBe(id(9));
  });
  test.each(['admin', 'member', 'viewer'])('%s cannot manufacture management requests through the component', roleName => {
    for (const kind of ['role', 'assignment', 'policy']) expect(() => build(kind, basic, data(), account(roleName))).toThrow();
    expect(() => build('recovery', { action: 'restore_membership', subjectUserId: id(7), reason: basic.reason }, data(), account(roleName))).toThrow();
  });
  test.each(['revoke', 'execute', 'issue', '*', 'Approve', '', null, undefined])('unsupported delegation action %s never becomes a mutation', action => { expect(() => build('delegation', { action, id: id(10), reason: basic.reason })).toThrow(); });
  test.each(['region', 'record', 'legacy', '*', '', null, undefined])('unsupported assignment scope %s denies before requesting', scope => { expect(() => build('assignment', { action: 'grant', roleId: id(4), subjectUserId: id(7), requirements: [8], scope, reason: basic.reason })).toThrow(); });
  test.each([[0, 0], [8, 0], [-1], [19], [], [undefined], ['0']].map(value => [value]))('ambiguous operation references %j deny', requirements => { expect(() => build('role', { ...basic, requirements })).toThrow(); });
  test('foreign/missing/legacy/duplicate location IDs and changed recipient are not adopted', () => {
    for (const locationIds of [[id(99)], ['Office.Legacy'], [id(11), id(11)]]) expect(() => build('assignment', { action: 'grant', roleId: id(4), subjectUserId: id(7), requirements: [8], scope: 'locations', locationIds, reason: basic.reason })).toThrow();
    expect(() => build('assignment', { action: 'grant', roleId: id(4), subjectUserId: id(99), requirements: [0], scope: 'company', reason: basic.reason })).toThrow();
  });
});

describe('Mission29 2G actual presentation entry refuses private initialization in the demo namespace', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../public/js/permissions-admin-view.js'), 'utf8');
  const demoUrls = ['/demo/permissions', '/demo/permissions/', '/DEMO/permissions', '/demo/Permissions', '/DEMO/PERMISSIONS/', '/DeMo/PeRmIsSiOnS/?source=fictional#review', '/demo/permissions?source=fictional#review', '/demo/permissions/?source=fictional#review', '/DEMO'];
  function entry(url) {
    const nodes = new Map(), reads = [], classes = [];
    function node(id) { if (!nodes.has(id)) nodes.set(id, { hidden: false, textContent: 'PRIOR_PRIVATE_CONTENT', children: ['private-control'], replaceChildren() { this.children = []; this.textContent = ''; } }); return nodes.get(id); }
    const window = { location: { pathname: new URL(url, 'http://fictional.invalid').pathname }, document: { getElementById: node, querySelector: node, body: { classList: { add: value => classes.push(value) } } } };
    for (const key of ['NorthStarPermissionsAdmin', 'NorthStarAccountSession', 'NavComponent', 'fetch']) Object.defineProperty(window, key, { get() { reads.push(key); throw new Error('Private initialization reached: ' + key); } });
    return { nodes, reads, classes, run: () => vm.runInNewContext(source, { window }, { timeout: 1000 }) };
  }
  test.each(demoUrls)('%s renders unavailable before any private-global read', url => {
    const h = entry(url); h.run(); expect(h.reads).toEqual([]); expect(h.classes).toEqual(['pa-demo']);
    expect(h.nodes.get('permissionsSettingsLink').href).toBe('/demo/settings'); expect(h.nodes.get('permissionsTeamLink').href).toBe('/demo/team');
    expect(h.nodes.get('permissionsAccount').textContent).toContain('private permissions administration unavailable'); expect(h.nodes.get('permissionsCompany').textContent).toBe('');
    for (const id of ['permissionsWorkspace', 'permissionsReview', 'permissionsHistory']) { expect(h.nodes.get(id).hidden).toBe(true); expect(h.nodes.get(id).children).toEqual([]); }
    expect(h.nodes.get('permissionsRefresh').hidden).toBe(true); expect(h.nodes.get('.pa-sections').hidden).toBe(true);
  });
  test.each(['/dashboard/permissions', '/DASHBOARD/PERMISSIONS/', '/demoish/permissions', '/demolition/permissions', '/demo-permissions'])('%s is not silently classified as demo', url => {
    const h = entry(url); expect(h.run).toThrow('Private initialization reached'); expect(h.reads).toEqual(['NorthStarPermissionsAdmin']); expect(h.classes).toEqual([]); expect(h.nodes.get('permissionsSettingsLink').href).toBe('/dashboard/settings');
  });
  for (const [file, id, destination] of [['settings.html', 'permissionsAdministrationLink', 'settings'], ['team.html', 'teamPermissionsAdministrationLink', 'team']]) {
    const html = fs.readFileSync(path.join(__dirname, '../../public/dashboard', file), 'utf8'), scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).filter(text => text.includes("getElementById('" + id + "')"));
    test.each(['/demo/' + destination, '/DEMO/' + destination.toUpperCase() + '/', '/DeMo/' + destination + '/?from=fictional#review', '/dashboard/' + destination, '/demoish/' + destination])('%s new entry adapter preserves its namespace', url => {
      expect(scripts).toHaveLength(1); const link = { href: '/dashboard/permissions' }, pathname = new URL(url, 'http://fictional.invalid').pathname;
      vm.runInNewContext(scripts[0], { location: { pathname }, document: { getElementById: value => { expect(value).toBe(id); return link; } } }, { timeout: 1000 });
      expect(link.href).toBe(pathname.toLowerCase().startsWith('/demo/') ? '/demo/permissions' : '/dashboard/permissions');
    });
  }
});
describe('Mission29 2G actual component async/currentness protocol (controlled transport only)', () => {
  test.each(['challenge', 'evidence'])('actual accepted assurance projection kind %s stays explicitly non-authorizing history', async kind => {
    const h = harness(); h.source.assurance.evidence.push({ challengeId: id(20), pin: pin(), kind }); await h.controller.load(); expect(h.controller.getState().data.assurance.evidence).toHaveLength(1);
  });
  test.each(['missing', 'null', 'object', 'string', 'number', 'oversize'])('unavailable assurance evidence %s never becomes a measured zero', async kind => {
    const h = harness(), value = { ...h.source.assurance }; if (kind === 'missing') delete value.evidence; if (kind === 'null') value.evidence = null; if (kind === 'object') value.evidence = {}; if (kind === 'string') value.evidence = ''; if (kind === 'number') value.evidence = 0; if (kind === 'oversize') value.evidence = Array(101).fill({});
    h.overrides.set('/api/enterprise/assurance/session', async () => reply(value)); await h.controller.load(); expect(h.controller.getState().phase).toBe('ready'); expect(h.controller.getState().errors.assurance).toBe('unavailable'); expect(h.controller.getState().data).not.toHaveProperty('assurance');
  });
  test('positive fresh load, explicit preview, separate confirmation and historical receipt clear old projections', async () => {
    const h = harness(); await h.controller.load(); expect(h.controller.getState().phase).toBe('ready'); await h.controller.preview('role', basic); expect(h.controller.getState().phase).toBe('review');
    const count = h.calls.length; await h.controller.commit(false); expect(h.calls).toHaveLength(count); await h.controller.commit(true); expect(h.controller.getState().phase).toBe('saved'); expect(h.controller.getState().data).toEqual({});
    const call = h.calls.find(item => item.url.endsWith('/commit')); expect(roles.normalize(JSON.parse(call.request.body), true).review.confirmed).toBe(true); expect(call.request.headers['Idempotency-Key']).toMatch(/^[a-f0-9-]{36}$/);
  });
  test.each(['edit', 'invalidate', 'destroy', 'marker', 'actor', 'company', 'membership', 'role'])('%s invalidates a late preview JSON body', async change => {
    const h = harness(), body = deferred(), entered = deferred(); await h.controller.load(); h.overrides.set('/api/enterprise/roles/preview', async () => ({ ok: true, status: 200, json: () => { entered.resolve(); return body.promise; } }));
    const pending = h.controller.preview('role', basic); await entered.promise;
    if (['edit', 'invalidate', 'destroy'].includes(change)) h.controller[change]();
    else if (change === 'marker') h.setMarker('y'.repeat(43));
    else { const actor = account(); if (change === 'actor') actor.user.id = id(90); if (change === 'company') actor.organization.id = id(90); if (change === 'membership') actor.membership.id = id(90); if (change === 'role') actor.membership.role = 'admin'; h.setActor(actor); }
    body.resolve({ success: true, data: { plan: {}, review: { contract: roles.REVIEW, digest, confirmed: false } } }); await pending;
    expect(h.controller.getState().review).toBeNull(); expect(h.calls.filter(item => item.url.endsWith('/commit'))).toHaveLength(0);
  });
  test.each(['headers', 'body'])('never-%s work has a real bounded deadline and no auto retry', async mode => {
    const h = harness({ requestTimeoutMs: 20 }); await h.controller.load(); h.overrides.set('/api/enterprise/roles/preview', () => mode === 'headers' ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) }));
    await h.controller.preview('role', basic); expect(h.controller.getState().phase).toBe('unavailable'); expect(h.calls.filter(item => item.url.endsWith('/preview'))).toHaveLength(1);
  });
  test.each(['edit', 'invalidate', 'destroy'])('%s settles a non-cooperative pending read promptly', async action => {
    const h = harness({ requestTimeoutMs: 500 }), entered = deferred(); h.overrides.set('/api/enterprise/roles', () => { entered.resolve(); return new Promise(() => {}); });
    const loading = h.controller.load(); await entered.promise; h.controller[action](); await loading; expect(h.controller.getState().review).toBeNull();
  });
  test('expired review and same-actor different session cannot submit a commit', async () => {
    for (const change of ['clock', 'marker']) { const h = harness(); await h.controller.load(); await h.controller.preview('role', basic); if (change === 'clock') h.advance(240001); else h.setMarker('z'.repeat(43)); await h.controller.commit(true); expect(h.calls.filter(item => item.url.endsWith('/commit'))).toHaveLength(0); expect(h.controller.getState().review).toBeNull(); expect(h.controller.getState().outcomeUncertain).toBe(false); }
  });
  test.each([400, 401, 403, 409, 503])('HTTP%s clears all previous private results and never silently retries', async code => {
    const h = harness(); await h.controller.load(); await h.controller.preview('role', basic); h.overrides.set('/api/enterprise/roles/commit', async () => ({ ok: false, status: code })); await h.controller.commit(true);
    expect(h.controller.getState().data).toEqual({}); expect(h.controller.getState().review).toBeNull(); expect(h.calls.filter(item => item.url.endsWith('/commit'))).toHaveLength(1);
  });
  test('invalid local input is explicit and never a submitted/uncertain mutation', async () => { const h = harness(); await h.controller.load(); await h.controller.preview('role', { ...basic, action: 'unsupported' }); expect(h.controller.getState().phase).toBe('invalid'); expect(h.calls.filter(item => item.url.endsWith('/preview') || item.url.endsWith('/commit'))).toHaveLength(0); expect(h.controller.getState().outcomeUncertain).not.toBe(true); });
  test.each(['wrong_contract', 'confirmed_before_user', 'missing_plan', 'wrong_plan_version'])('malformed preview %s cannot become a confirmation', async kind => {
    const h = harness(); await h.controller.load(); const result = { plan: { contract: roles.REVIEW }, review: { contract: roles.REVIEW, digest, confirmed: false } };
    if (kind === 'wrong_contract') result.review.contract += '.other'; if (kind === 'confirmed_before_user') result.review.confirmed = true; if (kind === 'missing_plan') result.plan = null; if (kind === 'wrong_plan_version') result.plan.contract += '.other';
    h.overrides.set('/api/enterprise/roles/preview', async () => reply(result)); await h.controller.preview('role', basic); expect(h.controller.getState().review).toBeNull(); expect(h.controller.getState().phase).toBe('unavailable');
  });
  test('an uncertain transport outcome is explicit and not cancellation or a fresh-key retry', async () => {
    const h = harness({ requestTimeoutMs: 20 }); await h.controller.load(); await h.controller.preview('role', basic); h.overrides.set('/api/enterprise/roles/commit', () => new Promise(() => {})); await h.controller.commit(true);
    expect(h.controller.getState().outcomeUncertain).toBe(true); expect(h.calls.filter(item => item.url.endsWith('/commit'))).toHaveLength(1);
  });
});
