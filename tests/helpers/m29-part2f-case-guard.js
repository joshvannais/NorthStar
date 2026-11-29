'use strict';
// Actual scoped row/ACL preservation. Raw private rows and credentials never
// leave SQL: only builtin SHA256, table identity and row ID are returned.
const { pendingControlledVerifications } = require('./m29-part2e-controlled-adapter');
const PRIVATE = ['canonical_enterprise_assurance_trust_revisions_v1', 'canonical_enterprise_assurance_policy_revisions_v1', 'canonical_enterprise_assurance_session_events_v1', 'canonical_enterprise_assurance_uses_v1', 'canonical_enterprise_recovery_revisions_v1'];
const TABLES = [...PRIVATE, 'canonical_enterprise_location_revisions_v1', 'canonical_enterprise_role_revisions_v1', 'canonical_enterprise_assignment_revisions_v1', 'canonical_enterprise_assignment_uses_v1', 'canonical_enterprise_delegation_revisions_v1', 'canonical_enterprise_assignment_fences_v1', 'organizations', 'canonical_business_profiles', 'users', 'organization_memberships', 'auth_sessions', 'subscriptions', 'workforce_profiles', 'canonical_operations', 'canonical_customers', 'canonical_opportunities', 'canonical_estimates', 'notification_preferences', 'organization_account_preferences', 'audit_logs', 'auth_refresh_tokens'];
function createCaseGuard(f, check) {
  const companies = [], boundaries = []; let priorRows = [], baselineAcl;
  const hash = value => "pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(" + value + "::TEXT,'UTF8')),'hex')";
  async function acl(connection = f.owner) {
    return (await connection.query(`SELECT 'table' AS kind,c.relname AS identity,COALESCE(c.relacl::TEXT,'') AS acl FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[])
      UNION ALL SELECT 'column',c.relname||'.'||a.attname,COALESCE(a.attacl::TEXT,'') FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT 'function',p.oid::regprocedure::TEXT,COALESCE(p.proacl::TEXT,'') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND (p.proname LIKE 'canonical_enterprise_assurance_v1_%' OR p.proname LIKE 'canonical_enterprise_recovery_v1_%') ORDER BY kind,identity`, [PRIVATE])).rows;
  }
  const stableAcl = async () => (await acl()).map(row => row.kind === 'column' && row.acl === '{}' ? { ...row, acl: '' } : row);
  async function snapshot() {
    const connection = await f.owner.connect(), result = [];
    try {
      await connection.query('BEGIN READ ONLY');
      for (const organizationId of companies) {
        await connection.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true),set_config('northstar.enterprise_company_id',$1,true),set_config('northstar.enterprise_role_company_id',$1,true),set_config('northstar.enterprise_assignment_company_id',$1,true),set_config('northstar.enterprise_delegation_company_id',$1,true),set_config('northstar.enterprise_recovery_company_id',$1,true)", [organizationId]);
        const sql = TABLES.map(table => {
          const id = table.endsWith('_fences_v1') || table === 'organization_account_preferences' ? 'r.organization_id' : 'r.id';
          const scoped = table === 'auth_refresh_tokens' ? 'r.session_id IN(SELECT id FROM public.auth_sessions WHERE organization_id=$1)' : (table === 'organizations' ? 'r.id' : 'r.organization_id') + '=$1';
          const value = ['users', 'organization_memberships', 'auth_sessions', 'audit_logs'].includes(table) ? "pg_catalog.jsonb_build_object('row',pg_catalog.to_jsonb(r),'xmin',r.xmin::TEXT)" : 'pg_catalog.to_jsonb(r)';
          return "SELECT '" + table + "'::TEXT AS ledger," + id + ' AS id,' + hash(value) + ' AS row_version_sha256 FROM public.' + table + ' r WHERE ' + scoped;
        }).join(' UNION ALL ');
        result.push({ organizationId, rows: (await connection.query(sql + ' ORDER BY ledger,id', [organizationId])).rows });
      }
      return result;
    } finally { await connection.query('ROLLBACK'); connection.release(); }
  }
  function noBorrowed() { for (const pool of [f.owner, f.db.getPool()]) { check(pool.waitingCount).toBe(0); check(pool.totalCount).toBe(pool.idleCount); } }
  async function settled() {
    const deadline = Date.now() + 2000, idle = () => pendingControlledVerifications() === 0 && [f.owner, f.db.getPool()].every(pool => pool.waitingCount === 0 && pool.totalCount === pool.idleCount);
    while (!idle() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    check(pendingControlledVerifications()).toBe(0); noBorrowed();
    for (const pool of [f.owner, f.db.getPool()]) check((await pool.query("SELECT count(*)::INTEGER AS count FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND backend_type='client backend' AND pid<>pg_backend_pid() AND state<>'idle'")).rows[0].count).toBe(0);
    noBorrowed();
  }
  async function initialize() { baselineAcl = await stableAcl(); check(baselineAcl).toHaveLength(145); }
  async function before() { await settled(); check(await snapshot()).toEqual(priorRows); check(await stableAcl()).toEqual(baselineAcl); }
  async function after(name) {
    check(f.outbound).toEqual([]); await settled(); check(await stableAcl()).toEqual(baselineAcl);
    const current = await snapshot(); check(current.slice(0, priorRows.length)).toEqual(priorRows);
    boundaries.push({ case: name, priorCompanies: priorRows.length, priorNonemptyRows: priorRows.reduce((sum, group) => sum + group.rows.length, 0), exactPriorRowsPreserved: true, scopedTables: TABLES.length, exactAclRecords: baselineAcl.length, pendingVerifications: 0, borrowedClients: 0 }); priorRows = current;
  }
  return { initialize, before, after, settled, acl, snapshot, add: (...actors) => companies.push(...actors.map(actor => actor.organizationId)), proof: () => ({ companies: companies.length, scopedTables: TABLES.length, aclRecords: baselineAcl.length, safeRowHashesOnly: true, boundaries }) };
}
module.exports = { createCaseGuard };
