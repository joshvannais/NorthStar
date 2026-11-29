'use strict';

const fs = require('node:fs'), path = require('node:path');
const TABLE = 'canonical_enterprise_delegation_revisions_v1', PREFIX = 'canonical_enterprise_delegation_v1_';
const MIGRATION = '293_enterprise_delegation_approval_governance_v1.sql', ENTRIES = new Set(['read', 'preview', 'commit']);
const COLUMNS = [
  ['organization_id', 'uuid', true], ['delegation_id', 'uuid', true], ['revision', 'integer', true], ['organization_revision', 'integer', true],
  ['id', 'uuid', true], ['previous_id', 'uuid', false], ['previous_digest', 'text', false], ['action', 'text', true], ['state', 'text', true],
  ['issuer_user_id', 'uuid', true], ['issuer_membership_id', 'uuid', true], ['issuer_session_id', 'uuid', true], ['issuer_assignment_id', 'uuid', true], ['issuer_assignment_revision_id', 'uuid', true],
  ['recipient_user_id', 'uuid', true], ['recipient_membership_id', 'uuid', true], ['recipient_assignment_id', 'uuid', true], ['recipient_assignment_revision_id', 'uuid', true],
  ['expires_at', 'timestamp with time zone', true], ['proposal', 'jsonb', true], ['basis', 'jsonb', true], ['decision', 'jsonb', true], ['use_receipt_id', 'uuid', false], ['result', 'jsonb', true],
  ['reason', 'text', true], ['request_key', 'uuid', true], ['request_digest', 'text', true], ['request_document', 'jsonb', true], ['review_digest', 'text', true], ['authority_binding', 'text', true],
  ['actor_user_id', 'uuid', true], ['actor_session_id', 'uuid', true], ['recorded_at', 'timestamp with time zone', true], ['digest', 'text', true],
];
const SIGNATURES = {
  person: 'jsonb', proposal: 'jsonb', revision: 'integer,text,text,uuid,text', columns: 'jsonb,uuid,uuid,uuid,uuid,uuid,uuid,timestamp with time zone', immutable: '',
  authority: 'uuid,uuid,text,uuid,text,boolean', ceiling: 'uuid,jsonb,jsonb,jsonb,boolean,boolean', live: TABLE + ',boolean,boolean', approvals: TABLE + ',boolean,boolean',
  projection: TABLE, plan: 'uuid,uuid,text,uuid,text,jsonb,jsonb,boolean', read: 'uuid,uuid,text,uuid,uuid,text,integer', preview: 'uuid,uuid,text,uuid,text,jsonb', commit: 'uuid,uuid,text,uuid,text,uuid,jsonb',
};
const digest = name => `((length(${name}) = 64) AND (${name} ~ '^[0-9a-f]{64}$'::text))`;
const CHECKS = ['(revision > 0)', '(organization_revision > 0)', "(action = ANY (ARRAY['issue'::text, 'approve'::text, 'reject'::text, 'cancel'::text, 'execute'::text]))",
  "(state = ANY (ARRAY['open'::text, 'rejected'::text, 'cancelled'::text, 'executed'::text]))", "(jsonb_typeof(basis) = 'object'::text)", "(jsonb_typeof(decision) = 'object'::text)",
  "(jsonb_typeof(result) = 'object'::text)", 'canonical_enterprise_role_v1_text(to_jsonb(reason), 2000, false)', digest('request_digest'), "(jsonb_typeof(request_document) = 'object'::text)",
  digest('review_digest'), digest('authority_binding'), digest('digest'), '(issuer_user_id <> recipient_user_id)', '(issuer_membership_id <> recipient_membership_id)',
  "((action = 'execute'::text) = (use_receipt_id IS NOT NULL))", 'canonical_enterprise_delegation_v1_revision(revision, action, state, previous_id, previous_digest)',
  'canonical_enterprise_delegation_v1_columns(proposal, issuer_assignment_id, issuer_assignment_revision_id, recipient_user_id, recipient_membership_id, recipient_assignment_id, recipient_assignment_revision_id, expires_at)'];
