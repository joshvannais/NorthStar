'use strict';
// Disposable loopback-only actual canonical server, SQL and cookie fixture.
const crypto = require('node:crypto');
const http = require('node:http');
const assert = require('node:assert/strict');
const { Client, Pool } = require('pg');
const { createSuiteDatabase } = require('./m19-part3-postgres-database');
const { provisionDurableSession } = require('./account-session-fixture');
const { canonicalFenceProfile } = require('./m19-part3-business-profile');
const quote = value => '"' + value.replace(/"/g, '""') + '"';
const roleUrl = (value, role) => { const url = new URL(value); url.username = role; url.password = ''; return url.toString(); };

async function createEnterpriseUiFixture() {
  const keys = ['NODE_ENV', 'AUTH_ACCESS_SECRET', 'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'RETELL_API_KEY', 'STRIPE_SECRET_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'RESEND_API_KEY', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'OPENAI_API_KEY', 'JOBBER_CLIENT_ID', 'JOBBER_CLIENT_SECRET'];
  const previous = new Map(keys.map(key => [key, { present: Object.hasOwn(process.env, key), value: process.env[key] }]));
  process.env.NODE_ENV = 'test'; if (!process.env.AUTH_ACCESS_SECRET) process.env.AUTH_ACCESS_SECRET = 'm29-part1e-only-local-fictional-test-secret';
  for (const key of keys.slice(4)) delete process.env[key];
  let database, owner, db, server, origin, closed = false;
  const suffix = process.pid + '_' + crypto.randomBytes(3).toString('hex');
  const roles = { owner: 'm29p1e_owner_' + suffix, runtime: 'm29p1e_runtime_' + suffix };
  const nativeFetch = global.fetch, outbound = [];
  const transportFaults = new Map();
  async function close() {
    if (closed) return; closed = true;
    try {
      transportFaults.forEach(fault => fault.clear());
      if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      if (db) await db.close(); if (owner) await owner.end(); if (database) await database.cleanup();
      const admin = new Client({ connectionString: process.env.M19_PG_ADMIN_URL, connectionTimeoutMillis: 5000 }); await admin.connect();
      try { for (const role of Object.values(roles)) await admin.query('DROP ROLE IF EXISTS ' + quote(role)); } finally { await admin.end(); }
    } finally {
      global.fetch = nativeFetch;
      for (const [key, prior] of previous) { if (prior.present) process.env[key] = prior.value; else delete process.env[key]; }
    }
  }
  try {
    database = await createSuiteDatabase('m29-part1e-ui');
    const admin = new Client({ connectionString: process.env.M19_PG_ADMIN_URL }); await admin.connect();
    try {
      for (const role of Object.values(roles)) await admin.query('CREATE ROLE ' + quote(role) + ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');
      await admin.query('ALTER DATABASE ' + quote(database.databaseName) + ' OWNER TO ' + quote(roles.owner));
    } finally { await admin.end(); }
    process.env.DATABASE_URL = roleUrl(database.connectionString, roles.runtime);
    process.env.MIGRATION_DATABASE_URL = roleUrl(database.connectionString, roles.owner);
    db = require('../../src/db'); assert.equal(await db.initDatabase(), true);
    owner = new Pool({ connectionString: roleUrl(database.connectionString, roles.owner), max: 4 });
    global.fetch = function (url, options) {
      const parsed = new URL(typeof url === 'string' ? url : url.url);
      if (!origin || parsed.origin !== origin) { outbound.push(parsed.protocol + '//' + parsed.hostname); return Promise.reject(new Error('Non-loopback fixture transport denied')); }
      return nativeFetch(url, options);
    };
    const app = require('../../src/server').app;
    // Explicit transport faults for deadline tests only, separate from SQL and
    // authorization evidence. Every ordinary request uses the canonical app.
    server = http.createServer((req, res) => {
      const fault = req.method === 'GET' && transportFaults.get(req.url);
      if (!fault) return app(req, res);
      fault.observed = true; fault.responses.add(res); fault.seenResolve();
      res.on('close', () => { fault.responses.delete(res); if (!res.writableEnded) fault.aborted = true; fault.closedResolve(); });
      if (fault.mode === 'body') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.flushHeaders(); res.write('{"success":true,'); }
    });
    server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
    async function actor(label, options = {}) {
      const organizationId = options.organizationId || crypto.randomUUID(), userId = crypto.randomUUID();
      if (!options.organizationId) {
        await owner.query('INSERT INTO public.organizations(id,name,email) VALUES($1,$2,$3)', [organizationId, label, crypto.randomUUID() + '@example.test']);
        // Complete the ordinary account's existing preference sources. All
        // delivery is false and the address is a fictional fixture only.
        await owner.query(`INSERT INTO public.notification_preferences(id,organization_id,email_new_lead,email_call_summary,email_appointment,sms_new_lead,sms_urgent,notification_email,notification_phone)
          VALUES($1,$2,FALSE,FALSE,FALSE,FALSE,FALSE,$3,'')`, [crypto.randomUUID(), organizationId, crypto.randomUUID() + '@example.test']);
        await owner.query("INSERT INTO public.organization_account_preferences(organization_id,preferences) VALUES($1,'{}'::JSONB)", [organizationId]);
      }
      await owner.query("INSERT INTO public.users(id,organization_id,name,email,password_hash,role,status) VALUES($1,$2,$3,$4,'local-only',$5,'active')", [userId, organizationId, label, crypto.randomUUID() + '@example.test', options.role || 'owner']);
      let profile;
      if (!options.organizationId) {
        profile = canonicalFenceProfile({ companyName: label });
        profile.headquarters = { additionalOffices: options.offices || [{ id: 'Office.Legacy', name: 'Profile office · 北 🌲' }] };
        await require('../../src/services/organizationAuthority').putBusinessProfile(owner, { organizationId, userId, expectedVersion: null, profile });
      }
      const session = await provisionDurableSession(owner, { organizationId, userId, role: options.role || 'owner' });
      return { organizationId, userId, role: options.role || 'owner', profile, session };
    }
    function fetchAs(actorValue, url, options = {}) {
      return global.fetch(origin + url, { ...options, headers: { ...actorValue.session.headers, ...options.headers } });
    }
    async function json(actorValue, url, options) {
      const response = await fetchAs(actorValue, url, options); return { status: response.status, headers: response.headers, body: JSON.parse(await response.text()) };
    }
    async function account(actorValue) { const result = await json(actorValue, '/api/auth/me'); assert.equal(result.status, 200); return result.body.account; }
    async function transition(actorValue, action, locationId, expected, change) {
      const current = await json(actorValue, '/api/enterprise/context'); assert.equal(current.status, 200);
      const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action, locationId, expected, change, reason: 'Explicit fictional local UI fixture review', profilePin: current.body.data.source.profilePin };
      const preview = await json(actorValue, '/api/enterprise/locations/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(preview.status, 200);
      const committed = await json(actorValue, '/api/enterprise/locations/commit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ ...body, review: { ...preview.body.data.review, confirmed: true } }) }); assert.equal(committed.status, 201); return committed.body.data.receipt;
    }
    async function location(actorValue, label, address = null, locationId = crypto.randomUUID()) {
      const created = await transition(actorValue, 'create', locationId, { id: null, revision: 0, digest: null }, { name: label, address });
      return transition(actorValue, 'activate', created.locationId, created.pin, {});
    }
    function transportFault(url, mode) {
      assert(['/api/auth/me', '/api/enterprise/context'].includes(url)); assert(['headers', 'body'].includes(mode)); assert(!transportFaults.has(url));
      const fault = { mode, responses: new Set(), aborted: false, observed: false };
      fault.seen = new Promise(resolve => { fault.seenResolve = resolve; }); fault.closed = new Promise(resolve => { fault.closedResolve = resolve; });
      fault.clear = () => { transportFaults.delete(url); for (const res of fault.responses) res.destroy(); };
      transportFaults.set(url, fault); return fault;
    }
    return { database, roles, owner, db, server, origin, outbound, actor, account, location, transition, fetchAs, json, transportFault, close };
  } catch (error) { await close(); throw error; }
}
module.exports = { createEnterpriseUiFixture };
