'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const c = require('../../src/enterprise/customRoleContract');
const { EnterpriseCustomRoleRepository } = require('../../src/enterprise/customRoleRepository');
const actualPostgres = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
const TABLE = 'public.canonical_enterprise_role_revisions_v1';
const clone = value => JSON.parse(JSON.stringify(value));
const empty = () => ({ id: null, revision: 0, digest: null });
const definition = (name = 'Fictional field reviewer', indices = [0, 1, 2]) => ({ name, capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: indices.map(index => clone(c.catalogue()[index])) });

actualPostgres('Mission29 2B actual canonical custom-role SQL/HTTP boundaries', () => {
  let fixture, a, b, admin, member, viewer, roleA, roleB;
  beforeAll(async () => { fixture = await createEnterpriseUiFixture(); }, 240000);
  async function body(actor, action, roleId, expected, content = null) {
    const current = await fixture.json(actor, '/api/enterprise/roles'); expect(current.status).toBe(200);
    return { contract: c.CONTRACT, action, roleId, expected, definition: content, reason: 'Explicit fictional local definition transition', authorityBinding: current.body.data.authority.binding };
  }
  const post = (actor, stage, value, key) => fixture.json(actor, '/api/enterprise/roles/' + stage, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(value) });
  async function reviewed(actor, value) {
    const preview = await post(actor, 'preview', value); expect(preview.status).toBe(200); expect(preview.body.data.review.confirmed).toBe(false);
    return { ...value, review: { ...preview.body.data.review, confirmed: true } };
  }
  async function transition(actor, action, roleId, expected, content = null) {
    const value = await reviewed(actor, await body(actor, action, roleId, expected, content));
    const result = await post(actor, 'commit', value, crypto.randomUUID()); expect(result.status).toBe(201);
    expect(result.body.data.grantsAccess).toBe(false); return result.body.data.receipt;
  }
  async function active(actor, name) {
    const id = crypto.randomUUID(), draft = await transition(actor, 'create', id, empty(), definition(name));
    const review = await transition(actor, 'review', id, draft.pin); return transition(actor, 'activate', id, review.pin);
  }
  async function rows(actor) {
    const client = await fixture.owner.connect();
    try {
      await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_role_company_id',$1,true)", [actor.organizationId]);
      return (await client.query('SELECT to_jsonb(r) AS value FROM ' + TABLE + ' r WHERE organization_id=$1 ORDER BY organization_revision', [actor.organizationId])).rows;
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  function principal(actor) { return { organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken }; }
  beforeEach(async () => {
    const suffix = crypto.randomBytes(3).toString('hex'); a = await fixture.actor('Role A ' + suffix); b = await fixture.actor('Role B ' + suffix);
    admin = await fixture.actor('Role admin ' + suffix, { organizationId: a.organizationId, role: 'admin' });
    member = await fixture.actor('Role member ' + suffix, { organizationId: a.organizationId, role: 'member' });
    viewer = await fixture.actor('Role viewer ' + suffix, { organizationId: a.organizationId, role: 'viewer' });
    roleA = await active(a, 'A field reviewer'); roleB = await active(b, 'B field reviewer');
    const [left, right] = [await rows(a), await rows(b)]; expect(left).toHaveLength(3); expect(right).toHaveLength(3);
    expect(left[2].value.id).toBe(roleA.pin.id); expect(right[2].value.id).toBe(roleB.pin.id);
  }, 30000);
  afterEach(() => { expect(fixture.outbound).toEqual([]); });
  afterAll(async () => { if (fixture) await fixture.close(); }, 180000);

  test('all291 exact migrations through295 use a restricted role; reload and immutable attributable histories grant no acting role', async () => {
    const history = (await fixture.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(history).toHaveLength(291); expect(history.map(row => [row.filename, row.checksum])).toEqual(fixture.db.loadMigrations(path.resolve(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
    expect(history.at(-1).filename).toBe('295_enterprise_access_recovery_audit_v1.sql');
    expect((await fixture.db.getPool().query('SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]).toEqual({ role: fixture.roles.runtime, rolsuper: false, rolbypassrls: false });
    const repository = new EnterpriseCustomRoleRepository(fixture.db.getPool()), reloaded = new EnterpriseCustomRoleRepository(fixture.db.getPool());
    expect(await repository.read(principal(a))).toEqual(await reloaded.read(principal(a)));
    const response = await fixture.json(a, '/api/enterprise/roles/' + roleA.roleId + '/history');
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.get('vary')).toContain('Cookie');
    expect(response.body.data.history.map(row => [row.pin.revision, row.definitionVersion, row.state, row.actorUserId, row.actorSessionId, row.grantsAccess]))
      .toEqual([3, 2, 1].map((revision, index) => [revision, 1, ['active', 'reviewed', 'draft'][index], a.userId, a.session.sessionId, false]));
    const before = await rows(a); expect((await fixture.json(member, '/api/enterprise/roles')).status).toBe(403); expect((await fixture.json(viewer, '/api/enterprise/roles')).status).toBe(403);
    expect((await fixture.json(admin, '/api/enterprise/roles')).status).toBe(200);
    expect((await fixture.json(member, '/api/auth/me')).body.account.membership.role).toBe('member'); expect(await rows(a)).toEqual(before);
  });
  test('revision of active content explicitly becomes draft version2; prior versions persist and revocation is terminal', async () => {
    const original = await rows(a), value = await body(a, 'revise', roleA.roleId, roleA.pin, definition('Revised dispatcher', [0, 4]));
    const preview = await post(a, 'preview', value); expect(preview.status).toBe(200); expect(preview.body.data.plan.previousState).toBe('active'); expect(preview.body.data.plan.nextState).toBe('draft');
    expect(preview.body.data.plan.consequence).toContain('Active definition becomes draft'); expect(await rows(a)).toEqual(original);
    const draft = await transition(a, 'revise', roleA.roleId, roleA.pin, value.definition); expect(draft.state).toBe('draft'); expect(draft.definitionVersion).toBe(2);
    expect((await post(a, 'preview', await body(a, 'activate', roleA.roleId, draft.pin))).status).toBe(400);
    const review = await transition(a, 'review', roleA.roleId, draft.pin), activeAgain = await transition(a, 'activate', roleA.roleId, review.pin);
    const revoked = await transition(a, 'revoke', roleA.roleId, activeAgain.pin); expect(revoked.state).toBe('revoked');
    const before = await rows(a); expect(before.slice(0, 3)).toEqual(original); expect(before).toHaveLength(7);
    for (const action of ['review', 'activate', 'revise', 'revoke']) {
      const next = await body(a, action, roleA.roleId, revoked.pin, action === 'revise' ? definition() : null);
      expect((await post(a, 'preview', next)).status).toBe(400);
    }
    expect(await rows(a)).toEqual(before); expect(await rows(b)).toHaveLength(3);
  });
  test('owner-only management prevents self-elevation and acting-role replacement; core security remains available without commercial entitlement', async () => {
    const value = await body(a, 'create', crypto.randomUUID(), empty(), definition('No acting role', [0, 6]));
    for (const actor of [admin, member, viewer]) expect((await post(actor, 'preview', value)).status).toBe(403);
    for (const field of ['assignTo', 'membershipId', 'actorUserId', 'fixedRole', 'grant']) expect((await post(a, 'preview', { ...value, [field]: a.userId })).status).toBe(400);
    await fixture.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.organizationId]);
    const draft = await transition(a, 'create', value.roleId, empty(), value.definition); expect(draft.state).toBe('draft');
    const reviewedRole = await transition(a, 'review', draft.roleId, draft.pin); const activeRole = await transition(a, 'activate', draft.roleId, reviewedRole.pin); expect(activeRole.grantsAccess).toBe(false);
    expect((await fixture.json(member, '/api/enterprise/locations')).status).toBe(403);
    expect((await fixture.json(viewer, '/api/enterprise/roles')).status).toBe(403);
    expect((await fixture.json(a, '/api/auth/me')).body.account.membership.role).toBe('owner');
  });
  test('foreign role IDs, forged company/session/role and client GUC cannot widen current scope; private helpers/table stay denied', async () => {
    const before = [await rows(a), await rows(b)], pool = fixture.db.getPool(), repository = new EnterpriseCustomRoleRepository(pool);
    expect((await fixture.json(a, '/api/enterprise/roles/' + roleB.roleId + '/history')).status).toBe(404);
    await expect(repository.read({ ...principal(a), organizationId: b.organizationId })).rejects.toMatchObject({ status: 403 });
    await expect(repository.read({ ...principal(a), authSessionId: b.session.sessionId })).rejects.toMatchObject({ status: 403 });
    await expect(repository.preview(principal(admin), await body(a, 'create', crypto.randomUUID(), empty(), definition()))).rejects.toMatchObject({ status: 403 });
    await expect(pool.query('SELECT * FROM ' + TABLE)).rejects.toMatchObject({ code: '42501' });
    await expect(pool.query('SELECT public.canonical_enterprise_role_v1_catalogue()')).rejects.toMatchObject({ code: '42501' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_role_company_id',$1,true)", [b.organizationId]);
      const result = (await client.query('SELECT public.canonical_enterprise_role_v1_read($1,$2,$3,$4,NULL,$5,NULL) AS value', [a.organizationId, a.userId, 'owner', a.session.sessionId, 'catalogue'])).rows[0].value;
      expect(result.roles.map(row => row.roleId)).toEqual([roleA.roleId]);
    } finally { await client.query('ROLLBACK'); client.release(); }
    expect([await rows(a), await rows(b)]).toEqual(before);
  });
  test('both JS and actual SQL deny Unicode-edge reserved-label impersonation, with ordinary raw-label positive controls', async () => {
    const before = [await rows(a), await rows(b)], pool = fixture.db.getPool();
    for (const name of ['owner', 'Owner', 'owner\u00a0', '\u00a0owner', 'viewer\u3000', '\u1680owner', 'admin\u202f', 'member\u205f', 'Field reviewer\u00a0']) {
      const value = await body(a, 'create', crypto.randomUUID(), empty(), definition(name)); expect((await post(a, 'preview', value)).status).toBe(400);
      await expect(pool.query('SELECT public.canonical_enterprise_role_v1_preview($1,$2,$3,$4,$5,$6::jsonb)', [...[a.organizationId, a.userId, 'owner', a.session.sessionId, a.session.csrfToken], value])).rejects.toMatchObject({ code: '22023' });
    }
    for (const name of ['Field reviewer', 'Field\u00a0reviewer', 'Field\u3000reviewer']) {
      const value = await body(a, 'create', crypto.randomUUID(), empty(), definition(name)); const result = await post(a, 'preview', value); expect(result.status).toBe(200); expect(result.body.data.plan.definition.name).toBe(name);
      const direct = (await pool.query('SELECT public.canonical_enterprise_role_v1_preview($1,$2,$3,$4,$5,$6::jsonb) AS value', [a.organizationId, a.userId, 'owner', a.session.sessionId, a.session.csrfToken, value])).rows[0].value;
      expect(direct.plan.definition.name).toBe(name);
    }
    expect([await rows(a), await rows(b)]).toEqual(before);
  });
  test('different-key concurrent CAS admits one append; identical-key concurrency and completed replay recover the exact receipt once', async () => {
    const id = crypto.randomUUID(), value = await reviewed(a, await body(a, 'create', id, empty(), definition()));
    const conflict = await Promise.all([post(a, 'commit', value, crypto.randomUUID()), post(a, 'commit', value, crypto.randomUUID())]); expect(conflict.map(row => row.status).sort()).toEqual([201, 409]);
    expect((await rows(a)).filter(row => row.value.role_id === id)).toHaveLength(1);
    const id2 = crypto.randomUUID(), key = crypto.randomUUID(), same = await reviewed(a, await body(a, 'create', id2, empty(), definition()));
    const results = await Promise.all([post(a, 'commit', same, key), post(a, 'commit', same, key)]); expect(results.map(row => row.status).sort()).toEqual([200, 201]);
    expect(results[0].body.data.receipt).toEqual(results[1].body.data.receipt);
    const recovered = await post(a, 'commit', same, key); expect(recovered.status).toBe(200); expect(recovered.body.data.receipt).toEqual(results[0].body.data.receipt);
    const before = await rows(a); expect(before.filter(row => row.value.role_id === id2)).toHaveLength(1);
    expect((await post(a, 'commit', { ...same, reason: 'Changed reuse' }, key)).status).toBe(409); expect(await rows(a)).toEqual(before);
  });
  test('actual SQL independently denies unknown, wildcard, self-administration, duplicate and version-mismatched capabilities', async () => {
    const before = [await rows(a), await rows(b)];
    const invalid = [
      value => { value.requirements = []; }, value => { value.requirements[0].scope = '*'; },
      value => { value.requirements[0].operation.method = 'get'; }, value => { value.capabilityContract += ' '; },
      value => { value.requirements[0].capability = { resource: 'organization', action: 'update' }; },
      value => { value.requirements[0].operation.path = '/api/enterprise/roles/commit'; },
      value => { value.requirements.push(value.requirements[0]); }, value => { value.requirements = clone(c.catalogue()).concat(clone(c.catalogue()[0])); },
      value => { value.requirements[0].capability.action = 'customer_financial.accounting.export'; },
      value => { value.assignTo = a.userId; },
    ];
    for (const change of invalid) {
      const value = await body(a, 'create', crypto.randomUUID(), empty(), definition()); change(value.definition);
      expect((await post(a, 'preview', value)).status).toBe(400);
      await expect(fixture.db.getPool().query('SELECT public.canonical_enterprise_role_v1_preview($1,$2,$3,$4,$5,$6::jsonb)', [a.organizationId, a.userId, 'owner', a.session.sessionId, a.session.csrfToken, value])).rejects.toMatchObject({ code: '22023' });
    }
    expect([await rows(a), await rows(b)]).toEqual(before);
  });
  test('identical recovery after terminal revocation returns historical evidence without reviving a definition', async () => {
    const id = crypto.randomUUID(), key = crypto.randomUUID(), value = await reviewed(a, await body(a, 'create', id, empty(), definition()));
    const created = await post(a, 'commit', value, key); expect(created.status).toBe(201);
    const reviewedRole = await transition(a, 'review', id, created.body.data.receipt.pin), activated = await transition(a, 'activate', id, reviewedRole.pin);
    const revoked = await transition(a, 'revoke', id, activated.pin), before = [await rows(a), await rows(b)];
    const recovered = await post(a, 'commit', value, key); expect(recovered.status).toBe(200); expect(recovered.body.data.replayed).toBe(true);
    expect(recovered.body.data.receipt).toEqual(created.body.data.receipt); expect(recovered.body.data.receipt.grantsAccess).toBe(false);
    const current = await fixture.json(a, '/api/enterprise/roles'); expect(current.body.data.roles.find(row => row.roleId === id).pin).toEqual(revoked.pin);
    expect(current.body.data.roles.find(row => row.roleId === id).state).toBe('revoked');
    expect((await post(a, 'commit', value, crypto.randomUUID())).status).toBe(409); expect([await rows(a), await rows(b)]).toEqual(before);
  });
  test('a different current session for the same actor can read history but cannot adopt another session idempotency key', async () => {
    const id = crypto.randomUUID(), key = crypto.randomUUID(), value = await reviewed(a, await body(a, 'create', id, empty(), definition()));
    const created = await post(a, 'commit', value, key); expect(created.status).toBe(201); const before = [await rows(a), await rows(b)];
    const { provisionDurableSession } = require('../helpers/account-session-fixture');
    const second = { ...a, session: await provisionDurableSession(fixture.owner, { organizationId: a.organizationId, userId: a.userId, role: 'owner' }) };
    expect((await fixture.json(second, '/api/enterprise/roles/' + id + '/history')).status).toBe(200);
    expect((await post(second, 'commit', value, key)).status).toBe(409); expect([await rows(a), await rows(b)]).toEqual(before);
    const next = await transition(second, 'review', id, created.body.data.receipt.pin); expect(next.actorUserId).toBe(a.userId); expect(next.actorSessionId).toBe(second.session.sessionId);
    expect((await rows(a)).filter(row => row.value.role_id === id)).toHaveLength(2);
  });
  test('stale reviewed heads and current authority changes deny rather than adopting a new definition or prior session', async () => {
    const stale = await reviewed(a, await body(a, 'revoke', roleA.roleId, roleA.pin));
    const changed = await transition(a, 'revise', roleA.roleId, roleA.pin, definition('New exact version', [0, 4]));
    const before = await rows(a); expect((await post(a, 'commit', stale, crypto.randomUUID())).status).toBe(409); expect(await rows(a)).toEqual(before);
    const old = await reviewed(a, await body(a, 'review', roleA.roleId, changed.pin));
    await fixture.owner.query("UPDATE public.organization_memberships SET updated_at=clock_timestamp() WHERE user_id=$1", [a.userId]);
    expect((await post(a, 'commit', old, crypto.randomUUID())).status).toBe(409); expect(await rows(a)).toEqual(before);
    const other = await fixture.actor('Separate owner session', { organizationId: a.organizationId, role: 'owner' });
    expect((await post(other, 'commit', old, crypto.randomUUID())).status).toBe(409);
    const next = await transition(a, 'review', roleA.roleId, changed.pin); expect(next.state).toBe('reviewed');
  });
  test('current membership/session revocation or expiry denies even identical committed-receipt recovery', async () => {
    for (const kind of ['membership', 'session', 'expiry']) {
      const actor = await fixture.actor('Receipt authority ' + kind, { organizationId: a.organizationId, role: 'owner' });
      const value = await reviewed(actor, await body(actor, 'create', crypto.randomUUID(), empty(), definition())); const key = crypto.randomUUID();
      expect((await post(actor, 'commit', value, key)).status).toBe(201); const before = await rows(a);
      if (kind === 'membership') await fixture.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
      if (kind === 'session') await fixture.owner.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-fixture' WHERE id=$1", [actor.session.sessionId]);
      if (kind === 'expiry') await fixture.owner.query("UPDATE public.auth_sessions SET access_expires_at=created_at+interval '1 microsecond' WHERE id=$1", [actor.session.sessionId]);
      expect([401, 403]).toContain((await post(actor, 'commit', value, key)).status);
      await expect(new EnterpriseCustomRoleRepository(fixture.db.getPool()).commit(principal(actor), value, key)).rejects.toMatchObject({ status: 403 });
      expect(await rows(a)).toEqual(before);
    }
    expect((await fixture.json(a, '/api/enterprise/roles')).status).toBe(200);
  });
  test.each(['downgrade', 'membership-revoked', 'session-revoked', 'expired'])('real locked authority fence denies a %s committed while the request waits', async kind => {
    const actor = await fixture.actor('Fence ' + kind, { organizationId: a.organizationId, role: 'owner' });
    const value = await reviewed(actor, await body(actor, 'create', crypto.randomUUID(), empty(), definition()));
    const before = [await rows(a), await rows(b)], control = await fixture.owner.connect();
    const { Client } = require('pg'), observer = new Client({ connectionString: process.env.M19_PG_ADMIN_URL, connectionTimeoutMillis: 5000, query_timeout: 5000 });
    let pending;
    try {
      await observer.connect(); await control.query('BEGIN'); await control.query('SELECT id FROM public.organizations WHERE id=$1 FOR UPDATE', [a.organizationId]);
      pending = post(actor, 'commit', value, crypto.randomUUID());
      const deadline = Date.now() + 1500; let observed = false;
      while (Date.now() < deadline) {
        const locks = (await observer.query("SELECT pid FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event_type='Lock'", [fixture.database.databaseName, fixture.roles.runtime])).rows;
        if (locks.length) { observed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(observed).toBe(true);
      if (kind === 'downgrade') await control.query("UPDATE public.organization_memberships SET role='admin',updated_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
      if (kind === 'membership-revoked') await control.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
      if (kind === 'session-revoked') await control.query("UPDATE public.auth_sessions SET status='revoked',revoked_at=clock_timestamp(),revoke_reason='local-lock-fence' WHERE id=$1", [actor.session.sessionId]);
      if (kind === 'expired') await control.query("UPDATE public.auth_sessions SET access_expires_at=created_at+interval '1 microsecond' WHERE id=$1", [actor.session.sessionId]);
      await control.query('COMMIT'); const result = await pending; expect(result.status).toBe(403);
      if (kind === 'downgrade') expect((await fixture.json(actor, '/api/auth/me')).body.account.membership.role).toBe('admin');
      else expect([401, 403]).toContain((await fixture.json(actor, '/api/enterprise/roles')).status);
      expect([await rows(a), await rows(b)]).toEqual(before); expect((await fixture.json(a, '/api/enterprise/roles')).status).toBe(200);
    } finally { await control.query('ROLLBACK'); control.release(); await observer.end(); if (pending) await pending; }
  });
  test('immutable history cannot be rewritten, deleted or truncated by the storage owner; known two-company chains remain exact', async () => {
    const before = [await rows(a), await rows(b)];
    //292/293/294 add assignment/use/governance/assurance children; retain42501 proof
    //rather than stopping at an earlier single-table FK/TRUNCATE rejection.
    for (const statement of ["UPDATE " + TABLE + " SET reason='Tampered' WHERE organization_id=$1", 'DELETE FROM ' + TABLE + ' WHERE organization_id=$1',
      'TRUNCATE ' + TABLE + ',public.canonical_enterprise_assignment_revisions_v1,public.canonical_enterprise_assignment_uses_v1,public.canonical_enterprise_delegation_revisions_v1,public.canonical_enterprise_assurance_uses_v1']) {
      const client = await fixture.owner.connect();
      try {
        await client.query('BEGIN'); await client.query("SELECT set_config('northstar.enterprise_role_company_id',$1,true)", [a.organizationId]);
        await expect(client.query(statement, statement.startsWith('TRUNCATE') ? [] : [a.organizationId])).rejects.toMatchObject({ code: '42501' });
      } finally { await client.query('ROLLBACK'); client.release(); }
    }
    expect([await rows(a), await rows(b)]).toEqual(before);
  });
  test('live catalog and documented17/18 catalog representations retain exact NOT NULL, enforcement and structural checks', async () => {
    const authority = require('../../src/enterprise/customRoleDatabaseAuthority');
    const before = [await rows(a), await rows(b)], client = await fixture.owner.connect();
    try {
      const live = await authority.readConstraintCatalogue(client);
      expect([17, 18]).toContain(Math.floor(live.serverVersion / 10000));
      expect(() => authority.verifyConstraintCatalogue(live)).not.toThrow();
      const required = (await client.query('SELECT attname FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped AND attnotnull ORDER BY attnum', [TABLE])).rows.map(row => row.attname);
      expect(required).toHaveLength(19); expect(required).toContain('reason'); expect(required).not.toContain('previous_id'); expect(required).not.toContain('previous_digest');
      const structural = live.constraints.filter(row => row.contype !== 'n'); expect(structural).toHaveLength(20);
      const pg17 = { serverVersion: 170010, constraints: structural.map(row => ({ ...clone(row), conenforced: null, conperiod: null })) };
      // Controlled catalog metadata, not PostgreSQL18 server execution or SQL-response mocks.
      // https://www.postgresql.org/docs/18/catalog-pg-constraint.html
      const pg18 = { serverVersion: 180006, constraints: [
        ...structural.map(row => ({ ...clone(row), conenforced: true, conperiod: false })),
        ...required.map(name => ({ contype: 'n', convalidated: true, condeferrable: false, condeferred: false,
          conenforced: true, conperiod: false, expression: null, target: null, target_columns: [], columns: [name] })),
      ] };
      expect(pg17.constraints).toHaveLength(20); expect(pg18.constraints).toHaveLength(39);
      expect(() => authority.verifyConstraintCatalogue(pg17)).not.toThrow();
      expect(() => authority.verifyConstraintCatalogue(pg18)).not.toThrow();
      const deny = (source, mutate) => { const changed = clone(source); mutate(changed); expect(() => authority.verifyConstraintCatalogue(changed)).toThrow(/Role definition/); };
      deny(pg18, value => { value.constraints.pop(); });
      deny(pg18, value => { value.constraints.push(clone(value.constraints.at(-1))); });
      for (const name of ['previous_id', 'unknown_column']) deny(pg18, value => { value.constraints.at(-1).columns = [name]; });
      deny(pg18, value => { value.constraints.at(-1).columns = ['digest', 'reason']; });
      deny(pg18, value => { value.constraints.at(-1).expression = '(digest IS NOT NULL)'; });
      deny(pg18, value => { value.constraints.at(-1).target = 'organizations'; });
      deny(pg18, value => { value.constraints.at(-1).target_columns = ['id']; });
      for (const type of ['n', 'c', 'f', 'p', 'u']) {
        for (const [field, invalid] of [['conenforced', false], ['conenforced', null], ['conperiod', true], ['conperiod', null], ['convalidated', false], ['condeferrable', true], ['condeferred', true]]) {
          deny(pg18, value => { value.constraints.find(row => row.contype === type)[field] = invalid; });
        }
        deny(pg18, value => { delete value.constraints.find(row => row.contype === type).conenforced; });
      }
      for (const source of [pg17, pg18]) {
        deny(source, value => { value.constraints.find(row => row.contype === 'c').expression = '(revision >= 0)'; });
        deny(source, value => { value.constraints.find(row => row.contype === 'f').target_columns = ['role_id']; });
        deny(source, value => { value.constraints.find(row => row.contype === 'p').contype = 'x'; });
        deny(source, value => { value.constraints.splice(value.constraints.findIndex(row => row.contype === 'c'), 1); });
      }
      deny(pg17, value => { value.constraints.push(clone(pg18.constraints.at(-1))); });
      deny(pg17, value => { value.constraints[0].conenforced = true; });
      for (const serverVersion of [null, undefined, '180006', 180006.5, 0]) deny(pg18, value => { value.serverVersion = serverVersion; });
      expect(() => authority.verifyConstraintCatalogue({ serverVersion: 180006, constraints: [] })).toThrow(/Role definition/);
    } finally { client.release(); }
    expect([await rows(a), await rows(b)]).toEqual(before);
  });
  test.each(['not-null', 'default', 'foreign-key', 'check', 'partial-unique', 'policy', 'trigger', 'function'])('readiness rejects actual %s definition drift and clean source still recovers', async kind => {
    const before = [await rows(a), await rows(b)], client = await fixture.owner.connect();
    try {
      await client.query('BEGIN');
      if (kind === 'not-null') await client.query('ALTER TABLE ' + TABLE + ' ALTER COLUMN reason DROP NOT NULL');
      if (kind === 'default') await client.query('ALTER TABLE ' + TABLE + " ALTER COLUMN recorded_at SET DEFAULT now()");
      if (kind === 'foreign-key') {
        const constraint = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='f' AND confrelid=$1::regclass", [TABLE])).rows[0].conname;
        await client.query('ALTER TABLE ' + TABLE + ' DROP CONSTRAINT "' + constraint.replace(/"/g, '""') + '"');
        await client.query('ALTER TABLE ' + TABLE + ' ADD FOREIGN KEY(organization_id,previous_id) REFERENCES ' + TABLE + '(organization_id,id)');
      }
      if (kind === 'check') {
        const constraint = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='c' AND pg_get_expr(conbin,conrelid)='(revision > 0)'", [TABLE])).rows[0].conname;
        await client.query('ALTER TABLE ' + TABLE + ' DROP CONSTRAINT "' + constraint.replace(/"/g, '""') + '"'); await client.query('ALTER TABLE ' + TABLE + ' ADD CHECK(revision>=0)');
      }
      if (kind === 'partial-unique') {
        const constraint = (await client.query("SELECT conname FROM pg_constraint WHERE conrelid=$1::regclass AND contype='u' AND conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=$1::regclass AND attname='organization_id'),(SELECT attnum FROM pg_attribute WHERE attrelid=$1::regclass AND attname='request_key')]::smallint[]", [TABLE])).rows[0].conname;
        await client.query('ALTER TABLE ' + TABLE + ' DROP CONSTRAINT "' + constraint.replace(/"/g, '""') + '"');
        await client.query('CREATE UNIQUE INDEX role_fixture_partial ON ' + TABLE + "(organization_id,request_key) WHERE state='active'");
      }
      if (kind === 'policy') { await client.query('DROP POLICY canonical_enterprise_role_revisions_v1_tenant ON ' + TABLE); await client.query('CREATE POLICY canonical_enterprise_role_revisions_v1_tenant ON ' + TABLE + ' USING(TRUE) WITH CHECK(TRUE)'); }
      if (kind === 'trigger') await client.query('ALTER TABLE ' + TABLE + ' DISABLE TRIGGER canonical_enterprise_role_revisions_v1_immutable');
      if (kind === 'function') await client.query("CREATE OR REPLACE FUNCTION public.canonical_enterprise_role_v1_uuid(v TEXT) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS 'SELECT TRUE'");
      await expect(require('../../src/enterprise/customRoleDatabaseAuthority').grantAndVerify(client, fixture.roles.runtime)).rejects.toThrow(/Role definition/);
    } finally { await client.query('ROLLBACK'); client.release(); }
    const recovered = await fixture.owner.connect();
    try { await recovered.query('BEGIN'); await expect(require('../../src/enterprise/customRoleDatabaseAuthority').grantAndVerify(recovered, fixture.roles.runtime)).resolves.toBeUndefined(); await recovered.query('COMMIT'); }
    finally { await recovered.query('ROLLBACK'); recovered.release(); }
    expect([await rows(a), await rows(b)]).toEqual(before); expect((await fixture.json(a, '/api/enterprise/roles')).status).toBe(200);
  });
  test('raw parser owns case/trailing-slash aliases, rejects ambiguous/oversized/unsupported bytes, preserves CORS and denies missing review/CSRF', async () => {
    const value = await body(a, 'create', crypto.randomUUID(), empty(), definition()), before = [await rows(a), await rows(b)];
    for (const url of ['/api/enterprise/roles/preview', '/API/ENTERPRISE/ROLES/PREVIEW/']) {
      const valid = await fixture.json(a, url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://northstarsolutions.app' }, body: JSON.stringify(value) });
      expect(valid.status).toBe(200); expect(valid.headers.get('vary')).toContain('Origin'); expect(valid.headers.get('vary')).toContain('Cookie');
      const denied = await fixture.json(a, url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': '' }, body: JSON.stringify(value) }); expect(denied.status).toBe(403);
    }
    for (const url of ['/api/enterprise/roles/commit', '/API/ENTERPRISE/ROLES/COMMIT/']) {
      const raw = '{"contract":"one","contract":"two","foreign":"' + b.organizationId + '"}';
      const denied = await fixture.json(a, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw }); expect(denied.status).toBe(400); expect(denied.headers.get('cache-control')).toBe('no-store'); expect(JSON.stringify(denied.body)).not.toContain(b.organizationId);
      expect((await fixture.json(a, url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'not-json' })).status).toBe(415);
      expect((await fixture.json(a, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(32769) })).status).toBe(413);
      expect((await fixture.json(a, url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(value) })).status).toBe(400);
    }
    expect([await rows(a), await rows(b)]).toEqual(before);
    const confirmed = await reviewed(a, value), result = await fixture.json(a, '/API/ENTERPRISE/ROLES/COMMIT/', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(confirmed) }); expect(result.status).toBe(201);
    expect((await rows(a)).filter(row => row.value.role_id === value.roleId)).toHaveLength(1);
  });
});
