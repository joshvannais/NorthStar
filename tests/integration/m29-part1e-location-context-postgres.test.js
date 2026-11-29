'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const ui = require('../../public/js/location-context');
const actualPostgres = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function bounded(promise, label) {
  let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture observation deadline: ' + label)), 1500); })]); } finally { clearTimeout(timer); }
}

actualPostgres('Mission29 1E actual canonical SQL/HTTP with the shipped UI controller', () => {
  let fixture, a, b, first, second;
  beforeAll(async () => { fixture = await createEnterpriseUiFixture(); }, 240000);
  beforeEach(async () => {
    const suffix = crypto.randomBytes(4).toString('hex'); a = await fixture.actor('UI company A ' + suffix); b = await fixture.actor('UI company B ' + suffix);
    first = await fixture.location(a, 'Registered location 北 🌲 ' + suffix); second = await fixture.location(a, 'Second location ' + suffix);
    await fixture.location(b, 'Foreign company site ' + suffix);
  }, 30000);
  afterAll(async () => { if (fixture) await fixture.close(); }, 180000);
  async function controller(actor, wrap, options = {}) {
    let account = await fixture.account(actor), currentActor = actor; const states = [];
    // Native fetch belongs to Node's outer realm in Jest. Parse the real HTTP
    // bytes in this test/browser-module realm, as window.Response.json does in
    // the genuine browser. Do not weaken the module's own-data-record boundary.
    const fetch = async (url, options) => { const response = await fixture.fetchAs(currentActor, url, options); return { ok: response.ok, status: response.status, json: async () => JSON.parse(await response.text()) }; };
    const value = ui.createController({ ...options, getAccount: () => account, getSessionMarker: () => currentActor.session.csrfToken, fetch: wrap ? (url, options) => wrap(fetch, url, options) : fetch, onChange: state => states.push(state) });
    return { value, states, setAccount: next => { account = next; }, setSession: session => { currentActor = { ...currentActor, session }; } };
  }
  async function ledger(actor) {
    const client = await fixture.owner.connect();
    try { await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [actor.organizationId]); return (await client.query('SELECT to_jsonb(r) AS value FROM public.canonical_enterprise_location_revisions_v1 r WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId])).rows; }
    finally { await client.query('ROLLBACK'); client.release(); }
  }
  test('actual reviewed duplicate-name locations with different addresses resolve exact distinct identities with presentation-only labels', async () => {
    const north = await fixture.location(a, 'Shared registered name', '1 Fictional North Street'), south = await fixture.location(a, 'Shared registered name', '99 Fictional South Street');
    const before = await ledger(a), h = await controller(a); await h.value.load();
    const shown = ui.presentChoices(h.value.getState().context.choices), duplicates = shown.filter(row => row.rawLabel === 'Shared registered name');
    expect(duplicates).toHaveLength(2); expect(new Set(duplicates.map(row => row.label)).size).toBe(2);
    for (const receipt of [north, south]) {
      await h.value.select('canonical:' + receipt.locationId); const state = h.value.getState();
      expect(state.phase).toBe('selected'); expect(state.selected.reference.id).toBe(receipt.locationId); expect(state.selected.label).toBe('Shared registered name');
      const history = await fixture.json(a, '/api/enterprise/locations/' + receipt.locationId + '/history');
      expect(history.status).toBe(200); expect(history.body.data.history[0].address).toBe(receipt === north ? '1 Fictional North Street' : '99 Fictional South Street');
    }
    expect(await ledger(a)).toEqual(before); expect(fixture.outbound).toEqual([]);
  });
  test('actual colliding reference abbreviations and duplicate legacy office names retain exact raw selection and unchanged history', async () => {
    const keys = ['OfficeAA.middle-one.ZZZZZZZZ', 'OfficeAA.middle-two.ZZZZZZZZ'], actor = await fixture.actor('Collision fixture', { offices: keys.map(id => ({ id, name: 'Headquarters' })) });
    const ids = ['a4000000-1111-4000-8000-000000001111', 'a4000000-2222-4000-8000-000000001111'];
    for (const id of ids) await fixture.location(actor, 'Shared registered name', null, id);
    const before = await ledger(actor), h = await controller(actor); await h.value.load();
    const shown = ui.presentChoices(h.value.getState().context.choices);
    expect(shown.filter(row => row.kind === 'canonical').map(row => row.referenceCode).sort()).toEqual([...ids].sort());
    expect(shown.filter(row => row.expanded)).toHaveLength(4);
    for (const key of ['legacy:headquarters', ...keys.map(key => 'legacy:' + key), ...ids.map(id => 'canonical:' + id)]) {
      await h.value.select(key); expect(h.value.getState().phase).toBe('selected'); expect(h.value.getState().selected.key).toBe(key);
    }
    expect(await ledger(actor)).toEqual(before);
  });
  test('all289 exact migrations and separate runtime role remain; all three actual company page mounts and shared assets are served unchanged in identity', async () => {
    const history = (await fixture.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    const source = fixture.db.loadMigrations(path.resolve(__dirname, '../../migrations'));
    expect(history).toHaveLength(289); expect(history.map(row => [row.filename, row.checksum])).toEqual(source.map(row => [row.file, row.digest]));
    expect(history.at(-1).filename).toBe('293_enterprise_delegation_approval_governance_v1.sql');
    expect((await fixture.db.getPool().query('SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]).toEqual({ role: fixture.roles.runtime, rolsuper: false, rolbypassrls: false });
    for (const [url, file] of [['/dashboard', 'public/demo-dashboard.html'], ['/dashboard/business-profile', 'public/dashboard/business-profile.html'], ['/dashboard/settings', 'public/dashboard/settings.html'], ['/js/location-context.js?v=m29-part1e', 'public/js/location-context.js'], ['/css/location-context.css?v=m29-part1e', 'public/css/location-context.css']]) {
      const response = await fixture.fetchAs(a, url); expect(response.status).toBe(200); expect(await response.text()).toBe(fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8'));
    }
  });
  test('real canonical and legacy-office selection remain distinct, current, page-local and non-authorizing; SQL rows remain byte-equivalent', async () => {
    const before = (await fixture.owner.query('SELECT to_jsonb(r) AS value FROM public.canonical_business_profiles r WHERE organization_id=$1 ORDER BY created_at', [a.organizationId])).rows;
    const beforeLedger = await ledger(a); expect(beforeLedger).toHaveLength(4);
    const h = await controller(a); await h.value.load(); const state = h.value.getState(); expect(state.selected).toBeNull();
    expect(state.context.choices.filter(row => row.kind === 'legacy').map(row => row.reference.locationKey)).toEqual(['headquarters', 'Office.Legacy']);
    expect(state.context.choices.filter(row => row.kind === 'canonical').map(row => row.reference.id).sort()).toEqual([first.locationId, second.locationId].sort());
    await h.value.select('canonical:' + first.locationId); expect(h.value.getState().selected.pin).toEqual(first.pin);
    await h.value.history(); expect(h.value.getState().history.rows).toHaveLength(2); expect(h.value.getState().history.rows[0].state).toBe('active');
    await h.value.load(); expect(h.value.getState().selected.reference.id).toBe(first.locationId);
    await h.value.select('legacy:Office.Legacy'); expect(h.value.getState().selected.reference.kind).toBe('legacy_location_reference'); expect(h.value.getState().history).toBeNull();
    h.value.reset(); expect(h.value.getState().selected).toBeNull();
    expect((await fixture.owner.query('SELECT to_jsonb(r) AS value FROM public.canonical_business_profiles r WHERE organization_id=$1 ORDER BY created_at', [a.organizationId])).rows).toEqual(before);
    expect(await ledger(a)).toEqual(beforeLedger);
  });
  test('a late real history JSON body cannot restore the prior location after reset and another selection', async () => {
    const held = deferred(), entered = deferred();
    const h = await controller(a, async (fetch, url, options) => {
      const response = await fetch(url, options);
      if (url.includes('/history')) return { ok: response.ok, status: response.status, json: async () => { const body = await response.json(); entered.resolve(); await held.promise; return body; } };
      return response;
    });
    await h.value.load(); await h.value.select('canonical:' + first.locationId); const pending = h.value.history();
    try { await bounded(entered.promise, 'history JSON reached'); h.value.reset(); await h.value.load(); await h.value.select('canonical:' + second.locationId); }
    finally { held.resolve(); await bounded(pending, 'cancelled history settlement'); }
    expect(h.value.getState().selected.reference.id).toBe(second.locationId); expect(h.value.getState().history).toBeNull();
  });
  test('a changed current revision and deactivation deny stale selection, while new discovery remains explicit', async () => {
    const h = await controller(a); await h.value.load(); await h.value.select('canonical:' + first.locationId);
    await fixture.transition(a, 'deactivate', first.locationId, first.pin, {}); await h.value.history();
    expect(h.value.getState()).toMatchObject({ context: null, selected: null, history: null });
    await h.value.load(); expect(h.value.getState().selected).toBeNull(); expect(h.value.getState().context.choices.some(row => row.key === 'canonical:' + first.locationId)).toBe(false);
  });
  test('same actor/company with a different real issued session and CSRF cannot publish an older delayed JSON body', async () => {
    const otherSession = await require('../helpers/account-session-fixture').provisionDurableSession(fixture.owner, { organizationId: a.organizationId, userId: a.userId, role: 'owner' });
    const held = deferred(), entered = deferred(); let hold = true;
    const h = await controller(a, async (fetch, url, options) => {
      const response = await fetch(url, options);
      if (hold && url === '/api/enterprise/context') { hold = false; return { ok: response.ok, status: response.status, json: async () => { const body = await response.json(); entered.resolve(); await held.promise; return body; } }; }
      return response;
    });
    const pending = h.value.load();
    try { await bounded(entered.promise, 'old session JSON reached'); h.setSession(otherSession); }
    finally { held.resolve(); await bounded(pending, 'old session settlement'); }
    expect(h.value.getState()).toMatchObject({ context: null, selected: null, history: null });
    await h.value.load(); await h.value.select('canonical:' + second.locationId); expect(h.value.getState().selected.reference.id).toBe(second.locationId);
  });
  test('current membership revocation denies and clears; an explicit restored account/context starts without a selected location', async () => {
    const h = await controller(a); await h.value.load(); await h.value.select('canonical:' + first.locationId);
    await fixture.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
    await h.value.history(); expect(h.value.getState()).toMatchObject({ phase: 'denied', context: null, selected: null, history: null });
    await fixture.owner.query("UPDATE public.organization_memberships SET status='active',revoked_at=NULL,updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
    h.setAccount(await fixture.account(a)); await h.value.load(); expect(h.value.getState().selected).toBeNull(); expect(h.value.getState().context).not.toBeNull();
  });
  test('foreign company/session pins deny; simultaneous sessions make independent explicit selections without storage preference', async () => {
    const h = await controller(a); await h.value.load(); const choice = h.value.getState().context.choices.find(row => row.key === 'canonical:' + first.locationId), request = ui.requestFor(choice);
    const foreign = await fixture.json(b, request.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request.body) }); expect(foreign.status).toBe(409);
    const extraSession = await require('../helpers/account-session-fixture').provisionDurableSession(fixture.owner, { organizationId: a.organizationId, userId: a.userId, role: 'owner' });
    const other = { ...a, session: extraSession }, crossSession = await fixture.json(other, request.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request.body) }); expect(crossSession.status).toBe(409);
    const x = await controller(a), y = await controller(other); await Promise.all([x.value.load(), y.value.load()]);
    await Promise.all([x.value.select('canonical:' + first.locationId), y.value.select('canonical:' + second.locationId)]);
    expect(x.value.getState().selected.reference.id).toBe(first.locationId); expect(y.value.getState().selected.reference.id).toBe(second.locationId);
    expect((await fixture.json(a, '/api/enterprise/context')).body.data.canonicalContext.selectedLocation).toBeNull();
  });
  test('empty registered scope and viewer history denial do not reclassify profile offices or expose a foreign site', async () => {
    const empty = await fixture.actor('Empty registered scope'), h = await controller(empty); await h.value.load();
    expect(h.value.getState().context.canonicalTotal).toBe(0); expect(h.value.getState().context.choices.every(row => row.kind === 'legacy')).toBe(true);
    const viewer = await fixture.actor('Viewer', { organizationId: a.organizationId, role: 'viewer' }), v = await controller(viewer);
    await v.value.load(); await v.value.select('canonical:' + first.locationId); expect(v.value.getState().selected.reference.id).toBe(first.locationId);
    await v.value.history(); expect(v.value.getState()).toMatchObject({ phase: 'denied', context: null, selected: null, history: null });
    expect(fixture.outbound).toEqual([]);
  });
  test.each([['/api/auth/me', 'headers'], ['/api/auth/me', 'body'], ['/api/enterprise/context', 'headers'], ['/api/enterprise/context', 'body']])('actual never-%s %s transport is aborted at the local deadline, clears state and recovers explicitly', async (url, mode) => {
    const h = await controller(a, null, { requestTimeoutMs: 300 }), fault = fixture.transportFault(url, mode);
    try {
      const pending = h.value.load(); await bounded(pending, 'controller deadline settlement'); expect(fault.observed).toBe(true);
      expect(h.value.getState()).toMatchObject({ phase: 'unavailable', context: null, selected: null, history: null });
      await bounded(fault.closed, 'native abort close'); expect(fault.aborted).toBe(true);
    } finally { fault.clear(); }
    await h.value.load(); expect(h.value.getState().phase).toBe('ready');
  });
  test('reset aborts and settles an actual partial JSON body immediately without affecting another real read', async () => {
    const h = await controller(a), other = await controller(b), fault = fixture.transportFault('/api/enterprise/context', 'body');
    try {
      const pending = h.value.load(); await bounded(fault.seen, 'partial body reached'); h.value.reset(); await bounded(pending, 'reset settlement'); await bounded(fault.closed, 'reset native abort close');
      expect(fault.aborted).toBe(true); expect(h.value.getState().context).toBeNull();
    } finally { fault.clear(); }
    await other.value.load(); expect(other.value.getState().context.identity.company).toBe(b.organizationId);
  });
});
