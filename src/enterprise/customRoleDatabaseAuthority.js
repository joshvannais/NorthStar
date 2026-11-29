'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PREFIX = 'canonical_enterprise_role_v1_';
const TABLE = 'public.canonical_enterprise_role_revisions_v1';
const ENTRIES = new Set(['read', 'preview', 'commit'].map(name => PREFIX + name));
const SIGNATURES = {
  keys: 'jsonb,text[]', uuid: 'text', text: 'jsonb,integer,boolean', pin: 'jsonb,boolean', digest: 'jsonb',
  catalogue: '', definition: 'jsonb', immutable: '', authority: 'uuid,uuid,text,uuid,text,boolean',
  projection: 'canonical_enterprise_role_revisions_v1', plan: 'uuid,jsonb,jsonb',
  read: 'uuid,uuid,text,uuid,uuid,text,integer', preview: 'uuid,uuid,text,uuid,text,jsonb',
  commit: 'uuid,uuid,text,uuid,text,uuid,jsonb',
};
const COLUMNS = [
  ['organization_id','uuid',true], ['role_id','uuid',true], ['revision','integer',true],
  ['definition_version','integer',true], ['organization_revision','integer',true], ['id','uuid',true],
  ['previous_id','uuid',false], ['previous_digest','text',false], ['action','text',true],
  ['definition','jsonb',true], ['state','text',true], ['reason','text',true],
  ['request_key','uuid',true], ['request_digest','text',true], ['request_document','jsonb',true],
  ['review_digest','text',true], ['authority_binding','text',true], ['actor_user_id','uuid',true],
  ['actor_session_id','uuid',true], ['recorded_at','timestamp with time zone',true], ['digest','text',true],
];
// Reviewed source expectations, never learned from the running database.
const CHECKS = [
  '(revision > 0)',
  '((definition_version > 0) AND (definition_version <= revision))',
  '(organization_revision > 0)',
  "(action = ANY (ARRAY['create'::text, 'revise'::text, 'review'::text, 'activate'::text, 'revoke'::text]))",
  'canonical_enterprise_role_v1_definition(definition)',
  "(state = ANY (ARRAY['draft'::text, 'reviewed'::text, 'active'::text, 'revoked'::text]))",
  "(((length(reason) >= 1) AND (length(reason) <= 2000)) AND (btrim(reason) = reason) AND (reason !~ '[[:cntrl:]]'::text))",
  "((length(request_digest) = 64) AND (request_digest ~ '^[0-9a-f]{64}$'::text))",
  "((length(review_digest) = 64) AND (review_digest ~ '^[0-9a-f]{64}$'::text))",
  "((length(authority_binding) = 64) AND (authority_binding ~ '^[0-9a-f]{64}$'::text))",
  "((length(digest) = 64) AND (digest ~ '^[0-9a-f]{64}$'::text))",
  "(((revision = 1) AND (definition_version = 1) AND (action = 'create'::text) AND (previous_id IS NULL) AND (previous_digest IS NULL) AND (state = 'draft'::text)) OR ((revision > 1) AND (action <> 'create'::text) AND (previous_id IS NOT NULL) AND (previous_digest IS NOT NULL) AND (length(previous_digest) = 64) AND (previous_digest ~ '^[0-9a-f]{64}$'::text)))",
  "(((action = ANY (ARRAY['create'::text, 'revise'::text])) AND (state = 'draft'::text)) OR ((action = 'review'::text) AND (state = 'reviewed'::text)) OR ((action = 'activate'::text) AND (state = 'active'::text)) OR ((action = 'revoke'::text) AND (state = 'revoked'::text)))",
];
const SORTED = rows => rows.map(row => JSON.stringify(row)).sort();
const quote = value => '"' + value.replace(/"/g, '""') + '"';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)])) : value;
function sourceBodies() {
  const bytes = fs.readFileSync(path.join(__dirname, '../../migrations/291_enterprise_custom_role_lifecycle_v1.sql'), 'utf8');
  const text = bytes.replace(/\r\n/g, '\n');
  if (text.includes('\r')) throw new Error('Role definition migration source line endings are invalid');
  const result = new Map();
  for (const match of text.matchAll(/CREATE FUNCTION public\.(canonical_enterprise_role_v1_\w+)\([\s\S]*?\bAS \$\$([\s\S]*?)\$\$;/g)) {
    if (result.has(match[1])) throw new Error('Duplicate role definition function source');
    result.set(match[1], match[2]);
  }
  if (result.size !== Object.keys(SIGNATURES).length) throw new Error('Role definition function source manifest is incomplete');
  return result;
}
async function readConstraintCatalogue(client) {
  const serverVersion = Number((await client.query("SELECT current_setting('server_version_num') AS version")).rows[0].version);
  // JSON field extraction keeps this query valid on 17, whose catalog has neither field.
  const constraints = (await client.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,
    (to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,
    pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,
    CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,ordinal)
      JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,ordinal)
      JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.ordinal) AS target_columns
    FROM pg_constraint c WHERE c.conrelid='${TABLE}'::regclass`)).rows;
  return { serverVersion, constraints };
}
function verifyConstraintCatalogue({ serverVersion, constraints }) {
  if (!Number.isInteger(serverVersion) || serverVersion < 100000 || !Array.isArray(constraints)) {
    throw new Error('Role definition constraint catalog version is invalid');
  }
  const modern = serverVersion >= 180000;
  const structural = constraints.filter(row => row.contype !== 'n');
  if (structural.length !== CHECKS.length + 7 || structural.filter(row => row.contype === 'f').length !== 2 ||
      structural.filter(row => row.contype === 'p').length !== 1 || structural.filter(row => row.contype === 'u').length !== 4 ||
      structural.filter(row => row.contype === 'c').length !== CHECKS.length ||
      constraints.some(row => row.convalidated !== true || row.condeferrable !== false || row.condeferred !== false ||
        (modern ? row.conenforced !== true || row.conperiod !== false : row.conenforced !== null || row.conperiod !== null))) {
    throw new Error('Role definition scope constraints are invalid');
  }
  // 18 additionally records each table NOT NULL in pg_constraint. The independent
  // pg_attribute check below remains mandatory; these rows must match it exactly.
  const notNull = constraints.filter(row => row.contype === 'n');
  const expectedNotNull = modern ? COLUMNS.filter(column => column[2]).map(column => [column[0]]) : [];
  if (JSON.stringify(SORTED(notNull.map(row => row.columns))) !== JSON.stringify(SORTED(expectedNotNull)) ||
      notNull.some(row => row.expression !== null || row.target !== null || !Array.isArray(row.target_columns) || row.target_columns.length !== 0)) {
    throw new Error('Role definition NOT NULL constraints differ from their contract');
  }
  const foreignKey = row => [row.columns,row.target,row.target_columns,row.confupdtype,row.confdeltype,row.confmatchtype,row.condeferred];
  const expectedForeignKeys = [
    [['organization_id'],'organizations',['id'],'a','r','s',false],
    [['organization_id','role_id','previous_id'],'canonical_enterprise_role_revisions_v1',['organization_id','role_id','id'],'a','a','s',false],
  ];
  if (JSON.stringify(SORTED(structural.filter(row => row.contype === 'f').map(foreignKey))) !== JSON.stringify(SORTED(expectedForeignKeys)) ||
      JSON.stringify(structural.filter(row => row.contype === 'c').map(row => row.expression).sort()) !== JSON.stringify([...CHECKS].sort())) {
    throw new Error('Role definition scoped FK/CHECK definitions differ from their contract');
  }
}
async function grantAndVerify(client, runtimeRole) {
  const present = (await client.query(`SELECT to_regclass('${TABLE}') AS relation,
    EXISTS(SELECT 1 FROM public._migrations WHERE filename='291_enterprise_custom_role_lifecycle_v1.sql') AS applied`)).rows[0];
  if (!present.relation && !present.applied) return;
  if (!present.relation || !present.applied) throw new Error('Role definition migration authority is incomplete');
  const role = quote(runtimeRole), bodies = sourceBodies();
  const table = (await client.query(`SELECT c.relowner,c.relrowsecurity,c.relforcerowsecurity,c.relkind,c.relpersistence,
    pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.oid='${TABLE}'::regclass`)).rows[0];
  const currentRole = (await client.query('SELECT current_user AS identity')).rows[0].identity;
  if (!table || table.owner !== currentRole || table.owner === runtimeRole || !table.relrowsecurity || !table.relforcerowsecurity || table.relkind !== 'r' || table.relpersistence !== 'p') {
    throw new Error('Role definition table owner/RLS authority is invalid');
  }
  const columns = (await client.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid) AS default_expression FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='${TABLE}'::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows;
  if (JSON.stringify(columns.map(row => [row.attname, row.type, row.attnotnull])) !== JSON.stringify(COLUMNS)) throw new Error('Role definition schema differs from its contract');
  if (columns.some(row => row.default_expression !== (row.attname === 'id' ? 'gen_random_uuid()' : row.attname === 'recorded_at' ? 'clock_timestamp()' : null))) {
    throw new Error('Role definition column defaults differ from their contract');
  }
  const policies = (await client.query(`SELECT polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS using_expression,
    pg_get_expr(polwithcheck,polrelid) AS check_expression FROM pg_policy WHERE polrelid='${TABLE}'::regclass`)).rows;
  const expression = "((organization_id)::text = current_setting('northstar.enterprise_role_company_id'::text, true))";
  if (policies.length !== 1 || policies[0].polcmd !== '*' || !policies[0].polpermissive ||
      String(policies[0].polroles) !== '0' || policies[0].using_expression !== expression || policies[0].check_expression !== expression) {
    throw new Error('Role definition tenant policy differs from its contract');
  }
  const indexes = (await client.query(`SELECT i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indisprimary,
    i.indnkeyatts,i.indnatts,i.indnullsnotdistinct,i.indoption::SMALLINT[] AS options,
    pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions,am.amname,
    (SELECT bool_and(n=0) FROM unnest(i.indcollation) AS t(n)) AS default_collations,
    ARRAY(SELECT opc.opcname::TEXT FROM unnest(i.indclass) WITH ORDINALITY k(n,ordinal)
      JOIN pg_opclass opc ON opc.oid=k.n ORDER BY k.ordinal) AS classes,
    ARRAY(SELECT a.attname::TEXT FROM unnest(i.indkey) WITH ORDINALITY k(n,ordinal)
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam
    WHERE i.indrelid='${TABLE}'::regclass`)).rows;
  const indexDefinition = row => [row.columns,row.indisunique,row.indisprimary,row.indnkeyatts,row.indnatts,
    row.indnullsnotdistinct,row.options,row.predicate,row.expressions,row.amname,row.classes,row.default_collations];
  const index = (columns, unique, primary, options, classes) => [columns,unique,primary,columns.length,columns.length,false,options,null,null,'btree',classes,true];
  const expectedIndexes = [
    index(['organization_id','role_id','revision'],true,true,[0,0,0],['uuid_ops','uuid_ops','int4_ops']),
    index(['organization_id','id'],true,false,[0,0],['uuid_ops','uuid_ops']),
    index(['organization_id','role_id','id'],true,false,[0,0,0],['uuid_ops','uuid_ops','uuid_ops']),
    index(['organization_id','request_key'],true,false,[0,0],['uuid_ops','uuid_ops']),
    index(['organization_id','organization_revision'],true,false,[0,0],['uuid_ops','int4_ops']),
    index(['organization_id','role_id','revision'],false,false,[0,0,3],['uuid_ops','uuid_ops','int4_ops']),
  ];
  if (indexes.some(row => !row.indisvalid || !row.indisready || !row.indislive) ||
      JSON.stringify(SORTED(indexes.map(indexDefinition))) !== JSON.stringify(SORTED(expectedIndexes))) {
    throw new Error('Role definition revision/request uniqueness is invalid');
  }
  verifyConstraintCatalogue(await readConstraintCatalogue(client));
  const functions = (await client.query(`SELECT p.oid,p.proname,p.prosrc,p.prosecdef,p.provolatile,p.proconfig,p.pronargdefaults,
    oidvectortypes(p.proargtypes) AS arguments,format_type(p.prorettype,NULL) AS return_type,
    pg_get_userbyid(p.proowner) AS owner,p.oid::regprocedure::text AS identity
    FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_role_v1_%'`)).rows;
  if (functions.length !== bodies.size) throw new Error('Role definition function inventory is incomplete');
  for (const row of functions) {
    const name = row.proname.slice(PREFIX.length), security = ENTRIES.has(row.proname) || name === 'authority';
    const volatile = ['keys', 'uuid', 'text', 'pin', 'digest', 'catalogue', 'definition'].includes(name) ? 'i' : name === 'projection' ? 's' : 'v';
    const returned = ['keys', 'uuid', 'text', 'pin', 'definition'].includes(name) ? 'boolean' : name === 'digest' ? 'text' : name === 'immutable' ? 'trigger' : 'jsonb';
    if (!bodies.has(row.proname) || row.prosrc.replace(/\r\n/g, '\n') !== bodies.get(row.proname) || row.owner !== table.owner ||
        row.arguments.replace(/\s/g, '') !== SIGNATURES[name] || row.return_type !== returned || row.prosecdef !== security ||
        row.provolatile !== volatile || row.pronargdefaults !== 0 || JSON.stringify(row.proconfig) !== JSON.stringify(['search_path=pg_catalog, public, pg_temp'])) {
      throw new Error('Role definition function definition differs from reviewed source');
    }
    await client.query(`REVOKE ALL ON FUNCTION ${row.identity} FROM PUBLIC, ${role}`);
    if (ENTRIES.has(row.proname)) await client.query(`GRANT EXECUTE ON FUNCTION ${row.identity} TO ${role}`);
    const acl = (await client.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') AS runtime,has_function_privilege('public',$2::oid,'EXECUTE') AS public", [runtimeRole,row.oid])).rows[0];
    if (acl.runtime !== ENTRIES.has(row.proname) || acl.public) throw new Error('Role definition function grants are invalid');
  }
  const storedCatalogue = (await client.query('SELECT public.canonical_enterprise_role_v1_catalogue() AS value')).rows[0].value;
  if (JSON.stringify(canonical(storedCatalogue)) !== JSON.stringify(canonical(require('./customRoleContract').catalogue()))) {
    throw new Error('Role definition catalogue differs from the accepted capability contract');
  }
  const triggers = (await client.query(`SELECT tgtype,tgenabled,tgfoid::regproc::text AS function,tgnargs,tgqual,
    tgdeferrable,tginitdeferred,tgoldtable,tgnewtable FROM pg_trigger
    WHERE tgrelid='${TABLE}'::regclass AND NOT tgisinternal AND tgname<>'canonical_enterprise_assignment_v1_role_fence'`)).rows;
  if (triggers.length !== 1 || triggers[0].tgtype !== 58 || triggers[0].tgenabled !== 'O' ||
      triggers[0].function !== PREFIX + 'immutable' || triggers[0].tgnargs !== 0 || triggers[0].tgqual !== null ||
      triggers[0].tgdeferrable || triggers[0].tginitdeferred || triggers[0].tgoldtable !== null || triggers[0].tgnewtable !== null) {
    throw new Error('Role definition immutable-history trigger is invalid');
  }
  await require('./assignmentDatabaseAuthority').verifyInheritedFence(client, TABLE, 'role');
  await client.query(`REVOKE ALL ON TABLE ${TABLE} FROM PUBLIC, ${role}`);
  const acl = (await client.query(`SELECT has_table_privilege($1,'${TABLE}','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime,
    has_table_privilege('public','${TABLE}','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS public`, [runtimeRole])).rows[0];
  if (acl.runtime || acl.public) throw new Error('Role definition storage grants are not withheld');
}

module.exports = { grantAndVerify, readConstraintCatalogue, verifyConstraintCatalogue };
