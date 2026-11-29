'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const capability = require('../../src/enterprise/capabilityContract');
const actualPostgres = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;

actualPostgres('Mission29 2A requirements do not grant actual mounted SQL/HTTP authority', () => {
  let fixture, a, b, actors, location, foreign, originalHistory;
  async function history(actor) {
    const client = await fixture.owner.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [actor.organizationId]);
      return (await client.query('SELECT to_jsonb(r) AS value FROM public.canonical_enterprise_location_revisions_v1 r WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId])).rows;
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  beforeAll(async () => {
    fixture = await createEnterpriseUiFixture(); a = await fixture.actor('2A fictional A'); b = await fixture.actor('2A fictional B');
    actors = { owner: a };
    for (const role of ['admin', 'member', 'viewer']) actors[role] = await fixture.actor('2A ' + role, { organizationId: a.organizationId, role });
    location = await fixture.location(a, '2A registered A'); foreign = await fixture.location(b, '2A registered B');
    originalHistory = [await history(a), await history(b)];
    expect(originalHistory.map(rows => rows.length)).toEqual([2, 2]);
    expect(originalHistory[0][1].value.id).toBe(location.pin.id); expect(originalHistory[1][1].value.id).toBe(foreign.pin.id);
  }, 240000);
  afterEach(async () => {
    expect([await history(a), await history(b)]).toEqual(originalHistory);
    expect(fixture.outbound).toEqual([]);
  });
  afterAll(async () => { if (fixture) await fixture.close(); }, 180000);

  test('all 289 SQL checksums and restricted runtime remain, while exact static settings.read still needs the separate live owner/admin gate', async () => {
    const source = fixture.db.loadMigrations(path.resolve(__dirname, '../../migrations'));
    const applied = (await fixture.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(applied).toHaveLength(289); expect(applied.map(row => [row.filename, row.checksum])).toEqual(source.map(row => [row.file, row.digest]));
    expect(applied.at(-1).filename).toBe('293_enterprise_delegation_approval_governance_v1.sql');
    expect((await fixture.db.getPool().query('SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0])
      .toEqual({ role: fixture.roles.runtime, rolsuper: false, rolbypassrls: false });
    const described = capability.describeCapability({ contract: capability.CONTRACT, capability: { resource: 'settings', action: 'read' } });
    expect(described.fixedRoles).toEqual(['owner', 'admin', 'member', 'viewer']); expect(described.authorization).toBe('not_evaluated');
    for (const [role, actor] of Object.entries(actors)) {
      const context = await fixture.json(actor, '/api/enterprise/context'); expect(context.status).toBe(200); expect(context.body.data.actor.role).toBe(role);
      const catalogue = await fixture.json(actor, '/api/enterprise/locations'); expect(catalogue.status).toBe(['owner', 'admin'].includes(role) ? 200 : 403);
      expect(catalogue.headers.get('cache-control')).toBe('no-store'); expect(catalogue.headers.get('vary')).toContain('Cookie');
      if (catalogue.status === 200) expect(catalogue.body.data.locations.map(row => row.locationId)).toEqual([location.locationId]);
    }
  });
  test('matching a static descriptor cannot disclose a foreign history or replace current CSRF, body, review and record-scope gates', async () => {
    const descriptor = capability.matchRequirements({ contract: capability.CONTRACT,
      operation: { method: 'POST', path: '/api/enterprise/locations/commit', action: 'transfer' },
      capability: { resource: 'settings', action: 'update' }, scope: 'company_location_succession' });
    expect(descriptor.authorization).toBe('not_evaluated');
    expect((await fixture.json(a, '/api/enterprise/locations/' + foreign.locationId + '/history')).status).toBe(404);
    const context = (await fixture.json(a, '/api/enterprise/context')).body.data;
    const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: location.locationId,
      expected: location.pin, change: { name: 'Explicit local rename' }, reason: 'Local denied boundary', profilePin: context.source.profilePin };
    expect((await fixture.json(a, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': '' }, body: JSON.stringify(body) })).status).toBe(403);
    expect((await fixture.json(a, '/api/enterprise/locations/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) })).status).toBe(400);
    expect((await fixture.json(a, '/api/enterprise/locations/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(descriptor) })).status).toBe(400);
    const good = await fixture.json(a, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(good.status).toBe(200); expect(good.body.data.review.confirmed).toBe(false);
    expect((await fixture.json(a, '/api/enterprise/locations/' + location.locationId + '/history')).body.data.history[0].pin).toEqual(location.pin);
  });
  test('both actual read-only POST resolutions require current cookie/header CSRF even though GET discovery does not', async () => {
    const context = (await fixture.json(a, '/api/enterprise/context', { headers: { 'x-csrf-token': '' } })).body.data;
    const row = context.canonicalContext.locations.find(item => item.reference.id === location.locationId);
    const cases = [
      ['/api/enterprise/context/resolve', { contract: context.contract, binding: context.binding, location: context.locations[0].reference }],
      ['/api/enterprise/context/resolve-canonical', { contract: context.canonicalContext.contract, binding: row.binding, location: { reference: row.reference, pin: row.pin } }],
    ];
    for (const [url, body] of cases) {
      const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
      expect((await fixture.json(a, url, { ...options, headers: { ...options.headers, 'x-csrf-token': '' } })).status).toBe(403);
      expect((await fixture.json(a, url, options)).status).toBe(200);
    }
  });
  test('static snapshots survive serialization but grant neither a revoked membership nor a revoked session; an independent current session remains valid', async () => {
    const revokedMember = await fixture.actor('2A revoked member', { organizationId: a.organizationId, role: 'owner' });
    const revokedSession = await fixture.actor('2A revoked session', { organizationId: a.organizationId, role: 'owner' });
    const described = JSON.parse(JSON.stringify(capability.describeOperation({ contract: capability.CONTRACT,
      operation: { method: 'GET', path: '/api/enterprise/context', action: null } })));
    expect(described.authorization).toBe('not_evaluated');
    expect((await fixture.json(revokedMember, '/api/enterprise/context')).status).toBe(200);
    expect((await fixture.json(revokedSession, '/api/enterprise/context')).status).toBe(200);
    await fixture.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [revokedMember.userId]);
    await fixture.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-contract-boundary' WHERE id=$1", [revokedSession.session.sessionId]);
    expect((await fixture.json(revokedMember, '/api/enterprise/context')).status).toBe(403);
    expect((await fixture.json(revokedSession, '/api/enterprise/context')).status).toBe(401);
    expect((await fixture.json(a, '/api/enterprise/context')).status).toBe(200);
    expect((await fixture.json(a, '/api/enterprise/locations')).status).toBe(200);
  });
});
