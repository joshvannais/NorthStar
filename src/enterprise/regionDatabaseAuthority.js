'use strict';

const fs = require('node:fs'), path = require('node:path');
const PREFIX = 'canonical_enterprise_region_v1_', TABLE = 'canonical_enterprise_region_revisions_v1';
const NAMESPACE = 'canonical_enterprise_region_';
const MIGRATION = '296_enterprise_region_definitions_v1.sql';
const ENTRIES = new Set(['read', 'preview', 'commit']);
const FUNCTIONS = {
  keys: ['jsonb,text[]', 'boolean', 'sql', 'i'], uuid: ['text', 'boolean', 'sql', 'i'],
  text: ['jsonb,integer,boolean', 'boolean', 'sql', 'i'], pin: ['jsonb,boolean', 'boolean', 'plpgsql', 'i'],
  profile: ['jsonb', 'boolean', 'sql', 'i'], digest: ['jsonb', 'text', 'sql', 'i'],
  definition: ['jsonb', 'boolean', 'plpgsql', 'i'], immutable: ['', 'trigger', 'plpgsql', 'v'],
  authority: ['uuid,uuid,text,uuid,text,boolean', 'jsonb', 'plpgsql', 'v'],
  locations_current: ['uuid,jsonb', 'boolean', 'plpgsql', 's'],
  projection: [TABLE, 'jsonb', 'sql', 's'], current_projection: [TABLE + ',jsonb', 'jsonb', 'plpgsql', 's'],
  plan: ['uuid,jsonb,jsonb', 'jsonb', 'plpgsql', 'v'],
  read: ['uuid,uuid,text,uuid,uuid,text,integer', 'jsonb', 'plpgsql', 'v'],
  preview: ['uuid,uuid,text,uuid,text,jsonb', 'jsonb', 'plpgsql', 'v'],
  commit: ['uuid,uuid,text,uuid,text,uuid,jsonb', 'jsonb', 'plpgsql', 'v'],
};
const COLUMNS = [
  ['organization_id', 'uuid', true, null], ['region_id', 'uuid', true, null], ['revision', 'integer', true, null],
  ['definition_version', 'integer', true, null], ['organization_revision', 'integer', true, null], ['id', 'uuid', true, 'gen_random_uuid()'],
  ['previous_id', 'uuid', false, null], ['previous_digest', 'text', false, null], ['action', 'text', true, null],
  ['definition', 'jsonb', true, null], ['state', 'text', true, null], ['source_profile_pin', 'jsonb', true, null],
  ['reason', 'text', true, null], ['request_key', 'uuid', true, null], ['request_digest', 'text', true, null],
  ['request_document', 'jsonb', true, null], ['review_digest', 'text', true, null], ['authority_binding', 'text', true, null],
  ['actor_user_id', 'uuid', true, null], ['actor_session_id', 'uuid', true, null],
  ['recorded_at', 'timestamp with time zone', true, 'clock_timestamp()'], ['digest', 'text', true, null],
];
// Literal reviewed296 DDL expectations. A development catalogue can identify a
// renderer mismatch; it never supplies the acceptance predicate or a grant.
const CHECKS = [
  '(revision > 0)', '((definition_version > 0) AND (definition_version <= revision))', '(organization_revision > 0)',
  "(action = ANY (ARRAY['create'::text, 'revise'::text, 'activate'::text, 'deactivate'::text, 'revoke'::text]))",
  'canonical_enterprise_region_v1_definition(definition)', "(state = ANY (ARRAY['inactive'::text, 'active'::text, 'revoked'::text]))",
  'canonical_enterprise_region_v1_profile(source_profile_pin)', 'canonical_enterprise_region_v1_text(to_jsonb(reason), 2000, false)',
  "((length(request_digest) = 64) AND (request_digest ~ '^[0-9a-f]{64}$'::text))", "(jsonb_typeof(request_document) = 'object'::text)",
  "((length(review_digest) = 64) AND (review_digest ~ '^[0-9a-f]{64}$'::text))",
  "((length(authority_binding) = 64) AND (authority_binding ~ '^[0-9a-f]{64}$'::text))",
  "((length(digest) = 64) AND (digest ~ '^[0-9a-f]{64}$'::text))",
  "(((revision = 1) AND (definition_version = 1) AND (action = 'create'::text) AND (previous_id IS NULL) AND (previous_digest IS NULL) AND (state = 'inactive'::text)) OR ((revision > 1) AND (action <> 'create'::text) AND (previous_id IS NOT NULL) AND (previous_digest IS NOT NULL) AND (length(previous_digest) = 64) AND (previous_digest ~ '^[0-9a-f]{64}$'::text)))",
  "(((action = 'create'::text) AND (state = 'inactive'::text)) OR ((action = 'revise'::text) AND (state = ANY (ARRAY['inactive'::text, 'active'::text]))) OR ((action = 'activate'::text) AND (state = 'active'::text)) OR ((action = 'deactivate'::text) AND (state = 'inactive'::text)) OR ((action = 'revoke'::text) AND (state = 'revoked'::text)))",
];
const PRIMARY = [['organization_id', 'region_id', 'revision']];
const UNIQUE = [['organization_id', 'id'], ['organization_id', 'region_id', 'id'], ['organization_id', 'request_key'], ['organization_id', 'organization_revision']];
const FOREIGN = [
  [['organization_id'], 'organizations', ['id'], 'a', 'r', 's'],
  [['organization_id', 'region_id', 'previous_id'], TABLE, ['organization_id', 'region_id', 'id'], 'a', 'a', 's'],
];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b), sorted = rows => rows.map(row => JSON.stringify(row)).sort();
const quote = value => '"' + value.replace(/"/g, '""') + '"';
function invalid(message) { throw new Error('Region database authority: ' + message); }
function sourceBodies() {
  const text = fs.readFileSync(path.join(__dirname, '../../migrations', MIGRATION), 'utf8').replace(/\r\n/g, '\n');
  if (text.includes('\r')) return invalid('migration source line endings differ');
  const bodies = new Map();
  for (const match of text.matchAll(/CREATE FUNCTION public\.(canonical_enterprise_region_v1_\w+)\([\s\S]*?\bAS \$\$([\s\S]*?)\$\$;/g)) {
    if (bodies.has(match[1])) return invalid('duplicate source function'); bodies.set(match[1], match[2]);
  }
  if (bodies.size !== Object.keys(FUNCTIONS).length || [...bodies.keys()].some(name => !Object.hasOwn(FUNCTIONS, name.slice(PREFIX.length)))) return invalid('source function inventory differs');
  return bodies;
}
function verifyConstraints(rows, version) {
  if (!Array.isArray(rows) || !Number.isInteger(version) || version < 100000) return invalid('constraint catalogue unavailable');
  const modern = version >= 180000, structural = rows.filter(row => row.contype !== 'n'), notNull = rows.filter(row => row.contype === 'n');
  if (structural.length !== CHECKS.length + PRIMARY.length + UNIQUE.length + FOREIGN.length || rows.some(row =>
    row.convalidated !== true || row.condeferrable !== false || row.condeferred !== false ||
    (modern ? row.conenforced !== true || row.conperiod !== false : row.conenforced !== null || row.conperiod !== null)) ||
    !same(sorted(structural.filter(row => row.contype === 'c').map(row => row.expression)), sorted(CHECKS)) ||
    !same(sorted(structural.filter(row => row.contype === 'p').map(row => row.columns)), sorted(PRIMARY)) ||
    !same(sorted(structural.filter(row => row.contype === 'u').map(row => row.columns)), sorted(UNIQUE)) ||
    !same(sorted(structural.filter(row => row.contype === 'f').map(row => [row.columns, row.target, row.target_columns, row.confupdtype, row.confdeltype, row.confmatchtype])), sorted(FOREIGN)) ||
    !same(sorted(notNull.map(row => row.columns)), sorted(modern ? COLUMNS.filter(row => row[2]).map(row => [row[0]]) : [])) ||
    notNull.some(row => row.expression !== null || row.target !== null || !same(row.target_columns, []))) return invalid('constraint definitions differ');
}
async function inspect(client, runtimeRole, interim) {
  const objects = (await client.query("SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND left(relname,28)='canonical_enterprise_region_' AND relkind NOT IN('i','I')")).rows;
  const functions = (await client.query(`SELECT p.oid,p.proname,p.prosrc,p.prosecdef,p.provolatile,p.proisstrict,p.proleakproof,p.proparallel,p.prokind,p.provariadic,p.prosupport::OID AS prosupport,
    p.proconfig,p.pronargdefaults,l.lanname,oidvectortypes(p.proargtypes) AS arguments,format_type(p.prorettype,NULL) AS return_type,
    pg_get_userbyid(p.proowner) AS owner,p.oid::regprocedure::TEXT AS identity FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.pronamespace='public'::regnamespace AND left(p.proname,$1)=$2`, [NAMESPACE.length, NAMESPACE])).rows;
  const present = (await client.query('SELECT to_regclass($1) AS relation,EXISTS(SELECT 1 FROM public._migrations WHERE filename=$2) AS applied', ['public.' + TABLE, MIGRATION])).rows[0];
  if (!present.relation && !present.applied && !objects.length && !functions.length) return null;
  if (!present.relation || !present.applied || objects.length !== 1 || objects[0].relname !== TABLE) return invalid('migration/object inventory incomplete');
  const identity = (await client.query("SELECT current_user AS owner,current_setting('server_version_num')::INTEGER AS version,$1::regrole::oid::TEXT AS runtime_oid", [runtimeRole])).rows[0];
  const table = (await client.query(`SELECT pg_get_userbyid(c.relowner) AS owner,c.relkind,c.relpersistence,c.relispartition,c.relhassubclass,c.relnatts,c.relrowsecurity,c.relforcerowsecurity,
    EXISTS(SELECT 1 FROM pg_inherits i WHERE i.inhrelid=c.oid) AS inherits FROM pg_class c WHERE c.oid=$1::regclass`, ['public.' + TABLE])).rows[0];
  if (!table || table.owner !== identity.owner || table.owner === runtimeRole || table.relkind !== 'r' || table.relpersistence !== 'p' ||
      table.relispartition || table.relhassubclass || table.inherits || table.relnatts !== COLUMNS.length || !table.relrowsecurity || !table.relforcerowsecurity) return invalid('table ownership/RLS differs');
  const columns = (await client.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,a.attisdropped,a.attidentity,a.attgenerated,
    a.attcollation=t.typcollation AS default_collation,pg_get_expr(d.adbin,d.adrelid) AS default_expression FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=$1::regclass AND a.attnum>0 ORDER BY a.attnum`, ['public.' + TABLE])).rows;
  if (!same(columns.map(row => [row.attname, row.type, row.attnotnull, row.default_expression]), COLUMNS) ||
      columns.some(row => row.attisdropped || row.attidentity !== '' || row.attgenerated !== '' || row.default_collation !== true)) return invalid('columns/defaults differ');
  const constraints = (await client.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,(to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,
    pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o) AS columns,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.o) AS target_columns FROM pg_constraint c WHERE c.conrelid=$1::regclass`, ['public.' + TABLE])).rows;
  verifyConstraints(constraints, identity.version);
  const policies = (await client.query('SELECT polname,polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS using_expression,pg_get_expr(polwithcheck,polrelid) AS check_expression FROM pg_policy WHERE polrelid=$1::regclass', ['public.' + TABLE])).rows;
  const expression = "((organization_id)::text = current_setting('northstar.enterprise_region_company_id'::text, true))";
  if (policies.length !== 1 || policies[0].polname !== TABLE + '_tenant' || policies[0].polcmd !== '*' || !policies[0].polpermissive ||
      String(policies[0].polroles) !== '0' || policies[0].using_expression !== expression || policies[0].check_expression !== expression) return invalid('tenant policy differs');
  const indexes = (await client.query(`SELECT i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indisprimary,i.indnkeyatts,i.indnatts,i.indnullsnotdistinct,
    i.indoption::SMALLINT[] AS options,pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions,am.amname,
    (SELECT bool_and(n=0) FROM unnest(i.indcollation)t(n)) AS default_collations,
    ARRAY(SELECT opc.opcname::TEXT FROM unnest(i.indclass) WITH ORDINALITY k(n,o) JOIN pg_opclass opc ON opc.oid=k.n ORDER BY k.o) AS classes,
    ARRAY(SELECT a.attname::TEXT FROM unnest(i.indkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n ORDER BY k.o) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam WHERE i.indrelid=$1::regclass`, ['public.' + TABLE])).rows;
  const expectedIndex = (names, primary) => [names, true, primary, names.length, names.length, false, names.map(() => 0), null, null, 'btree', names.map(name => COLUMNS.find(row => row[0] === name)[1] === 'uuid' ? 'uuid_ops' : 'int4_ops'), true];
  const actualIndex = row => [row.columns, row.indisunique, row.indisprimary, row.indnkeyatts, row.indnatts, row.indnullsnotdistinct, row.options, row.predicate, row.expressions, row.amname, row.classes, row.default_collations];
  if (indexes.some(row => !row.indisvalid || !row.indisready || !row.indislive) ||
      !same(sorted(indexes.map(actualIndex)), sorted([...PRIMARY.map(names => expectedIndex(names, true)), ...UNIQUE.map(names => expectedIndex(names, false))]))) return invalid('index definitions differ');
  const triggers = (await client.query('SELECT tgname,tgtype,tgenabled,tgfoid::regproc::TEXT AS function,tgnargs,tgqual,tgdeferrable,tginitdeferred,tgoldtable,tgnewtable FROM pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal', ['public.' + TABLE])).rows;
  if (triggers.length !== 1 || !same([triggers[0].tgname, triggers[0].tgtype, triggers[0].tgenabled, triggers[0].function, triggers[0].tgnargs, triggers[0].tgqual,
    triggers[0].tgdeferrable, triggers[0].tginitdeferred, triggers[0].tgoldtable, triggers[0].tgnewtable], [PREFIX + 'immutable', 58, 'O', PREFIX + 'immutable', 0, null, false, false, null, null])) return invalid('immutable trigger differs');
  const bodies = sourceBodies(); if (functions.length !== bodies.size) return invalid('function inventory differs');
  for (const row of functions) {
    const name = row.proname.slice(PREFIX.length), expected = FUNCTIONS[name];
    if (!expected || !bodies.has(row.proname) || row.prosrc.replace(/\r\n/g, '\n') !== bodies.get(row.proname) || row.owner !== identity.owner ||
        row.arguments.replace(/\s/g, '') !== expected[0] || row.return_type !== expected[1] || row.lanname !== expected[2] || row.provolatile !== expected[3] ||
        row.prosecdef !== (ENTRIES.has(name) || name === 'authority') || row.proisstrict !== (name === 'digest') || row.proleakproof ||
        row.proparallel !== 'u' || row.prokind !== 'f' || Number(row.provariadic) !== 0 || Number(row.prosupport) !== 0 || row.pronargdefaults !== 0 ||
        !same(row.proconfig, ['search_path=pg_catalog, public, pg_temp'])) return invalid('function source/attributes differ');
  }
  const tableGrants = (await client.query("SELECT x.grantee::TEXT AS grantee,x.privilege_type,x.is_grantable FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner)))x WHERE c.oid=$1::regclass AND x.grantee<>c.relowner", ['public.' + TABLE])).rows;
  if (tableGrants.some(row => !interim || row.grantee !== identity.runtime_oid || !['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(row.privilege_type) || row.is_grantable)) return invalid('unexpected direct table grantee');
  const columnGrants = (await client.query('SELECT a.attname FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl)x JOIN pg_class c ON c.oid=a.attrelid WHERE a.attrelid=$1::regclass AND x.grantee<>c.relowner', ['public.' + TABLE])).rows;
  if (columnGrants.length) return invalid('unexpected direct column grantee');
  const functionGrants = (await client.query(`SELECT p.proname,x.grantee::TEXT AS grantee,x.privilege_type,x.is_grantable FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner)))x
    WHERE p.pronamespace='public'::regnamespace AND left(p.proname,$1)=$2 AND x.grantee<>p.proowner`, [NAMESPACE.length, NAMESPACE])).rows;
  if (functionGrants.some(row => row.grantee !== identity.runtime_oid || row.privilege_type !== 'EXECUTE' || row.is_grantable || (!interim && !ENTRIES.has(row.proname.slice(PREFIX.length))))) return invalid('unexpected function grantee');
  return { functions };
}
async function inspectBeforeGrants(client, runtimeRole) {
  // All source/schema/ACL checks are READ ONLY before legacy startup grants.
  return inspect(client, runtimeRole, false);
}
async function grantAndVerify(client, runtimeRole) {
  const verified = await inspect(client, runtimeRole, true); if (!verified) return;
  // Only the known interim296 broad grants may be removed, after EVERY exact
  // source/catalogue check has succeeded. Existing drift is never repaired.
  for (const row of verified.functions) {
    await client.query('REVOKE ALL ON FUNCTION ' + row.identity + ' FROM PUBLIC, ' + quote(runtimeRole));
    const exposed = ENTRIES.has(row.proname.slice(PREFIX.length));
    if (exposed) await client.query('GRANT EXECUTE ON FUNCTION ' + row.identity + ' TO ' + quote(runtimeRole));
    const access = (await client.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') AS runtime,has_function_privilege('public',$2::oid,'EXECUTE') AS public", [runtimeRole, row.oid])).rows[0];
    if (access.runtime !== exposed || access.public) return invalid('function privileges not bounded');
  }
  await client.query('REVOKE ALL ON TABLE public.' + TABLE + ' FROM PUBLIC, ' + quote(runtimeRole));
  const access = (await client.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime,has_table_privilege('public',$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS public", [runtimeRole, 'public.' + TABLE])).rows[0];
  if (access.runtime || access.public) return invalid('private storage privileges not withheld');
}

module.exports = { inspectBeforeGrants, grantAndVerify, verifyConstraints, COLUMNS, CHECKS, FUNCTIONS, PRIMARY, UNIQUE, FOREIGN };
