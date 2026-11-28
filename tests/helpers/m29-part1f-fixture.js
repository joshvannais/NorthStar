'use strict';
const assert = require('node:assert/strict'), crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Client, Pool } = require('pg');
const { createSuiteDatabase } = require('./m19-part3-postgres-database');
const { canonicalFenceProfile } = require('./m19-part3-business-profile');
const { provisionDurableSession } = require('./account-session-fixture');
const ROOT = path.resolve(__dirname, '../..');
const quote = value => '"' + value.replace(/"/g, '""') + '"';
const roleUrl = (value, role) => { const url = new URL(value); url.username = role; url.password = ''; return url.toString(); };
const principal = actor => ({ organizationId: actor.organizationId, actorUserId: actor.userId, actorAccessRole: actor.role, authSessionId: actor.session.sessionId, sessionId: actor.session.sessionId, csrfToken: actor.session.csrfToken });
const providers = ['RETELL_API_KEY', 'STRIPE_SECRET_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'RESEND_API_KEY', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'OPENAI_API_KEY', 'JOBBER_CLIENT_ID', 'JOBBER_CLIENT_SECRET'];
async function bounded(promise, label, ms = 10000) {
  let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Bounded 1F fixture: ' + label)), ms); })]); } finally { clearTimeout(timer); }
}
async function createArchitectureFixture() {
  const borrowed = new Map(['DATABASE_URL', 'MIGRATION_DATABASE_URL', ...providers].map(key => [key, { present: Object.hasOwn(process.env, key), value: process.env[key] }]));
  providers.forEach(key => { delete process.env[key]; });
  let database, owner, runtime, closed = false, sequence = 0;
  const servers = new Set(), suffix = process.pid + '_' + crypto.randomBytes(3).toString('hex');
  const roles = { owner: 'm29p1f_owner_' + suffix, runtime: 'm29p1f_runtime_' + suffix };
  const baseline = fs.mkdtempSync(path.join(os.tmpdir(), 'm29-part1f-old-sql-'));
  const evidence = process.env.M29_PART1F_EVIDENCE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'm29-part1f-evidence-'));
  if (process.env.M29_PART1F_EVIDENCE_DIR) { assert(!fs.existsSync(evidence), 'New unique 1F evidence directory required'); fs.mkdirSync(evidence); }
  const observations = { fictionalOnly: true, independent: false, processes: [], restarts: [], rolePools: [], providerEnvironmentDisabled: true };
  function connectPools() {
    owner = new Pool({ connectionString: roleUrl(database.connectionString, roles.owner), max: 4 });
    runtime = new Pool({ connectionString: roleUrl(database.connectionString, roles.runtime), max: 4 });
    for (const pool of [owner, runtime]) pool.on('error', error => { observations.rolePools.push({ code: error.code || 'unavailable' }); });
  }
  async function maintenance(work) {
    const url = new URL(process.env.M19_PG_ADMIN_URL);
    assert(['postgres:', 'postgresql:'].includes(url.protocol));
    assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/postgres'); assert.notEqual(Number(url.port), 5432);
    const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000, query_timeout: 10000 }); await client.connect();
    try {
      const identity = (await client.query("SELECT current_database() AS database,current_setting('data_directory') AS directory,current_setting('port')::int AS port,current_setting('server_version_num')::int AS version,current_setting('listen_addresses') AS listen,host(inet_server_addr()) AS address,pg_postmaster_start_time() AS started")).rows[0];
      assert.equal(identity.database, 'postgres'); assert.equal(identity.address, '127.0.0.1'); assert.equal(identity.listen, '127.0.0.1');
      assert.equal(identity.port, Number(process.env.M19_EXPECTED_PG_PORT)); assert.equal(identity.port, Number(url.port));
      assert.equal(Math.floor(identity.version / 10000), 17);
      assert.equal(path.resolve(identity.directory).toLowerCase(), path.resolve(process.env.M19_EXPECTED_PG_DATA_DIR).toLowerCase());
      return await work(client, identity);
    } finally { await client.end(); }
  }
  async function startServer() {
    const ordinal = ++sequence, log = path.join(evidence, 'mounted-process-' + ordinal + '.log'), fd = fs.openSync(log, 'wx');
    const nonce = crypto.randomBytes(16).toString('hex'), control = path.join(evidence, 'process-control-' + ordinal + '-' + nonce); fs.mkdirSync(control);
    const sourceRead = spawnSync(process.env.M29_GIT_PATH || 'git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(sourceRead.status, 0); const source = sourceRead.stdout.trim(); assert(/^[0-9a-f]{40}$/.test(source));
    const config = { database: database.databaseName, owner: roles.owner, runtime: roles.runtime, control, nonce, source };
    const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: roleUrl(database.connectionString, roles.runtime), MIGRATION_DATABASE_URL: roleUrl(database.connectionString, roles.owner), M29_PART1F_PROCESS_WORKER: '1', M29_PART1F_PROCESS_CONFIG: JSON.stringify(config) };
    providers.forEach(key => { delete env[key]; });
    const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/jest/bin/jest.js'), '--config', path.join(ROOT, 'jest.config.js'), '--runInBand', '--runTestsByPath', path.join(ROOT, 'tests/integration/m29-part1f-mounted-process.test.js')], { cwd: ROOT, env, stdio: ['ignore', fd, fd], windowsHide: true });
    fs.closeSync(fd);
    let exited = false, ready, stopping, spawnFailure;
    const exit = new Promise(resolve => {
      child.once('error', error => { exited = true; spawnFailure = error; resolve({ code: null, signal: null, error: error.message }); });
      child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); });
    });
    async function startup() {
      const deadline = Date.now() + 60000;
      while (!fs.existsSync(path.join(control, 'ready.json'))) {
        if (spawnFailure || exited || Date.now() >= deadline || fs.existsSync(path.join(control, 'failure.json'))) throw new Error('Canonical child did not become ready; inspect ' + path.basename(log));
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return JSON.parse(fs.readFileSync(path.join(control, 'ready.json'), 'utf8'));
    }
    const value = {
      pid: child.pid, nonce, source, log,
      async stop() {
        if (stopping) return stopping;
        stopping = (async () => {
        if (!exited) fs.writeFileSync(path.join(control, 'stop'), 'stop\n');
        let result; try { result = await bounded(exit, 'canonical child normal stop', 20000); }
        catch (error) { child.kill('SIGTERM'); await bounded(exit, 'owned failed child stop', 10000); throw error; }
        servers.delete(value);
        const stoppedFile = path.join(control, 'stopped.json'), stopResult = fs.existsSync(stoppedFile) ? JSON.parse(fs.readFileSync(stoppedFile, 'utf8')) : null;
        observations.processes.push({ ordinal, pid: child.pid, nonce, source, database: ready?.database || null, runtime: ready?.runtime || null, origin: ready?.origin || null, normalExit: result.code === 0, log: path.basename(log), outbound: stopResult?.outbound || null });
        if (ready) { assert.equal(result.code, 0, 'Genuine Jest child must close normally'); assert(stopResult); assert.deepEqual(stopResult.outbound, []); }
        })(); return stopping;
      },
    };
    servers.add(value);
    try {
      ready = await bounded(startup(), 'canonical child readiness', 60000);
      assert.equal(ready.nonce, nonce); assert.equal(ready.source, source); assert.equal(ready.port, Number(process.env.M19_EXPECTED_PG_PORT));
      assert.equal(ready.pid, child.pid); assert.equal(ready.database, database.databaseName); assert.equal(ready.runtime, roles.runtime);
      const url = new URL(ready.origin); assert.equal(url.hostname, '127.0.0.1'); assert.notEqual(Number(url.port), 0);
      value.origin = ready.origin;
      value.request = async (actor, endpoint, options = {}) => {
        assert(endpoint.startsWith('/') && !endpoint.startsWith('//'));
        const response = await fetch(value.origin + endpoint, { ...options, headers: { ...actor?.session.headers, ...options.headers }, signal: AbortSignal.timeout(10000) });
        const bytes = await response.text(); return { status: response.status, headers: response.headers, bytes, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes) : null };
      };
      return value;
    } catch (error) { try { await value.stop(); } catch (_stopError) { /* Original bounded startup error retained in child log. */ } throw error; }
  }
  async function restartCluster() {
    assert.equal(process.env.M29_DISPOSABLE_RESTART, '1', 'Explicit disposable restart gate required');
    assert(process.argv.includes('--runInBand'), 'Physical restart campaign must run in isolation');
    assert.equal(servers.size, 0, 'Stop every owned HTTP process before cluster restart');
    await runtime.end(); runtime = null; await owner.end(); owner = null;
    const before = await maintenance(async (client, identity) => {
      const active = (await client.query("SELECT pid,datname,usename FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid() AND datname IS NOT NULL")).rows;
      assert.deepEqual(active, [], 'Refuse restart while another campaign has a connection'); return identity;
    });
    const executable = process.env.M29_PG_CTL_PATH || 'C:/Program Files/PostgreSQL/17/bin/pg_ctl.exe';
    assert(/^pg_ctl(?:\.exe)?$/i.test(path.basename(executable))); assert(fs.existsSync(executable));
    const common = ['-D', before.directory, '-l', path.join(path.dirname(before.directory), 'part1f-restart-server.log'), '-w', '-t', '15'];
    let result;
    try {
      result = spawnSync(executable, [...common, '-m', 'fast', '-o', '-h 127.0.0.1 -p ' + before.port + ' -c timezone=UTC', 'restart'], { encoding: 'utf8', timeout: 25000, windowsHide: true });
      observations.restarts.push({ before: before.started, exitCode: result.status, stdout: result.stdout, stderr: result.stderr });
      assert.equal(result.status, 0, 'Exact disposable cluster restart must finish normally');
      const after = await maintenance(async (_client, identity) => identity);
      assert(new Date(after.started).getTime() > new Date(before.started).getTime(), 'Actual PostgreSQL postmaster must have restarted');
      observations.restarts.at(-1).after = after.started;
    } finally {
      const status = spawnSync(executable, ['-D', before.directory, 'status'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (status.status === 3) {
        const recovery = spawnSync(executable, [...common, '-o', '-h 127.0.0.1 -p ' + before.port + ' -c timezone=UTC', 'start'], { encoding: 'utf8', timeout: 25000, windowsHide: true });
        assert.equal(recovery.status, 0, 'Recover owned disposable cluster for verified cleanup');
      } else assert.equal(status.status, 0);
      await maintenance(async () => {}); connectPools();
      // Recreated pools follow the same first-connection protection/readiness
      // contract as startup, rather than bypassing it for fixture convenience.
      await require('../../src/db').runMigrations({ pool: owner, runtimePool: runtime });
    }
  }
  async function actor(label) {
    const organizationId = crypto.randomUUID(), userId = crypto.randomUUID(), role = 'owner';
    await owner.query('INSERT INTO public.organizations(id,name,email) VALUES($1,$2,$3)', [organizationId, label, userId + '@example.test']);
    await owner.query("INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,$3,$4,'local-only','owner','active')", [userId, organizationId, label, userId + '@example.test']);
    const profile = canonicalFenceProfile({ companyName: label }); profile.headquarters = { additionalOffices: [{ id: 'Office.Legacy', name: 'Unadopted office' }] };
    await require('../../src/services/organizationAuthority').putBusinessProfile(owner, { organizationId, userId, expectedVersion: null, profile });
    await owner.query("INSERT INTO public.notification_preferences(id,organization_id,email_new_lead,email_call_summary,email_appointment,sms_new_lead,sms_urgent,notification_email,notification_phone) VALUES($1,$2,FALSE,FALSE,FALSE,FALSE,FALSE,$3,'')", [crypto.randomUUID(), organizationId, userId + '@example.test']);
    await owner.query("INSERT INTO public.organization_account_preferences(organization_id,preferences) VALUES($1,'{}'::jsonb)", [organizationId]);
    const session = await provisionDurableSession(owner, { organizationId, userId, role });
    const worker = (await owner.query("UPDATE public.workforce_profiles SET operational_role='technician',home_location_id='Office.Legacy' WHERE organization_id=$1 RETURNING id", [organizationId])).rows;
    assert.equal(worker.length, 1);
    const ids = { operation: crypto.randomUUID(), graph: crypto.randomUUID(), customer: crypto.randomUUID(), opportunity: crypto.randomUUID(), estimate: crypto.randomUUID() }, hash = crypto.createHash('sha256').update(userId).digest('hex');
    await owner.query("INSERT INTO canonical_operations(id,organization_id,graph_id,idempotency_key_hash,payload_fingerprint,state,lease_owner,lease_expires_at,result_status,result_body,completed_at) VALUES($1,$2,$3,$4,$4,'completed',$1,NOW()+INTERVAL '1 hour',200,'{}',NOW())", [ids.operation, organizationId, ids.graph, hash]);
    await owner.query('INSERT INTO canonical_customers(id,organization_id,operation_id,graph_id,name) VALUES($1,$2,$3,$4,$5)', [ids.customer, organizationId, ids.operation, ids.graph, label + ' private fixture customer']);
    await owner.query("INSERT INTO canonical_opportunities(id,organization_id,operation_id,graph_id,customer_id,status,service_type,job_scope) VALUES($1,$2,$3,$4,$5,'qualified','fence',$6)", [ids.opportunity, organizationId, ids.operation, ids.graph, ids.customer, { jobTitle: label + ' existing work' }]);
    await owner.query("INSERT INTO canonical_estimates(id,organization_id,operation_id,graph_id,opportunity_id,calculation_version,normalized_input_fingerprint,business_profile_version,business_profile_hash,currency,customer_price,line_items,calculation_output,snapshot_digest) VALUES($1,$2,$3,$4,$5,'fixture-v1',$6,'org-profile-v1',$6,'USD',100,'[]','{}',$6)", [ids.estimate, organizationId, ids.operation, ids.graph, ids.opportunity, hash]);
    return { organizationId, userId, role, session, profile, workforceProfileId: worker[0].id, ids };
  }
  async function ownershipSnapshot(actorValue) {
    const result = {};
    for (const table of ['organizations', 'canonical_business_profiles', 'workforce_profiles', 'canonical_operations', 'canonical_customers', 'canonical_opportunities', 'canonical_estimates']) {
      const key = table === 'organizations' ? 'id' : 'organization_id';
      result[table] = (await owner.query('SELECT to_jsonb(r) AS document FROM public.' + table + ' r WHERE ' + key + '=$1 ORDER BY id', [actorValue.organizationId])).rows.map(row => row.document);
      assert(result[table].length > 0, 'Nonempty ownership fixture: ' + table);
    }
    return result;
  }
  async function close() {
    if (closed) return; closed = true;
    const failures = [];
    async function finish(work) { try { await work(); } catch (error) { failures.push(error); } }
    try {
      for (const server of [...servers]) await finish(() => server.stop());
      if (runtime) await finish(() => runtime.end()); if (owner) await finish(() => owner.end()); if (database) await finish(() => database.cleanup());
      await finish(() => maintenance(async client => { for (const role of Object.values(roles)) await client.query('DROP ROLE IF EXISTS ' + quote(role)); }));
    } finally {
      const resolved = path.resolve(baseline); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert(path.basename(resolved).startsWith('m29-part1f-old-sql-'));
      fs.rmSync(resolved, { recursive: true, force: true });
      for (const [key, previous] of borrowed) { if (previous.present) process.env[key] = previous.value; else delete process.env[key]; }
      fs.writeFileSync(path.join(evidence, 'fixture-observations.json'), JSON.stringify(observations, null, 2) + '\n');
    }
    if (failures.length) throw new AggregateError(failures, '1F fixture cleanup failed; every stage was attempted');
  }
  try {
    database = await createSuiteDatabase('m29-part1f-persist');
    await maintenance(async client => { for (const role of Object.values(roles)) await client.query('CREATE ROLE ' + quote(role) + ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'); await client.query('ALTER DATABASE ' + quote(database.databaseName) + ' OWNER TO ' + quote(roles.owner)); });
    process.env.DATABASE_URL = roleUrl(database.connectionString, roles.runtime); process.env.MIGRATION_DATABASE_URL = roleUrl(database.connectionString, roles.owner);
    connectPools();
    for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).filter(file => /^\d{3}_.+\.sql$/.test(file) && Number(file.slice(0, 3)) < 290)) fs.copyFileSync(path.join(ROOT, 'migrations', file), path.join(baseline, file));
    const db = require('../../src/db'); await db.runMigrations({ pool: owner, runtimePool: runtime, migrationsDirectory: baseline });
    return { database, roles, baseline, evidence, observations, db, get owner() { return owner; }, get runtime() { return runtime; }, startServer, restartCluster, actor, ownershipSnapshot, close };
  } catch (error) { await close(); throw error; }
}
module.exports = { createArchitectureFixture, roleUrl, principal, bounded, providers };
