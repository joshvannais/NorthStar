'use strict';

// Test oracle only: no production engine, authority resolver or date parser.
// Canonical fixed-width UTC strings order exactly at microsecond precision.
const assert = require('node:assert/strict');
const timings = new WeakMap();
function oracle(rows, locationIds, window) {
  const locations = new Set(locationIds), distinct = new Map();
  for (const row of rows) {
    if (!locations.has(row.locationId)) continue;
    assert(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(row.recordedAt));
    if (distinct.has(row.id)) assert.deepEqual(distinct.get(row.id), row);
    else distinct.set(row.id, row);
  }
  const included = [...distinct.values()].filter(row => row.recordedAt >= window.fromInclusive && row.recordedAt < window.untilExclusive);
  const days = new Map(), actions = new Map();
  for (const row of included) {
    assert(typeof row.localDay === 'string');
    days.set(row.localDay, (days.get(row.localDay) || 0) + 1);
    actions.set(row.action, (actions.get(row.action) || 0) + 1);
  }
  return { locations: locations.size, scanned: distinct.size, included: included.length,
    includedIds: included.map(row => row.id).sort(),
    days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, value]) => ({ day, value })),
    actions: [...actions].sort(([a], [b]) => a.localeCompare(b)).map(([action, value]) => ({ action, value })) };
}

const quote = value => { assert(/^[a-z][a-z0-9_]*$/.test(value)); return '"' + value + '"'; };
async function scopedRows(f, companyIds) {
  const started = process.hrtime.bigint(), client = await f.owner.connect(); let tableCount = 0;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'");
    const metadata = (await client.query(`SELECT c.relname,t.typname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='organization_id' AND a.attnum>0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid=a.atttypid WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname`)).rows;
    const names = metadata.map(row => row.relname), types = new Map(metadata.map(row => [row.relname, row.typname]));
    const tables = [...new Set([...names, 'organizations', 'users', 'auth_refresh_tokens'])].sort(), groups = [];
    tableCount = tables.length;
    for (const organizationId of [...new Set(companyIds)].sort()) {
      await client.query("SELECT set_config('northstar.enterprise_company_id',$1,true),set_config('northstar.enterprise_region_company_id',$1,true),set_config('northstar.enterprise_role_company_id',$1,true),set_config('northstar.enterprise_assignment_company_id',$1,true),set_config('northstar.enterprise_delegation_company_id',$1,true),set_config('northstar.enterprise_assurance_company_id',$1,true),set_config('northstar.enterprise_recovery_company_id',$1,true)", [organizationId]);
      const selects = tables.map(table => {
        const scope = table === 'organizations' ? 'r.id=$1::UUID' : table === 'users' ? 'r.id IN (SELECT user_id FROM public.organization_memberships WHERE organization_id=$1::UUID)' :
          table === 'auth_refresh_tokens' ? 'r.session_id IN (SELECT id FROM public.auth_sessions WHERE organization_id=$1::UUID)' : types.get(table) === 'uuid' ? 'r.organization_id=$1::UUID' : 'r.organization_id::TEXT=$1::TEXT';
        const value = "pg_catalog.jsonb_build_object('row',pg_catalog.to_jsonb(r),'xmin',r.xmin::TEXT)";
        const hash = "pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(" + value + "::TEXT,'UTF8')),'hex')";
        return "SELECT '" + table + "'::TEXT AS ledger,COALESCE(pg_catalog.to_jsonb(r)->>'id'," + hash + ') AS id,' + hash + ' AS row_hash FROM public.' + quote(table) + ' r WHERE ' + scope;
      });
      groups.push({ organizationId, rows: (await client.query({ name: 'm29-part3e-scoped-rows-v1', text: selects.join(' UNION ALL ') + ' ORDER BY ledger,id,row_hash', values: [organizationId] })).rows });
    }
    return { tables, groups };
  } finally { try { await client.query('ROLLBACK'); } finally { client.release(); const values = timings.get(f) || []; values.push({ companyCount: new Set(companyIds).size, tables: tableCount, durationMs: Number(process.hrtime.bigint() - started) / 1e6, namedPreparedStatement: true }); timings.set(f, values); } }
}
async function catalogue(f) {
  const runtimeRole = (await f.db.getPool().query('SELECT current_user AS name')).rows[0].name;
  return (await f.owner.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS value FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
    UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
    UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
    UNION ALL SELECT 'role',rolname,concat_ws(',',rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls) FROM pg_roles WHERE rolname=current_user OR rolname=$1 ORDER BY kind,identity`, [runtimeRole])).rows;
}
module.exports = { oracle, scopedRows, catalogue, snapshotTimings: f => timings.get(f) || [] };
