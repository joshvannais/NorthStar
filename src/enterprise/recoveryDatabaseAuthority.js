'use strict';

const fs = require('node:fs'), path = require('node:path');
const PREFIX = 'canonical_enterprise_recovery_v1_', MIGRATION = '295_enterprise_access_recovery_audit_v1.sql';
// Literal reviewed295 DDL expectations. Fresh local catalogue evidence supplies
// PostgreSQL's expression rendering, never the acceptance decision or a grant.
const TABLES = {
  "canonical_enterprise_recovery_revisions_v1": {
    "columns": [
      [
        "organization_id",
        "uuid",
        true,
        null
      ],
      [
        "subject_user_id",
        "uuid",
        true,
        null
      ],
      [
        "subject_membership_id",
        "uuid",
        true,
        null
      ],
      [
        "revision",
        "integer",
        true,
        null
      ],
      [
        "organization_revision",
        "integer",
        true,
        null
      ],
      [
        "id",
        "uuid",
        true,
        "gen_random_uuid()"
      ],
      [
        "previous_id",
        "uuid",
        false,
        null
      ],
      [
        "previous_digest",
        "text",
        false,
        null
      ],
      [
        "action",
        "text",
        true,
        null
      ],
      [
        "subject_role",
        "text",
        true,
        null
      ],
      [
        "before_subject",
        "jsonb",
        true,
        null
      ],
      [
        "after_subject",
        "jsonb",
        true,
        null
      ],
      [
        "selected_sessions",
        "jsonb",
        true,
        null
      ],
      [
        "source",
        "jsonb",
        true,
        null
      ],
      [
        "upstream_receipt",
        "jsonb",
        true,
        null
      ],
      [
        "reason",
        "text",
        true,
        null
      ],
      [
        "request_key",
        "uuid",
        true,
        null
      ],
      [
        "request_digest",
        "text",
        true,
        null
      ],
      [
        "request_document",
        "jsonb",
        true,
        null
      ],
      [
        "review_digest",
        "text",
        true,
        null
      ],
      [
        "authority_binding",
        "text",
        true,
        null
      ],
      [
        "actor_user_id",
        "uuid",
        true,
        null
      ],
      [
        "actor_session_id",
        "uuid",
        true,
        null
      ],
      [
        "recorded_at",
        "timestamp with time zone",
        true,
        "clock_timestamp()"
      ],
      [
        "digest",
        "text",
        true,
        null
      ]
    ],
    "checks": [
      "(organization_revision > 0)",
      "(jsonb_typeof(request_document) = 'object'::text)",
      "((upstream_receipt = 'null'::jsonb) OR (jsonb_typeof(upstream_receipt) = 'object'::text))",
      "(authority_binding ~ '^[0-9a-f]{64}$'::text)",
      "((jsonb_typeof(selected_sessions) = 'array'::text) AND (jsonb_array_length(selected_sessions) <= 32))",
      "(action = ANY (ARRAY['revoke_sessions'::text, 'revoke_membership'::text, 'restore_membership'::text, 'recover_assignment'::text]))",
      "(jsonb_typeof(after_subject) = 'object'::text)",
      "(jsonb_typeof(before_subject) = 'object'::text)",
      "(((revision = 1) AND (previous_id IS NULL) AND (previous_digest IS NULL)) OR ((revision > 1) AND (previous_id IS NOT NULL) AND (previous_digest IS NOT NULL) AND (previous_digest ~ '^[0-9a-f]{64}$'::text)))",
      "(digest ~ '^[0-9a-f]{64}$'::text)",
      "canonical_enterprise_role_v1_text(to_jsonb(reason), 2000, false)",
      "(request_digest ~ '^[0-9a-f]{64}$'::text)",
      "(review_digest ~ '^[0-9a-f]{64}$'::text)",
      "(revision > 0)",
      "((source = 'null'::jsonb) OR (jsonb_typeof(source) = 'object'::text))",
      "(subject_role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text, 'viewer'::text]))"
    ],
    "primary": [
      [
        "organization_id",
        "subject_user_id",
        "revision"
      ]
    ],
    "unique": [
      [
        "organization_id",
        "organization_revision"
      ],
      [
        "organization_id",
        "subject_user_id",
        "id"
      ],
      [
        "organization_id",
        "request_key"
      ],
      [
        "organization_id",
        "id"
      ]
    ],
    "foreign": [
      [
        [
          "organization_id",
          "subject_user_id",
          "previous_id"
        ],
        "canonical_enterprise_recovery_revisions_v1",
        [
          "organization_id",
          "subject_user_id",
          "id"
        ],
        "a",
        "r",
        "s"
      ],
      [
        [
          "organization_id"
        ],
        "organizations",
        [
          "id"
        ],
        "a",
        "r",
        "s"
      ]
    ],
    "structural": 23
  }
};
const FUNCTIONS = {
  "authority": {
    "arguments": "uuid, uuid, text, uuid, text, boolean",
    "result": "jsonb",
    "security": false,
    "volatility": "v",
    "language": "plpgsql"
  },
  "commit": {
    "arguments": "uuid, uuid, text, uuid, text, uuid, jsonb",
    "result": "jsonb",
    "security": true,
    "volatility": "v",
    "language": "plpgsql"
  },
  "immutable": {
    "arguments": "",
    "result": "trigger",
    "security": false,
    "volatility": "v",
    "language": "plpgsql"
  },
  "pin": {
    "arguments": "uuid, integer, text",
    "result": "jsonb",
    "security": false,
    "volatility": "i",
    "language": "sql"
  },
  "plan": {
    "arguments": "uuid, uuid, text, uuid, text, jsonb, jsonb, boolean",
    "result": "jsonb",
    "security": false,
    "volatility": "v",
    "language": "plpgsql"
  },
  "preview": {
    "arguments": "uuid, uuid, text, uuid, text, jsonb",
    "result": "jsonb",
    "security": true,
    "volatility": "v",
    "language": "plpgsql"
  },
  "projection": {
    "arguments": "canonical_enterprise_recovery_revisions_v1, boolean",
    "result": "jsonb",
    "security": false,
    "volatility": "s",
    "language": "sql"
  },
  "read": {
    "arguments": "uuid, uuid, text, uuid, uuid, text, integer",
    "result": "jsonb",
    "security": true,
    "volatility": "v",
    "language": "plpgsql"
  },
  "request": {
    "arguments": "jsonb, boolean",
    "result": "void",
    "security": false,
    "volatility": "v",
    "language": "plpgsql"
  },
  "sessions": {
    "arguments": "uuid, uuid, jsonb, boolean",
    "result": "jsonb",
    "security": false,
    "volatility": "v",
    "language": "plpgsql"
  },
  "subject": {
    "arguments": "uuid, uuid, boolean",
    "result": "jsonb",
    "security": false,
    "volatility": "v",
    "language": "plpgsql"
  }
};
const ENTRIES = new Set(["read","preview","commit"]);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right), sorted = rows => rows.map(row => JSON.stringify(row)).sort();
const quote = value => '"' + value.replaceAll('"', '""') + '"', invalid = detail => { throw new Error('Access recovery ' + detail); };
function sourceBodies() {
  const source = fs.readFileSync(path.join(__dirname, '../../migrations/' + MIGRATION), 'utf8').replaceAll('\r\n', '\n');
  if (source.includes('\r')) return invalid('migration line endings invalid'); const result = new Map();
  for (const match of source.matchAll(/CREATE FUNCTION public\.(canonical_enterprise_recovery_v1_\w+)\([\s\S]*?\bAS \$\$([\s\S]*?)\$\$;/g)) { if (result.has(match[1])) return invalid('duplicate function source'); result.set(match[1], match[2]); }
  if (result.size !== Object.keys(FUNCTIONS).length || result.size !== 11 || Object.keys(TABLES).length !== 1) return invalid('reviewed source inventory incomplete'); return result;
}
function verifyConstraints(table, rows, version) {
  const specification = TABLES[table], modern = version >= 180000; if (!specification) return invalid('unknown table');
  const structural = rows.filter(row => row.contype !== 'n'), notNull = rows.filter(row => row.contype === 'n');
  if (rows.some(row => row.convalidated !== true || row.condeferrable !== false || row.condeferred !== false ||
      (modern ? row.conenforced !== true || row.conperiod !== false : row.conenforced !== null || row.conperiod !== null)) || structural.length !== specification.structural ||
      !same(sorted(structural.filter(row => row.contype === 'c').map(row => row.expression)), sorted(specification.checks)) ||
      !same(sorted(structural.filter(row => row.contype === 'p').map(row => row.columns)), sorted(specification.primary)) ||
      !same(sorted(structural.filter(row => row.contype === 'u').map(row => row.columns)), sorted(specification.unique)) ||
      !same(sorted(structural.filter(row => row.contype === 'f').map(row => [row.columns, row.target, row.target_columns, row.confupdtype, row.confdeltype, row.confmatchtype])), sorted(specification.foreign)) ||
      !same(sorted(notNull.map(row => row.columns)), sorted(modern ? specification.columns.filter(row => row[2]).map(row => [row[0]]) : [])) ||
      notNull.some(row => row.expression !== null || row.target !== null || !same(row.target_columns, []))) return invalid('constraint definitions differ for ' + table);
}
async function inspectBeforeGrants(client, runtimeRole) {
  // The inherited startup routine intentionally grants broadly inside its
  // migration transaction, then applies dedicated private boundaries. Observe
  // pre-existing295 ACLs BEFORE that first grant so drift cannot be repaired.
  const relations = (await client.query("SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relname LIKE 'canonical_enterprise_recovery_%' AND relkind NOT IN('i','I')")).rows;
  const namedFunctions = (await client.query("SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'canonical_enterprise_recovery_v1_%'")).rows;
  if (relations.some(row => !Object.hasOwn(TABLES, row.relname)) || namedFunctions.some(row => !row.proname.startsWith(PREFIX) || !Object.hasOwn(FUNCTIONS, row.proname.slice(PREFIX.length)))) return invalid('unexpected recovery object');
  const columnGrants = (await client.query(`SELECT c.relname,a.attname FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
    CROSS JOIN LATERAL aclexplode(a.attacl) x WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND x.grantee<>c.relowner`, [Object.keys(TABLES)])).rows;
  if (columnGrants.length) return invalid('unexpected direct column grantee');
  const tableGrants = (await client.query("SELECT c.relname FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND x.grantee<>c.relowner", [Object.keys(TABLES)])).rows;
  if (tableGrants.length) return invalid('unexpected direct table grantee');
  const functionGrants = (await client.query("SELECT p.proname,x.grantee::TEXT AS grantee FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) x WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_recovery_v1_%' AND x.grantee<>p.proowner")).rows;
  const runtimeOid = (await client.query('SELECT $1::regrole::oid::TEXT AS oid', [runtimeRole])).rows[0].oid;
  if (functionGrants.some(row => row.grantee !== runtimeOid || !ENTRIES.has(row.proname.slice(PREFIX.length)))) return invalid('unexpected function grantee');
}
async function grantAndVerify(client, runtimeRole) {
  const bodies = sourceBodies(), applied = (await client.query('SELECT EXISTS(SELECT 1 FROM public._migrations WHERE filename=$1) AS applied', [MIGRATION])).rows[0].applied;
  const existing = (await client.query('SELECT c.relname FROM pg_class c WHERE c.relnamespace=\'public\'::regnamespace AND c.relname=ANY($1::TEXT[])', [Object.keys(TABLES)])).rows;
  const functions = (await client.query(`SELECT p.oid,p.proname,p.prosrc,p.prosecdef,p.provolatile,p.proconfig,p.pronargdefaults,p.proretset,p.prokind,p.proleakproof,p.proparallel,l.lanname,
    oidvectortypes(p.proargtypes) AS arguments,format_type(p.prorettype,NULL) AS result,pg_get_userbyid(p.proowner) AS owner,p.oid::regprocedure::TEXT AS identity
    FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_recovery_v1_%'`)).rows;
  if (!applied && existing.length === 0 && functions.length === 0) return;
  if (!applied || existing.length !== 1 || functions.length !== 11) return invalid('migration authority incomplete');
  const identity = (await client.query("SELECT current_user AS owner,current_setting('server_version_num')::INTEGER AS version")).rows[0]; if (identity.version < 100000 || identity.owner === runtimeRole) return invalid('catalogue identity invalid');
  const mutations = [], runtimeOid = (await client.query('SELECT $1::regrole::oid::TEXT AS oid', [runtimeRole])).rows[0].oid;
  // Inspect all private column ACLs before the first privilege mutation. A
  // later table REVOKE would erase this evidence instead of rejecting it.
  const columnGrants = (await client.query(`SELECT c.relname,a.attname FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
    CROSS JOIN LATERAL aclexplode(a.attacl) x WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::TEXT[]) AND x.grantee<>c.relowner`, [Object.keys(TABLES)])).rows;
  if (columnGrants.length) return invalid('unexpected direct column grantee');
  // inspectBeforeGrants rejected pre-existing drift. The known inherited
  // transactional broad grants are now reduced to exactly the three entries.
  // Verify every callable body/attribute before grants; no private row read.

  for (const row of functions) {
    const name = row.proname.slice(PREFIX.length), expected = FUNCTIONS[name];
    if (!expected || !bodies.has(row.proname) || row.prosrc.replaceAll('\r\n', '\n') !== bodies.get(row.proname) || row.owner !== identity.owner ||
      row.arguments.replace(/\s/g, '') !== expected.arguments.replace(/\s/g, '') || row.result !== expected.result || row.prosecdef !== expected.security || row.provolatile !== expected.volatility ||
      row.lanname !== expected.language || row.pronargdefaults !== 0 || row.proretset || row.prokind !== 'f' || row.proleakproof || row.proparallel !== 'u' || !same(row.proconfig, ['search_path=pg_catalog, public, pg_temp'])) return invalid('function definition differs from reviewed source');
    const grants = (await client.query('SELECT a.grantee::TEXT AS grantee,a.privilege_type,a.is_grantable FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE p.oid=$1 AND a.grantee<>p.proowner', [row.oid])).rows;
    if (grants.some(value => value.grantee !== runtimeOid || value.privilege_type !== 'EXECUTE' || value.is_grantable)) return invalid('unexpected function grantee');
    mutations.push(async () => {
      await client.query('REVOKE ALL ON FUNCTION ' + row.identity + ' FROM PUBLIC, ' + quote(runtimeRole));
      if (ENTRIES.has(name)) await client.query('GRANT EXECUTE ON FUNCTION ' + row.identity + ' TO ' + quote(runtimeRole));
      const access = (await client.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') AS runtime,has_function_privilege('public',$2::oid,'EXECUTE') AS public", [runtimeRole, row.oid])).rows[0];
      if (access.runtime !== ENTRIES.has(name) || access.public) return invalid('function grants differ from reviewed contract');
    });
  }
  for (const [table, expected] of Object.entries(TABLES)) {
    const qualified = 'public.' + table, owner = (await client.query(`SELECT c.oid,pg_get_userbyid(c.relowner) AS owner,c.relkind,c.relpersistence,c.relispartition,c.relhassubclass,c.relrowsecurity,c.relforcerowsecurity,
      EXISTS(SELECT 1 FROM pg_inherits i WHERE i.inhrelid=c.oid) AS inherits FROM pg_class c WHERE c.oid=$1::regclass`, [qualified])).rows[0];
    if (!owner || owner.owner !== identity.owner || owner.relkind !== 'r' || owner.relpersistence !== 'p' || owner.relispartition || owner.relhassubclass || owner.inherits || !owner.relrowsecurity || !owner.relforcerowsecurity) return invalid('table ownership/RLS differs for ' + table);
    const columns = (await client.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_expression
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [qualified])).rows;
    if (!same(columns.map(row => [row.attname, row.type, row.attnotnull, row.default_expression]), expected.columns)) return invalid('columns/defaults differ for ' + table);
    const constraints = (await client.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,(to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,
      pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
      ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.o) AS columns,
      ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.o) AS target_columns FROM pg_constraint c WHERE c.conrelid=$1::regclass`, [qualified])).rows;
    verifyConstraints(table, constraints, identity.version);
    const policies = (await client.query('SELECT polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS using_expression,pg_get_expr(polwithcheck,polrelid) AS check_expression FROM pg_policy WHERE polrelid=$1::regclass', [qualified])).rows;
    const expression = "((organization_id)::text = current_setting('northstar.enterprise_recovery_company_id'::text, true))";
    if (policies.length !== 1 || policies[0].polcmd !== '*' || !policies[0].polpermissive || String(policies[0].polroles) !== '0' || policies[0].using_expression !== expression || policies[0].check_expression !== expression) return invalid('tenant policy differs for ' + table);
    const indexes = (await client.query(`SELECT i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indisprimary,i.indnkeyatts,i.indnatts,i.indnullsnotdistinct,i.indoption::SMALLINT[] AS options,pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions,am.amname,
      (SELECT bool_and(n=0) FROM unnest(i.indcollation)t(n)) AS default_collations,
      ARRAY(SELECT opc.opcname::TEXT FROM unnest(i.indclass) WITH ORDINALITY k(n,o) JOIN pg_opclass opc ON opc.oid=k.n ORDER BY k.o) AS classes,
      ARRAY(SELECT a.attname::TEXT FROM unnest(i.indkey) WITH ORDINALITY k(n,o) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n ORDER BY k.o) AS columns FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam WHERE i.indrelid=$1::regclass`, [qualified])).rows;
    const index = (names, primary) => [names, true, primary, names.length, names.length, false, names.map(() => 0), null, null, 'btree', names.map(name => expected.columns.find(row => row[0] === name)[1] === 'uuid' ? 'uuid_ops' : 'int4_ops'), true];
    const tuple = row => [row.columns, row.indisunique, row.indisprimary, row.indnkeyatts, row.indnatts, row.indnullsnotdistinct, row.options, row.predicate, row.expressions, row.amname, row.classes, row.default_collations];
    if (indexes.some(row => !row.indisvalid || !row.indisready || !row.indislive) || !same(sorted(indexes.map(tuple)), sorted([...expected.primary.map(names => index(names, true)), ...expected.unique.map(names => index(names, false))]))) return invalid('indexes differ for ' + table);
    const triggers = (await client.query('SELECT tgname,tgtype,tgenabled,tgfoid::regproc::TEXT AS function,tgnargs,tgqual,tgdeferrable,tginitdeferred,tgoldtable,tgnewtable FROM pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal', [qualified])).rows;
    const trigger = (name, type, fn) => [name, type, 'O', fn, 0, null, false, false, null, null];
    if (!same(sorted(triggers.map(row => [row.tgname, row.tgtype, row.tgenabled, row.function, row.tgnargs, row.tgqual, row.tgdeferrable, row.tginitdeferred, row.tgoldtable, row.tgnewtable])),
      sorted([trigger(PREFIX + 'immutable', 58, PREFIX + 'immutable'), trigger(PREFIX + 'fence', 5, 'canonical_enterprise_assignment_v1_touch')]))) return invalid('triggers differ for ' + table);
    // Table-level REVOKE also removes column grants. Inspect these first so
    // secret-column ACL drift is rejected rather than silently repaired.
    const extraColumn = (await client.query('SELECT a.attname FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x JOIN pg_class c ON c.oid=a.attrelid WHERE a.attrelid=$1::regclass AND x.grantee<>c.relowner', [qualified])).rows;
    if (extraColumn.length) return invalid('unexpected direct column grantee');
    const grants = (await client.query('SELECT a.grantee::TEXT AS grantee,a.privilege_type,a.is_grantable FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid=$1::regclass AND a.grantee<>c.relowner', [qualified])).rows;
    if (grants.some(value => value.grantee !== runtimeOid || !['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(value.privilege_type) || value.is_grantable)) return invalid('unexpected direct table grantee');
    mutations.push(async () => {
      await client.query('REVOKE ALL ON TABLE ' + qualified + ' FROM PUBLIC, ' + quote(runtimeRole));
      const access = (await client.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime,has_table_privilege('public',$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS public", [runtimeRole, qualified])).rows[0];
      if (access.runtime || access.public) return invalid('table grants not withheld');
      const others = (await client.query('SELECT a.grantee::TEXT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid=$1::regclass AND a.grantee<>c.relowner', [qualified])).rows;
      if (others.length) return invalid('unexpected direct table grantee');
    });
  }
  // No privilege mutation above: ALL schema, source and known-interim-ACL
  // definitions must pass before any new295 grant/revoke is performed.
  for (const mutate of mutations) await mutate();
}
module.exports = { inspectBeforeGrants, grantAndVerify, verifyConstraints, TABLES, FUNCTIONS };
