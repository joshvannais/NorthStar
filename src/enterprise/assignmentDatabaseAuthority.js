'use strict';

const fs = require('node:fs'), path = require('node:path');
const PREFIX = 'canonical_enterprise_assignment_v1_';
const MIGRATION = '292_enterprise_scoped_assignments_v1.sql';
const G = 'canonical_enterprise_assignment_fences_v1', R = 'canonical_enterprise_assignment_revisions_v1', U = 'canonical_enterprise_assignment_uses_v1';
const ENTRIES = new Set(['read', 'preview', 'commit', 'use']);
const SIGNATURES = {
  scope: 'jsonb', grant: 'jsonb', revision: 'integer,text,text,uuid,text', grant_columns: 'jsonb,uuid,uuid,uuid,uuid,integer,text,timestamp with time zone',
  immutable: '', touch: '', fence: 'uuid', subject: 'uuid,uuid,uuid,boolean',
  authority: 'uuid,uuid,text,uuid,text,boolean,boolean', projection: R,
  role: 'uuid,uuid,jsonb', locations: 'uuid,jsonb', plan: 'uuid,jsonb,jsonb',
  read: 'uuid,uuid,text,uuid,uuid,text,integer', preview: 'uuid,uuid,text,uuid,text,jsonb',
  commit: 'uuid,uuid,text,uuid,text,uuid,jsonb', resolve: 'uuid,uuid,text,uuid,text,jsonb,boolean,boolean', use: 'uuid,uuid,text,uuid,text,uuid,jsonb',
};
// Reviewed static columns from292 source; no live catalog is used to learn expectations.
const COLUMNS = {
  "canonical_enterprise_assignment_fences_v1": [
    [
      "organization_id",
      "uuid",
      true
    ],
    [
      "revision",
      "bigint",
      true
    ]
  ],
  "canonical_enterprise_assignment_revisions_v1": [
    [
      "organization_id",
      "uuid",
      true
    ],
    [
      "assignment_id",
      "uuid",
      true
    ],
    [
      "revision",
      "integer",
      true
    ],
    [
      "organization_revision",
      "integer",
      true
    ],
    [
      "id",
      "uuid",
      true
    ],
    [
      "previous_id",
      "uuid",
      false
    ],
    [
      "previous_digest",
      "text",
      false
    ],
    [
      "action",
      "text",
      true
    ],
    [
      "state",
      "text",
      true
    ],
    [
      "recipient_user_id",
      "uuid",
      true
    ],
    [
      "recipient_membership_id",
      "uuid",
      true
    ],
    [
      "role_id",
      "uuid",
      true
    ],
    [
      "role_revision_id",
      "uuid",
      true
    ],
    [
      "role_revision",
      "integer",
      true
    ],
    [
      "role_digest",
      "text",
      true
    ],
    [
      "expires_at",
      "timestamp with time zone",
      true
    ],
    [
      "grant_document",
      "jsonb",
      true
    ],
    [
      "grant_basis",
      "jsonb",
      true
    ],
    [
      "reason",
      "text",
      true
    ],
    [
      "request_key",
      "uuid",
      true
    ],
    [
      "request_digest",
      "text",
      true
    ],
    [
      "request_document",
      "jsonb",
      true
    ],
    [
      "review_digest",
      "text",
      true
    ],
    [
      "authority_binding",
      "text",
      true
    ],
    [
      "actor_user_id",
      "uuid",
      true
    ],
    [
      "actor_session_id",
      "uuid",
      true
    ],
    [
      "recorded_at",
      "timestamp with time zone",
      true
    ],
    [
      "digest",
      "text",
      true
    ]
  ],
  "canonical_enterprise_assignment_uses_v1": [
    [
      "organization_id",
      "uuid",
      true
    ],
    [
      "request_key",
      "uuid",
      true
    ],
    [
      "id",
      "uuid",
      true
    ],
    [
      "assignment_id",
      "uuid",
      true
    ],
    [
      "assignment_revision_id",
      "uuid",
      true
    ],
    [
      "assignment_revision",
      "integer",
      true
    ],
    [
      "assignment_digest",
      "text",
      true
    ],
    [
      "actor_user_id",
      "uuid",
      true
    ],
    [
      "actor_session_id",
      "uuid",
      true
    ],
    [
      "request_digest",
      "text",
      true
    ],
    [
      "request_document",
      "jsonb",
      true
    ],
    [
      "location_revision_id",
      "uuid",
      true
    ],
    [
      "result",
      "jsonb",
      true
    ],
    [
      "recorded_at",
      "timestamp with time zone",
      true
    ],
    [
      "digest",
      "text",
      true
    ]
  ]
};

