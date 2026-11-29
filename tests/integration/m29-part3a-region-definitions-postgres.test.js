'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const contract = require('../../src/enterprise/regionContract');
const actual = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;

actual('Mission29 3A actual restricted SQL and canonical region HTTP', () => {
  let f, accounts, regions, guard, baselineRegionAcl, a, b, admin, member, viewer, aLocation, bLocation, aRegion, bRegion;
  const prior = new Map();
  async function regionRows(actor, borrowed) {
    const client = borrowed || await f.owner.connect();
    try {
      if (!borrowed) await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [actor.organizationId]);
      const rows = (await client.query(`SELECT id,region_id,revision,digest,action,
        encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS raw_row_sha256
        FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 ORDER BY organization_revision`, [actor.organizationId])).rows;
      return rows;
    } finally { if (!borrowed) { await client.query('ROLLBACK'); client.release(); } }
  }
  async function regionAcl(client = f.owner) {
    return (await client.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass
      UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND left(p.proname,28)='canonical_enterprise_region_' ORDER BY kind,identity`)).rows;
  }
  const identity = actor => [actor.organizationId, actor.userId, actor.role, actor.session.sessionId];
  function rawPost(actor, endpoint, bytes, additional = []) {
    const target = new URL(f.origin); expect(target.hostname).toBe('127.0.0.1');
    return new Promise((resolve, reject) => {
      const headers = ['Host', target.host, ...Object.entries(actor.session.headers).flat(), 'Content-Type', 'application/json', 'Content-Length', String(bytes.length), ...additional];
      const request = http.request({ hostname: target.hostname, port: target.port, method: 'POST', path: endpoint, headers }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('error', reject);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8'); let body = null, parseError = null;
          if (text.length) { try { body = JSON.parse(text); } catch (error) { parseError = error.message; } }
          resolve({ status: response.statusCode, headers: response.headers, body, responseBytes: Buffer.byteLength(text), parseError });
        });
      });
      request.setTimeout(10000, () => request.destroy(new Error('Bounded raw loopback request timed out'))); request.on('error', reject); request.end(bytes);
    });
  }
  async function sqlTransition(client, actor, action, head, value, binding) {
    const body = { contract: contract.CONTRACT, action, regionId: head?.regionId || crypto.randomUUID(), expected: head?.pin || { id: null, revision: 0, digest: null },
      definition: value, reason: 'Explicit bounded fictional SQL review', authorityBinding: binding };
    let open = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); open = true;
      await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'");
      const preview = (await client.query('SELECT public.canonical_enterprise_region_v1_preview($1,$2,$3,$4,$5,$6::JSONB) AS result', [...identity(actor), actor.session.csrfToken, body])).rows[0].result;
      const committed = { ...body, review: { ...preview.review, confirmed: true } };
      const result = (await client.query('SELECT public.canonical_enterprise_region_v1_commit($1,$2,$3,$4,$5,$6,$7::JSONB) AS result', [...identity(actor), actor.session.csrfToken, crypto.randomUUID(), committed])).rows[0].result;
      await client.query('COMMIT'); open = false; return result.receipt;
    } finally { if (open) await client.query('ROLLBACK'); }
  }
  async function waitingCommit(prepared, change) {
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let pending, open = false;
    try {
      await control.query('BEGIN'); open = true;
      await control.query("SELECT pg_advisory_xact_lock(hashtextextended('northstar.enterprise.custom-role:'||$1::TEXT,0))", [a.organizationId]);
      pending = regions.commit(a, prepared);
      const deadline = Date.now() + 1500; let waiting = [];
      do {
        waiting = (await observer.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND wait_event='advisory' AND query LIKE '%canonical_enterprise_region_v1_commit%' ")).rows;
        if (!waiting.length) await new Promise(resolve => setTimeout(resolve, 5));
      } while (!waiting.length && Date.now() < deadline);
      expect(waiting).toHaveLength(1); await change(); await control.query('COMMIT'); open = false;
      return await pending;
    } finally {
      try { if (open) await control.query('ROLLBACK'); if (pending) await pending; }
      finally { observer.release(); control.release(); }
    }
  }
  const definition = location => ({ name: 'Fictional northern region · 北 🌲', overlapRule: contract.OVERLAP,
    locations: location ? [{ locationId: location.locationId, pin: location.pin }] : [] });
  beforeAll(async () => {
    f = await createEnterpriseUiFixture(); accounts = createNormalAccountClient(f); regions = createRegionClient(f.json);
    guard = createCaseGuard(f, expect); await guard.initialize();
    baselineRegionAcl = await regionAcl(); expect(baselineRegionAcl).toHaveLength(39);
  }, 240000);
  afterAll(async () => {
    if (!f) return;
    try {
      expect(f.outbound).toEqual([]); if (guard) await guard.settled();
      if (process.env.M29_PART3A_CASE_PROOF) {
        const output = path.resolve(process.env.M29_PART3A_CASE_PROOF), parent = path.resolve(__dirname, '../../..');
        expect(path.dirname(output)).toBe(parent); expect(path.basename(output)).toMatch(/^m29-part3a-[a-z0-9-]+-case-boundaries\.json$/);
        const original = guard.proof();
        fs.writeFileSync(output, JSON.stringify({ at: new Date().toISOString(), writerOrAuditorTierFromCaller: true, actualLoopbackPostgres: true,
          suiteOutcomeFromJestResultRequired: true, inherited: original, regionCompanies: prior.size,
          explicitScopedRegionRows: [...prior].map(([actor, rows]) => ({ organizationId: actor.organizationId, rows })),
          inheritedAclRecords: 145, newRegionAclRecords: 39, combinedCheckedAclRecords: 184, scopedTables: original.scopedTables + 1,
          privateMaterialCaptured: false, builtinRawRowHashesOnly: true, pendingControlledVerifications: 0, borrowedClients: 0 }, null, 2) + '\n', { flag: 'wx' });
      }
    } finally { await f.close(); }
  }, 180000);
  beforeEach(async () => {
    a = b = admin = member = viewer = aLocation = bLocation = aRegion = bRegion = null;
    await guard.before();
    for (const [actor, rows] of prior) expect(await regionRows(actor)).toEqual(rows);
    const rawA = await f.actor('Fictional region company A'), rawB = await f.actor('Fictional region company B');
    const others = await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional region ' + role, { organizationId: rawA.organizationId, role })));
    const issued = await Promise.all([rawA, rawB, ...others].map(actor => accounts.login(actor))); issued.forEach(result => expect(result.status).toBe(200));
    [a, b, admin, member, viewer] = issued.map(result => result.actor); guard.add(a, b);
    aLocation = await f.location(a, 'Explicit current A location'); bLocation = await f.location(b, 'Explicit current B location');
    aRegion = (await regions.apply(a, 'create', null, definition(aLocation))).receipt;
    bRegion = (await regions.apply(b, 'create', null, { ...definition(bLocation), name: 'Fictional private B region' })).receipt;
    const rowsA = await regionRows(a), rowsB = await regionRows(b);
    expect(rowsA).toHaveLength(1); expect(rowsB).toHaveLength(1); expect(rowsA[0].id).toBe(aRegion.pin.id); expect(rowsB[0].id).toBe(bRegion.pin.id);
  }, 30000);
  afterEach(async () => {
    if (guard) await guard.after(expect.getState().currentTestName);
    if (f) expect(await regionAcl()).toEqual(baselineRegionAcl);
    if (a && b) { prior.set(a, await regionRows(a)); prior.set(b, await regionRows(b)); }
    if (f) { expect(f.owner.waitingCount).toBe(0); expect(f.db.getPool().waitingCount).toBe(0); }
  });
  test('all292 exact checksums through296 load under separate non-bypass roles, with private storage and three public entries', async () => {
    const rows = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(rows).toHaveLength(292); expect(rows.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.join(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
    expect(rows.at(-1).filename).toBe('296_enterprise_region_definitions_v1.sql'); expect(rows.some(row => /^297_/.test(row.filename))).toBe(false);
    const restricted = (await f.owner.query('SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=ANY($1::TEXT[])', [Object.values(f.roles)])).rows;
    expect(restricted).toHaveLength(2); expect(restricted.every(row => Object.values(row).every(value => value === false))).toBe(true);
    const table = (await f.owner.query("SELECT relrowsecurity,relforcerowsecurity,has_table_privilege($1,oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS exposed FROM pg_class WHERE oid='public.canonical_enterprise_region_revisions_v1'::regclass", [f.roles.runtime])).rows[0];
    expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true, exposed: false });
    const entries = (await f.owner.query("SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND left(proname,31)='canonical_enterprise_region_v1_' AND has_function_privilege($1,oid,'EXECUTE') ORDER BY proname", [f.roles.runtime])).rows.map(row => row.proname);
    expect(entries).toEqual(['canonical_enterprise_region_v1_commit', 'canonical_enterprise_region_v1_preview', 'canonical_enterprise_region_v1_read']);
    const current = await regions.read(a); expect(current.regions).toHaveLength(1); expect(current.regions[0].pin).toEqual(aRegion.pin); expect(current.grantsAccess).toBe(false);
  });
  test('real read-only discovery/preview and serializable reviewed state transitions preserve attributable nonempty A+B history', async () => {
    const active = (await regions.apply(a, 'activate', aRegion)).receipt;
    let current = (await regions.read(a)).regions.find(row => row.regionId === aRegion.regionId);
    expect(current.declaredState).toBe('active'); expect(current.effectiveState).toBe('active'); expect(current.sourceCurrent).toBe(true);
    const inactive = (await regions.apply(a, 'deactivate', active)).receipt;
    current = (await regions.read(a)).regions[0]; expect(current.effectiveState).toBe('inactive');
    const reactivated = (await regions.apply(a, 'activate', inactive)).receipt, revoked = (await regions.apply(a, 'revoke', reactivated)).receipt;
    expect(revoked.declaredState).toBe('revoked'); expect(revoked.evaluation).toBe('historical_not_current'); expect(revoked).not.toHaveProperty('actorSessionId');
    const currentAuthority = (await regions.read(a)).authority.binding;
    const denied = await f.json(a, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contract: contract.CONTRACT, action: 'activate', regionId: revoked.regionId, expected: revoked.pin, definition: null, reason: 'Unsupported resurrection', authorityBinding: currentAuthority }) });
    expect(denied.status).toBe(400);
    const history = await regions.history(a, revoked.regionId); expect(history.history).toHaveLength(5); expect(history.history.map(row => row.action)).toEqual(['revoke', 'activate', 'deactivate', 'activate', 'create']);
    expect((await regionRows(b)).map(row => row.id)).toEqual([bRegion.pin.id]);
  });
  test('explicit same-company overlap is permitted while duplicate members deny; empty active mapping stays known empty', async () => {
    const first = (await regions.apply(a, 'activate', aRegion)).receipt;
    const overlapping = (await regions.apply(a, 'create', null, { ...definition(aLocation), name: 'Independent overlapping group' })).receipt;
    await regions.apply(a, 'activate', overlapping);
    const empty = (await regions.apply(a, 'create', null, { ...definition(null), name: 'Explicit empty group' })).receipt;
    await regions.apply(a, 'activate', empty);
    const current = await regions.read(a); expect(current.regions).toHaveLength(3); expect(current.regions.every(row => row.effectiveState === 'active')).toBe(true);
    expect(current.regions.find(row => row.regionId === empty.regionId).definition.locations).toEqual([]);
    expect(current.regions.find(row => row.regionId === first.regionId).definition.locations).toEqual(current.regions.find(row => row.regionId === overlapping.regionId).definition.locations);
    const duplicate = { contract: contract.CONTRACT, action: 'create', regionId: crypto.randomUUID(), expected: { id: null, revision: 0, digest: null },
      definition: { ...definition(aLocation), locations: [definition(aLocation).locations[0], definition(aLocation).locations[0]] }, reason: 'Ambiguous duplicate source', authorityBinding: current.authority.binding };
    const denied = await f.json(a, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(duplicate) }); expect(denied.status).toBe(400);
    expect((await regions.read(b)).regions.map(row => row.regionId)).toEqual([bRegion.regionId]);
  });
  test('fixed roles, exact cookies and current location authority gate every disclosure without foreign counts or label leakage', async () => {
    expect((await regions.read(admin)).regions[0].pin).toEqual(aRegion.pin);
    for (const actor of [member, viewer]) {
      const denied = await f.json(actor, '/api/enterprise/regions'); expect(denied.status).toBe(403); expect(JSON.stringify(denied.body)).not.toContain(aRegion.regionId);
    }
    const foreign = await f.json(a, '/api/enterprise/regions/' + bRegion.regionId + '/history');
    const unknown = await f.json(a, '/api/enterprise/regions/' + crypto.randomUUID() + '/history');
    expect(foreign.status).toBe(404); expect(unknown.status).toBe(404); expect(foreign.body.error).toEqual(unknown.body.error); expect(JSON.stringify(foreign.body)).not.toContain(bLocation.locationId);
    const query = await f.json(a, '/api/enterprise/regions?company=' + b.organizationId); expect(query.status).toBe(400);
    const unauthenticated = await global.fetch(f.origin + '/api/enterprise/regions'); expect(unauthenticated.status).toBe(401); expect(unauthenticated.headers.get('cache-control')).toBe('no-store');
    const prepared = await regions.prepare(a, 'activate', aRegion);
    expect((await regions.commit(admin, prepared)).status).toBe(403); expect((await regions.commit(b, prepared)).status).toBe(409);
    expect(await regionRows(a)).toHaveLength(1); expect(await regionRows(b)).toHaveLength(1);
  });
  test.each(['rename', 'deactivate', 'transfer'])('current %s of a pinned member makes active grouping unavailable without dropping or adopting it', async action => {
    const active = (await regions.apply(a, 'activate', aRegion)).receipt;
    let change = {};
    if (action === 'rename') change = { name: 'Explicit changed source label' };
    if (action === 'transfer') { const target = await f.location(a, 'Explicit same-company successor'); change = { target: { locationId: target.locationId, pin: target.pin } }; }
    await f.transition(a, action, aLocation.locationId, aLocation.pin, change);
    const current = (await regions.read(a)).regions[0]; expect(current.sourceCurrent).toBe(false); expect(current.effectiveState).toBe('unavailable');
    expect(current.declaredState).toBe('active'); expect(current.definition.locations).toEqual(active.definition.locations);
    const inactive = (await regions.apply(a, 'deactivate', active)).receipt; expect(inactive.definition).toEqual(active.definition);
    const authority = (await regions.read(a)).authority.binding;
    const denied = await f.json(a, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contract: contract.CONTRACT, action: 'activate', regionId: inactive.regionId, expected: inactive.pin, definition: null, reason: 'Old members cannot reactivate implicitly', authorityBinding: authority }) });
    expect(denied.status).toBe(409); expect(await regionRows(a)).toHaveLength(3);
    const revoked = (await regions.apply(a, 'revoke', inactive)).receipt; expect(revoked.declaredState).toBe('revoked'); expect(revoked.definition).toEqual(active.definition);
  });
  test('direct SQL read/preview succeeds READ ONLY while private helpers, caller GUC and forged current identity never grant rows', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion), { review: _review, ...core } = prepared.body, client = await f.db.getPool().connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const read = (await client.query("SELECT public.canonical_enterprise_region_v1_read($1,$2,$3,$4,NULL,'catalogue',NULL) AS result", identity(a))).rows[0].result;
      const preview = (await client.query('SELECT public.canonical_enterprise_region_v1_preview($1,$2,$3,$4,$5,$6::JSONB) AS result', [...identity(a), a.session.csrfToken, core])).rows[0].result;
      expect(read.regions[0].pin).toEqual(aRegion.pin); expect(preview.review.digest).toBe(prepared.preview.review.digest);
      expect((await client.query("SELECT current_setting('transaction_read_only') AS read_only,current_setting('transaction_isolation') AS isolation")).rows[0]).toEqual({ read_only: 'on', isolation: 'repeatable read' });
      await client.query('ROLLBACK');
      for (const args of [[a.organizationId, a.userId, 'admin', a.session.sessionId], [a.organizationId, a.userId, 'owner', b.session.sessionId], [b.organizationId, a.userId, 'owner', a.session.sessionId]]) {
        await expect(client.query("SELECT public.canonical_enterprise_region_v1_read($1,$2,$3,$4,NULL,'catalogue',NULL)", args)).rejects.toMatchObject({ code: '42501' });
      }
      await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,false)", [b.organizationId]);
      await expect(client.query('SELECT * FROM public.canonical_enterprise_region_revisions_v1')).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('SELECT public.canonical_enterprise_region_v1_digest($1::JSONB)', [{}])).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('SELECT public.canonical_enterprise_region_v1_authority($1,$2,$3,$4,$5,FALSE)', [...identity(a), a.session.csrfToken])).rejects.toMatchObject({ code: '42501' });
    } finally { await client.query('ROLLBACK'); client.release(); }
    const owner = await f.owner.connect();
    try {
      await owner.query('BEGIN READ ONLY'); await owner.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [a.organizationId]);
      expect((await owner.query('SELECT id FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=$1', [a.organizationId])).rows.map(row => row.id)).toEqual([aRegion.pin.id]);
      expect((await owner.query('SELECT id FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=$1', [b.organizationId])).rows).toEqual([]);
    } finally { await owner.query('ROLLBACK'); owner.release(); }
    expect((await regionRows(b)).map(row => row.id)).toEqual([bRegion.pin.id]);
  });
  test('concurrent same key recovers one attributable receipt; changed body, another session and later state do not replay an effect', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion), values = await Promise.all([regions.commit(a, prepared), regions.commit(a, prepared)]);
    expect(values.map(row => row.status).sort()).toEqual([200, 201]); expect(values[0].body.data.receipt).toEqual(values[1].body.data.receipt); expect(await regionRows(a)).toHaveLength(2);
    const altered = { ...prepared, body: { ...prepared.body, reason: 'Different key-bound document' } }; expect((await regions.commit(a, altered)).status).toBe(409);
    const other = (await accounts.login(a)).actor; expect(other.session.sessionId).not.toBe(a.session.sessionId); expect((await regions.commit(other, prepared)).status).toBe(409);
    const active = values[0].body.data.receipt, revoked = (await regions.apply(a, 'revoke', active)).receipt;
    const recovered = await regions.commit(a, prepared); expect(recovered.status).toBe(200); expect(recovered.body.data.historicalReceiptOnly).toBe(true);
    expect(recovered.body.data.receipt.pin).toEqual(active.pin); expect(recovered.body.data.receipt.evaluation).toBe('historical_not_current');
    expect((await regions.read(a)).regions[0].pin).toEqual(revoked.pin); expect((await regions.read(a)).regions[0].effectiveState).toBe('revoked'); expect(await regionRows(a)).toHaveLength(3);
  });
  test('concurrent distinct keys compare one exact head, with one append and explicit fresh review recovery', async () => {
    const first = await regions.prepare(a, 'activate', aRegion), second = await regions.prepare(a, 'activate', aRegion, null, { reason: 'Separate explicit competing review' });
    const values = await Promise.all([regions.commit(a, first), regions.commit(a, second)]); expect(values.map(row => row.status).sort()).toEqual([201, 409]);
    const active = values.find(row => row.status === 201).body.data.receipt; expect(await regionRows(a)).toHaveLength(2);
    const next = (await regions.apply(a, 'deactivate', active)).receipt; expect(next.pin.revision).toBe(3); expect((await regions.read(a)).regions[0].effectiveState).toBe('inactive');
  });
  test('stored session expiry denies read, commit and receipt adoption; a genuine fresh login needs a new review', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion), before = await regionRows(a);
    await f.owner.query('UPDATE public.auth_sessions SET access_expires_at=clock_timestamp() WHERE id=$1', [a.session.sessionId]);
    expect((await f.json(a, '/api/enterprise/regions')).status).toBe(401); expect((await regions.commit(a, prepared)).status).toBe(401); expect(await regionRows(a)).toEqual(before);
    const fresh = await accounts.login(a); expect(fresh.status).toBe(200); expect(fresh.actor.session.sessionId).not.toBe(a.session.sessionId);
    expect((await regions.commit(fresh.actor, prepared)).status).toBe(409); await regions.apply(fresh.actor, 'activate', aRegion);
    expect((await f.json(a, '/api/enterprise/regions')).status).toBe(401); expect(await regionRows(a)).toHaveLength(2);
  });
  test('genuine refresh changes exact review binding and genuine logout prevents future reads or historical recovery', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion), refreshed = await accounts.refresh(a); expect(refreshed.status).toBe(200);
    expect((await regions.commit(a, prepared)).status).toBe(403); expect((await regions.commit(refreshed.actor, prepared)).status).toBe(409);
    const successful = await regions.apply(refreshed.actor, 'activate', aRegion); expect(successful.receipt.declaredState).toBe('active');
    expect((await accounts.logout(refreshed.actor)).status).toBe(200);
    expect((await f.json(refreshed.actor, '/api/enterprise/regions')).status).toBe(401); expect((await regions.commit(refreshed.actor, successful.prepared)).status).toBe(401); expect(await regionRows(a)).toHaveLength(2);
  });
  test('a real old290 member change while commit waits forces current-source denial and a new explicit mapping review', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion); let renamed;
    const denied = await waitingCommit(prepared, async () => { renamed = await f.transition(a, 'rename', aLocation.locationId, aLocation.pin, { name: 'Committed before new grouping lock' }); });
    expect(denied.status).toBe(409); expect(await regionRows(a)).toHaveLength(1);
    const revised = (await regions.apply(a, 'revise', aRegion, definition(renamed))).receipt; await regions.apply(a, 'activate', revised);
    expect((await regions.read(a)).regions[0].definition.locations[0].pin).toEqual(renamed.pin); expect((await regions.read(a)).regions[0].effectiveState).toBe('active');
  });
  test('genuine logout wins while commit waits; the old request and cookie do not append or revive under fresh login', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion);
    const denied = await waitingCommit(prepared, async () => { expect((await accounts.logout(a)).status).toBe(200); });
    expect(denied.status).toBe(403); expect(await regionRows(a)).toHaveLength(1); expect((await f.json(a, '/api/enterprise/regions')).status).toBe(401);
    const fresh = await accounts.login(a); expect(fresh.status).toBe(200); expect((await regions.commit(fresh.actor, prepared)).status).toBe(409);
    await regions.apply(fresh.actor, 'activate', aRegion); expect(await regionRows(a)).toHaveLength(2);
  });
  test('actual clock expiry after an observed wait denies unchanged stored session material before append', async () => {
    await f.owner.query("UPDATE public.auth_sessions SET access_expires_at=clock_timestamp()+INTERVAL '1200 milliseconds' WHERE id=$1", [a.session.sessionId]);
    const prepared = await regions.prepare(a, 'activate', aRegion);
    const sessionBefore = (await f.owner.query('SELECT xmin::TEXT,access_expires_at FROM public.auth_sessions WHERE id=$1', [a.session.sessionId])).rows;
    const denied = await waitingCommit(prepared, async () => {
      await f.owner.query("SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM access_expires_at-clock_timestamp()))+0.04) FROM public.auth_sessions WHERE id=$1", [a.session.sessionId]);
    });
    expect(denied.status).toBe(403); expect(await regionRows(a)).toHaveLength(1);
    expect((await f.owner.query('SELECT xmin::TEXT,access_expires_at FROM public.auth_sessions WHERE id=$1', [a.session.sessionId])).rows).toEqual(sessionBefore);
    expect((await f.json(a, '/api/enterprise/regions')).status).toBe(401);
    const fresh = await accounts.login(a); expect(fresh.status).toBe(200); await regions.apply(fresh.actor, 'activate', aRegion);
    expect(await regionRows(a)).toHaveLength(2);
  });
  test('a one-microsecond current membership change across the real fence requires a new exact review', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion);
    const denied = await waitingCommit(prepared, async () => {
      await f.owner.query("UPDATE public.organization_memberships SET updated_at=updated_at+INTERVAL '1 microsecond' WHERE user_id=$1 AND organization_id=$2", [a.userId, a.organizationId]);
    });
    expect(denied.status).toBe(409); expect(await regionRows(a)).toHaveLength(1);
    await regions.apply(a, 'activate', aRegion); expect(await regionRows(a)).toHaveLength(2);
  });
  test('foreign and unknown canonical member references deny indistinguishably without disclosing company B', async () => {
    const current = await regions.read(a), responses = [];
    for (const locationId of [bLocation.locationId, crypto.randomUUID()]) {
      const body = { contract: contract.CONTRACT, action: 'create', regionId: crypto.randomUUID(), expected: { id: null, revision: 0, digest: null },
        definition: { ...definition(null), locations: [{ locationId, pin: bLocation.pin }] }, reason: 'Explicit untrusted reference denial', authorityBinding: current.authority.binding };
      responses.push(await f.json(a, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    }
    expect(responses.map(row => row.status)).toEqual([409, 409]); expect(responses[0].body.error).toEqual(responses[1].body.error);
    expect(JSON.stringify(responses.map(row => row.body))).not.toContain(bLocation.locationId);
    expect(await regionRows(a)).toHaveLength(1); expect(await regionRows(b)).toHaveLength(1);
    await regions.apply(a, 'activate', aRegion); expect(await regionRows(a)).toHaveLength(2);
  });
  test('new296 authority NOWAIT fence denies a busy exact auth row without partial region mutation', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion), control = await f.owner.connect(); let open = false, pending, timer;
    try {
      await control.query('BEGIN'); open = true; await control.query('SELECT id FROM public.auth_sessions WHERE id=$1 FOR UPDATE', [a.session.sessionId]);
      pending = regions.commit(a, prepared);
      const result = await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('NOWAIT region request did not settle while the fixture lock remained held')), 1500); })]);
      clearTimeout(timer);
      expect(result.status).toBe(409); await control.query('ROLLBACK'); open = false; expect(await regionRows(a)).toHaveLength(1);
    } finally { clearTimeout(timer); try { if (open) await control.query('ROLLBACK'); if (pending) await pending; } finally { control.release(); } }
    expect((await regions.commit(a, prepared)).status).toBe(201); expect(await regionRows(a)).toHaveLength(2);
  });
  test.each(['table_acl', 'column_acl', 'public_helper', 'default', 'partial_unique', 'source_config', 'trigger', 'unexpected_object', 'unknown_version_function'])('pre-grant %s drift rejects without repairing ACLs, rows or role attributes; rollback recovers', async poison => {
    const client = await f.owner.connect(), beforeA = await regionRows(a), beforeB = await regionRows(b); let open = false;
    const quote = value => '"' + value.replace(/"/g, '""') + '"';
    try {
      await client.query('BEGIN'); open = true;
      if (poison === 'table_acl') await client.query('GRANT SELECT ON public.canonical_enterprise_region_revisions_v1 TO ' + quote(f.roles.runtime));
      if (poison === 'column_acl') await client.query('GRANT SELECT(definition) ON public.canonical_enterprise_region_revisions_v1 TO ' + quote(f.roles.runtime));
      if (poison === 'public_helper') await client.query('GRANT EXECUTE ON FUNCTION public.canonical_enterprise_region_v1_digest(JSONB) TO PUBLIC');
      if (poison === 'default') await client.query("ALTER TABLE public.canonical_enterprise_region_revisions_v1 ALTER COLUMN digest SET DEFAULT repeat('0',64)");
      if (poison === 'partial_unique') {
        const constraints = (await client.query("SELECT c.conname FROM pg_constraint c WHERE c.conrelid='public.canonical_enterprise_region_revisions_v1'::regclass AND c.contype='u' AND ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey)WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o)=ARRAY['organization_id','organization_revision']::TEXT[]")).rows;
        expect(constraints).toHaveLength(1); await client.query('ALTER TABLE public.canonical_enterprise_region_revisions_v1 DROP CONSTRAINT ' + quote(constraints[0].conname));
        await client.query('CREATE UNIQUE INDEX m29_part3a_poison_partial_unique ON public.canonical_enterprise_region_revisions_v1(organization_id,organization_revision) WHERE FALSE');
      }
      if (poison === 'source_config') await client.query('ALTER FUNCTION public.canonical_enterprise_region_v1_read(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER) SET search_path=public');
      if (poison === 'trigger') await client.query('ALTER TABLE public.canonical_enterprise_region_revisions_v1 DISABLE TRIGGER canonical_enterprise_region_v1_immutable');
      if (poison === 'unexpected_object') await client.query('CREATE VIEW public.canonical_enterprise_region_unexpected AS SELECT 1 AS fabricated');
      if (poison === 'unknown_version_function') await client.query('CREATE FUNCTION public.canonical_enterprise_region_v2_unavailable() RETURNS INTEGER LANGUAGE SQL AS $$ SELECT 1 $$');
      const acl = await regionAcl(client), rowsA = await regionRows(a, client), rowsB = await regionRows(b, client);
      const rolesBefore = (await client.query('SELECT oid,rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolinherit FROM pg_roles WHERE rolname=ANY($1::TEXT[]) ORDER BY oid', [Object.values(f.roles)])).rows;
      await expect(f.db.grantAndVerifyRuntimeAuthorityForTests(client, { migrationRole: f.roles.owner, runtimeRole: f.roles.runtime })).rejects.toThrow(/Region database authority:/);
      expect(await regionAcl(client)).toEqual(acl); expect(await regionRows(a, client)).toEqual(rowsA); expect(await regionRows(b, client)).toEqual(rowsB);
      expect((await client.query('SELECT oid,rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolinherit FROM pg_roles WHERE rolname=ANY($1::TEXT[]) ORDER BY oid', [Object.values(f.roles)])).rows).toEqual(rolesBefore);
      await client.query('ROLLBACK'); open = false;
    } finally { if (open) await client.query('ROLLBACK'); client.release(); }
    expect(await regionRows(a)).toEqual(beforeA); expect(await regionRows(b)).toEqual(beforeB); expect(await regionAcl()).toEqual(baselineRegionAcl);
    await regions.apply(a, 'activate', aRegion); expect(await regionRows(a)).toHaveLength(2); expect(await regionRows(b)).toHaveLength(1);
  });
  test('a genuine versioned profile replacement invalidates effectiveness until an explicit current-source region revision', async () => {
    const active = (await regions.apply(a, 'activate', aRegion)).receipt, oldSource = active.sourceProfilePin;
    await require('../../src/services/organizationAuthority').putBusinessProfile(f.owner, { organizationId: a.organizationId, userId: a.userId,
      expectedVersion: oldSource.version, profile: { ...a.profile, company: { ...a.profile.company, name: 'Explicit changed canonical profile source' } } });
    const stale = (await regions.read(a)).regions[0]; expect(stale.effectiveState).toBe('unavailable'); expect(stale.sourceCurrent).toBe(false);
    expect(stale.definition).toEqual(active.definition); expect(stale.sourceProfilePin).toEqual(oldSource);
    const revised = (await regions.apply(a, 'revise', active, definition(aLocation))).receipt;
    expect(revised.sourceProfilePin).not.toEqual(oldSource); expect(revised.definition).toEqual(active.definition);
    const current = (await regions.read(a)).regions[0]; expect(current.pin).toEqual(revised.pin); expect(current.effectiveState).toBe('active');
    const locationHistory = await f.json(a, '/api/enterprise/locations/' + aLocation.locationId + '/history'); expect(locationHistory.status).toBe(200); expect(locationHistory.body.data.history).toHaveLength(2);
    const history = await regions.history(a, aRegion.regionId); expect(history.history.at(-1).sourceProfilePin).toEqual(oldSource);
  });
  test('a company without canonical locations has explicit empty grouping only; legacy office UUIDs are not adopted', async () => {
    const officeId = crypto.randomUUID(), raw = await f.actor('Fictional empty canonical company', { offices: [{ id: officeId, name: 'Legacy office remains separate' }] });
    const issued = await accounts.login(raw); expect(issued.status).toBe(200); const actor = issued.actor; guard.add(actor);
    const before = await regions.read(actor); expect(before.regions).toEqual([]); expect(before.total).toBe(0); expect(before.truncated).toBe(false);
    const context = await f.json(actor, '/api/enterprise/context'); expect(context.status).toBe(200); expect(context.body.data.canonicalContext.locations).toEqual([]);
    const empty = (await regions.apply(actor, 'create', null, definition(null))).receipt; await regions.apply(actor, 'activate', empty);
    const body = { contract: contract.CONTRACT, action: 'create', regionId: crypto.randomUUID(), expected: { id: null, revision: 0, digest: null },
      definition: { ...definition(null), locations: [{ locationId: officeId, pin: aLocation.pin }] }, reason: 'Legacy UUID is not a canonical identity', authorityBinding: (await regions.read(actor)).authority.binding };
    const denied = await f.json(actor, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); expect(denied.status).toBe(409);
    const current = await regions.read(actor); expect(current.regions[0].definition.locations).toEqual([]); expect(current.regions[0].effectiveState).toBe('active');
    expect((await f.json(actor, '/api/enterprise/context')).body.data.canonicalContext.locations).toEqual([]); prior.set(actor, await regionRows(actor));
  });
  test('missing canonical profile is unavailable rather than empty and does not disclose any region history or count', async () => {
    const organizationId = crypto.randomUUID(); await f.owner.query('INSERT INTO public.organizations(id,name,email) VALUES($1,$2,$3)', [organizationId, 'Fictional missing profile', crypto.randomUUID() + '@example.test']);
    const raw = await f.actor('Fictional profile recovery owner', { organizationId, role: 'owner' }), issued = await accounts.login(raw); expect(issued.status).toBe(200); const actor = issued.actor; guard.add(actor);
    for (const endpoint of ['/api/enterprise/regions', '/api/enterprise/regions/' + aRegion.regionId + '/history']) {
      const denied = await f.json(actor, endpoint); expect(denied.status).toBe(503); expect(denied.body).not.toHaveProperty('data'); expect(JSON.stringify(denied.body)).not.toContain(aRegion.regionId);
    }
    await require('../../src/services/organizationAuthority').putBusinessProfile(f.owner, { organizationId, userId: actor.userId, expectedVersion: null,
      profile: { ...a.profile, company: { ...a.profile.company, name: 'Fictional explicit company C profile' } } });
    const current = await regions.read(actor); expect(current.regions).toEqual([]); expect(current.total).toBe(0); prior.set(actor, await regionRows(actor));
  });
  test('genuine reviewed non-owner membership revocation and restoration leave the old session unusable', async () => {
    const recovery = require('../helpers/m29-part2f-recovery-client').createRecoveryClient(f.json);
    expect((await regions.read(admin)).regions[0].pin).toEqual(aRegion.pin);
    const revoked = await recovery.apply(a, 'revoke_membership', admin); expect((await f.json(admin, '/api/enterprise/regions')).status).toBe(401);
    await recovery.apply(a, 'restore_membership', admin, { source: { kind: 'membership_revocation', pin: revoked.result.receipt.pin } });
    expect((await f.json(admin, '/api/enterprise/regions')).status).toBe(401); const fresh = await accounts.login(admin); expect(fresh.status).toBe(200);
    expect(fresh.actor.session.sessionId).not.toBe(admin.session.sessionId); expect((await regions.read(fresh.actor)).regions[0].pin).toEqual(aRegion.pin);
    expect(await regionRows(a)).toHaveLength(1); expect(await regionRows(b)).toHaveLength(1);
  });
  test('same UUID in distinct declared kinds is never a regional grant or an implicit canonical selection', async () => {
    const made = (await regions.apply(a, 'create', null, { ...definition(aLocation), name: 'Separate typed region identity' }, { regionId: aLocation.locationId })).receipt;
    expect(made.reference).toEqual({ kind: 'region_identity', organizationId: a.organizationId, id: aLocation.locationId });
    const context = (await f.json(a, '/api/enterprise/context')).body.data, canonical = context.canonicalContext.locations.find(row => row.reference.id === aLocation.locationId);
    const bad = await f.json(a, '/api/enterprise/context/resolve-canonical', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contract: context.canonicalContext.contract, binding: canonical.binding, location: { reference: made.reference, pin: canonical.pin } }) }); expect(bad.status).toBe(409);
    const good = await f.json(a, '/api/enterprise/context/resolve-canonical', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contract: context.canonicalContext.contract, binding: canonical.binding, location: { reference: canonical.reference, pin: canonical.pin } }) }); expect(good.status).toBe(200);
    expect((await f.json(member, '/api/enterprise/regions')).status).toBe(403); expect(await regionRows(a)).toHaveLength(2);
  });
  test('all Express case/slash mutation spellings own strict raw bytes and preserve CORS plus private cache headers', async () => {
    const prepared = await regions.prepare(a, 'activate', aRegion), { review: _review, ...body } = prepared.body;
    for (const endpoint of ['/api/enterprise/regions/preview', '/API/ENTERPRISE/REGIONS/PREVIEW/', '/api/Enterprise/Regions/Preview']) {
      const accepted = await rawPost(a, endpoint, Buffer.from(JSON.stringify(body)), ['Origin', 'https://northstarsolutions.app']); expect(accepted.status).toBe(200);
      expect(accepted.headers['access-control-allow-origin']).toBe('https://northstarsolutions.app'); expect(accepted.headers['cache-control']).toBe('no-store'); expect(accepted.headers.vary.split(',').map(value => value.trim()).sort()).toEqual(['Cookie', 'Origin']);
      const denied = await rawPost(a, endpoint, Buffer.from('{"contract":"one","contract":"two"}'), ['Origin', 'https://northstarsolutions.app']); expect(denied.status).toBe(400); expect(denied.headers['cache-control']).toBe('no-store'); expect(denied.headers.vary.split(',').map(value => value.trim()).sort()).toEqual(['Cookie', 'Origin']);
    }
    const media = await f.json(a, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }); expect(media.status).toBe(415);
    const encoded = await f.json(a, '/api/enterprise/regions/preview', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: JSON.stringify(body) }); expect(encoded.status).toBe(415);
    expect((await rawPost(a, '/api/enterprise/regions/preview', Buffer.from([0x7b, 0xc3, 0xff, 0x7d]))).status).toBe(400);
    expect((await rawPost(a, '/api/enterprise/regions/commit', Buffer.from(JSON.stringify(prepared.body)), ['Idempotency-Key', prepared.key, 'Idempotency-Key', prepared.key])).status).toBe(400);
    expect(await regionRows(a)).toHaveLength(1);
  });
  test('catalogue and history bounds are actual runtime SQL admissions, not hidden data omission or guessed zero', async () => {
    const client = await f.db.getPool().connect(), binding = (await regions.read(a)).authority.binding;
    try { for (let index = 0; index < 100; index++) await sqlTransition(client, a, 'create', null, { ...definition(null), name: 'Explicit bounded region ' + index }, binding); }
    finally { client.release(); }
    const current = await regions.read(a); expect(current.total).toBe(101); expect(current.regions).toHaveLength(100); expect(current.truncated).toBe(true);
    const historyClient = await f.db.getPool().connect(); let head = aRegion;
    try { for (let index = 0; index < 100; index++) head = await sqlTransition(historyClient, a, index % 2 === 0 ? 'activate' : 'deactivate', head, null, binding); }
    finally { historyClient.release(); }
    expect(head.pin.revision).toBe(101); const history = await regions.history(a, aRegion.regionId); expect(history.history).toHaveLength(100); expect(history.total).toBe(101); expect(history.nextBeforeRevision).toBe(2);
    const tail = await f.json(a, '/api/enterprise/regions/' + aRegion.regionId + '/history?beforeRevision=2'); expect(tail.status).toBe(200); expect(tail.body.data.history).toHaveLength(1); expect(tail.body.data.history[0].pin).toEqual(aRegion.pin); expect(tail.body.data.nextBeforeRevision).toBeNull();
    expect((await regions.read(b)).total).toBe(1); expect((await f.json(member, '/api/enterprise/regions/' + aRegion.regionId + '/history')).status).toBe(403);
  });
  test('owner UPDATE, DELETE and TRUNCATE hit the immutable trigger with nonempty both-company history preserved', async () => {
    const beforeA = await regionRows(a), beforeB = await regionRows(b), client = await f.owner.connect();
    try {
      for (const sql of ["UPDATE public.canonical_enterprise_region_revisions_v1 SET reason='unsupported' WHERE organization_id=$1", 'DELETE FROM public.canonical_enterprise_region_revisions_v1 WHERE organization_id=$1', 'TRUNCATE public.canonical_enterprise_region_revisions_v1']) {
        await client.query('BEGIN'); await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [a.organizationId]);
        const failure = await client.query(sql, sql.includes('$1') ? [a.organizationId] : []).then(() => null, error => error);
        expect(failure).toMatchObject({ code: '42501', message: 'Region history is immutable' }); await client.query('ROLLBACK');
      }
    } finally { await client.query('ROLLBACK'); client.release(); }
    expect(await regionRows(a)).toEqual(beforeA); expect(await regionRows(b)).toEqual(beforeB);
  });
  test('actual17 constraint metadata and explicitly CONTROLLED18 NOT NULL/enforcement representations remain distinct', async () => {
    const authority = require('../../src/enterprise/regionDatabaseAuthority');
    const rows = (await f.owner.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,(to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,
      pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
      ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey)WITH ORDINALITY k(n,o)JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o)AS columns,
      ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey)WITH ORDINALITY k(n,o)JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.o)AS target_columns
      FROM pg_constraint c WHERE c.conrelid='public.canonical_enterprise_region_revisions_v1'::regclass`)).rows;
    const version = (await f.owner.query("SELECT current_setting('server_version_num')::INTEGER AS version")).rows[0].version; expect(Math.floor(version / 10000)).toBe(17); expect(rows).toHaveLength(22); expect(() => authority.verifyConstraints(rows, version)).not.toThrow();
    const columns = (await f.owner.query("SELECT attname FROM pg_attribute WHERE attrelid='public.canonical_enterprise_region_revisions_v1'::regclass AND attnum>0 AND NOT attisdropped AND attnotnull ORDER BY attnum")).rows; expect(columns).toHaveLength(20);
    const controlled = [...rows.map(row => ({ ...row, conenforced: true, conperiod: false })), ...columns.map(row => ({ contype: 'n', convalidated: true, condeferrable: false, condeferred: false, conenforced: true, conperiod: false, expression: null, target: null, columns: [row.attname], target_columns: [] }))];
    expect(controlled).toHaveLength(42); expect(() => authority.verifyConstraints(controlled, 180006)).not.toThrow();
    const mutations = [value => value.pop(), value => value.push({ ...value.at(-1) }), value => { value[0].conenforced = false; }, value => { value.at(-1).conenforced = false; }, value => { value[0].convalidated = false; }, value => { value[0].conperiod = true; }, value => { value[0].condeferrable = true; }, value => { value.at(-1).columns = ['unknown']; }, value => { value.at(-1).expression = 'false'; }, value => { value.find(row => row.contype === 'f').target = 'users'; }, value => { value.find(row => row.contype === 'f').columns = ['region_id']; }];
    for (const mutate of mutations) { const changed = JSON.parse(JSON.stringify(controlled)); mutate(changed); expect(() => authority.verifyConstraints(changed, 180006)).toThrow(); }
    expect(() => authority.verifyConstraints(controlled, version)).toThrow(); expect(() => authority.verifyConstraints(rows, 180006)).toThrow();
  });
  test('actual SQL read-entry unavailability withholds data and exact restoration recovers authenticated histories', async () => {
    const beforeA = await regionRows(a), beforeB = await regionRows(b);
    try {
      await f.owner.query('ALTER FUNCTION public.canonical_enterprise_region_v1_read(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER) RENAME TO canonical_enterprise_region_v1_temporarily_unavailable');
      const unavailable = await f.json(a, '/api/enterprise/regions'); expect(unavailable.status).toBe(503);
      expect(unavailable.body).not.toHaveProperty('data'); expect(JSON.stringify(unavailable.body)).not.toContain(aRegion.regionId);
      const history = await f.json(a, '/api/enterprise/regions/' + aRegion.regionId + '/history'); expect(history.status).toBe(503); expect(history.body).not.toHaveProperty('data');
    } finally { await f.owner.query('ALTER FUNCTION public.canonical_enterprise_region_v1_temporarily_unavailable(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER) RENAME TO canonical_enterprise_region_v1_read'); }
    expect((await regions.read(a)).regions[0].pin).toEqual(aRegion.pin); expect(await regionRows(a)).toEqual(beforeA); expect(await regionRows(b)).toEqual(beforeB);
    expect((await accounts.login(a)).status).toBe(200); expect((await regions.history(b, bRegion.regionId)).history[0].pin).toEqual(bRegion.pin);
    expect(await regionAcl()).toEqual(baselineRegionAcl);
  });
  test('grouping administration does not manufacture commercial entitlement or waive an old operating write gate', async () => {
    await f.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.organizationId]);
    await regions.apply(a, 'activate', aRegion); const current = await regions.read(a); expect(current.regions[0].effectiveState).toBe('active'); expect(current.grantsAccess).toBe(false);
    const context = await f.json(a, '/api/enterprise/context'); expect(context.status).toBe(200);
    const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: aLocation.locationId, expected: aLocation.pin,
      change: { name: 'Grouping cannot authorize this operating change' }, reason: 'Exact old write gate remains mandatory', profilePin: context.body.data.source.profilePin };
    const denied = await f.json(a, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); expect(denied.status).toBe(403);
    expect((await f.json(a, '/api/enterprise/locations/' + aLocation.locationId + '/history')).body.data.history).toHaveLength(2);
    expect(await regionRows(a)).toHaveLength(2);
  });
});