const PRIMARY = ['organization_id', 'delegation_id', 'revision'];
const UNIQUE = [['organization_id', 'id'], ['organization_id', 'delegation_id', 'id'], ['organization_id', 'request_key'], ['organization_id', 'organization_revision']];
const FOREIGN = [
  [['organization_id'], 'organizations', ['id'], 'a', 'r', 's'],
  [['organization_id', 'delegation_id', 'previous_id'], TABLE, ['organization_id', 'delegation_id', 'id'], 'a', 'a', 's'],
  [['organization_id', 'issuer_assignment_id', 'issuer_assignment_revision_id'], 'canonical_enterprise_assignment_revisions_v1', ['organization_id', 'assignment_id', 'id'], 'a', 'a', 's'],
  [['organization_id', 'recipient_assignment_id', 'recipient_assignment_revision_id'], 'canonical_enterprise_assignment_revisions_v1', ['organization_id', 'assignment_id', 'id'], 'a', 'a', 's'],
  [['organization_id', 'use_receipt_id'], 'canonical_enterprise_assignment_uses_v1', ['organization_id', 'id'], 'a', 'a', 's'],
];
const invalid = detail => { throw new Error('Delegation ' + detail); };
const sorted = values => values.map(value => JSON.stringify(value)).sort(), same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const quote = value => '"' + value.replaceAll('"', '""') + '"';
function sourceBodies() {
  const text = fs.readFileSync(path.join(__dirname, '../../migrations/' + MIGRATION), 'utf8').replaceAll('\r\n', '\n');
  if (text.includes('\r')) return invalid('migration source line endings invalid');
  const bodies = new Map();
  for (const match of text.matchAll(/CREATE FUNCTION public\.(canonical_enterprise_delegation_v1_\w+)\([\s\S]*?\bAS \$\$([\s\S]*?)\$\$;/g)) {
    if (bodies.has(match[1])) return invalid('duplicate function source'); bodies.set(match[1], match[2]);
  }
  if (bodies.size !== Object.keys(SIGNATURES).length) return invalid('function source inventory incomplete'); return bodies;
}
function verifyConstraints(rows, version) {
  const modern = version >= 180000, structural = rows.filter(row => row.contype !== 'n'), notNull = rows.filter(row => row.contype === 'n');
  if (rows.some(row => row.convalidated !== true || row.condeferrable !== false || row.condeferred !== false ||
    (modern ? row.conenforced !== true || row.conperiod !== false : row.conenforced !== null || row.conperiod !== null)) || structural.length !== CHECKS.length + 10 ||
    !same(sorted(structural.filter(row => row.contype === 'c').map(row => row.expression)), sorted(CHECKS)) ||
    !same(sorted(structural.filter(row => row.contype === 'p').map(row => row.columns)), sorted([PRIMARY])) ||
    !same(sorted(structural.filter(row => row.contype === 'u').map(row => row.columns)), sorted(UNIQUE)) ||
    !same(sorted(structural.filter(row => row.contype === 'f').map(row => [row.columns, row.target, row.target_columns, row.confupdtype, row.confdeltype, row.confmatchtype])), sorted(FOREIGN)) ||
    !same(sorted(notNull.map(row => row.columns)), sorted(modern ? COLUMNS.filter(column => column[2]).map(column => [column[0]]) : [])) ||
    notNull.some(row => row.expression !== null || row.target !== null || !same(row.target_columns, []))) return invalid('constraint definitions differ from reviewed contract');
}
async function grantAndVerify(client, runtimeRole) {
  const applied = (await client.query('SELECT EXISTS(SELECT 1 FROM public._migrations WHERE filename=$1) AS applied', [MIGRATION])).rows[0].applied;
  const relation = (await client.query('SELECT to_regclass($1) AS relation', ['public.' + TABLE])).rows[0].relation;
  const functions = (await client.query(`SELECT p.oid,p.proname,p.prosrc,p.prosecdef,p.provolatile,p.proconfig,p.pronargdefaults,p.proretset,p.prokind,p.proleakproof,p.proparallel,l.lanname,
    oidvectortypes(p.proargtypes) AS arguments,format_type(p.prorettype,NULL) AS return_type,pg_get_userbyid(p.proowner) AS owner,p.oid::regprocedure::TEXT AS identity
    FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'canonical_enterprise_delegation_v1_%'`)).rows;
  if (!applied && !relation && functions.length === 0) return;
  if (!applied || !relation) return invalid('migration authority incomplete');
  const qualified = 'public.' + TABLE, identity = (await client.query("SELECT current_user AS owner,current_setting('server_version_num') AS version")).rows[0], version = Number(identity.version);
  if (!Number.isInteger(version) || version < 100000) return invalid('catalogue version invalid');
  const owner = (await client.query(`SELECT pg_get_userbyid(relowner) AS owner,relkind,relpersistence,relispartition,relhassubclass,relrowsecurity,relforcerowsecurity,
    EXISTS(SELECT 1 FROM pg_inherits i WHERE i.inhrelid=c.oid) AS inherits FROM pg_class c WHERE oid=$1::regclass`, [qualified])).rows[0];
  if (!owner || owner.owner !== identity.owner || owner.owner === runtimeRole || owner.relkind !== 'r' || owner.relpersistence !== 'p' || owner.relispartition || owner.relhassubclass || owner.inherits || !owner.relrowsecurity || !owner.relforcerowsecurity) return invalid('table owner/RLS invalid');
  const columns = (await client.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_expression
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [qualified])).rows;
  if (!same(columns.map(row => [row.attname, row.type, row.attnotnull]), COLUMNS) || columns.some(row => row.default_expression !==
    (row.attname === 'id' ? 'gen_random_uuid()' : row.attname === 'recorded_at' ? 'clock_timestamp()' : null))) return invalid('columns/defaults differ from contract');
  const policies = (await client.query(`SELECT polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS using_expression,pg_get_expr(polwithcheck,polrelid) AS check_expression FROM pg_policy WHERE polrelid=$1::regclass`, [qualified])).rows;
  const expression = "((organization_id)::text = current_setting('northstar.enterprise_delegation_company_id'::text, true))";
  if (policies.length !== 1 || policies[0].polcmd !== '*' || !policies[0].polpermissive || String(policies[0].polroles) !== '0' || policies[0].using_expression !== expression || policies[0].check_expression !== expression) return invalid('tenant policy invalid');
  const constraints = (await client.query(`SELECT c.contype,c.convalidated,c.condeferrable,c.condeferred,(to_jsonb(c)->>'conenforced')::BOOLEAN AS conenforced,(to_jsonb(c)->>'conperiod')::BOOLEAN AS conperiod,
    pg_get_expr(c.conbin,c.conrelid) AS expression,c.confupdtype,c.confdeltype,c.confmatchtype,CASE WHEN c.contype='f' THEN c.confrelid::regclass::TEXT ELSE NULL END AS target,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.conkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns,
    ARRAY(SELECT a.attname::TEXT FROM unnest(c.confkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.ordinal) AS target_columns
    FROM pg_constraint c WHERE c.conrelid=$1::regclass`, [qualified])).rows;
  verifyConstraints(constraints, version);
  const indexes = (await client.query(`SELECT i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indisprimary,i.indnkeyatts,i.indnatts,i.indnullsnotdistinct,
    i.indoption::SMALLINT[] AS options,pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions,am.amname,
    (SELECT bool_and(n=0) FROM unnest(i.indcollation)t(n)) AS default_collations,
    ARRAY(SELECT opc.opcname::TEXT FROM unnest(i.indclass) WITH ORDINALITY k(n,ordinal) JOIN pg_opclass opc ON opc.oid=k.n ORDER BY k.ordinal) AS classes,
    ARRAY(SELECT a.attname::TEXT FROM unnest(i.indkey) WITH ORDINALITY k(n,ordinal) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n ORDER BY k.ordinal) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam WHERE i.indrelid=$1::regclass`, [qualified])).rows;
  const index = (names, unique, primary, descending = false) => [names, unique, primary, names.length, names.length, false, names.map((_name, i) => descending && i === names.length - 1 ? 3 : 0), null, null, 'btree', names.map(name => COLUMNS.find(column => column[0] === name)[1] === 'uuid' ? 'uuid_ops' : 'int4_ops'), true];
  const expectedIndexes = [index(PRIMARY, true, true), ...UNIQUE.map(names => index(names, true, false)), index(PRIMARY, false, false, true)];
  const tuple = row => [row.columns, row.indisunique, row.indisprimary, row.indnkeyatts, row.indnatts, row.indnullsnotdistinct, row.options, row.predicate, row.expressions, row.amname, row.classes, row.default_collations];
  if (indexes.some(row => !row.indisvalid || !row.indisready || !row.indislive) || !same(sorted(indexes.map(tuple)), sorted(expectedIndexes))) return invalid('index definitions differ from contract');
  const triggers = (await client.query(`SELECT tgname,tgtype,tgenabled,tgfoid::regproc::TEXT AS function,tgnargs,tgqual,tgdeferrable,tginitdeferred,tgoldtable,tgnewtable FROM pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal`, [qualified])).rows;
  const trigger = (name, type, fn) => [name, type, 'O', fn, 0, null, false, false, null, null];
  if (!same(sorted(triggers.map(row => [row.tgname, row.tgtype, row.tgenabled, row.function, row.tgnargs, row.tgqual, row.tgdeferrable, row.tginitdeferred, row.tgoldtable, row.tgnewtable])),
    sorted([trigger(TABLE + '_immutable', 58, PREFIX + 'immutable'), trigger(PREFIX + 'assignment_fence', 5, 'canonical_enterprise_assignment_v1_touch')]))) return invalid('trigger definitions differ from contract');
  await client.query(`REVOKE ALL ON TABLE ${qualified} FROM PUBLIC, ${quote(runtimeRole)}`);
  const acl = (await client.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime,has_table_privilege('public',$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS public", [runtimeRole, qualified])).rows[0];
  if (acl.runtime || acl.public) return invalid('storage grants not withheld');
  const bodies = sourceBodies(); if (functions.length !== bodies.size) return invalid('function catalogue incomplete');
  for (const row of functions) {
    const name = row.proname.slice(PREFIX.length), immutable = ['person', 'proposal', 'revision', 'columns'].includes(name), sql = ['person', 'revision', 'columns', 'projection'].includes(name);
    if (!bodies.has(row.proname) || row.prosrc.replaceAll('\r\n', '\n') !== bodies.get(row.proname) || row.owner !== identity.owner ||
      row.arguments.replace(/\s/g, '') !== SIGNATURES[name].replace(/\s/g, '') || row.return_type !== (immutable ? 'boolean' : name === 'immutable' ? 'trigger' : 'jsonb') ||
      row.prosecdef !== ENTRIES.has(name) || row.provolatile !== (immutable ? 'i' : name === 'projection' ? 's' : 'v') || row.pronargdefaults !== 0 || row.proretset ||
      row.prokind !== 'f' || row.proleakproof || row.proparallel !== 'u' || row.lanname !== (sql ? 'sql' : 'plpgsql') || !same(row.proconfig, ['search_path=pg_catalog, public, pg_temp'])) return invalid('function definition differs from reviewed source');
    await client.query(`REVOKE ALL ON FUNCTION ${row.identity} FROM PUBLIC, ${quote(runtimeRole)}`);
    if (ENTRIES.has(name)) await client.query(`GRANT EXECUTE ON FUNCTION ${row.identity} TO ${quote(runtimeRole)}`);
    const access = (await client.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') AS runtime,has_function_privilege('public',$2::oid,'EXECUTE') AS public", [runtimeRole, row.oid])).rows[0];
    if (access.runtime !== ENTRIES.has(name) || access.public) return invalid('function grants invalid');
  }
}
module.exports = { grantAndVerify, verifyConstraints };