const digestCheck = column => `((length(${column}) = 64) AND (${column} ~ '^[0-9a-f]{64}$'::text))`;
const CHECKS = {
  [G]: ['(revision > 0)'],
  [R]: ['(revision > 0)', '(organization_revision > 0)', "(action = ANY (ARRAY['grant'::text, 'revoke'::text]))",
    "(state = ANY (ARRAY['granted'::text, 'revoked'::text]))", '(role_revision > 0)', digestCheck('role_digest'),
    'canonical_enterprise_assignment_v1_grant(grant_document)', "(jsonb_typeof(grant_basis) = 'object'::text)",
    'canonical_enterprise_role_v1_text(to_jsonb(reason), 2000, false)', digestCheck('request_digest'),
    "(jsonb_typeof(request_document) = 'object'::text)", digestCheck('review_digest'), digestCheck('authority_binding'), digestCheck('digest'),
    'canonical_enterprise_assignment_v1_revision(revision, action, state, previous_id, previous_digest)',
    'canonical_enterprise_assignment_v1_grant_columns(grant_document, recipient_user_id, recipient_membership_id, role_id, role_revision_id, role_revision, role_digest, expires_at)'],
  [U]: ['(assignment_revision > 0)', digestCheck('assignment_digest'), digestCheck('request_digest'),
    "(jsonb_typeof(request_document) = 'object'::text)", "(jsonb_typeof(result) = 'object'::text)", digestCheck('digest')],
};
const KEYS = {
  [G]: { primary: ['organization_id'], unique: [], foreign: [[['organization_id'], 'organizations', ['id'], 'a', 'r', 's']] },
  [R]: { primary: ['organization_id', 'assignment_id', 'revision'], unique: [['organization_id', 'id'], ['organization_id', 'assignment_id', 'id'], ['organization_id', 'request_key'], ['organization_id', 'organization_revision']],
    foreign: [[['organization_id'], 'organizations', ['id'], 'a', 'r', 's'], [['organization_id', 'assignment_id', 'previous_id'], R, ['organization_id', 'assignment_id', 'id'], 'a', 'a', 's'],
      [['organization_id', 'role_id', 'role_revision_id'], 'canonical_enterprise_role_revisions_v1', ['organization_id', 'role_id', 'id'], 'a', 'a', 's']] },
  [U]: { primary: ['organization_id', 'request_key'], unique: [['organization_id', 'id']],
    foreign: [[['organization_id'], 'organizations', ['id'], 'a', 'r', 's'], [['organization_id', 'assignment_id', 'assignment_revision_id'], R, ['organization_id', 'assignment_id', 'id'], 'a', 'a', 's'],
      [['organization_id', 'location_revision_id'], 'canonical_enterprise_location_revisions_v1', ['organization_id', 'id'], 'a', 'a', 's']] },
};
const sorted = value => value.map(row => JSON.stringify(row)).sort();
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const quote = value => '"' + value.replace(/"/g, '""') + '"';
const invalid = message => { throw new Error('Assignment ' + message); };
function sourceBodies() {
  const text = fs.readFileSync(path.join(__dirname, '../../migrations/' + MIGRATION), 'utf8').replace(/\r\n/g, '\n');
  if (text.includes('\r')) return invalid('migration source line endings invalid');
  const bodies = new Map();
  for (const match of text.matchAll(/CREATE FUNCTION public\.(canonical_enterprise_assignment_v1_\w+)\([\s\S]*?\bAS \$\$([\s\S]*?)\$\$;/g)) {
    if (bodies.has(match[1])) return invalid('duplicate function source'); bodies.set(match[1], match[2]);
  }
  if (bodies.size !== Object.keys(SIGNATURES).length) return invalid('function source manifest incomplete'); return bodies;
}
async function applied(client) { return (await client.query('SELECT EXISTS(SELECT 1 FROM public._migrations WHERE filename=$1) AS applied', [MIGRATION])).rows[0].applied; }
function expectedTrigger(name, type, fn) { return [name, type, 'O', fn, 0, null, false, false, null, null]; }
const triggerTuple = row => [row.tgname, row.tgtype, row.tgenabled, row.function, row.tgnargs, row.tgqual, row.tgdeferrable, row.tginitdeferred, row.tgoldtable, row.tgnewtable];
async function triggerRows(client, table) {
  return (await client.query(`SELECT tgname,tgtype,tgenabled,tgfoid::regproc::TEXT AS function,tgnargs,tgqual,tgdeferrable,tginitdeferred,tgoldtable,tgnewtable
    FROM pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal`, ['public.' + table])).rows;
}
async function verifyInheritedFence(client, table, kind) {
  if (!['location', 'role'].includes(kind) || table !== 'public.canonical_enterprise_' + kind + '_revisions_v1') return invalid('inherited fence target invalid');
  const exists = await applied(client), name = PREFIX + kind + '_fence';
  const rows = (await triggerRows(client, table.slice(7))).filter(row => row.tgname === name);
  if (!same(sorted(rows.map(triggerTuple)), sorted(exists ? [expectedTrigger(name, 5, PREFIX + 'touch')] : []))) return invalid('inherited fence trigger differs from reviewed source');
}
function verifyConstraints(table, rows, version) {
  const modern = version >= 180000, structural = rows.filter(row => row.contype !== 'n'), keys = KEYS[table];
  if (rows.some(row => row.convalidated !== true || row.condeferrable !== false || row.condeferred !== false ||
    (modern ? row.conenforced !== true || row.conperiod !== false : row.conenforced !== null || row.conperiod !== null)) ||
    structural.length !== CHECKS[table].length + keys.foreign.length + keys.unique.length + 1 ||
    !same(sorted(structural.filter(row => row.contype === 'c').map(row => row.expression)), sorted(CHECKS[table])) ||
    !same(sorted(structural.filter(row => row.contype === 'p').map(row => row.columns)), sorted([keys.primary])) ||
    !same(sorted(structural.filter(row => row.contype === 'u').map(row => row.columns)), sorted(keys.unique)) ||
    !same(sorted(structural.filter(row => row.contype === 'f').map(row => [row.columns, row.target, row.target_columns, row.confupdtype, row.confdeltype, row.confmatchtype])), sorted(keys.foreign))) return invalid(table + ' constraints differ from contract');
  const notNull = rows.filter(row => row.contype === 'n');
  if (!same(sorted(notNull.map(row => row.columns)), sorted(modern ? COLUMNS[table].filter(column => column[2]).map(column => [column[0]]) : [])) ||
    notNull.some(row => row.expression !== null || row.target !== null || !same(row.target_columns, []))) return invalid(table + ' NOT NULL constraints differ from contract');
}
async function verifyTable(client, table, runtimeRole, currentOwner, version) {
  const qualified = 'public.' + table, owner = (await client.query(`SELECT pg_get_userbyid(relowner) AS owner,relkind,relpersistence,relispartition,relhassubclass,relrowsecurity,relforcerowsecurity,
    EXISTS(SELECT 1 FROM pg_inherits i WHERE i.inhrelid=c.oid) AS inherits FROM pg_class c WHERE oid=$1::regclass`, [qualified])).rows[0];
  if (!owner || owner.owner !== currentOwner || owner.owner === runtimeRole || owner.relkind !== 'r' || owner.relpersistence !== 'p' ||
      owner.relispartition || owner.relhassubclass || owner.inherits || !owner.relrowsecurity || !owner.relforcerowsecurity) return invalid(table + ' owner/RLS invalid');
  const columns = (await client.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_expression
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [qualified])).rows;
  if (!same(columns.map(row => [row.attname, row.type, row.attnotnull]), COLUMNS[table]) || columns.some(row => row.default_expression !==
    (row.attname === 'id' ? 'gen_random_uuid()' : row.attname === 'recorded_at' ? 'clock_timestamp()' : null))) return invalid(table + ' columns/defaults differ from contract');
  const policies = (await client.query(`SELECT polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS using_expression,pg_get_expr(polwithcheck,polrelid) AS check_expression
    FROM pg_policy WHERE polrelid=$1::regclass`, [qualified])).rows;
  const expression = "((organization_id)::text = current_setting('northstar.enterprise_assignment_company_id'::text, true))";
  if (policies.length !== 1 || policies[0].polcmd !== '*' || !policies[0].polpermissive || String(policies[0].polroles) !== '0' ||
      policies[0].using_expression !== expression || policies[0].check_expression !== expression) return invalid(table + ' tenant policy invalid');
  const constraints = (await client.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,
    (to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,pg_get_expr(c.conbin,c.conrelid) AS expression,
    c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.ordinal) AS target_columns
    FROM pg_constraint c WHERE c.conrelid=$1::regclass`, [qualified])).rows;
  verifyConstraints(table, constraints, version);
  const indexes = (await client.query(`SELECT i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indisprimary,i.indnkeyatts,i.indnatts,i.indnullsnotdistinct,
    i.indoption::SMALLINT[] AS options,pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions,am.amname,
    (SELECT bool_and(n=0) FROM unnest(i.indcollation)t(n)) AS default_collations,
    ARRAY(SELECT opc.opcname::TEXT FROM unnest(i.indclass) WITH ORDINALITY k(n,ordinal) JOIN pg_opclass opc ON opc.oid=k.n ORDER BY k.ordinal) AS classes,
    ARRAY(SELECT a.attname::TEXT FROM unnest(i.indkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam WHERE i.indrelid=$1::regclass`, [qualified])).rows;
  const index = (names, unique, primary, descending = false) => [names, unique, primary, names.length, names.length, false,
    names.map((_name, i) => descending && i === names.length - 1 ? 3 : 0), null, null, 'btree', names.map(name => COLUMNS[table].find(column => column[0] === name)[1] === 'uuid' ? 'uuid_ops' : 'int4_ops'), true];
  const expectedIndexes = [index(KEYS[table].primary, true, true), ...KEYS[table].unique.map(names => index(names, true, false))];
  if (table === R) expectedIndexes.push(index(['organization_id', 'assignment_id', 'revision'], false, false, true), index(['organization_id', 'recipient_user_id', 'assignment_id', 'revision'], false, false, true));
  const tuple = row => [row.columns,row.indisunique,row.indisprimary,row.indnkeyatts,row.indnatts,row.indnullsnotdistinct,row.options,row.predicate,row.expressions,row.amname,row.classes,row.default_collations];
  if (indexes.some(row => !row.indisvalid || !row.indisready || !row.indislive) || !same(sorted(indexes.map(tuple)), sorted(expectedIndexes))) return invalid(table + ' indexes differ from contract');
  const expectedTriggers = table === G ? [] : [expectedTrigger(table + '_immutable', 58, PREFIX + 'immutable')];
  if (table === R) expectedTriggers.push(expectedTrigger(PREFIX + 'assignment_fence', 5, PREFIX + 'touch'));
  if (!same(sorted((await triggerRows(client, table)).map(triggerTuple)), sorted(expectedTriggers))) return invalid(table + ' trigger inventory invalid');
  await client.query(`REVOKE ALL ON TABLE ${qualified} FROM PUBLIC, ${quote(runtimeRole)}`);
  const acl = (await client.query(`SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime,
    has_table_privilege('public',$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS public`, [runtimeRole, qualified])).rows[0];
  if (acl.runtime || acl.public) return invalid(table + ' storage grants not withheld');
}
async function grantAndVerify(client, runtimeRole) {
  const isApplied = await applied(client), relations = (await client.query('SELECT to_regclass($1) AS relation', ['public.' + R])).rows[0].relation;
  if (!isApplied && !relations) {
    for (const name of [G, U]) if ((await client.query('SELECT to_regclass($1) AS relation', ['public.' + name])).rows[0].relation) return invalid('partial migration authority');
    return;
  }
  if (!isApplied || !relations) return invalid('migration authority incomplete');
  const version = Number((await client.query("SELECT current_setting('server_version_num') AS version")).rows[0].version);
  if (!Number.isInteger(version) || version < 100000) return invalid('catalog version invalid');
  const owner = (await client.query('SELECT current_user AS identity')).rows[0].identity;
  for (const table of [G, R, U]) await verifyTable(client, table, runtimeRole, owner, version);
  await verifyInheritedFence(client, 'public.canonical_enterprise_location_revisions_v1', 'location');
  await verifyInheritedFence(client, 'public.canonical_enterprise_role_revisions_v1', 'role');
  const bodies = sourceBodies(), functions = (await client.query(`SELECT p.oid,p.proname,p.prosrc,p.prosecdef,p.provolatile,p.proconfig,p.pronargdefaults,
    oidvectortypes(p.proargtypes) AS arguments,format_type(p.prorettype,NULL) AS return_type,pg_get_userbyid(p.proowner) AS owner,p.oid::regprocedure::TEXT AS identity
    FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_assignment_v1_%'`)).rows;
  if (functions.length !== bodies.size) return invalid('function inventory incomplete');
  for (const row of functions) {
    const name = row.proname.slice(PREFIX.length), expectedSecurity = ENTRIES.has(name) || ['authority', 'touch'].includes(name);
    const expectedVolatile = ['scope', 'grant', 'revision', 'grant_columns'].includes(name) ? 'i' : name === 'projection' ? 's' : 'v';
    const expectedReturn = ['scope', 'grant', 'revision', 'grant_columns'].includes(name) ? 'boolean' : ['immutable', 'touch'].includes(name) ? 'trigger' : name === 'fence' ? 'void' : 'jsonb';
    if (!bodies.has(row.proname) || row.prosrc.replace(/\r\n/g, '\n') !== bodies.get(row.proname) || row.owner !== owner ||
        row.arguments.replace(/\s/g, '') !== SIGNATURES[name].replace(/\s/g, '') || row.return_type !== expectedReturn || row.prosecdef !== expectedSecurity ||
        row.provolatile !== expectedVolatile || row.pronargdefaults !== 0 || !same(row.proconfig, ['search_path=pg_catalog, public, pg_temp'])) return invalid('function definition differs from reviewed source');
    await client.query(`REVOKE ALL ON FUNCTION ${row.identity} FROM PUBLIC, ${quote(runtimeRole)}`);
    if (ENTRIES.has(name)) await client.query(`GRANT EXECUTE ON FUNCTION ${row.identity} TO ${quote(runtimeRole)}`);
    const acl = (await client.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') AS runtime,has_function_privilege('public',$2::oid,'EXECUTE') AS public", [runtimeRole,row.oid])).rows[0];
    if (acl.runtime !== ENTRIES.has(name) || acl.public) return invalid('function grants invalid');
  }
}

module.exports = { grantAndVerify, verifyInheritedFence, verifyConstraints };
