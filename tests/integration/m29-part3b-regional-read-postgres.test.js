'use strict';

const crypto = require('node:crypto'), http = require('node:http'), path = require('node:path');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createCaseGuard } = require('../helpers/m29-part2f-case-guard');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const c = require('../../src/enterprise/regionalReadContract');
const { EnterpriseRegionalReadRepository } = require('../../src/enterprise/regionalReadRepository');
const enabled = process.env.M19_PG_ADMIN_URL ? describe : describe.skip;
enabled('Mission29 3B actual restricted PostgreSQL and canonical HTTP regional read model', () => {
  let f, accounts, regions, guard, a, b, admin, member, viewer, locations, heads, bHead, bLocation, baselineAcl;
  const priorRegions = new Map();
  const input = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
  const definition = members => ({ name: 'Fictional current scope 北 🌲', overlapRule: 'allow_same_company', locations: [...members].sort((x, y) => x.locationId.localeCompare(y.locationId)).map(row => ({ locationId: row.locationId, pin: row.pin })) });
  function body(actor = a, selected = heads) {
    const start = new Date(Date.now() - 86400000).toISOString().replace('.000Z', '.000000Z').replace(/\.([0-9]{3})Z$/, '.$1000Z');
    const until = new Date(Date.now()).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z');
    return { contract: c.CONTRACT, regions: [...selected].sort((x, y) => x.regionId.localeCompare(y.regionId)).map(row => ({ reference: { kind: 'region_identity', organizationId: actor.organizationId, id: row.regionId }, pin: row.pin })),
      window: { fromInclusive: start, untilExclusive: until }, displayTimeZone: 'America/New_York' };
  }
  const read = (actor = a, request = body(), options = {}) => f.json(actor, options.path || '/api/enterprise/regional/read-model', { method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers }, body: JSON.stringify(request) });
  async function regionRows(actor) {
    const client = await f.owner.connect();
    try { await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_region_company_id',$1,true)", [actor.organizationId]);
      return (await client.query("SELECT id,revision,digest,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS row_hash FROM public.canonical_enterprise_region_revisions_v1 r WHERE organization_id=$1 ORDER BY organization_revision", [actor.organizationId])).rows;
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  async function acl() {
    return (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass
      UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.oid='public.canonical_enterprise_region_revisions_v1'::regclass AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND left(p.proname,28)='canonical_enterprise_region_' ORDER BY kind,identity`)).rows;
  }
  async function raw(bytes, endpoint = '/API/ENTERPRISE/REGIONAL/READ-MODEL/', extra = []) {
    const target = new URL(f.origin);
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: target.port, method: 'POST', path: endpoint,
        headers: ['Host', target.host, ...Object.entries(a.session.headers).flat(), 'Content-Type', 'application/json', 'Content-Length', String(bytes.length), ...extra] }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.setTimeout(10000, () => req.destroy(new Error('Bounded actual raw request timeout'))); req.on('error', reject); req.end(bytes);
    });
  }
  async function heldRead(actor, change) {
    const control = await f.owner.connect(), observer = await f.db.getPool().connect(); let open = false, pending;
    try {
      await control.query('BEGIN'); open = true; const controlPid = (await control.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await control.query('LOCK TABLE public.canonical_enterprise_region_revisions_v1 IN ACCESS EXCLUSIVE MODE');
      pending = read(actor); let waiting = []; const deadline = Date.now() + 1400;
      do {
        waiting = (await observer.query("SELECT pid,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%canonical_enterprise_region_v1_read%' ")).rows;
        if (!waiting.length) await new Promise(resolve => setTimeout(resolve, 5));
      } while (!waiting.length && Date.now() < deadline);
      expect(waiting).toHaveLength(1); expect(waiting[0].blockers).toContain(controlPid); await change(); await control.query('COMMIT'); open = false;
      return await pending;
    } finally { try { if (open) await control.query('ROLLBACK'); if (pending) await pending; } finally { control.release(); observer.release(); } }
  }
  beforeAll(async () => { f = await createEnterpriseUiFixture(); accounts = createNormalAccountClient(f); regions = createRegionClient(f.json); guard = createCaseGuard(f, expect); await guard.initialize(); baselineAcl = await acl(); expect(baselineAcl).toHaveLength(39); }, 240000);
  afterAll(async () => { if (f) { try { await guard.settled(); expect(f.outbound).toEqual([]); } finally { await f.close(); } } }, 180000);
  beforeEach(async () => {
    await guard.before(); for (const [actor, rows] of priorRegions) expect(await regionRows(actor)).toEqual(rows);
    const rawA = await f.actor('Read model fictional A'), rawB = await f.actor('Read model fictional B');
    const rawActors = [rawA, rawB, ...await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional ' + role, { organizationId: rawA.organizationId, role })))];
    const issued = await Promise.all(rawActors.map(actor => accounts.login(actor))); issued.forEach(row => expect(row.status).toBe(200)); [a, b, admin, member, viewer] = issued.map(row => row.actor); guard.add(a, b);
    locations = []; for (let i = 0; i < 3; i++) locations.push(await f.location(a, 'Explicit current location ' + i));
    bLocation = await f.location(b, 'Distinct private B location');
    const made = [];
    for (const members of [locations.slice(0, 2), locations.slice(1)]) { const created = (await regions.apply(a, 'create', null, definition(members))).receipt; made.push((await regions.apply(a, 'activate', created)).receipt); }
    heads = made; const createdB = (await regions.apply(b, 'create', null, definition([bLocation]))).receipt; bHead = (await regions.apply(b, 'activate', createdB)).receipt;
    expect(await regionRows(a)).toHaveLength(4); expect(await regionRows(b)).toHaveLength(2);
  }, 30000);
  afterEach(async () => { await guard.after(expect.getState().currentTestName); expect(await acl()).toEqual(baselineAcl); priorRegions.set(a, await regionRows(a)); priorRegions.set(b, await regionRows(b)); });
  test('all292 immutable migrations, real non-bypass roles and private region/location tables remain exact without new schema', async () => {
    const migrations = (await f.owner.query('SELECT filename,checksum FROM public._migrations ORDER BY filename')).rows;
    expect(migrations).toHaveLength(292); expect(migrations.at(-1).filename).toBe('296_enterprise_region_definitions_v1.sql'); expect(migrations.map(row => [row.filename, row.checksum])).toEqual(f.db.loadMigrations(path.resolve(__dirname, '../../migrations')).map(row => [row.file, row.digest]));
    expect((await f.owner.query('SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=ANY($1::TEXT[])', [Object.values(f.roles)])).rows.every(row => Object.values(row).every(value => value === false))).toBe(true);
    for (const table of ['canonical_enterprise_location_revisions_v1', 'canonical_enterprise_region_revisions_v1']) expect((await f.owner.query("SELECT relforcerowsecurity,has_table_privilege($1,oid,'SELECT') AS exposed FROM pg_class WHERE oid=$2::regclass", [f.roles.runtime, 'public.' + table])).rows[0]).toEqual({ relforcerowsecurity: true, exposed: false });
    expect((await read()).status).toBe(200);
  });
  test('actual owner/admin overlap union and known immutable record pins are exact; B and private labels/reasons never leak', async () => {
    const request = body(), before = await regionRows(a), result = await read(a, request); expect(result.status).toBe(200); const data = result.body.data;
    expect(data.state).toBe('available'); expect(data.metrics.registered_member_locations.value).toBe(3); expect(data.metrics.location_lifecycle_records.value).toBe(6); expect(data.scope.overlappingMembershipsSuppressed).toBe(1);
    expect(data.coverage.uniqueRecordsScanned).toBe(6); expect(data.coverage.scannedRecordPins).toHaveLength(6); expect(data.coverage.unscannedRecords).toBe(0); expect(data.observation.authorityRevalidatedBeforePublication).toBe(true);
    expect(c.instant(data.observation.validationClockObservedAt)).toBeGreaterThanOrEqual(c.instant(data.observation.sourceClockObservedAt));
    expect(data.observation.clockObservationsAreCommitCutoffs).toBe(false); expect(data.observation.validationBoundary).toBe('fresh_read_only_snapshot_acquisition_after_source_collection');
    expect(data.metrics.registered_member_locations.windowApplies).toBe(false); expect(data.metrics.location_lifecycle_records.windowApplies).toBe(true);
    expect(data.coverage.scannedRecordPins.filter(row => row.includedInWindow)).toHaveLength(data.metrics.location_lifecycle_records.value);
    expect(data.coverage.scannedRecordPins.map(row => row.pin.id)).toEqual(expect.arrayContaining(locations.map(row => row.pin.id)));
    expect(data.unsupported.every(row => row.value === null && row.state === 'unavailable' && row.provenance.queried === false)).toBe(true);
    expect(JSON.stringify(data)).not.toMatch(/Explicit current location|private B location|Explicit fictional|actorUserId|csrf|actorSessionId/);
    expect(data.coverage.scannedRecordPins.every(row => Object.keys(row).sort().join(',') === 'action,includedInWindow,locationId,pin,recordedAt')).toBe(true);
    expect(data.stateAppliesTo).toBe('canonical_location_evidence_only');
    expect(JSON.stringify(data)).not.toContain(b.organizationId); expect(JSON.stringify(data)).not.toContain(bHead.regionId); expect(await regionRows(a)).toEqual(before);
    const adminResult = await read(admin, request); expect(adminResult.status).toBe(200); expect(adminResult.body.data.factsDigest).toBe(data.factsDigest);
    expect(result.headers.get('cache-control')).toBe('no-store'); expect(result.headers.get('vary')).toMatch(/Cookie/);
  });
  test('independent repository instances reload real same facts and explicit subset cannot broaden to all company locations', async () => {
    const request = body(a, [heads[1]]), first = await new EnterpriseRegionalReadRepository(f.db.getPool()).read(input(a), request), next = await new EnterpriseRegionalReadRepository(f.db.getPool()).read(input(a), request);
    expect(next.factsDigest).toBe(first.factsDigest); expect(first.metrics.registered_member_locations.value).toBe(2); expect(first.metrics.location_lifecycle_records.value).toBe(4);
    expect(first.scope.locations.map(row => row.reference.id)).not.toContain(locations[0].locationId); expect((await read(b, body(b, [bHead]))).body.data.metrics.location_lifecycle_records.value).toBe(2);
  });
  test('UTC microsecond half-open window counts exact issued record time but excludes exact end, with explicit display-only timezone', async () => {
    const row = locations[0], request = body(a, [heads[0]]), micros = c.instant(row.recordedAt);
    function at(value) { const milliseconds = value / 1000n; return new Date(Number(milliseconds)).toISOString().slice(0, 19) + '.' + (value % 1000000n).toString().padStart(6, '0') + 'Z'; }
    request.window = { fromInclusive: row.recordedAt, untilExclusive: at(micros + 1n) };
    const included = await read(a, request); expect(included.status).toBe(200); expect(included.body.data.metrics.location_lifecycle_records.value).toBe(1);
    request.window = { fromInclusive: at(micros - 1n), untilExclusive: row.recordedAt }; request.displayTimeZone = 'UTC';
    const excluded = await read(a, request); expect(excluded.status).toBe(200); expect(excluded.body.data.metrics.location_lifecycle_records.value).toBe(0); expect(excluded.body.data.time.businessTimeZone.state).toBe('unavailable');
    request.window.untilExclusive = '9999-01-01T00:00:00.000000Z'; expect((await read(a, request)).status).toBe(400);
  });
  test('active empty region is measured zero; inactive is unavailable; mixed scope retains partial rather than inventing a total', async () => {
    const empty = (await regions.apply(a, 'create', null, definition([]))).receipt, active = (await regions.apply(a, 'activate', empty)).receipt;
    const zero = await read(a, body(a, [active])); expect(zero.status).toBe(200); expect(zero.body.data.state).toBe('available'); expect(zero.body.data.metrics.location_lifecycle_records.value).toBe(0);
    const inactive = (await regions.apply(a, 'deactivate', active)).receipt, unknown = await read(a, body(a, [inactive])); expect(unknown.status).toBe(200); expect(unknown.body.data.state).toBe('unavailable'); expect(unknown.body.data.metrics.location_lifecycle_records.value).toBeNull(); expect(unknown.body.data.metrics.location_lifecycle_records.knownValue).toBeNull();
    expect(unknown.body.data.dailyLifecycleRecords).toBeNull(); expect(unknown.body.data.actions).toBeNull(); expect(unknown.body.data.breakdownCoverage.absentDayMeaning).toBe('unknown_not_zero');
    const partial = await read(a, body(a, [heads[0], inactive])); expect(partial.body.data.state).toBe('partial'); expect(partial.body.data.metrics.location_lifecycle_records).toMatchObject({ value: null, knownValue: 4, complete: false });
  });
  test('old290 rename makes current membership unavailable until owner explicitly repins; no lifecycle or region ownership adoption', async () => {
    const before = await regionRows(a); locations[0] = await f.transition(a, 'rename', locations[0].locationId, locations[0].pin, { name: 'New source distinct current name' });
    const partial = await read(); expect(partial.status).toBe(200); expect(partial.body.data.state).toBe('partial'); expect(partial.body.data.scope.locations.map(row => row.reference.id)).not.toContain(locations[0].locationId); expect(await regionRows(a)).toEqual(before);
    const prior = heads[0]; heads[0] = (await regions.apply(a, 'revise', prior, definition(locations.slice(0, 2)))).receipt;
    expect((await read(a, body(a, [prior]))).status).toBe(409); const current = await read(); expect(current.status).toBe(200); expect(current.body.data.state).toBe('available'); expect(current.body.data.metrics.location_lifecycle_records.value).toBe(7);
  });
  test('genuine canonical relocation and explicit reviewed region repin remain available with all three exact immutable records', async () => {
    const created = (await regions.apply(a, 'create', null, definition([locations[0]]))).receipt;
    const active = (await regions.apply(a, 'activate', created)).receipt;
    const baseline = await read(a, body(a, [active])); expect(baseline.status).toBe(200);
    expect(baseline.body.data.state).toBe('available'); expect(baseline.body.data.metrics.location_lifecycle_records.value).toBe(2);
    locations[0] = await f.transition(a, 'relocate', locations[0].locationId, locations[0].pin, { address: '731 Explicit fictional relocated address 北' });
    expect(locations[0].action).toBe('relocate'); expect(locations[0].pin.revision).toBe(3);
    const stale = await read(a, body(a, [active])); expect(stale.status).toBe(200); expect(stale.body.data.state).toBe('unavailable');
    expect(stale.body.data.metrics.location_lifecycle_records.value).toBeNull();
    const inactive = (await regions.apply(a, 'deactivate', active)).receipt;
    const revised = (await regions.apply(a, 'revise', inactive, definition([locations[0]]))).receipt;
    const current = (await regions.apply(a, 'activate', revised)).receipt;
    const visible = (await regions.read(a)).regions.find(row => row.regionId === current.regionId);
    expect(visible.effectiveState).toBe('active'); expect(visible.sourceCurrent).toBe(true);
    expect(visible.pin).toEqual(current.pin); expect(visible.definition.locations).toEqual([{ locationId: locations[0].locationId, pin: locations[0].pin }]);
    async function oracle() {
      const client = await f.owner.connect();
      try {
        await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true)", [a.organizationId]);
        return (await client.query("SELECT id,revision,digest,action,encode(sha256(convert_to(row_to_json(r)::TEXT,'UTF8')),'hex') AS row_hash FROM public.canonical_enterprise_location_revisions_v1 r WHERE organization_id=$1 AND location_id=$2 ORDER BY revision", [a.organizationId, locations[0].locationId])).rows;
      } finally { await client.query('ROLLBACK'); client.release(); }
    }
    const rows = await oracle(); expect(rows).toHaveLength(3); expect(rows.map(row => row.action)).toEqual(['create', 'activate', 'relocate']);
    expect(rows[2]).toMatchObject({ id: locations[0].pin.id, revision: locations[0].pin.revision, digest: locations[0].pin.digest });
    const request = body(a, [current]), response = await read(a, request); expect(response.status).toBe(200);
    const direct = await new EnterpriseRegionalReadRepository(f.db.getPool()).read(input(a), request);
    for (const result of [response.body.data, direct]) {
      expect(result.state).toBe('available'); expect(result.metrics.location_lifecycle_records.value).toBe(3);
      expect(result.coverage.uniqueRecordsScanned).toBe(3); expect(result.coverage.complete).toBe(true);
      expect(result.coverage.scannedRecordPins.map(row => row.pin.id).sort()).toEqual(rows.map(row => row.id).sort());
      expect(result.actions).toEqual(['activate', 'create', 'relocate'].map(action => ({ action, knownValue: 1, value: 1, complete: true, unit: 'records', currency: null })));
      expect(result.grantsAccess).toBe(false); expect(result.effectsExecuted).toBe(false);
    }
    expect(direct.factsDigest).toBe(response.body.data.factsDigest); expect(await oracle()).toEqual(rows);
    expect(JSON.stringify(response.body.data)).not.toContain('731 Explicit fictional relocated address');
    expect(JSON.stringify(response.body.data)).not.toContain(b.organizationId);
    const other = await read(b, body(b, [bHead])); expect(other.status).toBe(200); expect(other.body.data.metrics.location_lifecycle_records.value).toBe(2);
  });
  test('foreign/unknown company-local identities deny uniformly before disclosing counts, pins or member details', async () => {
    const foreignCompany = await read(a, body(b, [bHead])); expect(foreignCompany.status).toBe(404); expect(foreignCompany.body).not.toHaveProperty('data');
    const foreign = body(a, [bHead]), unknown = body(a, [{ ...bHead, regionId: crypto.randomUUID() }]);
    const one = await read(a, foreign), two = await read(a, unknown); expect(one.status).toBe(404); expect(two.status).toBe(404); expect(one.body.error).toEqual(two.body.error);
    expect(JSON.stringify(one.body)).not.toContain(bHead.regionId); expect(JSON.stringify(one.body)).not.toContain(b.organizationId);
  });
  test('fixed-role matrix and submitted CSRF remain mandatory; no subscription or synthetic region label grants permission', async () => {
    for (const actor of [member, viewer]) { const denied = await read(actor); expect(denied.status).toBe(403); expect(denied.body).not.toHaveProperty('data'); }
    expect((await read(a, body(), { headers: { 'X-CSRF-Token': 'forged' } })).status).toBe(403);
    await f.owner.query("UPDATE public.subscriptions SET status='canceled' WHERE organization_id=$1", [a.organizationId]); expect((await read()).status).toBe(200);
    await expect(new EnterpriseRegionalReadRepository(f.db.getPool()).read({ ...input(a), csrfToken: 'forged' }, body())).rejects.toMatchObject({ status: 403 });
    await expect(new EnterpriseRegionalReadRepository(f.db.getPool()).read({ ...input(a), actorUserId: b.userId }, body())).rejects.toMatchObject({ status: 403 });
  });
  test('anonymous and demo-prefixed requests never become an authenticated regional read; ordinary paid positive remains separate', async () => {
    const anonymous = await global.fetch(f.origin + '/api/enterprise/regional/read-model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body()) });
    expect(anonymous.status).toBe(401); expect(await anonymous.json()).not.toHaveProperty('data');
    const demo = await read(a, body(), { path: '/demo/api/enterprise/regional/read-model' }); expect(demo.status).toBe(404); expect(demo.body).not.toHaveProperty('data');
    expect((await read()).status).toBe(200);
  });
  test('closed exact body rejects aliases, omitted scope, same-ID wrong kind, stale pins and future cutoff without data', async () => {
    const invalid = [r => { delete r.regions; }, r => { r.regions[0].reference.kind = 'location_identity'; }, r => { r.records = []; }, r => { r.contract += '.v2'; }, r => { r.displayTimeZone = 'US/Eastern'; }];
    for (const mutate of invalid) { const request = body(); mutate(request); const denied = await read(a, request); expect(denied.status).toBe(400); expect(denied.body).not.toHaveProperty('data'); }
    const stale = body(); stale.regions[0].pin.digest = 'f'.repeat(64); expect((await read(a, stale)).status).toBe(409);
    const future = body(); future.window = { fromInclusive: '2099-01-01T00:00:00.000000Z', untilExclusive: '2099-01-02T00:00:00.000000Z' }; expect((await read(a, future)).status).toBe(400);
  });
  test('raw case/slash variants are owned before shared JSON, preserving CORS Vary, cache, media and exact valid query behavior', async () => {
    const bytes = Buffer.from(JSON.stringify(body())); const accepted = await raw(bytes, undefined, ['Origin', 'http://localhost:3000']);
    expect(accepted.status).toBe(200); expect(accepted.headers.vary).toMatch(/Origin/); expect(accepted.headers.vary).toMatch(/Cookie/); expect(accepted.headers['cache-control']).toBe('no-store');
    const duplicate = await raw(Buffer.from('{"contract":"one","contract":"two"}')); expect(duplicate.status).toBe(400); expect(duplicate.text).not.toContain('one');
    expect((await raw(Buffer.from([0xff]))).status).toBe(400); expect((await raw(bytes, undefined, ['Content-Encoding', 'gzip'])).status).toBe(415);
    expect((await raw(Buffer.alloc(32769, 32))).status).toBe(413); expect((await read(a, body(), { path: '/api/enterprise/regional/read-model?scope=all' })).status).toBe(400);
    expect((await f.json(a, '/api/enterprise/regional/read-model')).status).toBe(404);
  });
  test('same actor simultaneous normal sessions share facts but never saved authorization; logout denies only the revoked session', async () => {
    const second = await accounts.login(a); expect(second.status).toBe(200); expect(second.actor.session.sessionId).not.toBe(a.session.sessionId);
    const request = body(), first = await read(a, request), other = await read(second.actor, request); expect(other.body.data.factsDigest).toBe(first.body.data.factsDigest);
    expect((await accounts.logout(a)).status).toBe(200); expect((await read(a, request)).status).toBe(401); expect((await read(second.actor, request)).status).toBe(200);
  });
  test('simultaneous real owner/admin reads pin identical facts without effects or an idempotent receipt becoming authority', async () => {
    const request = body(), before = await regionRows(a), result = await Promise.all([read(a, request), read(admin, request)]);
    expect(result.map(row => row.status)).toEqual([200, 200]); expect(result[0].body.data.factsDigest).toBe(result[1].body.data.factsDigest);
    expect(await regionRows(a)).toEqual(before); expect(result.every(row => row.body.data.effectsExecuted === false && row.body.data.grantsAccess === false)).toBe(true);
  });
  test('actual relation-lock wait followed by normal logout denies the stale snapshot before any data publication', async () => {
    const before = await regionRows(a), denied = await heldRead(admin, async () => expect((await accounts.logout(admin)).status).toBe(200));
    expect(denied.status).toBe(403); expect(denied.body).not.toHaveProperty('data'); expect(await regionRows(a)).toEqual(before); expect((await read()).status).toBe(200);
  });
  test('actual wait with normal refresh changes current CSRF and authority; old in-flight and old cookie never recover by cached facts', async () => {
    let updated; const denied = await heldRead(admin, async () => { const refreshed = await accounts.refresh(admin); expect(refreshed.status).toBe(200); updated = refreshed.actor; });
    expect(denied.status).toBe(403); expect(denied.body).not.toHaveProperty('data'); expect((await read(admin)).status).toBe(403); expect((await read(updated)).status).toBe(200);
  });
  test('membership revocation committed during an actual SQL wait denies the earlier snapshot and cannot be a successful empty report', async () => {
    const denied = await heldRead(admin, () => f.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE organization_id=$1 AND user_id=$2", [admin.organizationId, admin.userId]));
    expect(denied.status).toBe(403); expect(denied.body).not.toHaveProperty('data'); expect((await read()).status).toBe(200);
  });
  test('old290 source change committed during an actual wait yields exact409 then honest unavailable and explicit fresh recovery', async () => {
    const denied = await heldRead(a, async () => { locations[0] = await f.transition(a, 'rename', locations[0].locationId, locations[0].pin, { name: 'Changed during real regional read wait' }); });
    expect(denied.status).toBe(409); expect(denied.body).not.toHaveProperty('data'); expect((await read()).body.data.state).toBe('partial');
    heads[0] = (await regions.apply(a, 'revise', heads[0], definition(locations.slice(0, 2)))).receipt; expect((await read()).body.data.state).toBe('available');
  });
  test('real expired session and equal-label foreign actor/current session mismatches deny without cached report recovery', async () => {
    const request = body(); expect((await read(admin, request)).status).toBe(200);
    await f.owner.query("UPDATE public.auth_sessions SET access_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [admin.session.sessionId]); expect((await read(admin, request)).status).toBe(401);
    await expect(new EnterpriseRegionalReadRepository(f.db.getPool()).read({ ...input(a), authSessionId: b.session.sessionId }, request)).rejects.toMatchObject({ status: 403 });
  });
  test('same-app actual SQL entry outage is unavailable, not zero; exact DDL restoration restores real authenticated reads and private ACLs', async () => {
    const signature = 'public.canonical_enterprise_region_v1_read(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER)';
    await f.owner.query('ALTER FUNCTION ' + signature + ' RENAME TO canonical_enterprise_region_v1_read_3b_outage');
    try { const unavailable = await read(); expect(unavailable.status).toBe(503); expect(unavailable.body).not.toHaveProperty('data'); }
    finally { await f.owner.query('ALTER FUNCTION public.canonical_enterprise_region_v1_read_3b_outage(UUID,UUID,TEXT,UUID,UUID,TEXT,INTEGER) RENAME TO canonical_enterprise_region_v1_read'); }
    expect((await read()).status).toBe(200); expect(await acl()).toEqual(baselineAcl);
  });
  test('actual bounded history scan over240 known canonical revisions reports200 lower-bound records and40 unscanned, not a guessed complete total', async () => {
    const profile = (await f.json(a, '/api/enterprise/context')).body.data.source.profilePin, client = await f.db.getPool().connect();
    try {
      for (let index = 0; index < locations.length; index++) for (let n = 2; n < 80; n++) {
        const head = locations[index], raw = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: head.locationId, expected: head.pin,
          change: { name: 'Fictional bounded history ' + index + ' revision ' + (n + 1) }, reason: 'Explicit canonical fixture source', profilePin: profile };
        let open = false;
        try { await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); open = true;
          const args = [a.organizationId, a.userId, a.role, a.session.sessionId, a.session.csrfToken];
          const preview = (await client.query('SELECT public.canonical_enterprise_location_v1_preview($1,$2,$3,$4,$5,$6::JSONB) result', [...args, raw])).rows[0].result;
          locations[index] = (await client.query('SELECT public.canonical_enterprise_location_v1_commit($1,$2,$3,$4,$5,$6,$7::JSONB) result', [...args, crypto.randomUUID(), { ...raw, review: { ...preview.review, confirmed: true } }])).rows[0].result.receipt;
          await client.query('COMMIT'); open = false;
        } finally { if (open) await client.query('ROLLBACK'); }
      }
    } finally { client.release(); }
    heads[0] = (await regions.apply(a, 'revise', heads[0], definition(locations.slice(0, 2)))).receipt; heads[1] = (await regions.apply(a, 'revise', heads[1], definition(locations.slice(1)))).receipt;
    const result = await read(); expect(result.status).toBe(200); expect(result.body.data.state).toBe('partial');
    expect(result.body.data.coverage).toMatchObject({ sourceRecordTotalForAvailableLocations: 240, uniqueRecordsScanned: 200, unscannedRecords: 40, recordBudget: 200 });
    expect(result.body.data.metrics.location_lifecycle_records).toMatchObject({ value: null, knownValue: 200, complete: false }); expect(result.body.data.metrics.registered_member_locations.value).toBe(3);
    expect((await read(b, body(b, [bHead]))).body.data.metrics.location_lifecycle_records.value).toBe(2);
  }, 30000);
});
