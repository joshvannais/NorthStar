/**
 * PostgreSQL lifecycle and migration authority.
 *
 * A configured database is either fully migrated and ready or unavailable.
 * Authenticated/account traffic never falls back to files or process memory.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DEFAULT_MIGRATIONS_DIRECTORY = path.join(__dirname, '..', 'migrations');
const MIGRATION_LOCK_KEY = '5643944089238424905';
const MIGRATION_FILENAME = /^(\d{3})_[a-z0-9_]+\.sql$/;
const RUNTIME_SEARCH_PATH = 'public, pg_catalog, pg_temp';
const PROTECTED_LEGACY_MIGRATION_CHECKSUMS = Object.freeze({
  '001_initial_schema.sql': '74ee47a852a376c3f5f8b2a5bf24579d24eb6a20dc8284e8b233a0159e858c14',
  '002_seed_data.sql': '370b2b2cd466817724f4788e104adef3f93d3d8a02bd877f252d1e3d6f588cd5',
  '003_voice_sessions.sql': '535a47115df60e96a7d18d8b7c557b378aa18391a19eb658750f86faa18d1e1f',
  '004_canonical_persistence_v2.sql': '097f398d0bf37982947d35b04890c396dee2d84ce8acdb34fa5434e13ba1263a',
  '005_canonical_organization_authority.sql': 'b45c61d2da94d6aba753d3d2bbd1ebf657af4626ff1bcbabd2e45434e0e529f6',
  '006_canonical_voice_sessions.sql': 'acde20fd0cfa4ef8e8899f036cac4dd82d9052c12c50cec28014c2ac3cc0daf7',
  '007_canonical_tax_authority.sql': 'c1838c6ea7cd83d12d2b9c3f9bf7740f0c5344d21f06873968527ad1318ac5a0',
  '008_canonical_demo_authority.sql': 'a71a0c49be60943ee52e041139c9db3b64c64cbeaf4449dec46571c721fbd1e0',
  '009_canonical_voice_provider_identity.sql': 'a521efdcf96cd90d11e505018f034fd2b93a4998da97823491b5195aa78aef98',
});

let pool = null;
let dbAvailable = false;
let readinessFailure = null;
const protectedRuntimePools = new WeakSet();

async function enforceRuntimeSessionPolicy(client) {
  const state = (await client.query(
    `WITH pinned AS MATERIALIZED (
       SELECT pg_catalog.set_config('search_path', $1, false) AS applied_search_path
     )
     SELECT pg_catalog.current_setting('session_replication_role') AS replication_role,
            pg_catalog.current_setting('search_path') AS search_path
       FROM pinned`,
    [RUNTIME_SEARCH_PATH]
  )).rows[0];
  if (!state || state.replication_role !== 'origin') {
    throw new Error('Runtime database session is not in origin replication mode');
  }
  if (state.search_path !== RUNTIME_SEARCH_PATH) {
    throw new Error('Runtime database session search path verification failed');
  }
}

function protectRuntimePool(runtimePool) {
  if (protectedRuntimePools.has(runtimePool)) return runtimePool;
  if (!runtimePool || typeof runtimePool.connect !== 'function') {
    throw new Error('Runtime database pool is invalid');
  }
  if (runtimePool.totalCount !== 0) {
    throw new Error('Runtime database pool must be protected before its first connection');
  }

  const connect = runtimePool.connect.bind(runtimePool);
  runtimePool.connect = function connectWithRuntimePolicy(callback) {
    if (typeof callback === 'function') {
      return connect((error, client, release) => {
        if (error) return callback(error);
        enforceRuntimeSessionPolicy(client).then(
          () => callback(undefined, client, release),
          policyError => {
            release(policyError);
            callback(policyError);
          }
        );
      });
    }
    return connect().then(async client => {
      try {
        await enforceRuntimeSessionPolicy(client);
        return client;
      } catch (error) {
        client.release(error);
        throw error;
      }
    });
  };
  protectedRuntimePools.add(runtimePool);
  return runtimePool;
}

function createPool(connectionString, maximumConnections, options = {}) {
  const poolOptions = {
    connectionString,
    ssl: connectionString.includes('railway') ? { rejectUnauthorized: false } : false,
    max: maximumConnections,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
  };
  if (options.runtime === true) poolOptions.onConnect = enforceRuntimeSessionPolicy;
  const createdPool = new Pool(poolOptions);
  return options.runtime === true ? protectRuntimePool(createdPool) : createdPool;
}

function getPool() {
  if (pool) return pool;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return null;

  pool = createPool(connectionString, parseInt(process.env.DB_POOL_MAX || '20', 10), {
    runtime: true,
  });
  pool.on('error', (error) => {
    dbAvailable = false;
    readinessFailure = 'postgres_pool_error';
    console.error('[DB] Pool error:', error.message);
  });
  return pool;
}

function checksum(contents) {
  return crypto.createHash('sha256').update(contents).digest('hex');
}

function canonicalizeMigrationChecksumBytes(contents) {
  if (!Buffer.isBuffer(contents)) throw new TypeError('Migration checksum input must be a Buffer');

  let crlfCount = 0;
  let lfCount = 0;
  for (let index = 0; index < contents.length; index += 1) {
    if (contents[index] === 0x0d) {
      if (contents[index + 1] !== 0x0a) {
        throw new Error('Migration contains a lone carriage return');
      }
      crlfCount += 1;
      index += 1;
    } else if (contents[index] === 0x0a) {
      lfCount += 1;
    }
  }

  if (crlfCount > 0 && lfCount > 0) {
    throw new Error('Migration contains mixed line endings');
  }
  if (crlfCount === 0) return contents;

  const canonical = Buffer.allocUnsafe(contents.length - crlfCount);
  let target = 0;
  for (let source = 0; source < contents.length; source += 1) {
    if (contents[source] === 0x0d) {
      canonical[target] = 0x0a;
      target += 1;
      source += 1;
    } else {
      canonical[target] = contents[source];
      target += 1;
    }
  }
  return canonical;
}

function dollarQuoteAt(sql, offset) {
  if (sql[offset] !== '$') return null;
  const match = sql.slice(offset).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
  return match ? match[0] : null;
}

function scanTopLevelStatements(sql) {
  const statements = [];
  let tokens = [];
  let index = 0;

  function addToken(value, start, end) {
    tokens.push({ value, start, end });
  }

  while (index < sql.length) {
    const character = sql[index];

    if ((index === 0 && character === '\uFEFF') || /\s/.test(character)) {
      index += 1;
      continue;
    }

    if (character === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index + 2);
      index = newline === -1 ? sql.length : newline + 1;
      continue;
    }

    if (character === '/' && sql[index + 1] === '*') {
      let depth = 1;
      const start = index;
      index += 2;
      while (index < sql.length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      if (depth !== 0) throw new Error(`Unterminated SQL block comment at offset ${start}`);
      continue;
    }

    if (character === "'") {
      const start = index;
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
        } else if (sql[index] === '\\') {
          index += Math.min(2, sql.length - index);
        } else if (sql[index] === "'") {
          index += 1;
          closed = true;
          break;
        } else {
          index += 1;
        }
      }
      if (!closed) throw new Error(`Unterminated SQL string at offset ${start}`);
      addToken('<string>', start, index);
      continue;
    }

    if (character === '"') {
      const start = index;
      index += 1;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') {
          index += 2;
        } else if (sql[index] === '"') {
          index += 1;
          closed = true;
          break;
        } else {
          index += 1;
        }
      }
      if (!closed) throw new Error(`Unterminated SQL identifier at offset ${start}`);
      addToken('<identifier>', start, index);
      continue;
    }

    const dollarQuote = dollarQuoteAt(sql, index);
    if (dollarQuote) {
      const start = index;
      const closing = sql.indexOf(dollarQuote, index + dollarQuote.length);
      if (closing === -1) throw new Error(`Unterminated SQL dollar quote at offset ${start}`);
      index = closing + dollarQuote.length;
      addToken('<dollar-quote>', start, index);
      continue;
    }

    if (character === ';') {
      if (tokens.length > 0) {
        statements.push({
          start: tokens[0].start,
          end: index + 1,
          terminated: true,
          tokens: tokens.map(token => token.value),
        });
        tokens = [];
      }
      index += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(character)) {
      const start = index;
      index += 1;
      while (index < sql.length && /[A-Za-z0-9_$]/.test(sql[index])) index += 1;
      addToken(sql.slice(start, index).toUpperCase(), start, index);
      continue;
    }

    addToken(character, index, index + 1);
    index += 1;
  }

  if (tokens.length > 0) {
    statements.push({
      start: tokens[0].start,
      end: sql.length,
      terminated: false,
      tokens: tokens.map(token => token.value),
    });
  }
  return statements;
}

function isExactStatement(statement, keyword) {
  return Boolean(statement && statement.terminated &&
    statement.tokens.length === 1 && statement.tokens[0] === keyword);
}

function isTransactionControl(statement) {
  const first = statement && statement.tokens[0];
  if (['BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE'].includes(first)) {
    return true;
  }
  return first === 'PREPARE' && statement.tokens[1] === 'TRANSACTION' ||
    first === 'SET' && statement.tokens[1] === 'TRANSACTION';
}

function stripOuterTransaction(sql) {
  const source = String(sql);
  const statements = scanTopLevelStatements(source);
  const first = statements[0];
  const last = statements[statements.length - 1];
  const beginsTransaction = isExactStatement(first, 'BEGIN');
  const commitsTransaction = isExactStatement(last, 'COMMIT');

  if (beginsTransaction !== commitsTransaction) {
    throw new Error('Migration has an incomplete outer transaction envelope');
  }

  let body = source;
  let bodyStatements = statements;
  if (beginsTransaction) {
    if (statements.length < 2) throw new Error('Migration transaction envelope has no body');
    body = source.slice(0, first.start) + source.slice(first.end, last.start) + source.slice(last.end);
    bodyStatements = statements.slice(1, -1);
  }

  if (bodyStatements.some(isTransactionControl)) {
    throw new Error('Migration body contains top-level transaction control');
  }

  return {
    hadOuterTransaction: beginsTransaction,
    sql: body.replace(/^\uFEFF/, ''),
  };
}

function loadMigrations(migrationsDirectory) {
  if (!fs.existsSync(migrationsDirectory)) throw new Error('migrations directory is required');
  const files = fs.readdirSync(migrationsDirectory).filter(file => file.endsWith('.sql')).sort();
  const identities = new Set();

  return files.map(file => {
    const match = file.match(MIGRATION_FILENAME);
    if (!match) throw new Error(`Invalid migration filename: ${file}`);
    if (identities.has(match[1])) throw new Error(`Duplicate migration identity: ${match[1]}`);
    identities.add(match[1]);

    const runtimeContents = fs.readFileSync(path.join(migrationsDirectory, file));
    let contents;
    try {
      contents = canonicalizeMigrationChecksumBytes(runtimeContents);
    } catch (_) {
      throw new Error(`Migration has unsupported line endings: ${file}`);
    }
    const digest = checksum(contents);
    const legacyDigest = PROTECTED_LEGACY_MIGRATION_CHECKSUMS[file];
    if (legacyDigest && digest !== legacyDigest) {
      throw new Error(`Protected legacy migration checksum mismatch: ${file}`);
    }

    const prepared = stripOuterTransaction(contents.toString('utf8'));
    if (legacyDigest && !prepared.hadOuterTransaction) {
      throw new Error(`Protected legacy migration envelope missing: ${file}`);
    }
    if (!legacyDigest && prepared.hadOuterTransaction) {
      throw new Error(`Migration must rely on the production transaction owner: ${file}`);
    }
    return { digest, file, sql: prepared.sql };
  });
}

const CANONICAL_LEDGER_COLUMNS = Object.freeze([
  {
    ordinal_position: 1,
    column_name: 'id',
    data_type: 'integer',
    is_nullable: 'NO',
    column_default: "nextval('_migrations_id_seq'::regclass)",
  },
  {
    ordinal_position: 2,
    column_name: 'filename',
    data_type: 'character varying(255)',
    is_nullable: 'NO',
    column_default: '',
  },
  {
    ordinal_position: 3,
    column_name: 'checksum',
    data_type: 'character(64)',
    is_nullable: 'YES',
    column_default: '',
  },
  {
    ordinal_position: 4,
    column_name: 'applied_at',
    data_type: 'timestamp with time zone',
    is_nullable: 'NO',
    column_default: 'now()',
  },
]);

const CANONICAL_LEDGER_CONSTRAINTS = Object.freeze([
  { conname: '_migrations_applied_at_not_null', contype: 'n', definition: 'NOT NULL applied_at', condeferrable: false, condeferred: false, convalidated: true, backing_index: '' },
  { conname: '_migrations_filename_key', contype: 'u', definition: 'UNIQUE (filename)', condeferrable: false, condeferred: false, convalidated: true, backing_index: '_migrations_filename_key' },
  { conname: '_migrations_filename_not_null', contype: 'n', definition: 'NOT NULL filename', condeferrable: false, condeferred: false, convalidated: true, backing_index: '' },
  { conname: '_migrations_id_not_null', contype: 'n', definition: 'NOT NULL id', condeferrable: false, condeferred: false, convalidated: true, backing_index: '' },
  { conname: '_migrations_pkey', contype: 'p', definition: 'PRIMARY KEY (id)', condeferrable: false, condeferred: false, convalidated: true, backing_index: '_migrations_pkey' },
]);

const CANONICAL_LEDGER_INDEXES = Object.freeze([
  {
    indexname: '_migrations_filename_key',
    indexdef: 'CREATE UNIQUE INDEX _migrations_filename_key ON public._migrations USING btree (filename)',
    indisunique: true,
    indisprimary: false,
    indisvalid: true,
    indisready: true,
    owning_constraint: '_migrations_filename_key',
  },
  {
    indexname: '_migrations_pkey',
    indexdef: 'CREATE UNIQUE INDEX _migrations_pkey ON public._migrations USING btree (id)',
    indisunique: true,
    indisprimary: true,
    indisvalid: true,
    indisready: true,
    owning_constraint: '_migrations_pkey',
  },
]);

function rowsEqual(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

async function inspectMigrationLedger(client) {
  const relation = await client.query(`
    SELECT class.relkind, class.relpersistence, class.relispartition,
           class.relrowsecurity, class.relforcerowsecurity
      FROM pg_class class
      JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
     WHERE namespace.nspname = 'public' AND class.relname = '_migrations'
  `);
  if (relation.rows.length === 0) return null;
  if (relation.rows.length !== 1) throw new Error('Unsupported _migrations relation identity');

  const columns = await client.query(`
    SELECT attribute.attnum::int AS ordinal_position,
           attribute.attname AS column_name,
           format_type(attribute.atttypid, attribute.atttypmod) AS data_type,
           CASE WHEN attribute.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
           COALESCE(pg_get_expr(default_value.adbin, default_value.adrelid), '') AS column_default
      FROM pg_attribute attribute
      LEFT JOIN pg_attrdef default_value
        ON default_value.adrelid = attribute.attrelid
       AND default_value.adnum = attribute.attnum
     WHERE attribute.attrelid = 'public._migrations'::regclass
       AND attribute.attnum > 0
       AND NOT attribute.attisdropped
     ORDER BY attribute.attnum
  `);
  const constraints = await client.query(`
    SELECT constraint_record.conname,
           constraint_record.contype,
           pg_get_constraintdef(constraint_record.oid) AS definition,
           constraint_record.condeferrable,
           constraint_record.condeferred,
           constraint_record.convalidated,
           CASE WHEN constraint_record.conindid = 0 THEN ''
                ELSE constraint_record.conindid::regclass::text END AS backing_index
      FROM pg_constraint constraint_record
     WHERE constraint_record.conrelid = 'public._migrations'::regclass
     ORDER BY constraint_record.conname
  `);
  const indexes = await client.query(`
    SELECT indexes.indexname, indexes.indexdef,
           index_record.indisunique, index_record.indisprimary,
           index_record.indisvalid, index_record.indisready,
           COALESCE(owner_constraint.conname, '') AS owning_constraint
      FROM pg_indexes indexes
      JOIN pg_class index_class ON index_class.relname = indexes.indexname
      JOIN pg_namespace index_namespace
        ON index_namespace.oid = index_class.relnamespace
       AND index_namespace.nspname = indexes.schemaname
      JOIN pg_index index_record ON index_record.indexrelid = index_class.oid
      LEFT JOIN pg_constraint owner_constraint
        ON owner_constraint.conindid = index_class.oid
       AND owner_constraint.conrelid = index_record.indrelid
       AND owner_constraint.contype IN ('p', 'u')
     WHERE indexes.schemaname = 'public' AND indexes.tablename = '_migrations'
     ORDER BY indexes.indexname
  `);
  const sequence = await client.query(`
    SELECT sequence_namespace.nspname AS sequence_schema,
           sequence_class.relname AS sequence_name,
           attribute.attname AS owned_column,
           dependency.deptype AS dependency_type,
           format_type(sequence.seqtypid, NULL) AS data_type,
           sequence.seqstart::text AS start_value,
           sequence.seqincrement::text AS increment_by,
           sequence.seqmin::text AS minimum_value,
           sequence.seqmax::text AS maximum_value,
           sequence.seqcache::text AS cache_size,
           sequence.seqcycle AS cycles
      FROM pg_class sequence_class
      JOIN pg_namespace sequence_namespace ON sequence_namespace.oid = sequence_class.relnamespace
      JOIN pg_sequence sequence ON sequence.seqrelid = sequence_class.oid
      JOIN pg_depend dependency
        ON dependency.classid = 'pg_class'::regclass
       AND dependency.objid = sequence_class.oid
       AND dependency.refclassid = 'pg_class'::regclass
       AND dependency.refobjid = 'public._migrations'::regclass
       AND dependency.deptype IN ('a', 'i')
      JOIN pg_attribute attribute
        ON attribute.attrelid = dependency.refobjid
       AND attribute.attnum = dependency.refobjsubid
     ORDER BY sequence_schema, sequence_name
  `);
  return {
    relation: relation.rows[0],
    columns: columns.rows,
    constraints: constraints.rows,
    indexes: indexes.rows,
    sequence: sequence.rows,
  };
}

function isCanonicalMigrationLedger(ledger) {
  // PostgreSQL 18 reports NOT NULL constraints through pg_constraint while
  // PostgreSQL 17 and earlier expose the same canonical property only through
  // pg_attribute.attnotnull. The column comparison remains authoritative for
  // nullability, so both catalog representations are the same ledger shape.
  const canonicalConstraints = ledger && (
    rowsEqual(ledger.constraints, CANONICAL_LEDGER_CONSTRAINTS) ||
    rowsEqual(
      ledger.constraints,
      CANONICAL_LEDGER_CONSTRAINTS.filter(constraint => constraint.contype !== 'n')
    )
  );
  return ledger &&
    rowsEqual(ledger.relation, {
      relkind: 'r',
      relpersistence: 'p',
      relispartition: false,
      relrowsecurity: false,
      relforcerowsecurity: false,
    }) &&
    rowsEqual(ledger.columns, CANONICAL_LEDGER_COLUMNS) &&
    canonicalConstraints &&
    rowsEqual(ledger.indexes, CANONICAL_LEDGER_INDEXES) &&
    rowsEqual(ledger.sequence, [{
      sequence_schema: 'public',
      sequence_name: '_migrations_id_seq',
      owned_column: 'id',
      dependency_type: 'a',
      data_type: 'integer',
      start_value: '1',
      increment_by: '1',
      minimum_value: '1',
      maximum_value: '2147483647',
      cache_size: '1',
      cycles: false,
    }]);
}

function validateSupportedLegacyLedger(ledger) {
  if (!ledger || !rowsEqual(ledger.relation, {
    relkind: 'r',
    relpersistence: 'p',
    relispartition: false,
    relrowsecurity: false,
    relforcerowsecurity: false,
  })) {
    throw new Error('Unsupported _migrations relation shape');
  }

  const columns = new Map(ledger.columns.map(column => [column.column_name, column]));
  const allowedNames = new Set(['id', 'filename', 'checksum', 'applied_at']);
  if (columns.size !== ledger.columns.length || ledger.columns.some(column => !allowedNames.has(column.column_name)) ||
      !columns.has('id') || !columns.has('filename') || !columns.has('applied_at')) {
    throw new Error('Unsupported _migrations column shape');
  }
  const id = columns.get('id');
  const filename = columns.get('filename');
  const checksumColumn = columns.get('checksum');
  const appliedAt = columns.get('applied_at');
  if (id.data_type !== 'integer' || id.is_nullable !== 'NO' ||
      id.column_default !== "nextval('_migrations_id_seq'::regclass)" ||
      filename.data_type !== 'character varying(255)' || filename.is_nullable !== 'NO' || filename.column_default !== '' ||
      (checksumColumn && (checksumColumn.data_type !== 'character(64)' ||
        checksumColumn.is_nullable !== 'YES' || checksumColumn.column_default !== '')) ||
      !['timestamp without time zone', 'timestamp with time zone'].includes(appliedAt.data_type) ||
      !['YES', 'NO'].includes(appliedAt.is_nullable) ||
      !['', 'now()'].includes(appliedAt.column_default)) {
    throw new Error('Unsupported _migrations column definition');
  }

  const keyedConstraints = ledger.constraints.filter(constraint => constraint.contype !== 'n');
  if (!rowsEqual(keyedConstraints, [
    { conname: '_migrations_filename_key', contype: 'u', definition: 'UNIQUE (filename)', condeferrable: false, condeferred: false, convalidated: true, backing_index: '_migrations_filename_key' },
    { conname: '_migrations_pkey', contype: 'p', definition: 'PRIMARY KEY (id)', condeferrable: false, condeferred: false, convalidated: true, backing_index: '_migrations_pkey' },
  ]) || ledger.constraints.some(constraint => !['n', 'p', 'u'].includes(constraint.contype))) {
    throw new Error('Unsupported _migrations constraint shape');
  }
  if (!rowsEqual(ledger.indexes, CANONICAL_LEDGER_INDEXES) || !rowsEqual(ledger.sequence, [{
    sequence_schema: 'public',
    sequence_name: '_migrations_id_seq',
    owned_column: 'id',
    dependency_type: 'a',
    data_type: 'integer',
    start_value: '1',
    increment_by: '1',
    minimum_value: '1',
    maximum_value: '2147483647',
    cache_size: '1',
    cycles: false,
  }])) {
    throw new Error('Unsupported _migrations index or sequence ownership');
  }
}

async function assertLedgerRebuildHasNoUnsupportedDependencies(client) {
  const metadata = await client.query(`
    SELECT
      (table_class.relowner = (current_user::regrole)::oid) AS table_owner_is_current,
      (table_class.relacl IS NULL) AS table_acl_is_default,
      (obj_description(table_class.oid, 'pg_class') IS NULL) AS table_comment_is_empty,
      (table_class.reloptions IS NULL) AS table_options_are_default,
      (table_class.reltablespace = 0) AS table_tablespace_is_default,
      (table_class.relreplident = 'd') AS table_replica_identity_is_default,
      (table_access_method.amname = 'heap') AS table_access_method_is_default,
      (sequence_class.relowner = (current_user::regrole)::oid) AS sequence_owner_is_current,
      (sequence_class.relacl IS NULL) AS sequence_acl_is_default,
      (obj_description(sequence_class.oid, 'pg_class') IS NULL) AS sequence_comment_is_empty,
      (sequence_class.reloptions IS NULL) AS sequence_options_are_default,
      (sequence_class.reltablespace = 0) AS sequence_tablespace_is_default,
      (SELECT count(*)::int
         FROM pg_attribute attribute
         JOIN pg_type attribute_type ON attribute_type.oid = attribute.atttypid
        WHERE attribute.attrelid = table_class.oid
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND (attribute.attacl IS NOT NULL
            OR attribute.attoptions IS NOT NULL
            OR attribute.attfdwoptions IS NOT NULL
            OR attribute.attstattarget <> -1
            OR attribute.attidentity <> ''
            OR attribute.attgenerated <> ''
            OR attribute.attstorage <> attribute_type.typstorage
            OR COALESCE(attribute.attcompression::text, '') <> ''
            OR attribute.attcollation <> attribute_type.typcollation
            OR col_description(table_class.oid, attribute.attnum) IS NOT NULL)) AS noncanonical_column_metadata,
      (SELECT count(*)::int FROM pg_seclabel security_label
        WHERE (security_label.classoid = 'pg_class'::regclass
          AND security_label.objoid IN (table_class.oid, sequence_class.oid))) AS security_labels,
      (SELECT count(*)::int FROM pg_statistic_ext
        WHERE stxrelid = table_class.oid) AS extended_statistics,
      (SELECT count(*)::int FROM pg_inherits
        WHERE inhrelid = table_class.oid OR inhparent = table_class.oid) AS inheritance_links,
      (SELECT count(*)::int FROM pg_rewrite
        WHERE ev_class = table_class.oid) AS rules,
      (SELECT count(*)::int FROM pg_publication_rel
        WHERE prrelid = table_class.oid) AS publication_memberships
      FROM pg_class table_class
      JOIN pg_namespace table_namespace ON table_namespace.oid = table_class.relnamespace
      JOIN pg_am table_access_method ON table_access_method.oid = table_class.relam
      JOIN pg_class sequence_class ON sequence_class.oid = 'public._migrations_id_seq'::regclass
     WHERE table_namespace.nspname = 'public' AND table_class.relname = '_migrations'
  `);
  const expectedMetadata = {
    table_owner_is_current: true,
    table_acl_is_default: true,
    table_comment_is_empty: true,
    table_options_are_default: true,
    table_tablespace_is_default: true,
    table_replica_identity_is_default: true,
    table_access_method_is_default: true,
    sequence_owner_is_current: true,
    sequence_acl_is_default: true,
    sequence_comment_is_empty: true,
    sequence_options_are_default: true,
    sequence_tablespace_is_default: true,
    noncanonical_column_metadata: 0,
    security_labels: 0,
    extended_statistics: 0,
    inheritance_links: 0,
    rules: 0,
    publication_memberships: 0,
  };
  if (!rowsEqual(metadata.rows[0], expectedMetadata)) {
    throw new Error('Unsupported _migrations rebuild metadata');
  }

  const dependencies = await client.query(`
    SELECT
      (SELECT count(*)::int FROM pg_trigger
        WHERE tgrelid = 'public._migrations'::regclass AND NOT tgisinternal) AS triggers,
      (SELECT count(*)::int FROM pg_constraint
        WHERE confrelid = 'public._migrations'::regclass) AS referencing_constraints,
      (SELECT count(DISTINCT dependent_class.oid)::int
         FROM pg_depend dependency
         JOIN pg_rewrite rewrite_rule
           ON rewrite_rule.oid = dependency.objid
          AND dependency.classid = 'pg_rewrite'::regclass
         JOIN pg_class dependent_class ON dependent_class.oid = rewrite_rule.ev_class
        WHERE dependency.refobjid = 'public._migrations'::regclass
          AND dependent_class.oid <> 'public._migrations'::regclass) AS dependent_views,
      (SELECT count(*)::int FROM pg_policy
        WHERE polrelid = 'public._migrations'::regclass) AS policies
  `);
  if (Object.values(dependencies.rows[0]).some(count => count !== 0)) {
    throw new Error('Unsupported _migrations rebuild dependency');
  }
  const temporaryName = await client.query(
    "SELECT to_regclass('public._migrations__canonical_rebuild') AS relation"
  );
  if (temporaryName.rows[0].relation !== null) {
    throw new Error('Reserved migration-ledger rebuild relation already exists');
  }
}

async function createCanonicalMigrationLedger(client) {
  await client.query(`
    CREATE TABLE public._migrations (
      id SERIAL PRIMARY KEY,
      filename VARCHAR(255) UNIQUE NOT NULL,
      checksum CHAR(64),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function assertMigrationLedgerCatalogCommentsAbsent(client) {
  const comments = await client.query(`
    SELECT
      (SELECT count(*)::int
         FROM pg_constraint constraint_record
        WHERE constraint_record.conrelid = 'public._migrations'::regclass
          AND obj_description(constraint_record.oid, 'pg_constraint') IS NOT NULL) AS constraint_comments,
      (SELECT count(*)::int
         FROM pg_index index_record
        WHERE index_record.indrelid = 'public._migrations'::regclass
          AND obj_description(index_record.indexrelid, 'pg_class') IS NOT NULL) AS index_comments
  `);
  if (comments.rows[0].constraint_comments !== 0 || comments.rows[0].index_comments !== 0) {
    throw new Error('Unsupported _migrations catalog comments');
  }
}

async function readMigrationLedgerSequencePosition(client) {
  const state = (await client.query(`
    SELECT last_value::text AS last_value, is_called
      FROM public._migrations_id_seq
  `)).rows[0];
  const maximumId = (await client.query(
    'SELECT COALESCE(MAX(id), 0)::text AS maximum_id FROM public._migrations'
  )).rows[0].maximum_id;
  const lastValue = BigInt(state.last_value);
  const maximum = BigInt(maximumId);
  const nextValue = state.is_called ? lastValue + 1n : lastValue;
  return { isCalled: state.is_called, lastValue, maximum, nextValue };
}

async function normalizeMigrationLedger(client) {
  let ledger = await inspectMigrationLedger(client);
  if (!ledger) {
    await createCanonicalMigrationLedger(client);
    await assertMigrationLedgerCatalogCommentsAbsent(client);
    return;
  }

  await client.query('LOCK TABLE public._migrations IN ACCESS EXCLUSIVE MODE');
  ledger = await inspectMigrationLedger(client);
  await assertMigrationLedgerCatalogCommentsAbsent(client);
  const canonicalShape = isCanonicalMigrationLedger(ledger);
  if (!canonicalShape) validateSupportedLegacyLedger(ledger);
  const sequencePosition = await readMigrationLedgerSequencePosition(client);
  if (sequencePosition.maximum >= 2147483647n || sequencePosition.nextValue > 2147483647n) {
    throw new Error('Unsupported _migrations sequence state');
  }
  if (canonicalShape && sequencePosition.nextValue > sequencePosition.maximum) return;

  await assertLedgerRebuildHasNoUnsupportedDependencies(client);
  let preservedLastValue = sequencePosition.lastValue;
  let preservedIsCalled = sequencePosition.isCalled;
  const priorNextValue = preservedIsCalled ? preservedLastValue + 1n : preservedLastValue;
  if (priorNextValue <= sequencePosition.maximum) {
    preservedLastValue = sequencePosition.maximum + 1n;
    preservedIsCalled = false;
  }
  if (preservedLastValue < 1n || preservedLastValue > 2147483647n) {
    throw new Error('Unsupported _migrations sequence state');
  }

  const checksumExpression = ledger.columns.some(column => column.column_name === 'checksum')
    ? 'checksum'
    : 'NULL::CHAR(64)';
  const appliedAtType = ledger.columns.find(column => column.column_name === 'applied_at').data_type;
  const appliedAtExpression = appliedAtType === 'timestamp without time zone'
    ? "applied_at AT TIME ZONE current_setting('TimeZone')"
    : 'applied_at';

  await client.query(`
    CREATE TABLE public._migrations__canonical_rebuild (
      id SERIAL PRIMARY KEY,
      filename VARCHAR(255) UNIQUE NOT NULL,
      checksum CHAR(64),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`
    INSERT INTO public._migrations__canonical_rebuild (id, filename, checksum, applied_at)
    SELECT id, filename, ${checksumExpression},
           COALESCE(${appliedAtExpression}, '-infinity'::timestamptz)
      FROM public._migrations
     ORDER BY id
  `);
  await client.query('DROP TABLE public._migrations');
  await client.query('ALTER TABLE public._migrations__canonical_rebuild RENAME TO _migrations');
  await client.query(`
    ALTER TABLE public._migrations
      RENAME CONSTRAINT _migrations__canonical_rebuild_pkey TO _migrations_pkey
  `);
  await client.query(`
    ALTER TABLE public._migrations
      RENAME CONSTRAINT _migrations__canonical_rebuild_filename_key TO _migrations_filename_key
  `);
  await client.query(`
    ALTER TABLE public._migrations
      RENAME CONSTRAINT _migrations__canonical_rebuild_id_not_null TO _migrations_id_not_null
  `);
  await client.query(`
    ALTER TABLE public._migrations
      RENAME CONSTRAINT _migrations__canonical_rebuild_filename_not_null TO _migrations_filename_not_null
  `);
  await client.query(`
    ALTER TABLE public._migrations
      RENAME CONSTRAINT _migrations__canonical_rebuild_applied_at_not_null TO _migrations_applied_at_not_null
  `);
  await client.query(`
    ALTER SEQUENCE public._migrations__canonical_rebuild_id_seq RENAME TO _migrations_id_seq
  `);
  await client.query(
    "SELECT setval('public._migrations_id_seq'::regclass, $1::bigint, $2::boolean)",
    [preservedLastValue.toString(), preservedIsCalled]
  );

  ledger = await inspectMigrationLedger(client);
  if (!isCanonicalMigrationLedger(ledger)) {
    throw new Error('Canonical _migrations rebuild verification failed');
  }
}

async function readDatabaseRoleIdentity(client) {
  return (await client.query(`
    SELECT current_user::text AS current_user,
           session_user::text AS session_user,
           current_database() AS database_name,
           pg_catalog.pg_get_userbyid(database_record.datdba) AS database_owner,
           (SELECT system_identifier::text
              FROM pg_catalog.pg_control_system()) AS system_identifier,
           role_record.rolsuper,
           role_record.rolinherit,
           role_record.rolcreaterole,
           role_record.rolcreatedb,
           role_record.rolcanlogin,
           role_record.rolreplication,
           role_record.rolbypassrls,
           pg_catalog.pg_get_userbyid(schema_record.nspowner) AS public_schema_owner
      FROM pg_catalog.pg_database database_record
      JOIN pg_catalog.pg_roles role_record
        ON role_record.rolname = current_user
      JOIN pg_catalog.pg_namespace schema_record
        ON schema_record.nspname = 'public'
     WHERE database_record.datname = current_database()
  `)).rows[0];
}

async function assertSeparatedDatabaseRoles(migrationClient, runtimeClient) {
  await enforceRuntimeSessionPolicy(runtimeClient);
  const migration = await readDatabaseRoleIdentity(migrationClient);
  const runtime = await readDatabaseRoleIdentity(runtimeClient);
  if (!migration || !runtime || migration.database_name !== runtime.database_name ||
      !migration.system_identifier || migration.system_identifier !== runtime.system_identifier) {
    throw new Error('Migration and runtime database identities do not match');
  }
  if (migration.current_user !== migration.session_user || runtime.current_user !== runtime.session_user) {
    throw new Error('Migration and runtime connections must use authenticated roles without SET ROLE');
  }
  if (migration.current_user === runtime.current_user) {
    throw new Error('Migration and runtime database roles must be distinct');
  }
  if (!migration.rolcanlogin || migration.database_owner !== migration.current_user) {
    throw new Error('Migration connection must authenticate as the database owner');
  }
  if (!runtime.rolcanlogin || runtime.database_owner === runtime.current_user || runtime.rolsuper ||
      runtime.rolcreaterole || runtime.rolcreatedb || runtime.rolreplication || runtime.rolbypassrls) {
    throw new Error('Runtime database role is not least-privileged');
  }
  if (![migration.current_user, 'pg_database_owner'].includes(migration.public_schema_owner)) {
    throw new Error('Migration database role does not own the public schema authority');
  }

  const membership = (await migrationClient.query(
    `SELECT pg_has_role($1, $2, 'SET') AS runtime_can_set_migration,
            pg_has_role($1, $2, 'MEMBER') AS runtime_is_migration_member,
            NOT EXISTS (
              SELECT 1
                FROM pg_catalog.pg_auth_members membership
                JOIN pg_catalog.pg_roles member_role
                  ON member_role.oid = membership.member
               WHERE member_role.rolname = $1
            ) AS runtime_has_no_role_memberships`,
    [runtime.current_user, migration.current_user]
  )).rows[0];
  if (membership.runtime_can_set_migration || membership.runtime_is_migration_member ||
      !membership.runtime_has_no_role_memberships) {
    throw new Error('Runtime database role retains role membership authority');
  }

  const runtimeCreation = (await migrationClient.query(
    `SELECT has_database_privilege($1, current_database(), 'CREATE') AS database_create,
            has_schema_privilege($1, 'public', 'CREATE') AS schema_create,
            has_parameter_privilege($1, 'session_replication_role', 'SET')
              AS replication_role_set`,
    [runtime.current_user]
  )).rows[0];
  if (runtimeCreation.database_create || runtimeCreation.schema_create ||
      runtimeCreation.replication_role_set) {
    throw new Error('Runtime database role retains schema or trigger-bypass authority');
  }

  const writableSchemas = await migrationClient.query(
    `SELECT namespace.nspname,
            pg_catalog.pg_get_userbyid(namespace.nspowner) AS owner,
            pg_catalog.has_schema_privilege($1, namespace.oid, 'CREATE') AS runtime_create
       FROM pg_catalog.pg_namespace namespace
      WHERE namespace.nspname !~ '^pg_'
        AND namespace.nspname <> 'information_schema'
        AND (
          pg_catalog.pg_get_userbyid(namespace.nspowner) = $1
          OR pg_catalog.has_schema_privilege($1, namespace.oid, 'CREATE')
        )
      ORDER BY namespace.nspname`,
    [runtime.current_user]
  );
  if (writableSchemas.rowCount !== 0) {
    throw new Error('Runtime database role owns or can create in an application schema');
  }
  return Object.freeze({ migrationRole: migration.current_user, runtimeRole: runtime.current_user });
}

async function grantAndVerifyRuntimeAuthority(client, authority) {
  await require('./enterprise/regionDatabaseAuthority').inspectBeforeGrants(client, authority.runtimeRole);
  await require('./enterprise/recoveryDatabaseAuthority').inspectBeforeGrants(client, authority.runtimeRole);
  await client.query(
    "SELECT pg_catalog.set_config('northstar.runtime_role', $1, true)",
    [authority.runtimeRole]
  );
  await client.query(`
    DO $northstar_runtime_grants$
    DECLARE
      runtime_role TEXT := pg_catalog.current_setting('northstar.runtime_role');
      integrated_pending OID[];
      integrated_visited OID[];
      integrated_entries TEXT[];
      integrated_current_oid OID;
      integrated_body TEXT;
      integrated_matched TEXT[];
      integrated_child OID;
      integrated_joined TEXT;
      integrated_closure TEXT;
      integrated_attached RECORD;
      integrated_trigger_count INTEGER;
      integrated_previous_search_path TEXT;
      pipeline_pending OID[];
      pipeline_visited OID[];
      pipeline_entries TEXT[];
      pipeline_current_oid OID;
      pipeline_body TEXT;
      pipeline_matched TEXT[];
      pipeline_child OID;
      pipeline_joined TEXT;
      pipeline_closure TEXT;
      pipeline_attached RECORD;
      pipeline_trigger_count INTEGER;
      pipeline_previous_search_path TEXT;
      pipeline_relation REGCLASS;
      pipeline_columns TEXT;
    BEGIN
      EXECUTE pg_catalog.format('REVOKE CREATE ON SCHEMA public FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA public TO %I', runtime_role);
      EXECUTE pg_catalog.format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I',
        runtime_role
      );
      -- Mission 28 Part 2D installs PostgreSQL authority without granting an
      -- application write/read capability. Parts 3+ must deliberately review
      -- and grant individual entry points after capability/approval authority
      -- exists; the broad legacy bootstrap grant must not expose these tables
      -- or owner-only storage functions in the meantime.
      IF pg_catalog.to_regclass('public.canonical_automation_policy_versions_v1') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON TABLE public.canonical_automation_retention_classes_v1,' ||
          'public.canonical_automation_policy_versions_v1,' ||
          'public.canonical_automation_source_bindings_v1,' ||
          'public.canonical_automation_source_sets_v1,' ||
          'public.canonical_automation_lifecycle_events_v1,' ||
          'public.canonical_automation_records_v1,' ||
          'public.canonical_automation_historical_run_bindings_v1,' ||
          'public.canonical_automation_legacy_conversion_reviews_v1 FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION ' ||
          'public.canonical_automation_json_shape_v1(jsonb,integer),' ||
          'public.canonical_automation_json_nodes_v1(jsonb,integer),' ||
          'public.canonical_automation_json_v1(jsonb),' ||
          'public.canonical_automation_document_v1(text),' ||
          'public.canonical_automation_digest_v1(text,jsonb),' ||
          'public.canonical_automation_utc_v1(timestamp with time zone),' ||
          'public.canonical_automation_clock_v1(),' ||
          'public.canonical_automation_immutable_v1(),' ||
          'public.canonical_automation_enter_tenant_v1(uuid),' ||
          'public.canonical_automation_store_policy_v1(text),' ||
          'public.canonical_automation_store_source_binding_v1(text),' ||
          'public.canonical_automation_store_source_set_v1(text),' ||
          'public.canonical_automation_store_lifecycle_event_v1(text),' ||
          'public.canonical_automation_store_record_v1(text),' ||
          'public.canonical_automation_store_historical_run_binding_v1(text),' ||
          'public.canonical_automation_storage_snapshot_v1(uuid,uuid) FROM %I', runtime_role
        );
        IF pg_catalog.to_regprocedure(
          'public.canonical_automation_center_v1_read(uuid,uuid,text,uuid)'
        ) IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION ' ||
            'public.canonical_automation_center_v1_read(uuid,uuid,text,uuid) TO %I',
            runtime_role
          );
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_settings_revisions_v1') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_settings_revisions_v1 FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_settings_v1_immutable() FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_settings_v1_authority() FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_settings_v1_source_current(uuid) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_settings_v1_settings_valid(jsonb,uuid) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_settings_v1_read(uuid,uuid,text,uuid) TO %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_settings_v1_capture(uuid,uuid,text,uuid,text,text,text,integer,text,text,jsonb) TO %I',
          runtime_role
        );
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_runs_v1') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_runs_v1, public.canonical_forecast_run_outputs_v1, public.canonical_forecast_run_supersessions_v1, public.canonical_forecast_run_calculators_v1 FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_run_v1_calculate(jsonb) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_run_v1_paid_authority(uuid,uuid,text,uuid,text,boolean) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_prepare(uuid,uuid,text,uuid,text,text,text,integer,text,date,uuid,text) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_commit(uuid,uuid,text,uuid,text,text,integer,text,date,uuid,jsonb,jsonb,text,text,text,text) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_list(uuid,uuid,text,uuid) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_compare(uuid,uuid,text,uuid,uuid,uuid) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_controlled_rerun(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role
        );
        IF pg_catalog.to_regclass('public.canonical_forecast_run_dependencies_v1') IS NULL THEN
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role
          );
        ELSE
          EXECUTE pg_catalog.format(
            'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_run_dependencies_v1, public.canonical_forecast_run_currentness_events_v1 FROM %I',
            runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_run_dependency_v1_capture() FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_run_v1_read(uuid,uuid,text,uuid,uuid) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_run_v1_compare_11b_raw(uuid,uuid,text,uuid,uuid,uuid) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_run_v1_controlled_rerun_11b_raw(uuid,uuid,text,uuid,text,uuid) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_run_currentness_v1_read(uuid,uuid,text,uuid,uuid) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_currentness_v1_latest(uuid,uuid,text,uuid) TO %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_run_v1_current_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role
          );
        END IF;
        IF pg_catalog.to_regclass('public.canonical_forecast_handoff_proposals_v1') IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_handoff_proposals_v1, public.canonical_forecast_handoff_events_v1 FROM %I',
            runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_handoff_v1_item(uuid,uuid) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_handoff_v1_read(uuid,uuid,text,uuid) TO %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_handoff_v1_request(uuid,uuid,text,uuid,text,text,text,uuid,text,text,timestamptz) TO %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_handoff_v1_dismiss(uuid,uuid,text,uuid,text,text,text,uuid,integer,text) TO %I', runtime_role
          );
        END IF;
        IF pg_catalog.to_regclass('public.canonical_forecast_paid_journey_runs_v1') IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_paid_price_algorithms_v1, public.canonical_forecast_paid_journey_runs_v1, public.canonical_forecast_paid_journey_reviews_v1 FROM %I',
            runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_paid_price_v1_calculate(jsonb) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_forecast_paid_journey_v1_projection(uuid,public.canonical_forecast_paid_journey_runs_v1) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_paid_journey_v1_current(uuid,uuid,text,uuid) TO %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_paid_journey_v1_issue(uuid,uuid,text,uuid,text,text,text,integer,text,uuid,text) TO %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_paid_journey_v1_rerun(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_forecast_paid_journey_v1_review(uuid,uuid,text,uuid,text,text,text,uuid,text,text,text,integer,text,timestamp with time zone) TO %I', runtime_role
          );
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_schedule_mutation_previews') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE INSERT, DELETE ON TABLE public.canonical_schedule_assignments FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE INSERT, UPDATE, DELETE ON TABLE public.canonical_schedule_approvals, public.canonical_schedule_assignment_revisions, public.canonical_schedule_audit_events, public.canonical_schedule_idempotency FROM %I',
          runtime_role
        );
      END IF;
      IF pg_catalog.to_regclass('public.polaris_provider_requests') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.polaris_provider_monthly_usage, public.polaris_provider_requests, public.polaris_provider_security_events FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.polaris_provider_reserve_usage(uuid,uuid,uuid,text,text,text,bigint) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.polaris_provider_reconcile_usage(uuid,uuid,uuid,bigint,integer,integer,smallint,text,text,integer) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.polaris_provider_usage_policy_status(uuid,uuid) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.polaris_provider_reserve_usage(uuid,uuid,uuid,text,text,text,bigint) TO %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.polaris_provider_reconcile_usage(uuid,uuid,uuid,bigint,integer,integer,smallint,text,text,integer) TO %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.polaris_provider_usage_policy_status(uuid,uuid) TO %I',
          runtime_role
        );
      END IF;
      IF pg_catalog.to_regclass('public.canonical_schedule_mutation_previews') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE INSERT, UPDATE, DELETE ON TABLE public.canonical_schedule_mutation_previews, public.canonical_schedule_human_approvals, public.canonical_schedule_human_audit_events, public.canonical_schedule_human_idempotency FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_immutable_evidence() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_reason_valid(text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_hard_authority(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_stable_json(jsonb) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_stable_entries(jsonb) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_normalize_digest_list(jsonb) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_preview_request_digest(uuid,uuid,uuid,uuid,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,jsonb,text,text) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_approval_request_digest(uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb,text,text) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_schedule_contract_valid(timestamp with time zone,timestamp with time zone,jsonb,text) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_bounded_entries(jsonb) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_entry_digests(jsonb) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_unique_local_instant(timestamp without time zone,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_working_hours_authority(jsonb,timestamp with time zone,timestamp with time zone,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_review_authority(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_guard_assignment() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_guard_revision() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_guard_appointment_write() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_create_for_appointment() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_actor_authority(uuid,uuid,text,uuid,text,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_target_current(uuid,text,uuid) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_part4_preview_digest(uuid,uuid,uuid,uuid,uuid,uuid,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,text,text,text,text,text,jsonb,jsonb,text,text,text,timestamp with time zone,timestamp with time zone) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_schedule_validate_human_approval_completion() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_schedule_create_mutation_preview(uuid,uuid,uuid,text,uuid,text,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,jsonb,text,text,jsonb,text,jsonb,jsonb,text,text,text) TO %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_schedule_apply_mutation_approval(uuid,uuid,uuid,text,uuid,text,uuid,text,jsonb,jsonb,text,text,text,text,text) TO %I',
          runtime_role
        );
      END IF;
      IF pg_catalog.to_regclass('public.canonical_field_executions') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_field_executions, public.canonical_field_execution_events, public.canonical_field_execution_revisions, public.canonical_field_execution_audit_events, public.canonical_field_execution_idempotency FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_reason_valid(text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_digest(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid,uuid) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_request_digest(uuid,uuid,uuid,text,text,uuid,bigint,text,bigint,text,text,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_actor_authority(uuid,uuid,text,uuid,text,boolean) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_actor_in_scope(uuid,text,uuid,public.canonical_schedule_assignments) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_replay_authorized(uuid,text,uuid,uuid,uuid) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_projection(public.canonical_field_executions) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_immutable_evidence() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_guard_current() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_field_execution_validate_complete() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_field_execution_initialize(uuid,uuid,text,uuid,text,uuid,bigint,text,text,text,text) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_field_execution_transition(uuid,uuid,text,uuid,text,uuid,bigint,text,bigint,text,text,text,text,text) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_field_execution_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role
        );
        IF pg_catalog.to_regprocedure(
          'public.canonical_field_execution_read_by_appointment(uuid,uuid,text,uuid,uuid)'
        ) IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_field_execution_read_by_appointment(uuid,uuid,text,uuid,uuid) FROM %I',
            runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_field_execution_read_by_appointment(uuid,uuid,text,uuid,uuid) TO %I',
            runtime_role
          );
        END IF;
        IF pg_catalog.to_regprocedure(
          'public.canonical_operational_overview_read(uuid,uuid,text,uuid,text,integer,jsonb)'
        ) IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_operational_overview_read(uuid,uuid,text,uuid,text,integer,jsonb) FROM %I',
            runtime_role
          );
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_operational_overview_read(uuid,uuid,text,uuid,text,integer,jsonb) TO %I',
            runtime_role
          );
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_labor_intervals') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_labor_intervals, public.canonical_labor_events, public.canonical_labor_revisions, public.canonical_labor_audit_events, public.canonical_labor_idempotency FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_reason_valid(text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_interval_digest(uuid,uuid,uuid,uuid,text,text,text,text,timestamp with time zone,timestamp with time zone,text,text,uuid,bigint,text,text,text,bigint,text,bigint,text,bigint) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_projection(public.canonical_labor_intervals) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_immutable_evidence() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_guard_current() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_validate_complete() FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_labor_request_digest(uuid,uuid,uuid,uuid,text,uuid,text,bigint,text,bigint,text,uuid,bigint,text,text,text,text,uuid,bigint,text,text,text,text) FROM %I', runtime_role
        );
        IF pg_catalog.to_regprocedure('public.canonical_labor_transcript_source_normalized(text)') IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_labor_transcript_source_normalized(text) FROM %I', runtime_role
          );
        END IF;
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_labor_time_mutate(uuid,uuid,text,uuid,text,uuid,text,uuid,text,text,text,bigint,text,bigint,text,uuid,bigint,text,text,text,text,uuid,bigint,text,text,text,text,text) TO %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_labor_time_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role
        );
      END IF;
      IF pg_catalog.to_regclass('public.canonical_learning_purpose_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_learning_purpose_consents, public.canonical_labor_outcome_observations FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_learning_text_valid(text,integer) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_learning_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_learning_consent_projection(public.canonical_learning_purpose_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_labor_plan_worker_hours(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_labor_learning_basis(uuid,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_labor_outcome_projection(public.canonical_labor_outcome_observations) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_learning_consent_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_learning_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_labor_outcome_observe(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_labor_outcome_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_equipment_learning_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_equipment_learning_consents, public.canonical_native_equipment_utilization_observations FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_equipment_learning_consent_projection(public.canonical_equipment_learning_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_native_equipment_utilization_basis(uuid,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_native_equipment_utilization_projection(public.canonical_native_equipment_utilization_observations) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_equipment_learning_consent_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_equipment_learning_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_native_equipment_utilization_observe(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_native_equipment_utilization_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_material_learning_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_material_learning_consents, public.canonical_native_material_outcome_observations FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_learning_consent_projection(public.canonical_material_learning_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_native_material_bindings_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_native_material_outcome_basis(uuid,uuid,uuid,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_native_material_outcome_projection(public.canonical_native_material_outcome_observations) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_material_learning_consent_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_material_learning_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_native_material_outcome_observe(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,jsonb,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_native_material_outcome_read(uuid,uuid,text,uuid,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_crm_field_service_import_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_crm_field_service_import_consents, public.canonical_external_crm_field_service_import_runs, public.canonical_external_crm_field_service_import_records FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_crm_field_service_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_crm_field_service_consent_projection(public.canonical_external_crm_field_service_import_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_crm_field_service_run_projection(public.canonical_external_crm_field_service_import_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_crm_field_service_record_projection(public.canonical_external_crm_field_service_import_records) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_crm_field_service_import_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_crm_field_service_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_crm_field_service_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_crm_field_service_import_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_project_change_order_import_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_project_change_order_import_consents, public.canonical_external_project_change_order_import_runs, public.canonical_external_project_change_order_import_records FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_change_order_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_change_order_consent_projection(public.canonical_external_project_change_order_import_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_change_order_run_projection(public.canonical_external_project_change_order_import_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_change_order_record_projection(public.canonical_external_project_change_order_import_records) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_change_order_import_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_change_order_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_change_order_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_change_order_import_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_communication_import_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_communication_import_consents, public.canonical_external_communication_import_runs, public.canonical_external_communication_import_records, public.canonical_external_communication_time_zones FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_communication_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_communication_consent_projection(public.canonical_external_communication_import_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_communication_run_projection(public.canonical_external_communication_import_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_communication_record_projection(public.canonical_external_communication_import_records) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_communication_import_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_communication_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_communication_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_communication_import_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_financial_import_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_financial_import_consents, public.canonical_external_financial_import_runs, public.canonical_external_financial_import_records, public.canonical_external_financial_time_zones FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_consent_projection(public.canonical_external_financial_import_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_run_projection(public.canonical_external_financial_import_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_record_projection(public.canonical_external_financial_import_records) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_import_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_import_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_business_reference_matches') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_business_reference_matches FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_reconciliation_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_reconciliation_insert_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_source_consent_basis(uuid,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_source_references(uuid,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_reference_target_basis(uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_reference_match_projection(public.canonical_external_business_reference_matches,jsonb,jsonb,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_reference_matches_read(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_reference_match_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_customer_outcome_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_customer_outcome_consents, public.canonical_external_customer_outcome_observations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_dimension_valid(jsonb,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcomes_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_unavailable(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_consent_projection(public.canonical_external_customer_outcome_consents,jsonb,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_basis(uuid,text,text,uuid,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_projection(public.canonical_external_customer_outcome_observations,jsonb,public.canonical_external_customer_outcome_consents,jsonb,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_customer_outcome_observation_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_customer_outcome_consent_read(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_customer_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_customer_outcome_observe(uuid,uuid,text,uuid,text,text,text,text,uuid,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_customer_outcome_read(uuid,uuid,text,uuid,text,text,uuid,text,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_project_outcome_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_project_outcome_consents, public.canonical_external_project_outcome_observations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_money_claim_valid(jsonb,boolean) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcomes_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_unavailable(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_consent_projection(public.canonical_external_project_outcome_consents,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_basis(uuid,text,uuid,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_projection(public.canonical_external_project_outcome_observations,jsonb,public.canonical_external_project_outcome_consents,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_project_outcome_observation_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_outcome_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_outcome_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_project_outcome_read(uuid,uuid,text,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_financial_outcome_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_financial_outcome_consents, public.canonical_external_financial_outcome_observations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_amount_valid(jsonb,boolean) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcomes_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_unavailable(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_consent_projection(public.canonical_external_financial_outcome_consents,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_basis(uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_projection(public.canonical_external_financial_outcome_observations,jsonb,public.canonical_external_financial_outcome_consents,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_financial_outcome_observation_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_outcome_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_outcome_observe(uuid,uuid,text,uuid,text,text,text,uuid,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_financial_outcome_read(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_business_calibration_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_business_calibration_consents, public.canonical_external_business_calibration_proposals FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_outcome_consent_basis(uuid,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_numeric_metric(jsonb,text,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_categorical_metric(jsonb,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_basis(uuid,text,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_projection(public.canonical_external_business_calibration_proposals) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_hidden_projection(public.canonical_external_business_calibration_proposals) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_consent_projection(public.canonical_external_business_calibration_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_metric_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_metrics_valid(text,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_calibration_proposal_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_calibration_consent_read(uuid,uuid,text,uuid,text,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_calibration_consent_mutate(uuid,uuid,text,uuid,text,text,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_calibration_propose(uuid,uuid,text,uuid,text,text,text,text,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_calibration_read(uuid,uuid,text,uuid,text,text,text,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_job_outcome_graph_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_job_outcome_graph_consents, public.canonical_job_outcome_graphs FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_locator_valid(text,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_node_input_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_node_manifest_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_manifest_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_consent_projection(public.canonical_job_outcome_graph_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_resolve_node(uuid,uuid,text,uuid,uuid,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_resolve_nodes(uuid,uuid,text,uuid,uuid,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_projection(public.canonical_job_outcome_graphs,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_graph_consent_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_graph_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_graph_build(uuid,uuid,text,uuid,text,text,uuid,bigint,text,jsonb,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_graph_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_job_outcome_graph_evaluations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_job_outcome_graph_evaluations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_required_domains_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_evaluate_manifest(jsonb,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_evaluation_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_graph_evaluation_projection(public.canonical_job_outcome_graph_evaluations,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_graph_evaluation_build(uuid,uuid,text,uuid,text,text,uuid,bigint,text,jsonb,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_graph_evaluation_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_job_outcome_summaries') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_job_outcome_summaries FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_domains_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_claim_slot(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_source(uuid,uuid,text,uuid,uuid,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_compose(uuid,uuid,text,uuid,public.canonical_job_outcome_graphs,public.canonical_job_outcome_graph_evaluations) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_summary_projection(public.canonical_job_outcome_summaries,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_summary_build(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_summary_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_source_snapshots') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_source_snapshots FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_utc_instant(timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_estimate_decision_pins(uuid,timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_source_snapshot_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_source_snapshot_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_source_snapshot_projection(public.canonical_forecast_source_snapshots) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_estimate_decision_snapshot_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_source_snapshot_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_approved_estimate_v2_epochs') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_approved_estimate_v2_current_sources') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_approved_estimate_v2_states') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_approved_estimate_v2_snapshots') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_pins(uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_gap(uuid,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_epoch_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_epoch_for_new_org()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_current_track()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_access(uuid,uuid,text,uuid,text,boolean)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_guard()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_projection(public.canonical_forecast_approved_estimate_v2_snapshots)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_capture(uuid,uuid,text,uuid,text,text)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_approved_estimate_v2_lineage_replay(uuid,uuid,text,uuid,jsonb)') IS NULL THEN
        RAISE EXCEPTION 'Required approved-estimate v2 authority is missing';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_approved_estimate_v2_epochs'::regclass
         AND tgname='canonical_forecast_approved_estimate_v2_epoch_immutable'
         AND tgenabled='O' AND tgtype=58
         AND tgfoid='public.canonical_forecast_approved_estimate_v2_epoch_immutable()'::regprocedure
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.organizations'::regclass
         AND tgname='canonical_forecast_approved_estimate_v2_epoch_for_new_org'
         AND tgenabled='O' AND tgtype=5
         AND tgfoid='public.canonical_forecast_approved_estimate_v2_epoch_for_new_org()'::regprocedure
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_estimate_decisions'::regclass
         AND tgname='canonical_forecast_price_decision_order_insert'
         AND tgenabled='O' AND tgtype=5
         AND tgfoid='public.canonical_forecast_price_decision_order_insert()'::regprocedure
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_estimate_decisions'::regclass
         AND tgname='canonical_forecast_z_approved_estimate_v2_current_track'
         AND tgenabled='O' AND tgtype=5
         AND tgfoid='public.canonical_forecast_approved_estimate_v2_current_track()'::regprocedure
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_approved_estimate_v2_snapshots'::regclass
         AND tgname='canonical_forecast_approved_estimate_v2_immutable'
         AND tgenabled='O' AND tgtype=58
         AND tgfoid='public.canonical_forecast_approved_estimate_v2_immutable()'::regprocedure
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_approved_estimate_v2_snapshots'::regclass
         AND tgname='canonical_forecast_approved_estimate_v2_guard'
         AND tgenabled='O' AND tgtype=7
         AND tgfoid='public.canonical_forecast_approved_estimate_v2_guard()'::regprocedure
         AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'Required approved-estimate v2 fencing is missing';
      END IF;
      IF NOT EXISTS(
        SELECT 1
          FROM pg_catalog.pg_index index_record
          JOIN pg_catalog.pg_class index_class
            ON index_class.oid=index_record.indexrelid
          JOIN pg_catalog.pg_am access_method
            ON access_method.oid=index_class.relam
         WHERE index_record.indexrelid=
                pg_catalog.to_regclass('public.canonical_forecast_approved_estimate_v2_active_idx')
           AND index_record.indrelid=
                'public.canonical_forecast_approved_estimate_v2_current_sources'::regclass
           AND index_record.indisvalid AND index_record.indisready
           AND NOT index_record.indisunique AND NOT index_record.indisprimary
           AND access_method.amname='btree'
           AND index_record.indnkeyatts=2 AND index_record.indnatts=2
           AND index_record.indkey::text='1 2'
           AND index_record.indoption::text='0 0'
           AND pg_catalog.pg_get_indexdef(index_record.indexrelid,1,TRUE)='organization_id'
           AND pg_catalog.pg_get_indexdef(index_record.indexrelid,2,TRUE)='estimate_id'
           AND pg_catalog.pg_get_expr(index_record.indpred,index_record.indrelid) IN
                ('(action = ''approve''::text)','action = ''approve''::text')
      ) OR NOT EXISTS(
        SELECT 1
          FROM pg_catalog.pg_index index_record
          JOIN pg_catalog.pg_class index_class
            ON index_class.oid=index_record.indexrelid
          JOIN pg_catalog.pg_am access_method
            ON access_method.oid=index_class.relam
         WHERE index_record.indexrelid=
                pg_catalog.to_regclass('public.canonical_forecast_price_decision_orders_tenant_order_idx')
           AND index_record.indrelid=
                'public.canonical_forecast_price_decision_orders'::regclass
           AND index_record.indisvalid AND index_record.indisready
           AND NOT index_record.indisunique AND NOT index_record.indisprimary
           AND access_method.amname='btree'
           AND index_record.indnkeyatts=2 AND index_record.indnatts=2
           AND index_record.indkey::text='1 4'
           AND index_record.indoption::text='0 3'
           AND pg_catalog.pg_get_indexdef(index_record.indexrelid,1,TRUE)='organization_id'
           AND pg_catalog.pg_get_indexdef(index_record.indexrelid,2,TRUE)='source_order'
           AND index_record.indpred IS NULL
      ) THEN
        RAISE EXCEPTION 'Required approved-estimate v2 bounded indexes are missing';
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_approved_estimate_v2_snapshots') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_approved_estimate_v2_epochs FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_approved_estimate_v2_current_sources FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_approved_estimate_v2_states FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_approved_estimate_v2_snapshots FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_pins(uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_gap(uuid,timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_epoch_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_epoch_for_new_org() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_current_track() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_access(uuid,uuid,text,uuid,text,boolean) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_approved_estimate_v2_projection(public.canonical_forecast_approved_estimate_v2_snapshots) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_approved_estimate_v2_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_approved_estimate_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_approved_estimate_v2_lineage_replay(uuid,uuid,text,uuid,jsonb) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_comparable_month_v2_receipts') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_unique_instant(text,timestamp without time zone)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_window(uuid,uuid,date)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_windows_digest(uuid,uuid,jsonb,jsonb)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_events(uuid,timestamptz,timestamptz,timestamptz,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_projection(public.canonical_forecast_comparable_month_v2_receipts)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_guard()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_capture(uuid,uuid,text,uuid,text,text,uuid,date,date)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_comparable_month_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required comparable-month v2 authority is missing';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_comparable_month_v2_receipts'::regclass
         AND tgname='canonical_forecast_comparable_month_v2_immutable'
         AND tgenabled='O' AND tgtype=58
         AND tgfoid='public.canonical_forecast_comparable_month_v2_immutable()'::regprocedure
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_comparable_month_v2_receipts'::regclass
         AND tgname='canonical_forecast_comparable_month_v2_guard'
         AND tgenabled='O' AND tgtype=7
         AND tgfoid='public.canonical_forecast_comparable_month_v2_guard()'::regprocedure
         AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'Required comparable-month v2 fencing is missing';
      END IF;
      IF NOT EXISTS(SELECT 1
        FROM pg_catalog.pg_class index_class
        JOIN pg_catalog.pg_index index_record ON index_record.indexrelid=index_class.oid
        JOIN pg_catalog.pg_class source_class ON source_class.oid=index_record.indrelid
        JOIN pg_catalog.pg_namespace source_namespace ON source_namespace.oid=source_class.relnamespace
        JOIN pg_catalog.pg_am access_method ON access_method.oid=index_class.relam
        WHERE source_namespace.nspname='public'
         AND source_class.relname='canonical_forecast_price_decision_orders'
         AND index_class.relname='canonical_forecast_price_decision_orders_tenant_time_idx'
         AND index_record.indisvalid AND index_record.indisready
         AND access_method.amname='btree'
         AND index_record.indnkeyatts=3 AND index_record.indnatts=5
         AND pg_catalog.pg_get_indexdef(index_record.indexrelid,1,TRUE)='organization_id'
         AND pg_catalog.pg_get_indexdef(index_record.indexrelid,2,TRUE)='ordered_at'
         AND pg_catalog.pg_get_indexdef(index_record.indexrelid,3,TRUE)='source_order'
         AND pg_catalog.pg_get_indexdef(index_record.indexrelid,4,TRUE)='estimate_id'
         AND pg_catalog.pg_get_indexdef(index_record.indexrelid,5,TRUE)='decision_id'
         AND index_record.indpred IS NULL) THEN
        RAISE EXCEPTION 'Required comparable-month v2 bounded index is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_comparable_month_v2_receipts FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_unique_instant(text,timestamp without time zone) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_window(uuid,uuid,date) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_windows_digest(uuid,uuid,jsonb,jsonb) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_events(uuid,timestamptz,timestamptz,timestamptz,timestamptz) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_projection(public.canonical_forecast_comparable_month_v2_receipts) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_comparable_month_v2_guard() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_comparable_month_v2_capture(uuid,uuid,text,uuid,text,text,uuid,date,date) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_comparable_month_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_complete_window_evaluations_v2') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_origin_inventory_fence_v2()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_evidence_v2(uuid,uuid,text,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_evaluation_v2_capture(uuid,uuid,text,uuid,text,text)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_evaluation_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_measurement_v2(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required complete-window evaluation v2 authority is missing';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_complete_window_evaluations_v2'::regclass
         AND tgname='canonical_forecast_complete_window_evaluations_v2_immutable'
         AND tgenabled='O' AND tgtype=58
         AND tgfoid='public.canonical_forecast_price_flow_origin_immutable()'::regprocedure
         AND NOT tgisinternal) OR
         NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_price_flow_saved_origins'::regclass
         AND tgname='canonical_forecast_price_flow_origin_inventory_fence_v2'
         AND tgenabled='O' AND tgtype=7
         AND tgfoid='public.canonical_forecast_price_flow_origin_inventory_fence_v2()'::regprocedure
         AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'Required complete-window evaluation v2 fencing is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_complete_window_evaluations_v2 FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_complete_window_evidence_v2(uuid,uuid,text,uuid) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_flow_origin_inventory_fence_v2() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_evaluation_v2_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_evaluation_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_measurement_v2(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_complete_window_governance_reviews_v2') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_complete_window_governance_methods_v2') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_complete_window_governance_selections_v2') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_evidence_v2(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_review_v2_capture(uuid,uuid,text,uuid,text,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_review_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_select_v2(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_selection_v2_read(uuid,uuid,text,uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required complete-window governance v2 authority is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='219_canonical_forecast_complete_window_governance_metrics.sql') AND
           pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_evidence_v3(uuid,uuid,text,uuid,uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required complete-window governance metrics authority is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_complete_window_governance_methods_v2'::regclass
           AND tgname='m26_complete_window_governance_methods_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_price_flow_origin_immutable()'::regprocedure
           AND NOT tgisinternal) OR
         NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_complete_window_governance_reviews_v2'::regclass
           AND tgname='m26_complete_window_governance_reviews_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_price_flow_origin_immutable()'::regprocedure
           AND NOT tgisinternal) OR
         NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_complete_window_governance_selections_v2'::regclass
           AND tgname='m26_complete_window_governance_selections_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_price_flow_origin_immutable()'::regprocedure
           AND NOT tgisinternal) THEN
          RAISE EXCEPTION 'Required complete-window governance v2 immutability is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_complete_window_governance_methods_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_complete_window_governance_reviews_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_complete_window_governance_selections_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_complete_window_governance_evidence_v2(uuid,uuid,text,uuid,uuid) FROM %I', runtime_role);
        IF pg_catalog.to_regprocedure('public.canonical_forecast_complete_window_governance_evidence_v3(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_complete_window_governance_evidence_v3(uuid,uuid,text,uuid,uuid) FROM %I', runtime_role);
        END IF;
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_governance_review_v2_capture(uuid,uuid,text,uuid,text,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_governance_review_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_governance_select_v2(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_complete_window_governance_selection_v2_read(uuid,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='220_canonical_forecast_retell_future_origin_v2.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_retell_period_certifications_v2') IS NOT NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_retell_future_origins_v2') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_retell_period_certifications_v2') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_retell_future_origins_v2') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_call_window_pins(uuid,timestamptz,timestamptz,timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_period_snapshot_v2_capture(uuid,uuid,text,uuid,text,text,date)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_period_evidence_v2(uuid,uuid,text,uuid,uuid,date)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_period_certification_v2_mutate(uuid,uuid,text,uuid,text,text,text,uuid,date,integer,text,text,integer,text,jsonb,boolean,boolean,boolean,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_period_certification_v2_read(uuid,uuid,text,uuid,date)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_future_evidence_v2(uuid,uuid,text,uuid,date)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_future_origin_v2_capture(uuid,uuid,text,uuid,text,text,date)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_retell_future_origin_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required Retell future-origin v2 authority is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_retell_period_certifications_v2'::regclass
           AND tgname='canonical_forecast_retell_period_certifications_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_price_flow_origin_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_retell_future_origins_v2'::regclass
           AND tgname='canonical_forecast_retell_future_origins_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_price_flow_origin_immutable()'::regprocedure
           AND NOT tgisinternal) THEN
          RAISE EXCEPTION 'Required Retell future-origin v2 immutability is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_retell_period_certifications_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_retell_future_origins_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_window_pins(uuid,timestamptz,timestamptz,timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_future_evidence_v2(uuid,uuid,text,uuid,date) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_period_evidence_v2(uuid,uuid,text,uuid,uuid,date) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_period_snapshot_v2_capture(uuid,uuid,text,uuid,text,text,date) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_period_certification_v2_mutate(uuid,uuid,text,uuid,text,text,text,uuid,date,integer,text,text,integer,text,jsonb,boolean,boolean,boolean,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_period_certification_v2_read(uuid,uuid,text,uuid,date) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_future_origin_v2_capture(uuid,uuid,text,uuid,text,text,date) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_future_origin_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='221_canonical_forecast_transition_future_origins_v2.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_transition_future_origins_v2') IS NOT NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_transition_evaluations_v2') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_transition_coverage_epochs_v2') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_transition_methods_v2') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_transition_method_reviews_v2') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_transition_future_origins_v2') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_transition_evaluations_v2') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_origin_v2_capture(uuid,uuid,text,uuid,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_origin_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_evaluation_v2_capture(uuid,uuid,text,uuid,text,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_evaluation_v2_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_method_review_v2_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,boolean,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_method_review_v2_read(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_clock_v2()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_transition_generation_v2(uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required transition future-origin v2 authority is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_transition_coverage_epochs_v2'::regclass
           AND tgname='canonical_forecast_transition_epochs_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_transition_methods_v2'::regclass
           AND tgname='canonical_forecast_transition_methods_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_transition_method_reviews_v2'::regclass
           AND tgname='canonical_forecast_transition_method_reviews_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_transition_future_origins_v2'::regclass
           AND tgname='canonical_forecast_transition_origins_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_transition_evaluations_v2'::regclass
           AND tgname='canonical_forecast_transition_evaluations_v2_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) THEN
          RAISE EXCEPTION 'Required transition future-origin v2 immutability is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_transition_coverage_epochs_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_transition_methods_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_transition_method_reviews_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_transition_future_origins_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_transition_evaluations_v2 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_profile_v2(uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_epoch_ensure_v2(uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_cohort_capture_v2(uuid,uuid,text,uuid,text,text,text,timestamptz,timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_cohort_read_v2(uuid,uuid,text,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_generation_v2(uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_clock_v2() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_origin_current_v2(uuid,uuid,text,uuid,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_transition_child_key_v2(text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_transition_method_review_v2_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_transition_method_review_v2_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_transition_origin_v2_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_transition_origin_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_transition_evaluation_v2_capture(uuid,uuid,text,uuid,text,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_transition_evaluation_v2_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='222_canonical_forecast_demand_to_schedule_v1.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_seasonal_origins_v1') IS NOT NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_pipeline_origins_v1') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_demand_schedule_epochs_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_demand_schedule_methods_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_demand_schedule_method_reviews_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_demand_schedule_backlog_facts_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_seasonal_origins_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_seasonal_evaluations_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_origins_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_evaluations_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_eligibility_visibility_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_booking_visibility_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_seasonal_certification_visibility_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_seasonal_call_visibility_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_demand_schedule_test_clock_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_demand_schedule_source_test_clock_v1') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_method_review_v1_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_epoch_v1_capture(uuid,uuid,text,uuid,text,text,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_backlog_v1_capture(uuid,uuid,text,uuid,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_backlog_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_origin_v1_capture(uuid,uuid,text,uuid,text,text,date)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_origin_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_signal_v1(numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_input_current_v1(uuid,uuid,text,uuid,public.canonical_forecast_seasonal_origins_v1)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_epoch_current_v1(uuid,public.canonical_forecast_demand_schedule_epochs_v1)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_source_test_clock_v1_set(timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_demand_schedule_source_clock_v1_apply()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_call_visibility_v1_capture()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_call_generation_v1(uuid,timestamptz,timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_evaluation_v1_capture(uuid,uuid,text,uuid,text,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_seasonal_evaluation_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_origin_v1_capture(uuid,uuid,text,uuid,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_origin_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_evaluation_v1_capture(uuid,uuid,text,uuid,text,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_evaluation_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required demand-to-schedule v1 authority is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_demand_schedule_epochs_v1'::regclass
           AND tgname='canonical_forecast_demand_schedule_epochs_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_demand_schedule_methods_v1'::regclass
           AND tgname='canonical_forecast_demand_schedule_methods_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_demand_schedule_method_reviews_v1'::regclass
           AND tgname='canonical_forecast_demand_schedule_method_reviews_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_demand_schedule_backlog_facts_v1'::regclass
           AND tgname='canonical_forecast_demand_schedule_backlog_facts_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_seasonal_origins_v1'::regclass
           AND tgname='canonical_forecast_seasonal_origins_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_seasonal_evaluations_v1'::regclass
           AND tgname='canonical_forecast_seasonal_evaluations_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_pipeline_origins_v1'::regclass
           AND tgname='canonical_forecast_pipeline_origins_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_pipeline_evaluations_v1'::regclass
           AND tgname='canonical_forecast_pipeline_evaluations_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_pipeline_eligibility_visibility_v1'::regclass
           AND tgname='canonical_forecast_pipeline_eligibility_visibility_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_pipeline_booking_visibility_v1'::regclass
           AND tgname='canonical_forecast_pipeline_booking_visibility_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_seasonal_certification_visibility_v1'::regclass
           AND tgname='canonical_forecast_seasonal_certification_visibility_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_seasonal_call_visibility_v1'::regclass
           AND tgname='canonical_forecast_seasonal_call_visibility_v1_immutable'
           AND tgenabled='O' AND tgtype=58
           AND tgfoid='public.canonical_forecast_transition_v2_immutable()'::regprocedure
           AND NOT tgisinternal) THEN
          RAISE EXCEPTION 'Required demand-to-schedule v1 immutability is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_opportunity_eligibility_events'::regclass
           AND tgname='z_canonical_forecast_pipeline_eligibility_visibility_v1_capture'
           AND tgenabled='O' AND tgtype=5
           AND tgfoid='public.canonical_forecast_pipeline_eligibility_visibility_v1_capture()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_schedule_booking_events'::regclass
           AND tgname='z_canonical_forecast_pipeline_booking_visibility_v1_capture'
           AND tgenabled='O' AND tgtype=5
           AND tgfoid='public.canonical_forecast_pipeline_booking_visibility_v1_capture()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_retell_period_certifications_v2'::regclass
           AND tgname='z_canonical_forecast_seasonal_certification_visibility_v1_capture'
           AND tgenabled='O' AND tgtype=5
           AND tgfoid='public.canonical_forecast_seasonal_certification_visibility_v1_capture()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_operations'::regclass
           AND tgname='z_canonical_forecast_seasonal_call_visibility_v1_capture'
           AND tgenabled='O' AND tgtype=17
           AND tgfoid='public.canonical_forecast_seasonal_call_visibility_v1_capture()'::regprocedure
           AND NOT tgisinternal) THEN
          RAISE EXCEPTION 'Required demand-to-schedule v1 prospective capture is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_operations'::regclass
           AND tgname='b_canonical_forecast_demand_schedule_operation_test_clock_v1'
           AND tgenabled='O' AND tgtype=19
           AND tgfoid='public.canonical_forecast_demand_schedule_source_clock_v1_apply()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_schedule_approvals'::regclass
           AND tgname='canonical_forecast_demand_schedule_approval_test_clock_v1'
           AND tgenabled='O' AND tgtype=7
           AND tgfoid='public.canonical_forecast_demand_schedule_source_clock_v1_apply()'::regprocedure
           AND NOT tgisinternal) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_schedule_human_approvals'::regclass
           AND tgname='canonical_forecast_demand_schedule_human_approval_test_clock_v1'
           AND tgenabled='O' AND tgtype=7
           AND tgfoid='public.canonical_forecast_demand_schedule_source_clock_v1_apply()'::regprocedure
           AND NOT tgisinternal) THEN
          RAISE EXCEPTION 'Required demand-to-schedule v1 source clock boundary is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_demand_schedule_epochs_v1,public.canonical_forecast_demand_schedule_methods_v1,public.canonical_forecast_demand_schedule_method_reviews_v1,public.canonical_forecast_demand_schedule_backlog_facts_v1,public.canonical_forecast_seasonal_origins_v1,public.canonical_forecast_seasonal_evaluations_v1,public.canonical_forecast_pipeline_origins_v1,public.canonical_forecast_pipeline_evaluations_v1,public.canonical_forecast_pipeline_eligibility_visibility_v1,public.canonical_forecast_pipeline_booking_visibility_v1,public.canonical_forecast_seasonal_certification_visibility_v1,public.canonical_forecast_seasonal_call_visibility_v1,public.canonical_forecast_demand_schedule_test_clock_v1,public.canonical_forecast_demand_schedule_source_test_clock_v1 FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_demand_schedule_clock_v1(),public.canonical_forecast_demand_schedule_test_clock_v1_set(timestamptz),public.canonical_forecast_demand_schedule_source_test_clock_v1_set(timestamptz),public.canonical_forecast_demand_schedule_source_clock_v1_apply(),public.canonical_forecast_seasonal_call_visibility_v1_capture(),public.canonical_forecast_seasonal_call_generation_v1(uuid,timestamptz,timestamptz),public.canonical_forecast_pipeline_eligibility_visibility_v1_capture(),public.canonical_forecast_pipeline_booking_visibility_v1_capture(),public.canonical_forecast_seasonal_certification_visibility_v1_capture(),public.canonical_forecast_demand_schedule_child_key_v1(text,text),public.canonical_forecast_seasonal_signal_v1(numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric),public.canonical_forecast_seasonal_training_v1(uuid,uuid,text,uuid,date),public.canonical_forecast_seasonal_input_current_v1(uuid,uuid,text,uuid,public.canonical_forecast_seasonal_origins_v1),public.canonical_forecast_demand_schedule_epoch_current_v1(uuid,public.canonical_forecast_demand_schedule_epochs_v1),public.canonical_forecast_pipeline_cohort_v1(uuid,timestamptz,timestamptz,timestamptz),public.canonical_forecast_pipeline_risk_v1(uuid,timestamptz,timestamptz),public.canonical_forecast_pipeline_origin_input_current_v1(uuid,public.canonical_forecast_pipeline_origins_v1),public.canonical_forecast_pipeline_outcome_v1(uuid,public.canonical_forecast_pipeline_origins_v1) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_demand_schedule_method_review_v1_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text,text),public.canonical_forecast_demand_schedule_epoch_v1_capture(uuid,uuid,text,uuid,text,text,text,uuid),public.canonical_forecast_demand_schedule_backlog_v1_capture(uuid,uuid,text,uuid,text,text),public.canonical_forecast_demand_schedule_backlog_v1_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_seasonal_origin_v1_capture(uuid,uuid,text,uuid,text,text,date),public.canonical_forecast_seasonal_origin_v1_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_seasonal_evaluation_v1_capture(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_seasonal_evaluation_v1_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_pipeline_origin_v1_capture(uuid,uuid,text,uuid,text,text),public.canonical_forecast_pipeline_origin_v1_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_pipeline_evaluation_v1_capture(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_pipeline_evaluation_v1_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='223_canonical_forecast_demand_ui_prerequisites_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_proc routine
          WHERE routine.oid=pg_catalog.to_regprocedure(
            'public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid)')
           AND routine.prosecdef
           AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
        ) THEN
          RAISE EXCEPTION 'Required demand UI prerequisite authority is missing';
        END IF;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid) TO %I',
          runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='224_canonical_forecast_workload_capacity_v1.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_origins_v1') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_methods_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_crew_events_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_availability_events_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_profile_events_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_role_generations_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_epochs_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_reviews_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_windows_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_origins_v1') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_evaluations_v1') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_access_recheck(uuid,uuid,text,uuid,text,boolean)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_prerequisites(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_review_current(uuid,uuid,text,uuid,text,text,uuid,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_backlog_unschedule(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,uuid,text,text,integer,text,bigint,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_window_finalize(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_origin_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_workload_capacity_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required workload-capacity v1 authority is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_forecast_workload_capacity_crew_events_v1'),
          ('canonical_forecast_workload_capacity_methods_v1'),
          ('canonical_forecast_workload_capacity_epochs_v1'),
          ('canonical_forecast_workload_capacity_reviews_v1'),
          ('canonical_forecast_workload_capacity_windows_v1'),
          ('canonical_forecast_workload_capacity_origins_v1'),
          ('canonical_forecast_workload_capacity_evaluations_v1')) required(table_name)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.'||required.table_name)
             AND trigger_value.tgname=required.table_name||'_immutable'
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
             AND trigger_value.tgfoid='public.canonical_forecast_workload_capacity_v1_immutable()'::regprocedure
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required workload-capacity v1 immutability is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
          WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_role_generations_v1')
           AND trigger_value.tgname='z_m26_p5a_role_generations_immutable'
           AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
           AND trigger_value.tgfoid='public.canonical_forecast_workload_capacity_v1_immutable()'::regprocedure
           AND NOT trigger_value.tgisinternal) THEN
          RAISE EXCEPTION 'Required workload-capacity v1 role history immutability is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
          WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_availability_events_v1')
           AND trigger_value.tgname='z_m26_p5a_availability_events_immutable'
           AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
           AND trigger_value.tgfoid='public.canonical_forecast_workload_capacity_v1_immutable()'::regprocedure
           AND NOT trigger_value.tgisinternal) THEN
          RAISE EXCEPTION 'Required workload-capacity v1 availability history immutability is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
          WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.canonical_forecast_workload_capacity_profile_events_v1')
           AND trigger_value.tgname='z_m26_p5a_profile_events_immutable'
           AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
           AND trigger_value.tgfoid='public.canonical_forecast_workload_capacity_v1_immutable()'::regprocedure
           AND NOT trigger_value.tgisinternal) THEN
          RAISE EXCEPTION 'Required workload-capacity v1 profile history immutability is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('organization_memberships','z_m26_p5a_fence_memberships'),
          ('users','z_m26_p5a_fence_users'),
          ('workforce_profiles','z_m26_p5a_fence_profiles'),
          ('workforce_crew_members','z_m26_p5a_fence_crew_members'),
          ('canonical_work_profile_events','z_m26_p5a_fence_work_profiles'),
          ('canonical_workforce_availability_authorities','z_m26_p5a_fence_availability_authorities'),
          ('canonical_workforce_availability_revisions','z_m26_p5a_fence_availability_revisions'),
          ('canonical_workforce_availability_intervals','z_m26_p5a_fence_availability_intervals'),
          ('canonical_schedule_assignments','z_m26_p5a_fence_schedule_assignments'),
          ('canonical_schedule_approvals','z_m26_p5a_fence_schedule_approvals'),
          ('canonical_schedule_human_approvals','z_m26_p5a_fence_human_approvals'),
          ('canonical_schedule_assignment_revisions','z_m26_p5a_fence_assignment_revisions'),
          ('canonical_field_execution_events','z_m26_p5a_fence_execution_events'),
          ('canonical_completion_records','z_m26_p5a_fence_completions'),
          ('canonical_labor_intervals','z_m26_p5a_fence_labor_intervals'),
          ('canonical_labor_events','z_m26_p5a_fence_labor_events'),
          ('canonical_forecast_schedule_booking_events','z_m26_p5a_fence_booking_events'),
          ('canonical_forecast_current_backlog_booking_positions','z_m26_p5a_fence_booking_positions'),
          ('canonical_estimates','z_m26_p5a_fence_estimates'),
          ('canonical_estimate_decisions','z_m26_p5a_fence_estimate_decisions'),
          ('canonical_labor_plans','z_m26_p5a_fence_labor_plans'),
          ('canonical_estimate_revisions','z_m26_p5a_fence_estimate_revisions'),
          ('canonical_forecast_estimate_source_fences','z_m26_p5a_fence_estimate_source_fences'),
          ('canonical_forecast_current_backlog_person_plan_reviews','z_m26_p5a_fence_person_plan_reviews')) required(table_name,trigger_name)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.'||required.table_name)
             AND trigger_value.tgname=required.trigger_name
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=29
             AND trigger_value.tgfoid='public.canonical_forecast_workload_capacity_v1_source_fence()'::regprocedure
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required workload-capacity v1 source fence is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_completion_records','z_m26_p5a_disposable_completion_clock',
           'public.canonical_forecast_workload_capacity_v1_completion_clock()'),
          ('canonical_schedule_approvals','z_m26_p5a_disposable_schedule_approval_clock',
           'public.canonical_forecast_workload_capacity_v1_schedule_clock()'),
          ('canonical_schedule_human_approvals','z_m26_p5a_disposable_human_approval_clock',
           'public.canonical_forecast_workload_capacity_v1_schedule_clock()'),
          ('canonical_schedule_assignment_revisions','z_m26_p5a_disposable_schedule_revision_clock',
           'public.canonical_forecast_workload_capacity_v1_schedule_revision_clock()'),
          ('canonical_forecast_current_backlog_person_plan_reviews','z_m26_p5a_disposable_person_plan_clock',
           'public.canonical_forecast_workload_capacity_v1_person_plan_clock()'))
          required(table_name,trigger_name,function_signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.'||required.table_name)
             AND trigger_value.tgname=required.trigger_name
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=7
             AND trigger_value.tgfoid=pg_catalog.to_regprocedure(required.function_signature)
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required workload-capacity disposable source clock is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_workload_capacity_v1_prerequisites(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_workload_capacity_v1_review_current(uuid,uuid,text,uuid,text,text,uuid,text)'),
          ('public.canonical_forecast_workload_capacity_v1_backlog_unschedule(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,text)'),
          ('public.canonical_forecast_workload_capacity_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text)'),
          ('public.canonical_forecast_workload_capacity_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,uuid,text,text,integer,text,bigint,text,text)'),
          ('public.canonical_forecast_workload_capacity_v1_window_finalize(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz,text)'),
          ('public.canonical_forecast_workload_capacity_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text)'),
          ('public.canonical_forecast_workload_capacity_v1_origin_read(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_workload_capacity_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid)'),
          ('public.canonical_forecast_workload_capacity_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid)'),
          ('public.canonical_forecast_workload_capacity_v1_clock()'),
          ('public.canonical_forecast_workload_capacity_v1_test_clock_set(timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_completion_clock()'),
          ('public.canonical_forecast_workload_capacity_v1_schedule_clock()'),
          ('public.canonical_forecast_workload_capacity_v1_schedule_revision_clock()'),
          ('public.canonical_forecast_workload_capacity_v1_person_plan_clock()'),
          ('public.canonical_forecast_workload_capacity_v1_source_fence()'),
          ('public.canonical_forecast_workload_capacity_v1_lock_sources(uuid)'),
          ('public.canonical_forecast_workload_capacity_v1_access(uuid,uuid,text,uuid,text,boolean)'),
          ('public.canonical_forecast_workload_capacity_v1_access_recheck(uuid,uuid,text,uuid,text,boolean)'),
          ('public.canonical_forecast_workload_capacity_v1_immutable()'),
          ('public.canonical_forecast_workload_capacity_v1_labor_evidence(uuid,timestamptz,timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_backlog_evidence(uuid,timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_review_source(uuid,text,text,uuid,text)'),
          ('public.canonical_forecast_workload_capacity_v1_capacity_calculation(uuid,timestamptz,timestamptz,timestamptz,text)'),
          ('public.canonical_forecast_workload_capacity_v1_capacity_evidence(uuid,timestamptz,timestamptz,timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_capacity_evidence(uuid,timestamptz,timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_window_evidence(uuid,timestamptz,timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_source_counts(uuid)'),
          ('public.canonical_forecast_workload_capacity_v1_window_current(uuid,public.canonical_forecast_workload_capacity_windows_v1)'),
          ('public.canonical_forecast_workload_capacity_v1_origin_input(uuid,timestamptz,timestamptz)'),
          ('public.canonical_forecast_workload_capacity_v1_origin_current(uuid,public.canonical_forecast_workload_capacity_origins_v1)'),
          ('public.canonical_forecast_workload_capacity_v1_origin_projection(public.canonical_forecast_workload_capacity_origins_v1,text,boolean)'),
          ('public.canonical_forecast_workload_capacity_v1_evaluation_projection(public.canonical_forecast_workload_capacity_evaluations_v1,text,boolean)'),
          ('public.canonical_forecast_workload_capacity_v1_evaluation_current(uuid,public.canonical_forecast_workload_capacity_evaluations_v1)'),
          ('public.canonical_field_execution_validate_complete()'),
          ('public.canonical_labor_validate_complete()'),
          ('public.canonical_completion_validate_complete()')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required workload-capacity v1 entry security is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_workload_capacity_test_clock_v1,public.canonical_forecast_workload_capacity_crew_events_v1,public.canonical_forecast_workload_capacity_availability_events_v1,public.canonical_forecast_workload_capacity_profile_events_v1,public.canonical_forecast_workload_capacity_role_generations_v1,public.canonical_forecast_workload_capacity_methods_v1,public.canonical_forecast_workload_capacity_epochs_v1,public.canonical_forecast_workload_capacity_reviews_v1,public.canonical_forecast_workload_capacity_windows_v1,public.canonical_forecast_workload_capacity_origins_v1,public.canonical_forecast_workload_capacity_evaluations_v1 FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_workload_capacity_source_order_v1 FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_workload_capacity_v1_clock(),public.canonical_forecast_workload_capacity_v1_test_clock_set(timestamptz),public.canonical_forecast_workload_capacity_v1_completion_clock(),public.canonical_forecast_workload_capacity_v1_schedule_clock(),public.canonical_forecast_workload_capacity_v1_schedule_revision_clock(),public.canonical_forecast_workload_capacity_v1_person_plan_clock(),public.canonical_forecast_workload_capacity_v1_source_fence(),public.canonical_forecast_workload_capacity_v1_lock_sources(uuid),public.canonical_forecast_workload_capacity_v1_access(uuid,uuid,text,uuid,text,boolean),public.canonical_forecast_workload_capacity_v1_access_recheck(uuid,uuid,text,uuid,text,boolean),public.canonical_forecast_workload_capacity_v1_immutable(),public.canonical_forecast_workload_capacity_v1_labor_evidence(uuid,timestamptz,timestamptz),public.canonical_forecast_workload_capacity_v1_backlog_evidence(uuid,timestamptz),public.canonical_forecast_workload_capacity_v1_capacity_calculation(uuid,timestamptz,timestamptz,timestamptz,text),public.canonical_forecast_workload_capacity_v1_capacity_evidence(uuid,timestamptz,timestamptz,timestamptz),public.canonical_forecast_workload_capacity_v1_capacity_evidence(uuid,timestamptz,timestamptz),public.canonical_forecast_workload_capacity_v1_window_evidence(uuid,timestamptz,timestamptz),public.canonical_forecast_workload_capacity_v1_source_counts(uuid),public.canonical_forecast_workload_capacity_v1_review_source(uuid,text,text,uuid,text),public.canonical_forecast_workload_capacity_v1_window_current(uuid,public.canonical_forecast_workload_capacity_windows_v1),public.canonical_forecast_workload_capacity_v1_origin_input(uuid,timestamptz,timestamptz),public.canonical_forecast_workload_capacity_v1_origin_current(uuid,public.canonical_forecast_workload_capacity_origins_v1),public.canonical_forecast_workload_capacity_v1_origin_projection(public.canonical_forecast_workload_capacity_origins_v1,text,boolean),public.canonical_forecast_workload_capacity_v1_evaluation_projection(public.canonical_forecast_workload_capacity_evaluations_v1,text,boolean),public.canonical_forecast_workload_capacity_v1_evaluation_current(uuid,public.canonical_forecast_workload_capacity_evaluations_v1) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_workload_capacity_v1_prerequisites(uuid,uuid,text,uuid),public.canonical_forecast_workload_capacity_v1_review_current(uuid,uuid,text,uuid,text,text,uuid,text),public.canonical_forecast_workload_capacity_v1_backlog_unschedule(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,text),public.canonical_forecast_workload_capacity_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text),public.canonical_forecast_workload_capacity_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,uuid,text,text,integer,text,bigint,text,text),public.canonical_forecast_workload_capacity_v1_window_finalize(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz,text),public.canonical_forecast_workload_capacity_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text),public.canonical_forecast_workload_capacity_v1_origin_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_workload_capacity_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_workload_capacity_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='225_canonical_forecast_constrained_capacity_v1.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_constrained_capacity_origins_v1') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_forecast_constrained_capacity_source_fences_v1'),
          ('canonical_forecast_constrained_capacity_source_events_v1'),
          ('canonical_forecast_constrained_capacity_methods_v1'),
          ('canonical_forecast_constrained_capacity_epochs_v1'),
          ('canonical_forecast_constrained_capacity_reviews_v1'),
          ('canonical_forecast_constrained_capacity_origins_v1'),
          ('canonical_forecast_constrained_capacity_outcomes_v1'),
          ('canonical_forecast_constrained_capacity_evaluations_v1')) required(table_name)
          WHERE pg_catalog.to_regclass('public.'||required.table_name) IS NULL) THEN
          RAISE EXCEPTION 'Required constrained-capacity v1 authority is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_constrained_capacity_v1_prerequisites(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_review_current(uuid,uuid,text,uuid,text,text,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,uuid,text,bigint,text,jsonb,text,text)'),
          ('public.canonical_forecast_constrained_capacity_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text)'),
          ('public.canonical_forecast_constrained_capacity_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text)'),
          ('public.canonical_forecast_constrained_capacity_v1_origin_read(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_outcome_capture(uuid,uuid,text,uuid,text,text,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_outcome_read(uuid,uuid,text,uuid,uuid,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_source_capture()'),
          ('public.canonical_forecast_constrained_capacity_v1_immutable()'),
          ('public.canonical_forecast_constrained_capacity_v1_lock_sources(uuid)'),
          ('public.canonical_forecast_constrained_capacity_v1_source_baseline(uuid,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_source_payload_at(uuid,text,text,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_source_identity(uuid,text,text,uuid,jsonb)'),
	          ('public.canonical_forecast_constrained_capacity_v1_review_current_internal(uuid,text,text,uuid)'),
	          ('public.canonical_forecast_constrained_capacity_v1_review_at(uuid,text,text,uuid,timestamptz)'),
	          ('public.canonical_forecast_constrained_capacity_v1_scope_population_valid(uuid,jsonb,timestamptz,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_m24_bases_current(uuid,public.canonical_forecast_constrained_capacity_reviews_v1)'),
          ('public.canonical_forecast_constrained_capacity_v1_job_review_covers(uuid,public.canonical_forecast_constrained_capacity_reviews_v1,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_review_is_current(uuid,public.canonical_forecast_constrained_capacity_reviews_v1)'),
          ('public.canonical_forecast_constrained_capacity_v1_scope_calculation(uuid,public.canonical_forecast_constrained_capacity_reviews_v1,timestamptz,timestamptz,timestamptz,jsonb)'),
          ('public.canonical_forecast_constrained_capacity_v1_working_windows(jsonb,timestamptz,timestamptz,text)'),
          ('public.canonical_forecast_constrained_capacity_v1_subject_present(uuid,text,text,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_exact_pack(jsonb)'),
          ('public.canonical_forecast_constrained_capacity_v1_exact_match(jsonb,jsonb,jsonb,text)'),
          ('public.canonical_forecast_constrained_capacity_v1_scope_segment(uuid,public.canonical_forecast_constrained_capacity_reviews_v1,timestamptz,timestamptz,jsonb,text)'),
          ('public.canonical_forecast_constrained_capacity_v1_work_census(uuid,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_schedule_timeline(uuid,uuid,timestamptz,timestamptz,timestamptz,boolean)'),
          ('public.canonical_forecast_constrained_capacity_v1_work_census_period(uuid,timestamptz,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_complete_input(uuid,timestamptz,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_results(uuid,timestamptz,timestamptz,timestamptz,jsonb)'),
          ('public.canonical_forecast_constrained_capacity_v1_origin_current(uuid,public.canonical_forecast_constrained_capacity_origins_v1)'),
          ('public.canonical_forecast_constrained_capacity_v1_outcome_current(uuid,public.canonical_forecast_constrained_capacity_outcomes_v1)'),
          ('public.canonical_forecast_constrained_capacity_v1_evaluation_current(uuid,public.canonical_forecast_constrained_capacity_evaluations_v1)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required constrained-capacity v1 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_constrained_capacity_v1_uuid_array(jsonb,integer)'),
          ('public.canonical_forecast_constrained_capacity_v1_intervals(jsonb)'),
          ('public.canonical_forecast_constrained_capacity_v1_definition_valid(text,jsonb)'),
          ('public.canonical_forecast_constrained_capacity_v1_source_subject(text,jsonb)'),
          ('public.canonical_forecast_constrained_capacity_v1_review_projection(public.canonical_forecast_constrained_capacity_reviews_v1,boolean)'),
          ('public.canonical_forecast_constrained_capacity_v1_interval_minutes(jsonb,timestamptz,timestamptz)'),
          ('public.canonical_forecast_constrained_capacity_v1_origin_projection(public.canonical_forecast_constrained_capacity_origins_v1,text,boolean)'),
          ('public.canonical_forecast_constrained_capacity_v1_outcome_projection(public.canonical_forecast_constrained_capacity_outcomes_v1,text,boolean)'),
          ('public.canonical_forecast_constrained_capacity_v1_evaluation_projection(public.canonical_forecast_constrained_capacity_evaluations_v1,text,boolean)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND NOT routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required constrained-capacity v1 projection security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_forecast_constrained_capacity_source_events_v1','z_m26_p5b_immutable_source_events'),
          ('canonical_forecast_constrained_capacity_methods_v1','z_m26_p5b_immutable_methods'),
          ('canonical_forecast_constrained_capacity_epochs_v1','z_m26_p5b_immutable_epochs'),
          ('canonical_forecast_constrained_capacity_reviews_v1','z_m26_p5b_immutable_reviews'),
          ('canonical_forecast_constrained_capacity_origins_v1','z_m26_p5b_immutable_origins'),
          ('canonical_forecast_constrained_capacity_outcomes_v1','z_m26_p5b_immutable_outcomes'),
          ('canonical_forecast_constrained_capacity_evaluations_v1','z_m26_p5b_immutable_evaluations')) required(table_name,trigger_name)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.'||required.table_name)
             AND trigger_value.tgname=required.trigger_name
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
             AND trigger_value.tgfoid='public.canonical_forecast_constrained_capacity_v1_immutable()'::regprocedure
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required constrained-capacity v1 immutability is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('workforce_crews','z_m26_p5b_source_crews'),
          ('workforce_crew_members','z_m26_p5b_source_crew_members'),
          ('workforce_skills','z_m26_p5b_source_skills'),
          ('workforce_profile_skills','z_m26_p5b_source_profile_skills'),
          ('canonical_business_profiles','z_m26_p5b_source_business_profiles'),
          ('tenant_assets','z_m26_p5b_source_assets'),
          ('tenant_asset_service_capabilities','z_m26_p5b_source_asset_capabilities'),
          ('canonical_equipment_events','z_m26_p5b_source_equipment_events'),
          ('canonical_equipment_plans','z_m26_p5b_source_equipment_plans'),
          ('canonical_equipment_readiness_plans','z_m26_p5b_source_equipment_readiness'),
          ('canonical_travel_plans','z_m26_p5b_source_travel_plans'),
          ('canonical_schedule_assignments','z_m26_p5b_source_schedule_assignments'),
          ('canonical_schedule_assignment_revisions','z_m26_p5b_source_schedule_revisions'),
          ('canonical_schedule_approvals','z_m26_p5b_source_schedule_approvals'),
          ('canonical_schedule_human_approvals','z_m26_p5b_source_human_approvals'),
          ('canonical_workforce_availability_revisions','z_m26_p5b_source_availability_revisions'),
          ('canonical_estimates','z_m26_p5b_source_estimates'),
          ('canonical_completion_records','z_m26_p5b_source_completion_records'),
          ('canonical_opportunities','z_m26_p5b_source_opportunities')) required(table_name,trigger_name)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            JOIN pg_catalog.pg_class table_value ON table_value.oid=trigger_value.tgrelid
            WHERE table_value.oid=pg_catalog.to_regclass('public.'||required.table_name)
             AND table_value.relkind='r' AND NOT table_value.relispartition
             AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_inherits inheritance_value
               WHERE inheritance_value.inhrelid=table_value.oid OR inheritance_value.inhparent=table_value.oid)
             AND trigger_value.tgname=required.trigger_name AND trigger_value.tgenabled='O'
             AND trigger_value.tgtype=31 AND trigger_value.tgqual IS NULL AND trigger_value.tgnargs=0
             AND trigger_value.tgattr=''::pg_catalog.int2vector
             AND trigger_value.tgconstraint=0 AND trigger_value.tgconstrrelid=0 AND trigger_value.tgconstrindid=0
             AND NOT trigger_value.tgdeferrable AND NOT trigger_value.tginitdeferred
             AND trigger_value.tgparentid=0 AND trigger_value.tgoldtable IS NULL AND trigger_value.tgnewtable IS NULL
             AND trigger_value.tgfoid='public.canonical_forecast_constrained_capacity_v1_source_capture()'::regprocedure
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required constrained-capacity v1 source capture is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_constrained_capacity_source_fences_v1,public.canonical_forecast_constrained_capacity_source_events_v1,public.canonical_forecast_constrained_capacity_methods_v1,public.canonical_forecast_constrained_capacity_epochs_v1,public.canonical_forecast_constrained_capacity_reviews_v1,public.canonical_forecast_constrained_capacity_origins_v1,public.canonical_forecast_constrained_capacity_outcomes_v1,public.canonical_forecast_constrained_capacity_evaluations_v1 FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_constrained_capacity_source_order_v1 FROM %I',runtime_role);
	        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_constrained_capacity_v1_source_capture(),public.canonical_forecast_constrained_capacity_v1_immutable(),public.canonical_forecast_constrained_capacity_v1_lock_sources(uuid),public.canonical_forecast_constrained_capacity_v1_source_baseline(uuid,timestamptz),public.canonical_forecast_constrained_capacity_v1_source_payload_at(uuid,text,text,timestamptz),public.canonical_forecast_constrained_capacity_v1_source_subject(text,jsonb),public.canonical_forecast_constrained_capacity_v1_uuid_array(jsonb,integer),public.canonical_forecast_constrained_capacity_v1_intervals(jsonb),public.canonical_forecast_constrained_capacity_v1_definition_valid(text,jsonb),public.canonical_forecast_constrained_capacity_v1_source_identity(uuid,text,text,uuid,jsonb),public.canonical_forecast_constrained_capacity_v1_review_current_internal(uuid,text,text,uuid),public.canonical_forecast_constrained_capacity_v1_review_at(uuid,text,text,uuid,timestamptz),public.canonical_forecast_constrained_capacity_v1_scope_population_valid(uuid,jsonb,timestamptz,timestamptz),public.canonical_forecast_constrained_capacity_v1_m24_bases_current(uuid,public.canonical_forecast_constrained_capacity_reviews_v1),public.canonical_forecast_constrained_capacity_v1_job_review_covers(uuid,public.canonical_forecast_constrained_capacity_reviews_v1,timestamptz),public.canonical_forecast_constrained_capacity_v1_review_is_current(uuid,public.canonical_forecast_constrained_capacity_reviews_v1),public.canonical_forecast_constrained_capacity_v1_review_projection(public.canonical_forecast_constrained_capacity_reviews_v1,boolean),public.canonical_forecast_constrained_capacity_v1_interval_minutes(jsonb,timestamptz,timestamptz),public.canonical_forecast_constrained_capacity_v1_scope_calculation(uuid,public.canonical_forecast_constrained_capacity_reviews_v1,timestamptz,timestamptz,timestamptz,jsonb),public.canonical_forecast_constrained_capacity_v1_working_windows(jsonb,timestamptz,timestamptz,text),public.canonical_forecast_constrained_capacity_v1_subject_present(uuid,text,text,timestamptz),public.canonical_forecast_constrained_capacity_v1_exact_pack(jsonb),public.canonical_forecast_constrained_capacity_v1_exact_match(jsonb,jsonb,jsonb,text),public.canonical_forecast_constrained_capacity_v1_scope_segment(uuid,public.canonical_forecast_constrained_capacity_reviews_v1,timestamptz,timestamptz,jsonb,text),public.canonical_forecast_constrained_capacity_v1_work_census(uuid,timestamptz),public.canonical_forecast_constrained_capacity_v1_schedule_timeline(uuid,uuid,timestamptz,timestamptz,timestamptz,boolean),public.canonical_forecast_constrained_capacity_v1_work_census_period(uuid,timestamptz,timestamptz),public.canonical_forecast_constrained_capacity_v1_complete_input(uuid,timestamptz,timestamptz),public.canonical_forecast_constrained_capacity_v1_results(uuid,timestamptz,timestamptz,timestamptz,jsonb),public.canonical_forecast_constrained_capacity_v1_origin_current(uuid,public.canonical_forecast_constrained_capacity_origins_v1),public.canonical_forecast_constrained_capacity_v1_origin_projection(public.canonical_forecast_constrained_capacity_origins_v1,text,boolean),public.canonical_forecast_constrained_capacity_v1_outcome_current(uuid,public.canonical_forecast_constrained_capacity_outcomes_v1),public.canonical_forecast_constrained_capacity_v1_outcome_projection(public.canonical_forecast_constrained_capacity_outcomes_v1,text,boolean),public.canonical_forecast_constrained_capacity_v1_evaluation_current(uuid,public.canonical_forecast_constrained_capacity_evaluations_v1),public.canonical_forecast_constrained_capacity_v1_evaluation_projection(public.canonical_forecast_constrained_capacity_evaluations_v1,text,boolean) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_constrained_capacity_v1_prerequisites(uuid,uuid,text,uuid),public.canonical_forecast_constrained_capacity_v1_review_current(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_constrained_capacity_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,uuid,text,bigint,text,jsonb,text,text),public.canonical_forecast_constrained_capacity_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text),public.canonical_forecast_constrained_capacity_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text),public.canonical_forecast_constrained_capacity_v1_origin_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_constrained_capacity_v1_outcome_capture(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_constrained_capacity_v1_outcome_read(uuid,uuid,text,uuid,uuid,uuid),public.canonical_forecast_constrained_capacity_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,uuid),public.canonical_forecast_constrained_capacity_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='226_canonical_forecast_capacity_advisory_v1.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_capacity_advisory_origins_v1') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_forecast_capacity_advisory_methods_v1'),
          ('canonical_forecast_capacity_advisory_reviews_v1'),
          ('canonical_forecast_capacity_advisory_epochs_v1'),
          ('canonical_forecast_capacity_advisory_origins_v1'),
          ('canonical_forecast_capacity_advisory_decisions_v1'),
          ('canonical_forecast_capacity_advisory_outcomes_v1'),
          ('canonical_forecast_capacity_advisory_evaluations_v1'),
          ('canonical_forecast_capacity_advisory_continuations_v1'),
          ('canonical_forecast_capacity_advisory_continuation_events_v1'),
          ('canonical_forecast_capacity_advisory_continuation_attempts_v1')) required(table_name)
          WHERE pg_catalog.to_regclass('public.'||required.table_name) IS NULL) THEN
          RAISE EXCEPTION 'Required capacity-advisory v1 authority is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_advisory_v1_prerequisites(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_current(uuid,uuid,text,uuid,text,text,text,text,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,text,text,uuid,text,bigint,text,jsonb,text,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_read(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,text,bigint,text,text,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_decision_read(uuid,uuid,text,uuid,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_outcome_prepare(uuid,uuid,text,uuid,text,text,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_outcome_capture(uuid,uuid,text,uuid,text,text,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_outcome_read(uuid,uuid,text,uuid,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_immutable()'),
          ('public.canonical_forecast_capacity_advisory_v1_lock_sources(uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_current_internal(uuid,text,text,text,text,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_basis(uuid,text,text,jsonb,jsonb,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_source(uuid,text,text,uuid,jsonb,timestamptz)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_review_historical_current(uuid,public.canonical_forecast_capacity_advisory_reviews_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_manifest_pinned(uuid,jsonb,jsonb,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_workload_origin_historical_current(uuid,public.canonical_forecast_workload_capacity_origins_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_constraint_manifest_current(uuid,jsonb,timestamptz,timestamptz)'),
          ('public.canonical_forecast_capacity_advisory_v1_workload_evaluation_historical_current(uuid,public.canonical_forecast_workload_capacity_evaluations_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_source(uuid,text,text,text,text,uuid,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_is_current(uuid,public.canonical_forecast_capacity_advisory_reviews_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_policy_manifest(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_manifest(uuid,text,uuid,jsonb,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_epoch_current(uuid,public.canonical_forecast_capacity_advisory_epochs_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_results(uuid,timestamptz,timestamptz,timestamptz,jsonb,jsonb,jsonb,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_current(uuid,public.canonical_forecast_capacity_advisory_origins_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_latest_decision(uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_outcome_current(uuid,public.canonical_forecast_capacity_advisory_outcomes_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_evaluation_current(uuid,public.canonical_forecast_capacity_advisory_evaluations_v1)'),
	          ('public.canonical_forecast_capacity_advisory_v1_continuation_current(uuid,public.canonical_forecast_capacity_advisory_continuations_v1)'),
	          ('public.canonical_forecast_capacity_advisory_v1_continuation_authority_current(uuid,public.canonical_forecast_capacity_advisory_continuations_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_continuation_projection(public.canonical_forecast_capacity_advisory_continuations_v1,boolean)'),
          ('public.canonical_forecast_capacity_advisory_v1_continuation_reserve(uuid,uuid,text,uuid,text,text,uuid,text,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_continuation_read(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_period_historical_current(uuid,public.canonical_forecast_capacity_advisory_reviews_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_manifest_period(uuid,text,uuid,uuid,jsonb,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_continuation_workload_capture(uuid,public.canonical_forecast_capacity_advisory_continuations_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_source_v2(uuid,text,text,text,text,uuid,jsonb,uuid,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_review_mutate_v2(uuid,uuid,text,uuid,text,text,text,text,text,text,uuid,text,bigint,text,jsonb,text,text,uuid,uuid)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_non_demand_current(uuid,public.canonical_forecast_capacity_advisory_origins_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_input_demand_current(uuid,public.canonical_forecast_capacity_advisory_origins_v1)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_manifest_corrected(uuid,jsonb,jsonb,jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_capture_v2(uuid,uuid,text,uuid,text,text,text,text,uuid)'),
	          ('public.canonical_forecast_capacity_advisory_v1_continuation_due(integer)'),
	          ('public.canonical_forecast_capacity_advisory_v1_continuation_claim_due(text[])'),
	          ('public.canonical_forecast_capacity_advisory_v1_continuation_activate(uuid,uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity-advisory v1 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_advisory_v1_policy_valid(jsonb)'),
          ('public.canonical_forecast_capacity_advisory_v1_demand_valid(jsonb,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_origin_projection(public.canonical_forecast_capacity_advisory_origins_v1,text,boolean,text)'),
          ('public.canonical_forecast_capacity_advisory_v1_outcome_projection(public.canonical_forecast_capacity_advisory_outcomes_v1,text,boolean)'),
          ('public.canonical_forecast_capacity_advisory_v1_evaluation_projection(public.canonical_forecast_capacity_advisory_evaluations_v1,text,boolean)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND NOT routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity-advisory v1 projection security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_forecast_capacity_advisory_methods_v1'),
          ('canonical_forecast_capacity_advisory_reviews_v1'),
          ('canonical_forecast_capacity_advisory_epochs_v1'),
          ('canonical_forecast_capacity_advisory_origins_v1'),
          ('canonical_forecast_capacity_advisory_decisions_v1'),
          ('canonical_forecast_capacity_advisory_outcomes_v1'),
          ('canonical_forecast_capacity_advisory_evaluations_v1'),
          ('canonical_forecast_capacity_advisory_continuations_v1'),
          ('canonical_forecast_capacity_advisory_continuation_events_v1')) required(table_name)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.'||required.table_name)
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
             AND trigger_value.tgfoid='public.canonical_forecast_capacity_advisory_v1_immutable()'::regprocedure
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required capacity-advisory v1 immutability is missing';
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_capacity_advisory_methods_v1,public.canonical_forecast_capacity_advisory_reviews_v1,public.canonical_forecast_capacity_advisory_epochs_v1,public.canonical_forecast_capacity_advisory_origins_v1,public.canonical_forecast_capacity_advisory_decisions_v1,public.canonical_forecast_capacity_advisory_outcomes_v1,public.canonical_forecast_capacity_advisory_evaluations_v1,public.canonical_forecast_capacity_advisory_continuations_v1,public.canonical_forecast_capacity_advisory_continuation_events_v1,public.canonical_forecast_capacity_advisory_continuation_attempts_v1 FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_advisory_v1_immutable(),public.canonical_forecast_capacity_advisory_v1_lock_sources(uuid),public.canonical_forecast_capacity_advisory_v1_policy_valid(jsonb),public.canonical_forecast_capacity_advisory_v1_demand_valid(jsonb,text),public.canonical_forecast_capacity_advisory_v1_review_current_internal(uuid,text,text,text,text,uuid),public.canonical_forecast_capacity_advisory_v1_demand_basis(uuid,text,text,jsonb,jsonb,jsonb),public.canonical_forecast_capacity_advisory_v1_demand_source(uuid,text,text,uuid,jsonb,timestamptz),public.canonical_forecast_capacity_advisory_v1_demand_review_historical_current(uuid,public.canonical_forecast_capacity_advisory_reviews_v1),public.canonical_forecast_capacity_advisory_v1_demand_manifest_pinned(uuid,jsonb,jsonb,jsonb),public.canonical_forecast_capacity_advisory_v1_workload_origin_historical_current(uuid,public.canonical_forecast_workload_capacity_origins_v1),public.canonical_forecast_capacity_advisory_v1_constraint_manifest_current(uuid,jsonb,timestamptz,timestamptz),public.canonical_forecast_capacity_advisory_v1_workload_evaluation_historical_current(uuid,public.canonical_forecast_workload_capacity_evaluations_v1),public.canonical_forecast_capacity_advisory_v1_review_source(uuid,text,text,text,text,uuid,jsonb),public.canonical_forecast_capacity_advisory_v1_review_is_current(uuid,public.canonical_forecast_capacity_advisory_reviews_v1),public.canonical_forecast_capacity_advisory_v1_policy_manifest(uuid,timestamptz),public.canonical_forecast_capacity_advisory_v1_demand_manifest(uuid,text,uuid,jsonb,jsonb),public.canonical_forecast_capacity_advisory_v1_epoch_current(uuid,public.canonical_forecast_capacity_advisory_epochs_v1),public.canonical_forecast_capacity_advisory_v1_results(uuid,timestamptz,timestamptz,timestamptz,jsonb,jsonb,jsonb,jsonb),public.canonical_forecast_capacity_advisory_v1_origin_current(uuid,public.canonical_forecast_capacity_advisory_origins_v1),public.canonical_forecast_capacity_advisory_v1_origin_projection(public.canonical_forecast_capacity_advisory_origins_v1,text,boolean,text),public.canonical_forecast_capacity_advisory_v1_latest_decision(uuid,uuid),public.canonical_forecast_capacity_advisory_v1_outcome_current(uuid,public.canonical_forecast_capacity_advisory_outcomes_v1),public.canonical_forecast_capacity_advisory_v1_outcome_projection(public.canonical_forecast_capacity_advisory_outcomes_v1,text,boolean),public.canonical_forecast_capacity_advisory_v1_evaluation_current(uuid,public.canonical_forecast_capacity_advisory_evaluations_v1),public.canonical_forecast_capacity_advisory_v1_evaluation_projection(public.canonical_forecast_capacity_advisory_evaluations_v1,text,boolean) FROM %I',runtime_role);
	        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_advisory_v1_continuation_current(uuid,public.canonical_forecast_capacity_advisory_continuations_v1),public.canonical_forecast_capacity_advisory_v1_continuation_authority_current(uuid,public.canonical_forecast_capacity_advisory_continuations_v1),public.canonical_forecast_capacity_advisory_v1_continuation_projection(public.canonical_forecast_capacity_advisory_continuations_v1,boolean),public.canonical_forecast_capacity_advisory_v1_review_period_historical_current(uuid,public.canonical_forecast_capacity_advisory_reviews_v1),public.canonical_forecast_capacity_advisory_v1_demand_manifest_period(uuid,text,uuid,uuid,jsonb,jsonb),public.canonical_forecast_capacity_advisory_v1_continuation_workload_capture(uuid,public.canonical_forecast_capacity_advisory_continuations_v1),public.canonical_forecast_capacity_advisory_v1_review_source_v2(uuid,text,text,text,text,uuid,jsonb,uuid,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_origin_non_demand_current(uuid,public.canonical_forecast_capacity_advisory_origins_v1),public.canonical_forecast_capacity_advisory_v1_origin_input_demand_current(uuid,public.canonical_forecast_capacity_advisory_origins_v1),public.canonical_forecast_capacity_advisory_v1_demand_manifest_corrected(uuid,jsonb,jsonb,jsonb) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_advisory_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,text,text,text,uuid,text,bigint,text,jsonb,text,text),public.canonical_forecast_capacity_advisory_v1_origin_capture(uuid,uuid,text,uuid,text,text,text,text) FROM %I',runtime_role);
	        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_advisory_v1_prerequisites(uuid,uuid,text,uuid),public.canonical_forecast_capacity_advisory_v1_review_current(uuid,uuid,text,uuid,text,text,text,text,uuid),public.canonical_forecast_capacity_advisory_v1_review_mutate_v2(uuid,uuid,text,uuid,text,text,text,text,text,text,uuid,text,bigint,text,jsonb,text,text,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_epoch_capture(uuid,uuid,text,uuid,text,text,text,text),public.canonical_forecast_capacity_advisory_v1_origin_capture_v2(uuid,uuid,text,uuid,text,text,text,text,uuid),public.canonical_forecast_capacity_advisory_v1_origin_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_continuation_reserve(uuid,uuid,text,uuid,text,text,uuid,text,text),public.canonical_forecast_capacity_advisory_v1_continuation_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_continuation_due(integer),public.canonical_forecast_capacity_advisory_v1_continuation_claim_due(text[]),public.canonical_forecast_capacity_advisory_v1_continuation_activate(uuid,uuid),public.canonical_forecast_capacity_advisory_v1_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,text,bigint,text,text,text),public.canonical_forecast_capacity_advisory_v1_decision_read(uuid,uuid,text,uuid,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_outcome_prepare(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_capacity_advisory_v1_outcome_capture(uuid,uuid,text,uuid,text,text,uuid),public.canonical_forecast_capacity_advisory_v1_outcome_read(uuid,uuid,text,uuid,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,uuid),public.canonical_forecast_capacity_advisory_v1_evaluation_read(uuid,uuid,text,uuid,uuid,uuid) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='227_canonical_forecast_capacity_ui_v1.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v1_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v1_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,text,text)'),
          ('public.canonical_forecast_capacity_ui_v1_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v1 entry security is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
          WHERE routine.oid=pg_catalog.to_regprocedure(
            'public.canonical_forecast_capacity_ui_v1_history_item(text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,bigint,text)')
           AND NOT routine.prosecdef
           AND routine.provolatile='i'
           AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required capacity UI v1 helper security is missing';
        END IF;
        IF pg_catalog.to_regclass('public.canonical_forecast_capacity_ui_action_requests_v1') IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.canonical_forecast_capacity_ui_action_requests_v1')
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
             AND trigger_value.tgfoid='public.canonical_forecast_capacity_advisory_v1_immutable()'::regprocedure
             AND NOT trigger_value.tgisinternal) THEN
          RAISE EXCEPTION 'Required capacity UI v1 action authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v1_history_item(text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,bigint,text),
          public.canonical_forecast_capacity_ui_v1_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v1_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,text,text),
          public.canonical_forecast_capacity_ui_v1_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text)
          FROM PUBLIC;
        REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_capacity_ui_action_requests_v1 FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_capacity_ui_action_requests_v1 FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v1_history_item(text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,bigint,text),public.canonical_forecast_capacity_ui_v1_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v1_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,text,text),public.canonical_forecast_capacity_ui_v1_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v1_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v1_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,text,text),public.canonical_forecast_capacity_ui_v1_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='228_canonical_forecast_capacity_ui_v2.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v2_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v2_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v2_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text)'),
          ('public.canonical_forecast_capacity_ui_v2_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)'),
          ('public.canonical_forecast_capacity_ui_v2_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v2 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v2_child_key(text,text)'),
          ('public.canonical_forecast_capacity_ui_v2_scope_definition(text)'),
           ('public.canonical_forecast_capacity_ui_v2_demand_definition(text,jsonb,text,uuid)'),
           ('public.canonical_forecast_capacity_ui_v2_setup_plan(uuid)'),
           ('public.canonical_forecast_capacity_ui_v2_hiring_policy(uuid)'),
           ('public.canonical_forecast_capacity_ui_v2_correction_review(uuid)'),
           ('public.canonical_forecast_capacity_ui_v2_current_actions(uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v2 private helper security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('canonical_forecast_capacity_ui_setup_requests_v2'),
          ('canonical_forecast_capacity_ui_action_requests_v2')) required(table_name)
          WHERE pg_catalog.to_regclass('public.'||required.table_name) IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
            WHERE trigger_value.tgrelid=pg_catalog.to_regclass('public.'||required.table_name)
             AND trigger_value.tgenabled='O' AND trigger_value.tgtype=58
             AND trigger_value.tgfoid='public.canonical_forecast_capacity_advisory_v1_immutable()'::regprocedure
             AND NOT trigger_value.tgisinternal)) THEN
          RAISE EXCEPTION 'Required capacity UI v2 setup authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v2_child_key(text,text),
          public.canonical_forecast_capacity_ui_v2_scope_definition(text),
          public.canonical_forecast_capacity_ui_v2_demand_definition(text,jsonb,text,uuid),
           public.canonical_forecast_capacity_ui_v2_setup_plan(uuid),
           public.canonical_forecast_capacity_ui_v2_hiring_policy(uuid),
           public.canonical_forecast_capacity_ui_v2_correction_review(uuid),
          public.canonical_forecast_capacity_ui_v2_current_actions(uuid),
          public.canonical_forecast_capacity_ui_v2_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v2_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text),
          public.canonical_forecast_capacity_ui_v2_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text),
          public.canonical_forecast_capacity_ui_v2_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text)
          FROM PUBLIC;
        REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_capacity_ui_setup_requests_v2,
          public.canonical_forecast_capacity_ui_action_requests_v2 FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_capacity_ui_setup_requests_v2,public.canonical_forecast_capacity_ui_action_requests_v2 FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v2_child_key(text,text),public.canonical_forecast_capacity_ui_v2_scope_definition(text),public.canonical_forecast_capacity_ui_v2_demand_definition(text,jsonb,text,uuid),public.canonical_forecast_capacity_ui_v2_setup_plan(uuid),public.canonical_forecast_capacity_ui_v2_hiring_policy(uuid),public.canonical_forecast_capacity_ui_v2_correction_review(uuid),public.canonical_forecast_capacity_ui_v2_current_actions(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v2_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v2_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text),public.canonical_forecast_capacity_ui_v2_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text),public.canonical_forecast_capacity_ui_v2_decision_mutate(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='229_canonical_forecast_capacity_ui_v3.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v3_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v3_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v3_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text)'),
          ('public.canonical_forecast_capacity_ui_v3_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v3 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v3_remaining_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v3_scope_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v3_job_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v3_demand_definition(uuid,text,jsonb,text,uuid,jsonb)'),
          ('public.canonical_forecast_capacity_ui_v3_setup_plan(uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v3 private helper security is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v3_remaining_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v3_scope_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v3_job_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v3_demand_definition(uuid,text,jsonb,text,uuid,jsonb),
          public.canonical_forecast_capacity_ui_v3_setup_plan(uuid),
          public.canonical_forecast_capacity_ui_v3_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v3_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text),
          public.canonical_forecast_capacity_ui_v3_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v3_remaining_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v3_scope_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v3_job_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v3_demand_definition(uuid,text,jsonb,text,uuid,jsonb),public.canonical_forecast_capacity_ui_v3_setup_plan(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v3_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v3_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text),public.canonical_forecast_capacity_ui_v3_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='230_canonical_forecast_capacity_ui_v4.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v4_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v4_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v4_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text)'),
          ('public.canonical_forecast_capacity_ui_v4_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v4 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v4_scope_plan(uuid,timestamptz,jsonb)'),
          ('public.canonical_forecast_capacity_ui_v4_job_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v4_setup_plan(uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v4 private helper security is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v4_scope_plan(uuid,timestamptz,jsonb),
          public.canonical_forecast_capacity_ui_v4_job_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v4_setup_plan(uuid),
          public.canonical_forecast_capacity_ui_v4_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v4_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),
          public.canonical_forecast_capacity_ui_v4_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v4_scope_plan(uuid,timestamptz,jsonb),public.canonical_forecast_capacity_ui_v4_job_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v4_setup_plan(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v4_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v4_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),public.canonical_forecast_capacity_ui_v4_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='231_canonical_forecast_capacity_ui_v5.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v5_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v5_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v5_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text)'),
          ('public.canonical_forecast_capacity_ui_v5_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v5 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v5_scope_plan(uuid,timestamptz,jsonb)'),
          ('public.canonical_forecast_capacity_ui_v5_job_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v5_setup_plan(uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v5 private helper security is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v5_scope_plan(uuid,timestamptz,jsonb),
          public.canonical_forecast_capacity_ui_v5_job_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v5_setup_plan(uuid),
          public.canonical_forecast_capacity_ui_v5_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v5_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),
          public.canonical_forecast_capacity_ui_v5_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v5_scope_plan(uuid,timestamptz,jsonb),public.canonical_forecast_capacity_ui_v5_job_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v5_setup_plan(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v5_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v5_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),public.canonical_forecast_capacity_ui_v5_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='232_canonical_forecast_capacity_ui_v6.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v6_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v6_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v6_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text)'),
          ('public.canonical_forecast_capacity_ui_v6_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v6 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v6_scope_plan(uuid,timestamptz,jsonb)'),
          ('public.canonical_forecast_capacity_ui_v6_job_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v6_setup_plan(uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v6 private helper security is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v6_scope_plan(uuid,timestamptz,jsonb),
          public.canonical_forecast_capacity_ui_v6_job_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v6_setup_plan(uuid),
          public.canonical_forecast_capacity_ui_v6_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v6_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),
          public.canonical_forecast_capacity_ui_v6_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v6_scope_plan(uuid,timestamptz,jsonb),public.canonical_forecast_capacity_ui_v6_job_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v6_setup_plan(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v6_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v6_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),public.canonical_forecast_capacity_ui_v6_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='233_canonical_forecast_capacity_ui_v7.sql') OR
         pg_catalog.to_regprocedure('public.canonical_forecast_capacity_ui_v7_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v7_current(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_capacity_ui_v7_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text)'),
          ('public.canonical_forecast_capacity_ui_v7_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v7 entry security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_capacity_ui_v7_scope_plan(uuid,timestamptz,jsonb)'),
          ('public.canonical_forecast_capacity_ui_v7_job_plan(uuid,timestamptz)'),
          ('public.canonical_forecast_capacity_ui_v7_setup_plan(uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required capacity UI v7 private helper security is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_capacity_ui_v7_scope_plan(uuid,timestamptz,jsonb),
          public.canonical_forecast_capacity_ui_v7_job_plan(uuid,timestamptz),
          public.canonical_forecast_capacity_ui_v7_setup_plan(uuid),
          public.canonical_forecast_capacity_ui_v7_current(uuid,uuid,text,uuid),
          public.canonical_forecast_capacity_ui_v7_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),
          public.canonical_forecast_capacity_ui_v7_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_capacity_ui_v7_scope_plan(uuid,timestamptz,jsonb),public.canonical_forecast_capacity_ui_v7_job_plan(uuid,timestamptz),public.canonical_forecast_capacity_ui_v7_setup_plan(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capacity_ui_v7_current(uuid,uuid,text,uuid),public.canonical_forecast_capacity_ui_v7_setup_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,jsonb,text,text),public.canonical_forecast_capacity_ui_v7_action_mutate(uuid,uuid,text,uuid,text,text,text,uuid,uuid,uuid,bigint,text,text) TO %I',runtime_role);
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='234_canonical_forecast_integrated_commercial_baseline.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_integrated_commercial_positions') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_integrated_commercial_positions') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_integrated_method_registration') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_issued_source_fence()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_source_bound(text,integer,integer)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_commercial_immutable()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_integrated_commercial_closure_digest()') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_integrated_commercial_positions_recent') IS NULL THEN
          RAISE EXCEPTION 'Required integrated commercial baseline authority is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_integrated_issued_source_fence()'),
          ('public.canonical_forecast_integrated_source_bound(text,integer,integer)'),
          ('public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)'),
          ('public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)'),
          ('public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_integrated_commercial_closure_digest()')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required integrated commercial baseline function security is missing';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid='public.canonical_forecast_integrated_commercial_immutable()'::regprocedure
             AND NOT routine.prosecdef
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required integrated commercial baseline immutability security is missing';
        END IF;
        -- Check the exact trigger semantics before computing the live closure.
        -- Trigger topology is itself closure input, so a poison must be
        -- identified as a binding failure rather than merely a digest drift.
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
             WHERE trigger_value.tgrelid='public.canonical_customer_estimate_versions'::regclass
              AND trigger_value.tgname='canonical_forecast_integrated_issued_source_fence'
              AND NOT trigger_value.tgisinternal AND trigger_value.tgenabled='O'
              AND trigger_value.tgtype=7 AND trigger_value.tgqual IS NULL
              AND trigger_value.tgnargs=0 AND trigger_value.tgattr=''::int2vector
              AND trigger_value.tgconstraint=0 AND trigger_value.tgconstrrelid=0
              AND trigger_value.tgconstrindid=0 AND NOT trigger_value.tgdeferrable
              AND NOT trigger_value.tginitdeferred AND trigger_value.tgparentid=0
              AND trigger_value.tgoldtable IS NULL AND trigger_value.tgnewtable IS NULL
              AND trigger_value.tgfoid=
               'public.canonical_forecast_integrated_issued_source_fence()'::regprocedure) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
             WHERE trigger_value.tgrelid='public.canonical_forecast_booked_work_confirmations'::regclass
              AND trigger_value.tgname='canonical_forecast_integrated_confirmation_source_fence'
              AND NOT trigger_value.tgisinternal AND trigger_value.tgenabled='O'
              AND trigger_value.tgtype=7 AND trigger_value.tgqual IS NULL
              AND trigger_value.tgnargs=0 AND trigger_value.tgattr=''::int2vector
              AND trigger_value.tgconstraint=0 AND trigger_value.tgconstrrelid=0
              AND trigger_value.tgconstrindid=0 AND NOT trigger_value.tgdeferrable
              AND NOT trigger_value.tginitdeferred AND trigger_value.tgparentid=0
              AND trigger_value.tgoldtable IS NULL AND trigger_value.tgnewtable IS NULL
              AND trigger_value.tgfoid=
               'public.canonical_forecast_integrated_issued_source_fence()'::regprocedure) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
             WHERE trigger_value.tgrelid='public.canonical_forecast_integrated_commercial_positions'::regclass
              AND trigger_value.tgname='canonical_forecast_integrated_commercial_immutable'
              AND NOT trigger_value.tgisinternal AND trigger_value.tgenabled='O'
              AND trigger_value.tgtype=58 AND trigger_value.tgqual IS NULL
              AND trigger_value.tgnargs=0 AND trigger_value.tgattr=''::int2vector
              AND trigger_value.tgconstraint=0 AND trigger_value.tgconstrrelid=0
              AND trigger_value.tgconstrindid=0 AND NOT trigger_value.tgdeferrable
              AND NOT trigger_value.tginitdeferred AND trigger_value.tgparentid=0
              AND trigger_value.tgoldtable IS NULL AND trigger_value.tgnewtable IS NULL
              AND trigger_value.tgfoid=
               'public.canonical_forecast_integrated_commercial_immutable()'::regprocedure) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger trigger_value
             WHERE trigger_value.tgrelid='public.canonical_forecast_integrated_method_registration'::regclass
              AND trigger_value.tgname='canonical_forecast_integrated_method_registration_immutable'
              AND NOT trigger_value.tgisinternal AND trigger_value.tgenabled='O'
              AND trigger_value.tgtype=58 AND trigger_value.tgqual IS NULL
              AND trigger_value.tgnargs=0 AND trigger_value.tgattr=''::int2vector
              AND trigger_value.tgconstraint=0 AND trigger_value.tgconstrrelid=0
              AND trigger_value.tgconstrindid=0 AND NOT trigger_value.tgdeferrable
              AND NOT trigger_value.tginitdeferred AND trigger_value.tgparentid=0
              AND trigger_value.tgoldtable IS NULL AND trigger_value.tgnewtable IS NULL
              AND trigger_value.tgfoid=
               'public.canonical_forecast_price_flow_origin_immutable()'::regprocedure) THEN
          RAISE EXCEPTION 'Required integrated commercial baseline trigger binding is missing';
        END IF;
        -- Independently reconstruct migration 234's recursive live closure.
        -- Startup must not trust the registered digest or the digest function
        -- when deciding whether either one still describes the executable set.
        -- Match the digest helper's pinned namespace visibility so catalog
        -- display names contribute identical bytes under every caller path,
        -- then restore the caller's setting before the remaining checks.
        integrated_previous_search_path:=pg_catalog.current_setting('search_path');
        PERFORM pg_catalog.set_config(
          'search_path','pg_catalog, public, pg_temp',true);
        integrated_pending:=ARRAY[
          'public.canonical_forecast_integrated_issued_source_fence()'::regprocedure::oid,
          'public.canonical_forecast_integrated_source_bound(text,integer,integer)'::regprocedure::oid,
          'public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)'::regprocedure::oid,
          'public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)'::regprocedure::oid,
          'public.canonical_forecast_integrated_commercial_immutable()'::regprocedure::oid,
          'public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)'::regprocedure::oid,
          'public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)'::regprocedure::oid
        ];
        integrated_visited:=ARRAY[]::oid[];
        integrated_entries:=ARRAY['PRICE_FLOW_CLOSURE:'||
          public.canonical_forecast_price_flow_method_closure_digest()]::text[];
        integrated_trigger_count:=0;
        FOR integrated_attached IN SELECT trigger_value.tgrelid,
            trigger_value.tgname,trigger_value.tgfoid,trigger_value.tgenabled,
            pg_catalog.pg_get_triggerdef(trigger_value.oid) definition
          FROM pg_catalog.pg_trigger trigger_value
          WHERE NOT trigger_value.tgisinternal AND (
            (trigger_value.tgrelid='public.canonical_customer_estimate_versions'::regclass AND
             trigger_value.tgname='canonical_forecast_integrated_issued_source_fence') OR
            (trigger_value.tgrelid='public.canonical_forecast_booked_work_confirmations'::regclass AND
             trigger_value.tgname='canonical_forecast_integrated_confirmation_source_fence') OR
            (trigger_value.tgrelid='public.canonical_forecast_integrated_commercial_positions'::regclass AND
             trigger_value.tgname='canonical_forecast_integrated_commercial_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_integrated_method_registration'::regclass AND
             trigger_value.tgname='canonical_forecast_integrated_method_registration_immutable'))
          ORDER BY trigger_value.tgrelid::regclass::text,trigger_value.tgname LOOP
          integrated_entries:=pg_catalog.array_append(integrated_entries,'TRIGGER:'||
            integrated_attached.tgrelid::regclass::text||':'||
            integrated_attached.tgname||':'||integrated_attached.tgenabled::text||':'||
            integrated_attached.definition);
          integrated_pending:=pg_catalog.array_append(
            integrated_pending,integrated_attached.tgfoid);
          integrated_trigger_count:=integrated_trigger_count+1;
        END LOOP;
        IF integrated_trigger_count<>4 THEN
          RAISE EXCEPTION 'Required integrated commercial baseline closure is incomplete';
        END IF;
        WHILE pg_catalog.cardinality(integrated_pending)>0 LOOP
          integrated_current_oid:=integrated_pending[1];
          integrated_pending:=integrated_pending[2:pg_catalog.cardinality(integrated_pending)];
          IF integrated_current_oid=ANY(integrated_visited) THEN CONTINUE; END IF;
          integrated_visited:=pg_catalog.array_append(
            integrated_visited,integrated_current_oid);
          IF pg_catalog.cardinality(integrated_visited)>512 THEN
            RAISE EXCEPTION 'Required integrated commercial baseline closure exceeds reviewed bound';
          END IF;
          integrated_body:=pg_catalog.pg_get_functiondef(integrated_current_oid);
          IF integrated_body IS NULL THEN
            RAISE EXCEPTION 'Required integrated commercial baseline closure dependency is missing';
          END IF;
          integrated_entries:=pg_catalog.array_append(integrated_entries,'FUNCTION:'||
            integrated_current_oid::regprocedure::text||':'||
            pg_catalog.encode(pg_catalog.sha256(
              pg_catalog.convert_to(integrated_body,'UTF8')),'hex'));
          FOR integrated_matched IN SELECT pg_catalog.regexp_matches(integrated_body,
              'public\\.([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*\\(', 'g') LOOP
            FOR integrated_child IN SELECT routine.oid
              FROM pg_catalog.pg_proc routine
              WHERE routine.pronamespace='public'::regnamespace
               AND routine.proname=integrated_matched[1]
              ORDER BY routine.oid LOOP
              IF NOT integrated_child=ANY(integrated_visited) THEN
                integrated_pending:=pg_catalog.array_append(
                  integrated_pending,integrated_child);
              END IF;
            END LOOP;
          END LOOP;
        END LOOP;
        SELECT pg_catalog.string_agg(item,E'\n' ORDER BY item)
          INTO integrated_joined FROM pg_catalog.unnest(integrated_entries) item;
        integrated_closure:=pg_catalog.encode(pg_catalog.sha256(
          pg_catalog.convert_to(integrated_joined,'UTF8')),'hex');
        PERFORM pg_catalog.set_config(
          'search_path',integrated_previous_search_path,true);
        IF (SELECT count(*) FROM pg_catalog.pg_constraint constraint_value
              WHERE constraint_value.conrelid=
               'public.canonical_forecast_integrated_method_registration'::regclass
               AND constraint_value.contype IN ('p','c'))<>6 OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_constraint constraint_value
             WHERE constraint_value.conrelid=
              'public.canonical_forecast_integrated_method_registration'::regclass
              AND constraint_value.conname=
               'canonical_forecast_integrated_method_registration_pkey'
              AND constraint_value.contype='p' AND constraint_value.convalidated
              AND NOT constraint_value.condeferrable AND NOT constraint_value.condeferred
              AND pg_catalog.pg_get_constraintdef(constraint_value.oid)=
               'PRIMARY KEY (version)') OR
           EXISTS(SELECT 1 FROM (VALUES
             ('CHECK ((version = ''m26_integrated_commercial_price_closure_v1''::text))'),
             ('CHECK ((legacy_semantic_version = ''m26_selected_m24_deterministic_closure_v1''::text))'),
             ('CHECK ((governance_lineage_version = ''m26_complete_window_deterministic_closure_v2''::text))'),
             ('CHECK ((governance_lineage_digest ~ ''^[0-9a-f]{64}$''::text))'),
             ('CHECK ((dependency_closure_digest ~ ''^[0-9a-f]{64}$''::text))')
            ) required(definition)
            WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_constraint constraint_value
             WHERE constraint_value.conrelid=
              'public.canonical_forecast_integrated_method_registration'::regclass
              AND constraint_value.contype='c' AND constraint_value.convalidated
              AND NOT constraint_value.condeferrable AND NOT constraint_value.condeferred
              AND constraint_value.conislocal AND constraint_value.coninhcount=0
              AND NOT constraint_value.connoinherit
              AND pg_catalog.pg_get_constraintdef(constraint_value.oid)=required.definition)) OR
           (SELECT count(*) FROM public.canonical_forecast_integrated_method_registration)<>1 OR
           (SELECT count(*) FROM public.canonical_forecast_integrated_method_registration registration
             WHERE registration.version='m26_integrated_commercial_price_closure_v1'
              AND registration.legacy_semantic_version=
               'm26_selected_m24_deterministic_closure_v1'
              AND registration.governance_lineage_version=
               'm26_complete_window_deterministic_closure_v2'
              AND registration.governance_lineage_digest=(SELECT dependency_closure_digest
                FROM public.canonical_forecast_complete_window_governance_methods_v2
                WHERE version='m26_complete_window_deterministic_closure_v2')
              AND registration.dependency_closure_digest=
               integrated_closure
              AND public.canonical_forecast_integrated_commercial_closure_digest()=
               integrated_closure)<>1 THEN
          RAISE EXCEPTION 'Required integrated commercial baseline method registration is invalid';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_customer_estimate_versions'::regclass),
             ('public.canonical_forecast_booked_work_confirmations'::regclass),
             ('public.canonical_forecast_integrated_commercial_positions'::regclass),
             ('public.canonical_forecast_integrated_method_registration'::regclass)
            ) required(relation_id)
            WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class relation_value
              WHERE relation_value.oid=required.relation_id
               AND relation_value.relkind='r' AND NOT relation_value.relispartition
               AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_inherits inheritance
                WHERE inheritance.inhrelid=relation_value.oid
                   OR inheritance.inhparent=relation_value.oid))) THEN
          RAISE EXCEPTION 'Required integrated commercial baseline trigger binding is missing';
        END IF;
        IF pg_catalog.pg_get_indexdef(
             'public.canonical_forecast_integrated_commercial_positions_recent'::regclass) <>
           'CREATE INDEX canonical_forecast_integrated_commercial_positions_recent ON public.canonical_forecast_integrated_commercial_positions USING btree (organization_id, captured_at DESC, id DESC)' THEN
          RAISE EXCEPTION 'Required integrated commercial baseline index is invalid';
        END IF;
        IF has_table_privilege('public',
             'public.canonical_forecast_integrated_commercial_positions','SELECT') OR
           has_table_privilege('public',
             'public.canonical_forecast_integrated_commercial_positions','INSERT') OR
           has_table_privilege('public',
             'public.canonical_forecast_integrated_commercial_positions','UPDATE') OR
           has_table_privilege('public',
             'public.canonical_forecast_integrated_commercial_positions','DELETE') OR
           has_table_privilege('public',
              'public.canonical_forecast_integrated_commercial_positions','TRUNCATE') OR
           has_table_privilege('public',
              'public.canonical_forecast_integrated_commercial_positions','REFERENCES') OR
           has_table_privilege('public',
               'public.canonical_forecast_integrated_commercial_positions','TRIGGER') OR
           has_table_privilege('public',
             'public.canonical_forecast_integrated_method_registration',
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_integrated_issued_source_fence()'),
             ('public.canonical_forecast_integrated_source_bound(text,integer,integer)'),
             ('public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)'),
             ('public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)'),
             ('public.canonical_forecast_integrated_commercial_immutable()'),
             ('public.canonical_forecast_integrated_commercial_closure_digest()'),
             ('public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)'),
             ('public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)')) required(signature)
            WHERE has_function_privilege('public',required.signature,'EXECUTE')) THEN
          RAISE EXCEPTION 'Required integrated commercial baseline PUBLIC isolation is missing';
        END IF;
        REVOKE ALL PRIVILEGES ON TABLE
          public.canonical_forecast_integrated_commercial_positions,
          public.canonical_forecast_integrated_method_registration FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_integrated_issued_source_fence(),
          public.canonical_forecast_integrated_source_bound(text,integer,integer),
          public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text),
          public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid),
          public.canonical_forecast_integrated_commercial_immutable(),
          public.canonical_forecast_integrated_commercial_closure_digest(),
          public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text),
          public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_integrated_commercial_positions,public.canonical_forecast_integrated_method_registration FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_integrated_issued_source_fence(),public.canonical_forecast_integrated_source_bound(text,integer,integer),public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text),public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid),public.canonical_forecast_integrated_commercial_immutable(),public.canonical_forecast_integrated_commercial_closure_digest() FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text),public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid) TO %I',runtime_role);
        IF has_table_privilege(runtime_role,
             'public.canonical_forecast_integrated_commercial_positions','SELECT') OR
           has_table_privilege(runtime_role,
             'public.canonical_forecast_integrated_commercial_positions','INSERT') OR
           has_table_privilege(runtime_role,
             'public.canonical_forecast_integrated_commercial_positions','UPDATE') OR
           has_table_privilege(runtime_role,
             'public.canonical_forecast_integrated_commercial_positions','DELETE') OR
           has_table_privilege(runtime_role,
              'public.canonical_forecast_integrated_commercial_positions','TRUNCATE') OR
           has_table_privilege(runtime_role,
              'public.canonical_forecast_integrated_commercial_positions','REFERENCES') OR
           has_table_privilege(runtime_role,
               'public.canonical_forecast_integrated_commercial_positions','TRIGGER') OR
           has_table_privilege(runtime_role,
             'public.canonical_forecast_integrated_method_registration',
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_integrated_issued_source_fence()'),
             ('public.canonical_forecast_integrated_source_bound(text,integer,integer)'),
             ('public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)'),
             ('public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)'),
             ('public.canonical_forecast_integrated_commercial_immutable()'),
             ('public.canonical_forecast_integrated_commercial_closure_digest()')) required(signature)
             WHERE has_function_privilege(runtime_role,required.signature,'EXECUTE')) OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)','EXECUTE') THEN
          RAISE EXCEPTION 'Required integrated commercial baseline runtime entry points are missing';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='235_canonical_forecast_pipeline_scenarios.sql') OR
         pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_origins') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_forecast_pipeline_estimate_sources') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_test_clock') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_method_registration') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_policy_reviews') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_origins') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_evaluations') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_estimate_source_sequence') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_estimate_sources_recent') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_policy_recent') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_origins_recent') IS NULL OR
           pg_catalog.to_regclass('public.canonical_forecast_pipeline_scenario_evaluations_recent') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_immutable()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_estimate_source_insert()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_clock()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_booking_review_clock()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_method_closure_digest()') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text)') IS NULL OR
           pg_catalog.to_regprocedure('public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
          RAISE EXCEPTION 'Required pipeline scenario authority is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
          ('public.canonical_forecast_pipeline_estimate_source_insert()'),
          ('public.canonical_forecast_pipeline_scenario_clock()'),
          ('public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz)'),
          ('public.canonical_forecast_pipeline_scenario_booking_review_clock()'),
          ('public.canonical_forecast_pipeline_scenario_method_closure_digest()'),
          ('public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer)'),
          ('public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer)'),
          ('public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz)'),
          ('public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins)'),
          ('public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins)'),
          ('public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text)'),
          ('public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid)'),
          ('public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text)'),
          ('public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid)'),
          ('public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text)'),
          ('public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)')) required(signature)
          WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(required.signature)
             AND routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid='public.canonical_forecast_pipeline_scenario_immutable()'::regprocedure
             AND NOT routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required pipeline scenario function security is missing';
        END IF;
        IF EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_estimate_sources'::regclass,'r'::char),
             ('public.canonical_forecast_pipeline_scenario_test_clock'::regclass,'r'::char),
             ('public.canonical_forecast_pipeline_scenario_method_registration'::regclass,'r'::char),
             ('public.canonical_forecast_pipeline_scenario_policy_reviews'::regclass,'r'::char),
             ('public.canonical_forecast_pipeline_scenario_origins'::regclass,'r'::char),
             ('public.canonical_forecast_pipeline_scenario_evaluations'::regclass,'r'::char),
             ('public.canonical_forecast_pipeline_estimate_source_sequence'::regclass,'S'::char)
            ) required(relation_id,relation_kind)
            WHERE NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class relation_value
              WHERE relation_value.oid=required.relation_id
               AND relation_value.relkind=required.relation_kind
               AND relation_value.relpersistence='p'
               AND pg_catalog.pg_get_userbyid(relation_value.relowner)=current_user
               AND NOT relation_value.relispartition
               AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_inherits inheritance
                 WHERE inheritance.inhrelid=relation_value.oid
                    OR inheritance.inhparent=relation_value.oid))) THEN
           RAISE EXCEPTION 'Required pipeline scenario relation topology is invalid';
         END IF;
        -- Bind every reviewed column/default/nullability and every named
        -- constraint, including all FK targets and actions. The expected
        -- digests are over transparent catalog manifests, not migration rows
        -- or a helper owned by the Part 6B authority.
        IF EXISTS(
          WITH required(relation_name,column_digest,constraint_digest) AS (VALUES
            ('canonical_forecast_pipeline_estimate_sources',
             '33cc297c03a883f40b1fdab7bae3db1eb98cd35bf103e132e8757645f4256e69',
             '36f63ba7caab5864aff96418c89a9543be6d289c05e10253d5e54bdfd04c2bd0'),
            ('canonical_forecast_pipeline_scenario_evaluations',
             '4cc3d43684f5dcf885866bb7a09e1b719bf86769a635b8fea86518b132b62784',
             'a705d47b5a4494cebf9138884e68f5cef1f5d7e7735a70897b285acb4cc9ba82'),
            ('canonical_forecast_pipeline_scenario_method_registration',
             'e8df7684097b1365264ce15e81b219a9be51791504bea3736c80a150465f59d9',
             '358ef13e55b00a2899c2c8d3ad68b7ac4e02c8ab9ab7911a75cd3ff72accde27'),
            ('canonical_forecast_pipeline_scenario_origins',
             'e685b3b5fb4e1603f0c7513918810106715d767e37cc53ae2b5b6705efa521a3',
             '5c55565c9d55c4530de7a1322990ce3194d1f57ea243a1bb50430e14f6c89f72'),
            ('canonical_forecast_pipeline_scenario_policy_reviews',
             '2569318c639926e6ea95d2e83f8d9ecfc118101712ab616fd57bcad42f9e1efd',
             '96c3da130c0079b3eff0581764bb2006e0a999d7aff3b32f7e745852ed84ff4c'),
            ('canonical_forecast_pipeline_scenario_test_clock',
             '4c86766b8ca47adb1743ce53f3670f259bdb1fb27fe05fab1cb1bdf5254ab484',
             '9025694fd040d3437183fa59649c0edfa7377e095febc91a94fe4ab3d84af0c8')
          ), actual_columns AS (
            SELECT required.relation_name,
              pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                pg_catalog.string_agg(attribute.attnum::text||':'||
                  attribute.attname||':'||
                  pg_catalog.format_type(attribute.atttypid,attribute.atttypmod)||':'||
                  attribute.attnotnull::text||':'||COALESCE(
                    pg_catalog.pg_get_expr(default_value.adbin,default_value.adrelid),''),
                  E'\n' ORDER BY attribute.attnum),'UTF8')),'hex') digest
            FROM required
            JOIN pg_catalog.pg_attribute attribute
              ON attribute.attrelid=required.relation_name::regclass
            LEFT JOIN pg_catalog.pg_attrdef default_value
              ON default_value.adrelid=attribute.attrelid
             AND default_value.adnum=attribute.attnum
            WHERE attribute.attnum>0 AND NOT attribute.attisdropped
            GROUP BY required.relation_name
          ), actual_constraints AS (
            SELECT required.relation_name,
              pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                pg_catalog.string_agg(constraint_value.conname||':'||
                  constraint_value.contype::text||':'||
                  constraint_value.condeferrable::text||':'||
                  constraint_value.condeferred::text||':'||
                  constraint_value.convalidated::text||':'||
                  pg_catalog.pg_get_constraintdef(constraint_value.oid,false),
                  E'\n' ORDER BY constraint_value.conname),'UTF8')),'hex') digest
            FROM required
            JOIN pg_catalog.pg_constraint constraint_value
              ON constraint_value.conrelid=required.relation_name::regclass
             AND constraint_value.contype<>'n'
            GROUP BY required.relation_name
          )
          SELECT 1 FROM required
          LEFT JOIN actual_columns USING(relation_name)
          LEFT JOIN actual_constraints USING(relation_name)
          WHERE actual_columns.digest IS DISTINCT FROM required.column_digest
             OR actual_constraints.digest IS DISTINCT FROM required.constraint_digest
        ) THEN
          RAISE EXCEPTION 'Required pipeline scenario table schema is invalid';
        END IF;
        IF NOT EXISTS(SELECT 1
          FROM pg_catalog.pg_sequence sequence_value
          JOIN pg_catalog.pg_class relation_value
            ON relation_value.oid=sequence_value.seqrelid
          WHERE relation_value.oid=
            'public.canonical_forecast_pipeline_estimate_source_sequence'::regclass
           AND relation_value.relkind='S' AND relation_value.relpersistence='p'
           AND pg_catalog.pg_get_userbyid(relation_value.relowner)=current_user
           AND sequence_value.seqtypid='bigint'::regtype
           AND sequence_value.seqstart=1 AND sequence_value.seqincrement=1
           AND sequence_value.seqmin=1
           AND sequence_value.seqmax=9223372036854775807
           AND sequence_value.seqcache=1 AND NOT sequence_value.seqcycle) THEN
          RAISE EXCEPTION 'Required pipeline scenario sequence topology is invalid';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class relation_value
             JOIN pg_catalog.pg_index index_value
               ON index_value.indexrelid=relation_value.oid
             WHERE relation_value.oid=pg_catalog.to_regclass(
               'public.canonical_forecast_pipeline_estimate_sources_recent')
              AND relation_value.relkind='i' AND pg_catalog.pg_get_indexdef(
                relation_value.oid) IS NOT DISTINCT FROM
               'CREATE INDEX canonical_forecast_pipeline_estimate_sources_recent ON public.canonical_forecast_pipeline_estimate_sources USING btree (organization_id, source_order DESC)') OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class relation_value
             JOIN pg_catalog.pg_index index_value
               ON index_value.indexrelid=relation_value.oid
             WHERE relation_value.oid=pg_catalog.to_regclass(
               'public.canonical_forecast_pipeline_scenario_policy_recent')
              AND relation_value.relkind='i' AND pg_catalog.pg_get_indexdef(
                relation_value.oid) IS NOT DISTINCT FROM
               'CREATE INDEX canonical_forecast_pipeline_scenario_policy_recent ON public.canonical_forecast_pipeline_scenario_policy_reviews USING btree (organization_id, revision DESC, id DESC)') OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class relation_value
             JOIN pg_catalog.pg_index index_value
               ON index_value.indexrelid=relation_value.oid
             WHERE relation_value.oid=pg_catalog.to_regclass(
               'public.canonical_forecast_pipeline_scenario_origins_recent')
              AND relation_value.relkind='i' AND pg_catalog.pg_get_indexdef(
                relation_value.oid) IS NOT DISTINCT FROM
               'CREATE INDEX canonical_forecast_pipeline_scenario_origins_recent ON public.canonical_forecast_pipeline_scenario_origins USING btree (organization_id, captured_at DESC, id DESC)') OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class relation_value
             JOIN pg_catalog.pg_index index_value
               ON index_value.indexrelid=relation_value.oid
             WHERE relation_value.oid=pg_catalog.to_regclass(
               'public.canonical_forecast_pipeline_scenario_evaluations_recent')
              AND relation_value.relkind='i' AND pg_catalog.pg_get_indexdef(
                relation_value.oid) IS NOT DISTINCT FROM
               'CREATE INDEX canonical_forecast_pipeline_scenario_evaluations_recent ON public.canonical_forecast_pipeline_scenario_evaluations USING btree (organization_id, origin_id, revision DESC, id DESC)') THEN
           RAISE EXCEPTION 'Required pipeline scenario index topology is invalid';
         END IF;
        IF EXISTS(SELECT 1
          FROM pg_catalog.pg_index index_value
          LEFT JOIN pg_catalog.pg_constraint constraint_value
            ON constraint_value.conindid=index_value.indexrelid
          WHERE index_value.indrelid IN (
             'public.canonical_forecast_pipeline_estimate_sources'::regclass,
             'public.canonical_forecast_pipeline_scenario_test_clock'::regclass,
             'public.canonical_forecast_pipeline_scenario_method_registration'::regclass,
             'public.canonical_forecast_pipeline_scenario_policy_reviews'::regclass,
             'public.canonical_forecast_pipeline_scenario_origins'::regclass,
             'public.canonical_forecast_pipeline_scenario_evaluations'::regclass)
           AND constraint_value.oid IS NULL
           AND index_value.indexrelid NOT IN (
             'public.canonical_forecast_pipeline_estimate_sources_recent'::regclass,
             'public.canonical_forecast_pipeline_scenario_policy_recent'::regclass,
             'public.canonical_forecast_pipeline_scenario_origins_recent'::regclass,
             'public.canonical_forecast_pipeline_scenario_evaluations_recent'::regclass)) THEN
          RAISE EXCEPTION 'Required pipeline scenario index set contains an extra index';
        END IF;
        IF (SELECT pg_catalog.count(*)<>11 OR
             pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
               pg_catalog.string_agg(trigger_value.tgrelid::regclass::text||':'||
                 trigger_value.tgname||':'||trigger_value.tgenabled::text||':'||
                 trigger_value.tgfoid::regprocedure::text||':'||
                 pg_catalog.pg_get_triggerdef(trigger_value.oid,false),E'\n'
                 ORDER BY trigger_value.tgrelid::regclass::text,trigger_value.tgname),
               'UTF8')),'hex')<>
              '63af132be6205cffc324dff0dd2286ec7c770bf33d1e2adf30198ee9f34e181d'
            FROM pg_catalog.pg_trigger trigger_value
            WHERE NOT trigger_value.tgisinternal AND trigger_value.tgrelid IN (
              'public.canonical_estimates'::regclass,
              'public.canonical_forecast_pipeline_estimate_sources'::regclass,
              'public.canonical_forecast_pipeline_scenario_test_clock'::regclass,
              'public.canonical_forecast_pipeline_scenario_method_registration'::regclass,
              'public.canonical_forecast_pipeline_scenario_policy_reviews'::regclass,
              'public.canonical_forecast_pipeline_scenario_origins'::regclass,
              'public.canonical_forecast_pipeline_scenario_evaluations'::regclass)) THEN
          RAISE EXCEPTION 'Required pipeline scenario local trigger set is invalid';
        END IF;
        -- Reconstruct the complete Part 6B closure independently. Startup does
        -- not trust either the immutable registered digest or its digest helper.
        pipeline_previous_search_path:=pg_catalog.current_setting('search_path');
        PERFORM pg_catalog.set_config('search_path','pg_catalog, public, pg_temp',true);
        pipeline_pending:=ARRAY[
          'public.canonical_forecast_pipeline_scenario_immutable()'::regprocedure::oid,
          'public.canonical_forecast_pipeline_estimate_source_insert()'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_clock()'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text)'::regprocedure::oid,
          'public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)'::regprocedure::oid
        ];
        pipeline_visited:=ARRAY[]::oid[];
        pipeline_entries:=ARRAY[
          'PART6A_CLOSURE:'||public.canonical_forecast_integrated_commercial_closure_digest(),
          'METHOD:m26_pipeline_open_value_scenario_bounded_v1:'||
          'authoritative_m222_open_risk_at_cutoff;categories=preliminary_estimate,'||
          'approved_unbooked,withdrawn_excluded,reviewed_unconfirmed_excluded,'||
          'confirmed_booked_excluded,cancelled_excluded,corrected_excluded;'||
          'horizon=next_complete_tenant_local_month_[start,end);'||
          'weights=owner_reviewed_scenario_assumptions_not_calibrated_probabilities;'||
          'formula=sum_integer_cents_times_ppm_divide_100;'||
          'rounding=single_nonnegative_half_up_to_currency_micro_units;'||
          'bounds=256_members_12_integer_price_digits;'||
          'applicability=private_research_only_same_cutoff_cohort;'||
          'excludes=post_cutoff_entrants,formal_revenue.booked_work_value.v1,'||
          'issued_or_paid_numeric_forecasts,earned_revenue,collected_cash,automatic_action'
        ]::text[];
        pipeline_trigger_count:=0;
        FOR pipeline_attached IN SELECT trigger_value.tgrelid,
            trigger_value.tgname,trigger_value.tgfoid,trigger_value.tgenabled,
            pg_catalog.pg_get_triggerdef(trigger_value.oid) definition
          FROM pg_catalog.pg_trigger trigger_value
          WHERE NOT trigger_value.tgisinternal AND (
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_estimate_sources'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_estimate_sources_immutable') OR
            (trigger_value.tgrelid='public.canonical_estimates'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_estimate_update_guard') OR
            (trigger_value.tgrelid='public.canonical_estimates'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_estimate_source_insert') OR
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_scenario_method_registration'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_scenario_method_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_scenario_policy_reviews'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_scenario_policy_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_scenario_origins'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_scenario_origins_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_scenario_evaluations'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_scenario_evaluations_immutable') OR
            (trigger_value.tgrelid='public.canonical_operations'::regclass AND
             trigger_value.tgname='a_canonical_forecast_opportunity_eligibility_lock') OR
            (trigger_value.tgrelid='public.canonical_operations'::regclass AND
             trigger_value.tgname='canonical_forecast_opportunity_eligibility_capture') OR
            (trigger_value.tgrelid='public.canonical_forecast_opportunity_eligibility_events'::regclass AND
             trigger_value.tgname='canonical_forecast_opportunity_eligibility_event_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_opportunity_eligibility_events'::regclass AND
             trigger_value.tgname='z_canonical_forecast_pipeline_eligibility_visibility_v1_capture') OR
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_eligibility_visibility_v1'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_eligibility_visibility_v1_immutable') OR
            (trigger_value.tgrelid='public.canonical_schedule_assignment_revisions'::regclass AND
             trigger_value.tgname='a_canonical_forecast_schedule_booking_event_lock') OR
            (trigger_value.tgrelid='public.canonical_schedule_assignment_revisions'::regclass AND
             trigger_value.tgname='canonical_forecast_schedule_booking_event_capture') OR
            (trigger_value.tgrelid='public.canonical_forecast_schedule_booking_events'::regclass AND
             trigger_value.tgname='canonical_forecast_schedule_booking_event_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_schedule_booking_events'::regclass AND
             trigger_value.tgname='z_canonical_forecast_pipeline_booking_visibility_v1_capture') OR
            (trigger_value.tgrelid='public.canonical_forecast_pipeline_booking_visibility_v1'::regclass AND
             trigger_value.tgname='canonical_forecast_pipeline_booking_visibility_v1_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_schedule_booking_lineage_gaps'::regclass AND
             trigger_value.tgname='canonical_forecast_schedule_booking_lineage_gap_immutable') OR
            (trigger_value.tgrelid='public.canonical_forecast_commercial_booking_reviews'::regclass AND
             trigger_value.tgname='z_m26_part6b_disposable_booking_review_clock'))
          ORDER BY trigger_value.tgrelid::regclass::text,trigger_value.tgname LOOP
          pipeline_entries:=pg_catalog.array_append(pipeline_entries,'TRIGGER:'||
            pipeline_attached.tgrelid::regclass::text||':'||
            pipeline_attached.tgname||':'||pipeline_attached.tgenabled::text||':'||
            pipeline_attached.definition);
          pipeline_pending:=pg_catalog.array_append(
            pipeline_pending,pipeline_attached.tgfoid);
          pipeline_trigger_count:=pipeline_trigger_count+1;
        END LOOP;
        IF pipeline_trigger_count<>19 THEN
          RAISE EXCEPTION 'Required pipeline scenario trigger topology is incomplete';
        END IF;
        WHILE pg_catalog.cardinality(pipeline_pending)>0 LOOP
          pipeline_current_oid:=pipeline_pending[1];
          pipeline_pending:=pipeline_pending[2:pg_catalog.cardinality(pipeline_pending)];
          IF pipeline_current_oid=ANY(pipeline_visited) THEN CONTINUE; END IF;
          pipeline_visited:=pg_catalog.array_append(
            pipeline_visited,pipeline_current_oid);
          IF pg_catalog.cardinality(pipeline_visited)>768 THEN
            RAISE EXCEPTION 'Required pipeline scenario closure exceeds reviewed bound';
          END IF;
          pipeline_body:=pg_catalog.pg_get_functiondef(pipeline_current_oid);
          IF pipeline_body IS NULL THEN
            RAISE EXCEPTION 'Required pipeline scenario closure dependency is missing';
          END IF;
          pipeline_entries:=pg_catalog.array_append(pipeline_entries,'FUNCTION:'||
            pipeline_current_oid::regprocedure::text||':'||
            pg_catalog.encode(pg_catalog.sha256(
              pg_catalog.convert_to(pipeline_body,'UTF8')),'hex'));
          FOR pipeline_matched IN SELECT pg_catalog.regexp_matches(pipeline_body,
              'public\\.([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*\\(', 'g') LOOP
            FOR pipeline_child IN SELECT routine.oid
              FROM pg_catalog.pg_proc routine
              WHERE routine.pronamespace='public'::regnamespace
               AND routine.proname=pipeline_matched[1]
              ORDER BY routine.oid LOOP
              IF NOT pipeline_child=ANY(pipeline_visited) THEN
                pipeline_pending:=pg_catalog.array_append(
                  pipeline_pending,pipeline_child);
              END IF;
            END LOOP;
          END LOOP;
        END LOOP;
        SELECT pg_catalog.string_agg(item,E'\n' ORDER BY item)
          INTO pipeline_joined FROM pg_catalog.unnest(pipeline_entries) item;
        pipeline_closure:=pg_catalog.encode(pg_catalog.sha256(
          pg_catalog.convert_to(pipeline_joined,'UTF8')),'hex');
        PERFORM pg_catalog.set_config(
          'search_path',pipeline_previous_search_path,true);
        IF (SELECT count(*) FROM public.canonical_forecast_pipeline_scenario_method_registration)<>1 OR
           (SELECT count(*) FROM public.canonical_forecast_pipeline_scenario_method_registration registration
             WHERE registration.version='m26_pipeline_open_value_scenario_bounded_v1'
              AND registration.target_key='pipeline.open_value_scenario'
              AND registration.target_version='v1'
              AND registration.evaluation_measurement_key=
               'research.pipeline_cutoff_cohort_booked_work_value'
              AND registration.evaluation_measurement_version='v1'
              AND registration.calculation_version='m26-pipeline-scenario-v1'
              AND registration.category_rule_version='m26-open-pipeline-category-v1'
              AND registration.horizon_rule_version=
               'next-complete-tenant-local-month-v1'
              AND registration.arithmetic_rule=
               'sum_integer_cents_times_ppm_then_half_up_six_decimal_dollars'
              AND registration.maximum_members=256
              AND registration.maximum_price_cents=99999999999999
              AND rtrim(registration.dependency_closure_digest)=pipeline_closure
              AND public.canonical_forecast_pipeline_scenario_method_closure_digest()=
               pipeline_closure)<>1 OR
           (SELECT rtrim(dependency_closure_digest)
              FROM public.canonical_forecast_integrated_method_registration
             WHERE version='m26_integrated_commercial_price_closure_v1') IS DISTINCT FROM
             public.canonical_forecast_integrated_commercial_closure_digest() THEN
          RAISE EXCEPTION 'Required pipeline scenario method registration is invalid';
        END IF;
        IF has_sequence_privilege('public',
             'public.canonical_forecast_pipeline_estimate_source_sequence','USAGE,SELECT,UPDATE') OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_estimate_sources'),
             ('public.canonical_forecast_pipeline_scenario_test_clock'),
             ('public.canonical_forecast_pipeline_scenario_method_registration'),
             ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
             ('public.canonical_forecast_pipeline_scenario_origins'),
             ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
             WHERE has_table_privilege('public',required.relation_name,
               'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_scenario_immutable()'),
             ('public.canonical_forecast_pipeline_estimate_source_insert()'),
             ('public.canonical_forecast_pipeline_scenario_clock()'),
             ('public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz)'),
             ('public.canonical_forecast_pipeline_scenario_booking_review_clock()'),
             ('public.canonical_forecast_pipeline_scenario_method_closure_digest()'),
             ('public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer)'),
             ('public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer)'),
             ('public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz)'),
             ('public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins)'),
             ('public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins)'),
             ('public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text)'),
             ('public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid)'),
             ('public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text)'),
             ('public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid)'),
             ('public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text)'),
             ('public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)')) required(signature)
             WHERE has_function_privilege('public',required.signature,'EXECUTE')) OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_estimate_sources'),
             ('public.canonical_forecast_pipeline_scenario_test_clock'),
             ('public.canonical_forecast_pipeline_scenario_method_registration'),
             ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
             ('public.canonical_forecast_pipeline_scenario_origins'),
             ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
             JOIN pg_catalog.pg_attribute attribute
               ON attribute.attrelid=required.relation_name::regclass
              AND attribute.attnum>0 AND NOT attribute.attisdropped
             WHERE has_column_privilege('public',required.relation_name,
               attribute.attname,'SELECT,INSERT,UPDATE,REFERENCES')) THEN
          RAISE EXCEPTION 'Required pipeline scenario PUBLIC isolation is missing';
        END IF;
        REVOKE ALL PRIVILEGES ON TABLE
          public.canonical_forecast_pipeline_estimate_sources,
          public.canonical_forecast_pipeline_scenario_test_clock,
          public.canonical_forecast_pipeline_scenario_method_registration,
          public.canonical_forecast_pipeline_scenario_policy_reviews,
          public.canonical_forecast_pipeline_scenario_origins,
          public.canonical_forecast_pipeline_scenario_evaluations FROM PUBLIC;
        FOR pipeline_relation IN SELECT relation_name::regclass FROM (VALUES
          ('public.canonical_forecast_pipeline_estimate_sources'),
          ('public.canonical_forecast_pipeline_scenario_test_clock'),
          ('public.canonical_forecast_pipeline_scenario_method_registration'),
          ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
          ('public.canonical_forecast_pipeline_scenario_origins'),
          ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
        LOOP
          SELECT pg_catalog.string_agg(pg_catalog.quote_ident(attribute.attname),','
            ORDER BY attribute.attnum) INTO pipeline_columns
          FROM pg_catalog.pg_attribute attribute
          WHERE attribute.attrelid=pipeline_relation
            AND attribute.attnum>0 AND NOT attribute.attisdropped;
          EXECUTE pg_catalog.format(
            'REVOKE ALL PRIVILEGES (%s) ON TABLE %s FROM PUBLIC',
            pipeline_columns,pipeline_relation);
          EXECUTE pg_catalog.format(
            'REVOKE ALL PRIVILEGES (%s) ON TABLE %s FROM %I',
            pipeline_columns,pipeline_relation,runtime_role);
        END LOOP;
        REVOKE ALL PRIVILEGES ON SEQUENCE
          public.canonical_forecast_pipeline_estimate_source_sequence FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_pipeline_scenario_immutable(),
          public.canonical_forecast_pipeline_estimate_source_insert(),
          public.canonical_forecast_pipeline_scenario_clock(),
          public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz),
          public.canonical_forecast_pipeline_scenario_booking_review_clock(),
          public.canonical_forecast_pipeline_scenario_method_closure_digest(),
          public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer),
          public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer),
          public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz),
          public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins),
          public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins),
          public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text),
          public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid),
          public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text),
          public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid),
          public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text),
          public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_pipeline_estimate_sources,public.canonical_forecast_pipeline_scenario_test_clock,public.canonical_forecast_pipeline_scenario_method_registration,public.canonical_forecast_pipeline_scenario_policy_reviews,public.canonical_forecast_pipeline_scenario_origins,public.canonical_forecast_pipeline_scenario_evaluations FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_pipeline_estimate_source_sequence FROM %I',runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_pipeline_scenario_immutable(),public.canonical_forecast_pipeline_estimate_source_insert(),public.canonical_forecast_pipeline_scenario_clock(),public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz),public.canonical_forecast_pipeline_scenario_booking_review_clock(),public.canonical_forecast_pipeline_scenario_method_closure_digest(),public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer),public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer),public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz),public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins),public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins) FROM %I',runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text),public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid),public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text),public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid),public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text),public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid) TO %I',runtime_role);
        IF has_sequence_privilege(runtime_role,
             'public.canonical_forecast_pipeline_estimate_source_sequence','USAGE,SELECT,UPDATE') OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_estimate_sources'),
             ('public.canonical_forecast_pipeline_scenario_test_clock'),
             ('public.canonical_forecast_pipeline_scenario_method_registration'),
             ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
             ('public.canonical_forecast_pipeline_scenario_origins'),
             ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
             WHERE has_table_privilege(runtime_role,required.relation_name,
               'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_estimate_sources'),
             ('public.canonical_forecast_pipeline_scenario_test_clock'),
             ('public.canonical_forecast_pipeline_scenario_method_registration'),
             ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
             ('public.canonical_forecast_pipeline_scenario_origins'),
             ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
             JOIN pg_catalog.pg_attribute attribute
               ON attribute.attrelid=required.relation_name::regclass
              AND attribute.attnum>0 AND NOT attribute.attisdropped
             WHERE has_column_privilege(runtime_role,required.relation_name,
               attribute.attname,'SELECT,INSERT,UPDATE,REFERENCES')) OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_scenario_immutable()'),
             ('public.canonical_forecast_pipeline_estimate_source_insert()'),
             ('public.canonical_forecast_pipeline_scenario_clock()'),
             ('public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz)'),
             ('public.canonical_forecast_pipeline_scenario_booking_review_clock()'),
             ('public.canonical_forecast_pipeline_scenario_method_closure_digest()'),
             ('public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer)'),
             ('public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer)'),
             ('public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz)'),
             ('public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins)'),
             ('public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins)')) required(signature)
             WHERE has_function_privilege(runtime_role,required.signature,'EXECUTE')) OR
           EXISTS(SELECT 1 FROM (VALUES
             ('public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text)'),
             ('public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid)'),
             ('public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text)'),
             ('public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid)'),
             ('public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text)'),
             ('public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)')) required(signature)
             WHERE NOT has_function_privilege(runtime_role,required.signature,'EXECUTE')) THEN
          RAISE EXCEPTION 'Required pipeline scenario runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='236_canonical_forecast_revenue_cash_outlook.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid)') IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid)')
             AND routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required revenue and cash outlook authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_revenue_cash_outlook_current(uuid,uuid,text,uuid)',
             'EXECUTE') THEN
          RAISE EXCEPTION 'Required revenue and cash outlook runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='238_canonical_forecast_customer_opportunity_outlook.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid)') IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid)')
             AND routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required customer and opportunity outlook authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_customer_opportunity_outlook_current(uuid,uuid,text,uuid)',
             'EXECUTE') THEN
          RAISE EXCEPTION 'Required customer and opportunity outlook runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='240_canonical_forecast_labor_cost_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid)')
             AND routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required labor-cost forecast authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_labor_cost_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') THEN
          RAISE EXCEPTION 'Required labor-cost forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='241_canonical_forecast_material_cost_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid)')
             AND routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required material-cost forecast authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_material_cost_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') THEN
          RAISE EXCEPTION 'Required material-cost forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='242_canonical_forecast_equipment_travel_cost_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           NOT EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid)')
             AND routine.prosecdef
             AND pg_catalog.pg_get_userbyid(routine.proowner)=current_user
             AND routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]) THEN
          RAISE EXCEPTION 'Required equipment-and-travel forecast authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_equipment_travel_cost_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') THEN
          RAISE EXCEPTION 'Required equipment-and-travel forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='243_canonical_operating_cost_schedules_and_forecast.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_operating_cost_schedule_revisions') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz)') IS NULL OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid IN(
             pg_catalog.to_regprocedure('public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb)'),
             pg_catalog.to_regprocedure('public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid)'),
             pg_catalog.to_regprocedure('public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid)'),
             pg_catalog.to_regprocedure('public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz)'),
             pg_catalog.to_regprocedure('public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid)'),
             pg_catalog.to_regprocedure('public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)'),
             pg_catalog.to_regprocedure('public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz)'))
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required overhead and cash forecast authority is missing';
        END IF;
        REVOKE ALL PRIVILEGES ON TABLE public.canonical_operating_cost_schedule_revisions FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_operating_cost_schedule_revisions FROM %I',runtime_role);
        REVOKE ALL ON FUNCTION
          public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz) FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_cost_schedule_immutable() FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_cost_snapshot_valid(jsonb) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_cost_mission24_manifest(uuid) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_cost_reconcile(uuid,jsonb,jsonb) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_cost_source_projection(public.canonical_operating_cost_schedule_revisions) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_overhead_cash_v1_unavailable(text,timestamptz,text,text,bigint,text,timestamptz) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_overhead_cash_v1_evaluate(uuid,timestamptz,text,boolean) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz) TO %I',runtime_role);
        IF has_table_privilege(runtime_role,'public.canonical_operating_cost_schedule_revisions','SELECT,INSERT,UPDATE,DELETE') OR
           has_function_privilege('public',
            'public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE') THEN
          RAISE EXCEPTION 'Required overhead and cash forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='244_canonical_forecast_operating_profit_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.canonical_operating_profit_policy_revisions') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_forecast_conserved_scenario_allocation(jsonb,integer)') IS NULL OR
           pg_catalog.to_regprocedure(
            'public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid IN(
             pg_catalog.to_regprocedure('public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb)'),
             pg_catalog.to_regprocedure('public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz)'),
             pg_catalog.to_regprocedure('public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)'))
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required operating-profit forecast authority is missing';
        END IF;
        REVOKE ALL PRIVILEGES ON TABLE public.canonical_operating_profit_policy_revisions FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_operating_profit_policy_revisions FROM %I',runtime_role);
        REVOKE ALL ON FUNCTION
          public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz) FROM PUBLIC;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid) FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_profit_policy_immutable() FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_profit_policy_valid(jsonb) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_operating_profit_policy_projection(public.canonical_operating_profit_policy_revisions) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_signed_money(numeric) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_margin(numeric,numeric) FROM %I',runtime_role);
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_conserved_scenario_allocation(jsonb,integer) FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_conserved_scenario_allocation(jsonb,integer) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_operating_profit_v1_unavailable(text,timestamptz,text) FROM %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz) TO %I',runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid) TO %I',runtime_role);
        IF has_table_privilege(runtime_role,'public.canonical_operating_profit_policy_revisions','SELECT,INSERT,UPDATE,DELETE') OR
           has_function_privilege('public',
            'public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)','EXECUTE') OR
           has_function_privilege('public',
            'public.canonical_forecast_conserved_scenario_allocation(jsonb,integer)','EXECUTE') OR
           has_function_privilege(runtime_role,
            'public.canonical_forecast_conserved_scenario_allocation(jsonb,integer)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
            'public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)','EXECUTE') THEN
          RAISE EXCEPTION 'Required operating-profit forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='245_canonical_forecast_material_demand_risk_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_demand_risk_v1_unavailable(text,timestamptz,timestamptz,text)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_quantity_v1(numeric)') IS NULL OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required material-demand risk forecast authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid),
          public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_material_demand_risk_v1_unavailable(text,timestamptz,timestamptz,text) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_material_quantity_v1(numeric) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_material_demand_risk_v1_unavailable(text,timestamptz,timestamptz,text)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_material_quantity_v1(numeric)','EXECUTE') THEN
          RAISE EXCEPTION 'Required material-demand risk forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='246_canonical_forecast_asset_utilization_risk_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_hours_v1(numeric)') IS NULL OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_asset_hours_v1(numeric)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required asset-utilization risk forecast authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid),
          public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text),
          public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid),
          public.canonical_forecast_asset_hours_v1(numeric)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_asset_hours_v1(numeric) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid)',
             'EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text)',
             'EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_asset_hours_v1(numeric)',
             'EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_asset_hours_v1(numeric)','EXECUTE') THEN
          RAISE EXCEPTION 'Required asset-utilization risk forecast runtime authority is invalid';
        END IF;
      END IF;
      IF EXISTS(SELECT 1 FROM public._migrations
          WHERE filename='247_canonical_forecast_route_load_risk_v1.sql') OR
         pg_catalog.to_regprocedure(
          'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)') IS NOT NULL THEN
        IF pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_load_risk_v1_lock_sources(uuid)') IS NULL OR
           pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_quantity_v1(numeric)') IS NULL OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_load_risk_v1_lock_sources(uuid)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) OR
           EXISTS(SELECT 1 FROM pg_catalog.pg_proc routine
            WHERE routine.oid=pg_catalog.to_regprocedure(
             'public.canonical_forecast_route_quantity_v1(numeric)')
             AND (NOT routine.prosecdef OR pg_catalog.pg_get_userbyid(routine.proowner)<>current_user OR
              NOT routine.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[])) THEN
          RAISE EXCEPTION 'Required route-load risk forecast authority is missing';
        END IF;
        REVOKE ALL ON FUNCTION
          public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid),
          public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text),
          public.canonical_forecast_route_load_risk_v1_lock_sources(uuid),
          public.canonical_forecast_route_quantity_v1(numeric)
          FROM PUBLIC;
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_route_load_risk_v1_lock_sources(uuid) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_route_quantity_v1(numeric) FROM %I',
          runtime_role);
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid) TO %I',
          runtime_role);
        IF has_function_privilege('public',
             'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_route_load_risk_v1_lock_sources(uuid)','EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text)',
             'EXECUTE') OR
           has_function_privilege('public',
             'public.canonical_forecast_route_quantity_v1(numeric)','EXECUTE') OR
           NOT has_function_privilege(runtime_role,
             'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text)',
             'EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_route_load_risk_v1_lock_sources(uuid)','EXECUTE') OR
           has_function_privilege(runtime_role,
             'public.canonical_forecast_route_quantity_v1(numeric)','EXECUTE') THEN
          RAISE EXCEPTION 'Required route-load risk forecast runtime authority is invalid';
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_event_snapshots') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_price_event_snapshots FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_decision_events(uuid,timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_event_snapshot_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_event_snapshot_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_event_snapshot_projection(public.canonical_forecast_price_event_snapshots) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_event_snapshot_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_event_snapshot_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_event_currentness_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_event_currentness_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_period_anchors') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_price_period_anchors FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_period_anchor_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_period_anchor_capture() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_period_anchor_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_decision_orders') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_price_decision_orders FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_price_decision_order_sequence FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_decision_order_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_decision_order_insert() FROM %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_booking_approval_orders') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_booking_approval_orders FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_booking_approval_order_sequence FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_approval_order_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_approval_order_insert() FROM %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_commercial_booking_orders') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_commercial_booking_orders FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_commercial_booking_order_sequence FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_commercial_booking_order_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_customer_estimate_order_insert() FROM %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_acceptance_booking_pair(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_acceptance_booking_pair(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_booked_price_candidate(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booked_price_candidate(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_booking_status_position(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booking_status_position(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_commercial_booking_reviews') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_commercial_booking_reviews FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_commercial_review_sequence FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_commercial_booking_review_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_review_first_booking(uuid,uuid,text,uuid,uuid,text,text,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_commercial_review_currentness(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_commercial_review_currentness(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_cancel_booking_review(uuid,uuid,text,uuid,uuid,text,text,text)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_cancel_booking_review(uuid,uuid,text,uuid,uuid,text,text,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_correct_booking_review(uuid,uuid,text,uuid,uuid,uuid,text,text,text)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_correct_booking_review(uuid,uuid,text,uuid,uuid,uuid,text,text,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_owner_reviewed_booking_position(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_owner_reviewed_booking_position(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_commercial_booking_reviews_tenant_order') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_commercial_booking_reviews_cohort_candidates') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_booking_cancellation_cohorts') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_projection(public.canonical_forecast_booking_cancellation_cohorts,boolean)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required booking withdrawal cohort authority is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_booking_cancellation_cohorts FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_cancellation_cohort_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_cancellation_cohort_projection(public.canonical_forecast_booking_cancellation_cohorts,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_events_tenant_order') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_events_tenant_time') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_events_candidates') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_lineage_gaps_tenant_time') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_events') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_lineage_gaps') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_cancellation_cohorts') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_event_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_lineage_gap_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_event_lock()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_event_capture()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_projection(public.canonical_forecast_schedule_booking_cancellation_cohorts,boolean)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required schedule booking cancellation cohort authority is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_schedule_booking_events FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_schedule_booking_lineage_gaps FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_schedule_booking_cancellation_cohorts FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_schedule_booking_event_order_sequence FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_event_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_lineage_gap_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_event_lock() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_event_capture() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_cancellation_cohort_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_cancellation_cohort_projection(public.canonical_forecast_schedule_booking_cancellation_cohorts,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_schedule_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_schedule_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_opportunity_eligibility_order_sequence') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_opportunity_eligibility_events_tenant_visible') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_opportunity_eligibility_events_tenant_order') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_opportunity_eligibility_events') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_opportunity_eligibility_activations_tenant_visible') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_opportunity_eligibility_activations') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_transition_cohorts_tenant') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_schedule_booking_transition_cohorts') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_opportunity_eligibility_event_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_opportunity_eligibility_lock()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_opportunity_eligibility_capture()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_opportunity_eligibility_activation_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_opportunity_eligibility_activate(uuid)') IS NULL OR
         NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_opportunity_eligibility_events'::regclass
           AND tgname='canonical_forecast_opportunity_eligibility_event_immutable'
           AND NOT tgisinternal) OR
         NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_operations'::regclass
           AND tgname='a_canonical_forecast_opportunity_eligibility_lock'
           AND NOT tgisinternal) OR
         NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_operations'::regclass
           AND tgname='canonical_forecast_opportunity_eligibility_capture'
           AND NOT tgisinternal) OR
         NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
          WHERE tgrelid='public.canonical_forecast_opportunity_eligibility_activations'::regclass
           AND tgname='canonical_forecast_opportunity_eligibility_activation_immutable'
           AND NOT tgisinternal) OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_projection(public.canonical_forecast_schedule_booking_transition_cohorts,boolean)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required schedule booking transition cohort authority is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_forecast_opportunity_eligibility_order_sequence FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_opportunity_eligibility_events FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_opportunity_eligibility_activations FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_schedule_booking_transition_cohorts FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_opportunity_eligibility_event_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_opportunity_eligibility_lock() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_opportunity_eligibility_capture() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_opportunity_eligibility_activation_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_opportunity_eligibility_activate(uuid) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_transition_cohort_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_schedule_booking_transition_cohort_projection(public.canonical_forecast_schedule_booking_transition_cohorts,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_schedule_booking_transition_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_schedule_booking_transition_cohort_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_current_backlog_booking_positions') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_current_backlog_booking_positions_active') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_current_backlog_snapshots_tenant_capture') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_current_backlog_snapshots') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_booking_event_sync()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_assignment_sync()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_source_lock(public.canonical_forecast_current_backlog_snapshots)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_stale(public.canonical_forecast_current_backlog_snapshots)') IS NULL OR
          pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_projection(public.canonical_forecast_current_backlog_snapshots,boolean)') IS NULL OR
          pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_capture(uuid,uuid,text,uuid,text,text)') IS NULL OR
          pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
          pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_capture_v2(uuid,uuid,text,uuid,text,text)') IS NULL OR
          pg_catalog.to_regprocedure('public.canonical_forecast_current_backlog_snapshot_read_v2(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required current backlog snapshot authority is missing';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_schedule_booking_events'::regclass
         AND tgname='canonical_forecast_current_backlog_booking_event_sync'
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_schedule_assignments'::regclass
         AND tgname='canonical_forecast_current_backlog_assignment_sync'
         AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'Required current backlog source synchronization is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_current_backlog_booking_positions FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_current_backlog_snapshots FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_current_backlog_booking_event_sync() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_current_backlog_assignment_sync() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_current_backlog_snapshot_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_current_backlog_snapshot_source_lock(public.canonical_forecast_current_backlog_snapshots) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_current_backlog_snapshot_stale(public.canonical_forecast_current_backlog_snapshots) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_current_backlog_snapshot_projection(public.canonical_forecast_current_backlog_snapshots,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_current_backlog_snapshot_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_current_backlog_snapshot_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_current_backlog_snapshot_capture_v2(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_current_backlog_snapshot_read_v2(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_current_backlog_person_plan_reviews') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_estimate_source_fences') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_backlog_person_plan_tenant_current') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_estimate_source_fence_create()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_estimate_source_fence_advance()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_backlog_person_plan_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_backlog_person_plan_stale(public.canonical_forecast_current_backlog_person_plan_reviews)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_backlog_person_plan_projection(public.canonical_forecast_current_backlog_person_plan_reviews,boolean)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_backlog_person_plan_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_backlog_person_plan_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required current backlog person-plan authority is missing';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_forecast_current_backlog_person_plan_reviews'::regclass
         AND tgname='canonical_forecast_backlog_person_plan_immutable'
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_estimates'::regclass
         AND tgname='canonical_forecast_estimate_source_fence_create'
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_estimate_decisions'::regclass
         AND tgname='canonical_forecast_estimate_decision_source_fence'
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_labor_plans'::regclass
         AND tgname='canonical_forecast_labor_plan_source_fence'
         AND NOT tgisinternal) OR
       NOT EXISTS(SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid='public.canonical_estimate_revisions'::regclass
         AND tgname='canonical_forecast_estimate_revision_source_fence'
         AND NOT tgisinternal) THEN
        RAISE EXCEPTION 'Required current backlog person-plan source fencing is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_current_backlog_person_plan_reviews FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_estimate_source_fences FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_estimate_source_fence_create() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_estimate_source_fence_advance() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_backlog_person_plan_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_backlog_person_plan_stale(public.canonical_forecast_current_backlog_person_plan_reviews) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_backlog_person_plan_projection(public.canonical_forecast_current_backlog_person_plan_reviews,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_backlog_person_plan_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_backlog_person_plan_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_lead_state_reviews_tenant_order') IS NULL OR
         pg_catalog.to_regclass('public.canonical_lead_state_reviews_tenant_opportunity_time') IS NULL OR
         pg_catalog.to_regclass('public.canonical_lead_state_reviews_tenant_event_revision') IS NULL OR
         pg_catalog.to_regclass('public.canonical_lead_state_finalizations_tenant_revision') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_lead_qualification_cohorts_tenant_capture') IS NULL OR
         pg_catalog.to_regclass('public.canonical_lead_state_reviews') IS NULL OR
         pg_catalog.to_regclass('public.canonical_lead_state_finalizations') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_lead_qualification_cohorts') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_lead_state_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_lead_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_lead_state_review_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_lead_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_lead_state_finalization_read(uuid,uuid,text,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_lead_qualification_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_lead_qualification_cohort_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required lead qualification authority is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_lead_state_reviews, public.canonical_lead_state_finalizations, public.canonical_forecast_lead_qualification_cohorts FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_lead_state_review_order_sequence FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_lead_state_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_lead_state_review_projection(public.canonical_lead_state_reviews) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_lead_state_finalization_projection(public.canonical_lead_state_finalizations) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_lead_qualification_cohort_projection(public.canonical_forecast_lead_qualification_cohorts,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_lead_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_lead_state_review_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_lead_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_lead_state_finalization_read(uuid,uuid,text,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_lead_qualification_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_lead_qualification_cohort_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_estimate_request_state_reviews_tenant_order') IS NULL OR
         pg_catalog.to_regclass('public.canonical_estimate_request_state_reviews_tenant_opportunity_time') IS NULL OR
         pg_catalog.to_regclass('public.canonical_estimate_request_state_reviews_tenant_event_revision') IS NULL OR
         pg_catalog.to_regclass('public.canonical_estimate_request_state_finalizations_tenant_revision') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_estimate_request_cohorts_tenant_capture') IS NULL OR
         pg_catalog.to_regclass('public.canonical_estimate_request_state_reviews') IS NULL OR
         pg_catalog.to_regclass('public.canonical_estimate_request_state_finalizations') IS NULL OR
         pg_catalog.to_regclass('public.canonical_forecast_estimate_request_cohorts') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_estimate_request_state_immutable()') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_estimate_request_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_estimate_request_state_review_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_estimate_request_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_estimate_request_state_finalization_read(uuid,uuid,text,uuid)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_estimate_request_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NULL OR
         pg_catalog.to_regprocedure('public.canonical_forecast_estimate_request_cohort_read(uuid,uuid,text,uuid,uuid)') IS NULL THEN
        RAISE EXCEPTION 'Required estimate request authority is missing';
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_estimate_request_state_reviews, public.canonical_estimate_request_state_finalizations, public.canonical_forecast_estimate_request_cohorts FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON SEQUENCE public.canonical_estimate_request_state_review_order_sequence FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_estimate_request_state_immutable() FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_estimate_request_state_review_projection(public.canonical_estimate_request_state_reviews) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_estimate_request_state_finalization_projection(public.canonical_estimate_request_state_finalizations) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_estimate_request_cohort_projection(public.canonical_forecast_estimate_request_cohorts,boolean) FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_estimate_request_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_estimate_request_state_review_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_estimate_request_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_estimate_request_state_finalization_read(uuid,uuid,text,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_estimate_request_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_estimate_request_cohort_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regclass('public.canonical_forecast_booked_work_confirmations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_booked_work_confirmations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booked_work_confirmation_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_confirm_booked_work(uuid,uuid,text,uuid,uuid,text,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booked_work_confirmation_currentness(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_booked_work_month_observed(uuid,uuid,text,uuid,text)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booked_work_month_observed(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_booked_work_anchors') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_booked_work_anchors FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booked_work_anchor_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_booked_work_anchor(uuid,uuid,text,uuid,text,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booked_work_source_month(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_booking_review_candidates(uuid,uuid,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booking_review_candidates(uuid,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_booking_ordered_receipts') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_booking_ordered_receipts FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_booking_ordered_anchors FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_ordered_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_ordered_events(uuid,bigint,bigint) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_ordered_projection(public.canonical_forecast_booking_ordered_receipts) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_booking_ordered_access(uuid,uuid,text,uuid,text,boolean) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booking_ordered_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_booking_ordered_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_ordered_receipts') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_price_ordered_receipts FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_price_ordered_anchors FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_ordered_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_ordered_events(uuid,bigint,bigint) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_ordered_projection(public.canonical_forecast_price_ordered_receipts) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_ordered_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_ordered_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        IF pg_catalog.to_regprocedure('public.canonical_forecast_price_preanchor_context(uuid,bigint,jsonb)') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_preanchor_context(uuid,bigint,jsonb) FROM %I', runtime_role);
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_profile_month_attestations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_profile_month_attestations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_profile_month_attestation_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_month_attestation_capture(uuid,uuid,text,uuid,text,text,date,text,uuid,text,integer,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_month_attestation_read(uuid,uuid,text,uuid,date) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_profile_month_guarded_source(uuid,uuid,text,uuid,date)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_month_guarded_source(uuid,uuid,text,uuid,date) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_profile_effective_anchors') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON SEQUENCE public.canonical_forecast_profile_change_sequence FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_profile_change_events, public.canonical_forecast_profile_effective_anchors, public.canonical_forecast_profile_effective_activations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_profile_change_record() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_profile_effective_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_effective_anchor_capture(uuid,uuid,text,uuid,text,text,text,boolean) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_effective_anchor_activate(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_effective_window(uuid,uuid,text,uuid,uuid,timestamptz,timestamptz) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_profile_effective_anchor_pin(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_anchor_activations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_anchor_activations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_anchor_activate(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_anchor_activation_read(uuid,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_saved_origins') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_saved_origins FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_flow_origin_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_profile_activation_order_lock() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid,text,timestamptz,timestamptz) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_algorithms') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_algorithms FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_flow_registered_insert() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_price_flow_zero_baseline(uuid,uuid,text,uuid,text,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_matched_algorithms(uuid,uuid,text,uuid,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_matched_algorithms(uuid,uuid,text,uuid,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_matched_population(uuid,uuid,text,uuid,boolean)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_matched_population(uuid,uuid,text,uuid,boolean) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_matched_population_at_anchor(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_matched_population_at_anchor(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_fixed_research_review(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_fixed_research_review(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_supported_experiment_review(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_supported_experiment_review(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_supported_selections FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_supported_context(jsonb) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_supported_decision_review(uuid,uuid,text,uuid,uuid,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_supported_challenge(uuid,uuid,text,uuid,text,uuid,integer,text,text,uuid,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_supported_select(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_supported_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_method_registration FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_method_closure_digest() TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_method_closure_current() TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_method_eligibility(uuid,uuid,text,uuid,uuid,text) TO %I', runtime_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_supported_origins, public.canonical_forecast_price_flow_supported_origin_activations FROM %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_supported_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid) TO %I', runtime_role);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_activate_supported_price_flow_origin(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_active_select(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_promotion_review(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_active_algorithms FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_active_challenge(uuid,uuid,text,uuid,text,uuid,integer,text,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_active_select(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_active_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_capture_active_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_active_origins, public.canonical_forecast_price_flow_active_origin_activations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_active_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_activate_active_price_flow_origin(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_stage_algorithm(uuid,uuid,text,uuid,text,text,integer,uuid,uuid,text,boolean)') IS NOT NULL AND
         pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_staged_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_staged_algorithms FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_stage_algorithm(uuid,uuid,text,uuid,text,text,integer,uuid,uuid,text,boolean) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_staged_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_research_review(uuid,uuid,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_research_selections FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_research_key FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_flow_research_mac(text,bytea) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_research_review(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_research_challenge(uuid,uuid,text,uuid,text,integer,text,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_research_select(uuid,uuid,text,uuid,text,text,integer,text,text,uuid,text,text,boolean) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_capture_research_selected_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_research_selected_origins FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_research_selected_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_activate_research_selected_price_flow_origin(uuid,uuid,text,uuid,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_research_selected_activations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_activate_research_selected_price_flow_origin(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_origin_activations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_origin_activations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_activate_price_flow_origin(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_origin_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_decision_commit_observations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_decision_commit_observations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_observe_price_decision_commit(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_actual_candidate(uuid,uuid,text,uuid,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_actual_candidate(uuid,uuid,text,uuid,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_actual_receipts') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_actual_receipts FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_price_flow_actual(uuid,uuid,text,uuid,text,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_actual_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_actual_commit_observations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_actual_commit_observations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_price_flow_actual_commit_marker() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_observe_price_flow_actual_commit(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_profile_witnesses') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_profile_witnesses FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_profile_observe(uuid,uuid,text,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_profile_witness_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_pair_source_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_pair_actual_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_pair_source_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_price_flow_evaluations') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.canonical_forecast_price_flow_evaluations FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_evaluation_replay(uuid,uuid,text,uuid,text,text,uuid,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_capture_price_flow_evaluation(uuid,uuid,text,uuid,text,text,uuid,uuid,jsonb) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_evaluation_manifest(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_evaluation_manifest(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_evaluation_private_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_evaluation_private_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_evaluation_population(uuid,uuid,text,uuid,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_evaluation_population(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_complete_window(uuid,uuid,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_complete_window(uuid,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_forecast_price_flow_event_diversity(uuid,uuid,text,uuid,uuid,jsonb)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_price_flow_event_diversity(uuid,uuid,text,uuid,uuid,jsonb) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_retell_call_snapshots') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_retell_call_snapshots FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_pins(uuid,timestamptz) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_snapshot_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_snapshot_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_snapshot_projection(public.canonical_forecast_retell_call_snapshots) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_call_snapshot_capture(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_call_snapshot_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
        IF pg_catalog.to_regprocedure('public.canonical_forecast_retell_scan_inputs_read(uuid,uuid,text,uuid,uuid,timestamptz,timestamptz)') IS NOT NULL THEN
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_scan_inputs_read(uuid,uuid,text,uuid,uuid,timestamptz,timestamptz) TO %I', runtime_role);
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_retell_call_reviews') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_retell_call_reviews FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_review_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_review_source(uuid,uuid,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_call_review_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_call_review_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_call_reviews_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_forecast_retell_source_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_retell_source_consents FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_source_consent_projection(public.canonical_forecast_retell_source_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_source_permission_current(uuid,uuid,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_forecast_retell_snapshot_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_source_consent_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_forecast_retell_source_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_job_outcome_cross_job_proposals') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_job_outcome_proposal_consents, public.canonical_job_outcome_cross_job_proposals FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_consent_projection(public.canonical_job_outcome_proposal_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_consent_current(uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_ratio(text,text,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_percentage(text,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_summary_metrics(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_metric(jsonb,integer,text,text,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_basis(uuid,uuid,text,uuid,text,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_manifest_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_metric_valid(jsonb,integer) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_consent_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_cross_job_proposal_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_cross_job_proposal_projection(public.canonical_job_outcome_cross_job_proposals,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_proposal_consent_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_proposal_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_cross_job_proposal_build(uuid,uuid,text,uuid,text,text,text,bigint,text,jsonb,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_cross_job_proposal_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_job_outcome_proposal_registry_versions') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_job_outcome_proposal_registry_versions FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_registry_preview_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_registry_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_proposal_registry_projection(public.canonical_job_outcome_proposal_registry_versions,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_registry_impact(uuid,uuid,text,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_proposal_registry_create(uuid,uuid,text,uuid,text,text,text,uuid,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_proposal_registry_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_job_outcome_planning_value_versions') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_job_outcome_planning_value_versions FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_planning_value_guard() FROM %I', runtime_role);
        IF pg_catalog.to_regprocedure('public.canonical_job_outcome_planning_value_lineage(public.canonical_job_outcome_planning_value_versions,uuid,text,uuid)') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_planning_value_lineage(public.canonical_job_outcome_planning_value_versions,uuid,text,uuid) FROM %I', runtime_role);
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_job_outcome_planning_value_projection(public.canonical_job_outcome_planning_value_versions,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_planning_selection(uuid,uuid,text,uuid,text,uuid,text,text,text,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_planning_value_adopt(uuid,uuid,text,uuid,text,text,text,uuid,text,text,text,text,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_planning_value_rollback(uuid,uuid,text,uuid,text,text,text,text,text,text,bigint,text,uuid,text,text,boolean,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_job_outcome_planning_value_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regprocedure('public.canonical_learning_center_part12_read(uuid,uuid,text,uuid)') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_learning_center_part12_read(uuid,uuid,text,uuid) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_learning_center_read(uuid,uuid,text,uuid) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_business_adapter_revisions') IS NOT NULL THEN
        EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_business_adapter_revisions, public.canonical_external_business_retention_revisions, public.canonical_external_business_deletion_revisions, public.canonical_external_business_hold_revisions, public.canonical_external_business_lifecycle_gates, public.canonical_external_business_request_keys, public.canonical_external_business_cleanup_runs FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_source_prefix(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_lifecycle_lock(uuid,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_request_claim(uuid,uuid,text,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_operation_projection(text,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_cleanup_projection(public.canonical_external_business_cleanup_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_source_exists(uuid,text,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_operation_mutate(uuid,uuid,text,uuid,text,text,text,text,text,jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_business_deletion_guard() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_adapter_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_retention_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_deletion_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_hold_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_operations_read(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_business_cleanup_execute(uuid,uuid,text,uuid,text,text,text,text,jsonb) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_material_import_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_material_import_consents, public.canonical_external_material_import_runs, public.canonical_external_material_import_records FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_quantity_valid(jsonb,boolean) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_cost_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_consent_projection(public.canonical_external_material_import_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_run_projection(public.canonical_external_material_import_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_record_projection(public.canonical_external_material_import_records) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_import_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_import_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        IF pg_catalog.to_regclass('public.canonical_external_material_cleanup_runs') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_material_adapter_revisions, public.canonical_external_material_retention_revisions, public.canonical_external_material_deletion_revisions, public.canonical_external_material_hold_revisions, public.canonical_external_material_lifecycle_gates, public.canonical_external_material_cleanup_runs FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_operation_projection(text,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_cleanup_projection(public.canonical_external_material_cleanup_runs) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_lifecycle_lock(uuid,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_operation_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_import_deletion_guard() FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_consent_deletion_guard() FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_adapter_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_retention_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_deletion_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_hold_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_operations_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_cleanup_execute(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_material_reference_matches') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_material_reference_matches FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_reference_source_basis(uuid,text,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_reference_target_basis(uuid,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_material_reference_match_projection(public.canonical_external_material_reference_matches,jsonb,jsonb,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_reference_matches_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_material_reference_match_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_material_quantity_observations') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_material_outcome_consents, public.canonical_external_material_quantity_observations FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_outcome_consent_projection(public.canonical_external_material_outcome_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_bindings_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_dimension(numeric,text,boolean,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_outcome_basis(uuid,text,uuid,text,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_quantity_projection(public.canonical_external_material_quantity_observations) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_outcome_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_quantity_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,jsonb,text,boolean,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_quantity_read(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_material_cost_observations') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_material_cost_consents, public.canonical_external_material_cost_observations FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_cost_consent_projection(public.canonical_external_material_cost_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_cost_bindings_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_cost_match(uuid,text,uuid,text,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_cost_basis(uuid,text,uuid,text,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_cost_projection(public.canonical_external_material_cost_observations) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_cost_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_cost_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_cost_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,jsonb,text,boolean,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_cost_read(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_material_calibration_consents') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_material_calibration_consents, public.canonical_external_material_calibration_proposals FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_metric_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_metrics_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_eligible_count(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_consent_projection(public.canonical_external_material_calibration_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_job_metrics(jsonb,jsonb,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_metric(jsonb,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_basis(uuid,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_masked_metrics(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_projection(public.canonical_external_material_calibration_proposals) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_material_calibration_hidden_projection(public.canonical_external_material_calibration_proposals) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_calibration_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_calibration_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_calibration_propose(uuid,uuid,text,uuid,text,text,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_material_calibration_read(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        END IF;
      END IF;
      IF pg_catalog.to_regclass('public.canonical_external_asset_import_consents') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_asset_import_consents, public.canonical_external_asset_import_runs, public.canonical_external_asset_import_records FROM %I',
          runtime_role
        );
        IF pg_catalog.to_regclass('public.canonical_external_asset_cleanup_runs') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_asset_adapter_revisions, public.canonical_external_asset_retention_revisions, public.canonical_external_asset_deletion_revisions, public.canonical_external_asset_cleanup_runs FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_operation_projection(text,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_cleanup_projection(public.canonical_external_asset_cleanup_runs) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_operation_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_import_deletion_guard() FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_consent_deletion_guard() FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_adapter_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_retention_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_deletion_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_operations_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_cleanup_execute(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_asset_reference_matches') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_asset_reference_matches FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_reference_source_basis(uuid,text,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_reference_target_basis(uuid,text,uuid) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_reference_match_projection(public.canonical_external_asset_reference_matches,jsonb,jsonb,jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_reference_matches_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_reference_match_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regprocedure('public.canonical_learning_reconciliation_target_labels_read(uuid,uuid,text,uuid)') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_learning_target_label_text(text,integer) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_learning_target_label_compose(text,text,integer) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_learning_reconciliation_target_labels_read(uuid,uuid,text,uuid) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_asset_outcome_consents') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_asset_outcome_consents, public.canonical_external_asset_outcome_observations FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_metric(numeric,numeric,text,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_metric_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_metrics_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_planned_operating_cost(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_target_coverage(jsonb,jsonb,jsonb,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_unavailable_metrics(text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_learning_consent_projection(public.canonical_external_asset_outcome_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_learning_basis(uuid,text,uuid,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_outcome_projection(public.canonical_external_asset_outcome_observations) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_learning_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_learning_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_outcome_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,text,boolean,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_outcome_read(uuid,uuid,text,uuid,text,uuid) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_asset_health_consents') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_asset_health_consents, public.canonical_external_asset_health_observations FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_unavailable(text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_maintenance_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_downtime_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_outcomes_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_consent_projection(public.canonical_external_asset_health_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_basis(uuid,text,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_health_projection(public.canonical_external_asset_health_observations,jsonb,public.canonical_external_asset_health_consents,public.canonical_external_asset_import_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_health_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_health_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_health_observe(uuid,uuid,text,uuid,text,text,text,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_health_read(uuid,uuid,text,uuid,text,text,text) TO %I', runtime_role);
        END IF;
        IF pg_catalog.to_regclass('public.canonical_external_asset_calibration_consents') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE public.canonical_external_asset_calibration_consents, public.canonical_external_asset_calibration_proposals FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_metric_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_metrics_valid(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_eligible_count(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_consent_projection(public.canonical_external_asset_calibration_consents) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_metric(jsonb,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_basis(uuid,text,text) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_masked_metrics(jsonb) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_projection(public.canonical_external_asset_calibration_proposals) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_imported_asset_calibration_hidden_projection(public.canonical_external_asset_calibration_proposals) FROM %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_calibration_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_calibration_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_calibration_propose(uuid,uuid,text,uuid,text,text,text,text,bigint,text,text,boolean,text) TO %I', runtime_role);
          EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_imported_asset_calibration_read(uuid,uuid,text,uuid,text,text) TO %I', runtime_role);
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_immutable() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_utilization_valid(jsonb,boolean) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_cost_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_maintenance_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_downtime_valid(jsonb) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_consent_projection(public.canonical_external_asset_import_consents) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_run_projection(public.canonical_external_asset_import_runs) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_external_asset_record_projection(public.canonical_external_asset_import_records) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_import_consent_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb) TO %I', runtime_role);
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.canonical_external_asset_import_read(uuid,uuid,text,uuid,text) TO %I', runtime_role);
      END IF;
      IF pg_catalog.to_regclass('public.canonical_material_movements') IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_material_movements, public.canonical_material_events, public.canonical_material_revisions, public.canonical_material_audit_events, public.canonical_material_idempotency FROM %I',
          runtime_role
        );
        IF pg_catalog.to_regclass('public.canonical_material_authority_fence') IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'REVOKE ALL PRIVILEGES ON TABLE public.canonical_material_authority_fence FROM %I',
            runtime_role
          );
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_text_valid(text) FROM %I', runtime_role);
        IF pg_catalog.to_regprocedure('public.canonical_material_text_unicode_contract()') IS NOT NULL THEN
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_text_unicode_contract() FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_supporting_authority_read_lock() FROM %I', runtime_role);
          EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_supporting_authority_write_lock() FROM %I', runtime_role);
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_material_inventory_mutate_v042(uuid,uuid,text,uuid,text,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,uuid,bigint,text,text,bigint,text,bigint,text,text,text,text) FROM %I', runtime_role
          );
          EXECUTE pg_catalog.format(
            'REVOKE ALL ON FUNCTION public.canonical_material_inventory_read_v042(uuid,uuid,text,uuid,uuid) FROM %I', runtime_role
          );
        END IF;
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_key_valid(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_quantity_text_valid(text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_signed_quantity(text,text,numeric,text) FROM %I', runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_material_movement_digest(uuid,uuid,uuid,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,timestamp with time zone,text,bigint,text,bigint,text,bigint) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_projection(public.canonical_material_movements) FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_immutable_evidence() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_guard_current() FROM %I', runtime_role);
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.canonical_material_validate_complete() FROM %I', runtime_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_material_balance_issue(uuid,uuid,text,text,text,numeric,text,text,text,text,text,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_material_request_digest(uuid,uuid,uuid,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,uuid,bigint,text,text,bigint,text,bigint,text,text,text) FROM %I', runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_material_inventory_mutate(uuid,uuid,text,uuid,text,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,uuid,bigint,text,text,bigint,text,bigint,text,text,text,text) TO %I', runtime_role
        );
        IF pg_catalog.to_regprocedure(
          'public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid,integer,integer)'
        ) IS NOT NULL THEN
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid,integer,integer) TO %I', runtime_role
          );
        ELSE
          EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid) TO %I', runtime_role
          );
        END IF;
      END IF;
      IF pg_catalog.to_regclass(
        'public.canonical_forecast_deterministic_baseline_algorithms_v1'
      ) IS NOT NULL THEN
        EXECUTE pg_catalog.format(
          'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_deterministic_baseline_algorithms_v1 FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_deterministic_baseline_v1_chronology(timestamptz,timestamptz,timestamptz) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION public.canonical_forecast_deterministic_baseline_v1_unavailable(uuid,text,timestamptz) FROM %I',
          runtime_role
        );
        EXECUTE pg_catalog.format(
          'GRANT EXECUTE ON FUNCTION public.canonical_forecast_deterministic_baseline_v1_read(uuid,uuid,text,uuid,uuid) TO %I',
          runtime_role
        );
      END IF;
      IF pg_catalog.to_regprocedure(
           'public.canonical_forecast_calibrated_range_v1_read(uuid,uuid,text,uuid,uuid)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_calibrated_range_v1_unavailable(jsonb,text)'
         ) IS NULL THEN
        RAISE EXCEPTION 'Part 9B runtime authority functions are missing'
          USING ERRCODE = '42501';
      END IF;
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_calibrated_range_v1_unavailable(jsonb,text) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON FUNCTION public.canonical_forecast_calibrated_range_v1_read(uuid,uuid,text,uuid,uuid) TO %I',
        runtime_role
      );
      IF pg_catalog.to_regclass(
           'public.canonical_forecast_named_scenario_reviews_v1'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_named_scenario_v1_amount(numeric)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_named_scenario_v1_value(jsonb,jsonb,text,text)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_named_scenario_v1_unavailable(text,timestamp with time zone)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_named_scenario_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,integer,text,jsonb,text,boolean,text)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_named_scenario_v1_current(uuid,uuid,text,uuid)'
         ) IS NULL THEN
        RAISE EXCEPTION 'Part 9C runtime authority objects are missing'
          USING ERRCODE = '42501';
      END IF;
      EXECUTE pg_catalog.format(
        'REVOKE ALL PRIVILEGES ON TABLE public.canonical_forecast_named_scenario_reviews_v1 FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_named_scenario_v1_amount(numeric) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_named_scenario_v1_value(jsonb,jsonb,text,text) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_named_scenario_v1_unavailable(text,timestamp with time zone) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON FUNCTION public.canonical_forecast_named_scenario_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,integer,text,jsonb,text,boolean,text) TO %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON FUNCTION public.canonical_forecast_named_scenario_v1_current(uuid,uuid,text,uuid) TO %I',
        runtime_role
      );
      IF pg_catalog.to_regprocedure(
           'public.canonical_forecast_pipeline_sensitivity_v1_signed_amount(numeric)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_pipeline_sensitivity_v1_value(jsonb,jsonb,uuid,integer,text)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_pipeline_sensitivity_v1_unavailable(text,timestamp with time zone)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_pipeline_sensitivity_v1_read(uuid,uuid,text,uuid,jsonb)'
         ) IS NULL THEN
        RAISE EXCEPTION 'Part 9D runtime authority functions are missing'
          USING ERRCODE = '42501';
      END IF;
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_pipeline_sensitivity_v1_signed_amount(numeric) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_pipeline_sensitivity_v1_value(jsonb,jsonb,uuid,integer,text) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_pipeline_sensitivity_v1_unavailable(text,timestamptz) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON FUNCTION public.canonical_forecast_pipeline_sensitivity_v1_read(uuid,uuid,text,uuid,jsonb) TO %I',
        runtime_role
      );
      IF pg_catalog.to_regprocedure(
           'public.canonical_forecast_timeline_v1_unavailable(uuid,jsonb,text)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_timeline_v1_read(uuid,uuid,text,uuid,uuid)'
         ) IS NULL THEN
        RAISE EXCEPTION 'Part 10A runtime authority functions are missing'
          USING ERRCODE = '42501';
      END IF;
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_timeline_v1_unavailable(uuid,jsonb,text) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON FUNCTION public.canonical_forecast_timeline_v1_read(uuid,uuid,text,uuid,uuid) TO %I',
        runtime_role
      );
      IF pg_catalog.to_regprocedure(
           'public.canonical_forecast_monthly_kpis_v1_slots(text)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_monthly_kpis_v1_unavailable(uuid,jsonb,text)'
         ) IS NULL OR pg_catalog.to_regprocedure(
           'public.canonical_forecast_monthly_kpis_v1_read(uuid,uuid,text,uuid,uuid)'
         ) IS NULL THEN
        RAISE EXCEPTION 'Part 10B runtime authority functions are missing'
          USING ERRCODE = '42501';
      END IF;
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_monthly_kpis_v1_slots(text) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.canonical_forecast_monthly_kpis_v1_unavailable(uuid,jsonb,text) FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON FUNCTION public.canonical_forecast_monthly_kpis_v1_read(uuid,uuid,text,uuid,uuid) TO %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL PRIVILEGES ON TABLE public._migrations FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'REVOKE ALL PRIVILEGES ON SEQUENCE public._migrations_id_seq FROM %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
        runtime_role
      );
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO %I',
        runtime_role
      );
    END
    $northstar_runtime_grants$;
  `);

  await require('./equipment/databaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/locationDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/customRoleDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/assignmentDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/delegationDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/assuranceDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/recoveryDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./enterprise/regionDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./fieldEvidence/databaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./progress/databaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./completion/databaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./completion/transcriptDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./workforce/workProfileDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./operations/handoffDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/databaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/laborPlanDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/equipmentPlanDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/equipmentCostDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/equipmentReadinessDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/travelPlanDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/pricingPlanDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/pricingPolicyDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/proposalAdoptionDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/commercialDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/customerEstimateVersionDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/customerEstimateDeliveryDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./polaris/connectedDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/materialPlanDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./estimating/materialAdoptionDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./learning/importDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./learning/travelImportDatabaseAuthority').grantAndVerify(client, authority.runtimeRole);
  await require('./customerFinancial/databaseAuthority').grantAndVerify(client, authority.runtimeRole);
  const wrongRelationOwners = await client.query(
    `SELECT namespace.nspname, relation.relname,
            pg_get_userbyid(relation.relowner) AS owner
       FROM pg_catalog.pg_class relation
       JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public'
        AND relation.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
        AND pg_get_userbyid(relation.relowner) <> $1
      ORDER BY relation.relname`,
    [authority.migrationRole]
  );
  const wrongFunctionOwners = await client.query(
    `SELECT routine.oid::regprocedure::text AS routine,
            pg_get_userbyid(routine.proowner) AS owner
       FROM pg_catalog.pg_proc routine
       JOIN pg_catalog.pg_namespace namespace ON namespace.oid = routine.pronamespace
      WHERE namespace.nspname = 'public'
        AND pg_get_userbyid(routine.proowner) <> $1
      ORDER BY routine.oid::regprocedure::text`,
    [authority.migrationRole]
  );
  if (wrongRelationOwners.rowCount !== 0 || wrongFunctionOwners.rowCount !== 0) {
    throw new Error('Migration role does not own every public database authority');
  }

  const runtimePrivileges = (await client.query(
    `SELECT
       has_schema_privilege($1, 'public', 'USAGE') AS schema_usage,
       has_schema_privilege($1, 'public', 'CREATE') AS schema_create,
       has_database_privilege($1, current_database(), 'CREATE') AS database_create,
       has_parameter_privilege($1, 'session_replication_role', 'SET')
         AS replication_role_set,
       (SELECT bool_and(
          has_table_privilege($1, relation.oid, 'SELECT')
          AND has_table_privilege($1, relation.oid, 'INSERT')
          AND has_table_privilege($1, relation.oid, 'UPDATE')
          AND has_table_privilege($1, relation.oid, 'DELETE')
        )
          FROM pg_catalog.pg_class relation
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'public'
           AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
           AND relation.relname <> '_migrations'
           AND (relation.relname <> 'canonical_transcripts'
             OR to_regprocedure('public.canonical_completion_mutate_v049(uuid,uuid,text,uuid,text,uuid,text,bigint,text,bigint,text,jsonb,text,text,text)') IS NULL)
           AND relation.relname NOT LIKE 'canonical_equipment_%'
           AND relation.relname NOT LIKE 'canonical_field_evidence_%'
           AND relation.relname NOT LIKE 'canonical_progress_%'
           AND relation.relname NOT LIKE 'canonical_completion_%'
           AND relation.relname NOT LIKE 'canonical_work_profile_%'
           AND relation.relname NOT LIKE 'canonical_handoff_%'
           AND relation.relname NOT LIKE 'canonical_external_labor_%'
           AND relation.relname NOT LIKE 'canonical_external_travel_%'
           AND relation.relname NOT LIKE 'canonical_external_asset_%'
           AND relation.relname NOT LIKE 'canonical_external_material_%'
           AND relation.relname NOT LIKE 'canonical_external_crm_field_service_%'
           AND relation.relname NOT LIKE 'canonical_external_project_change_order_%'
           AND relation.relname NOT LIKE 'canonical_external_communication_%'
           AND relation.relname NOT LIKE 'canonical_external_financial_%'
           AND relation.relname NOT LIKE 'canonical_external_business_%'
           AND relation.relname NOT LIKE 'canonical_external_customer_outcome_%'
           AND relation.relname NOT LIKE 'canonical_external_project_outcome_%'
           AND relation.relname NOT LIKE 'canonical_external_financial_outcome_%'
           AND relation.relname NOT LIKE 'canonical_job_outcome_graph%'
           AND relation.relname NOT LIKE 'canonical_job_outcome_summar%'
           AND relation.relname NOT LIKE 'canonical_job_outcome_proposal%'
           AND relation.relname NOT LIKE 'canonical_job_outcome_cross_job_proposal%'
           AND relation.relname NOT LIKE 'canonical_job_outcome_planning%'
           AND relation.relname NOT LIKE 'canonical_lead_state_%'
           AND relation.relname NOT LIKE 'canonical_estimate_request_state_%'
           AND relation.relname NOT LIKE 'canonical_forecast_%'
           AND relation.relname NOT LIKE 'canonical_customer_financial_billing_%'
           AND relation.relname NOT LIKE 'canonical_customer_financial_numbering_%'
           AND relation.relname NOT LIKE 'canonical_customer_financial_estimate_%'
           AND relation.relname NOT LIKE 'canonical_customer_financial_billable_%'
           AND relation.relname NOT LIKE 'canonical_customer_financial_invoice_%'
           AND relation.relname NOT LIKE 'canonical_automation_%'
           AND relation.relname <> 'canonical_enterprise_location_revisions_v1'
           AND relation.relname <> 'canonical_enterprise_role_revisions_v1'
           AND relation.relname NOT LIKE 'canonical_enterprise_assignment_%'
           AND relation.relname <> 'canonical_enterprise_delegation_revisions_v1'
           AND relation.relname <> 'canonical_enterprise_assurance_trust_revisions_v1'
           AND relation.relname <> 'canonical_enterprise_assurance_policy_revisions_v1'
           AND relation.relname <> 'canonical_enterprise_assurance_session_events_v1'
           AND relation.relname <> 'canonical_enterprise_assurance_uses_v1'
           AND relation.relname <> 'canonical_enterprise_recovery_revisions_v1'
           AND relation.relname <> 'canonical_enterprise_region_revisions_v1'
           AND relation.relname NOT LIKE 'canonical_customer_estimate_proposal_%'
           AND relation.relname NOT LIKE 'canonical_customer_estimate_multi_option_%'
           AND relation.relname NOT LIKE 'canonical_estimate_decision%'
           AND relation.relname <> 'canonical_labor_plans'
           AND relation.relname <> 'canonical_travel_plans'
           AND relation.relname <> 'canonical_pricing_plans'
           AND relation.relname <> 'canonical_pricing_policy_plans'
           AND relation.relname <> 'canonical_estimate_proposal_adoptions'
           AND relation.relname NOT LIKE 'demo_polaris_provider_%'
           AND relation.relname NOT LIKE 'canonical_call_provider_%'
           AND relation.relname NOT LIKE 'canonical_tax_%'
           AND relation.relname NOT LIKE 'canonical_commercial_%'
           AND relation.relname <> 'canonical_customer_estimate_versions'
           AND relation.relname NOT LIKE 'canonical_customer_estimate_delivery_%'
           AND relation.relname NOT LIKE 'demo_customer_estimate_delivery_%'
           AND relation.relname <> 'canonical_travel_fences'
           AND relation.relname <> 'canonical_material_plans'
           AND relation.relname <> 'canonical_estimate_revisions'
           AND relation.relname <> 'canonical_operating_cost_schedule_revisions'
           AND relation.relname <> 'canonical_operating_profit_policy_revisions'
           AND relation.relname NOT IN (
             'canonical_schedule_assignments',
             'canonical_schedule_approvals',
             'canonical_schedule_assignment_revisions',
             'canonical_schedule_audit_events',
             'canonical_schedule_idempotency',
             'canonical_schedule_mutation_previews',
             'canonical_schedule_human_approvals',
             'canonical_schedule_human_audit_events',
             'canonical_schedule_human_idempotency',
             'canonical_field_executions',
             'canonical_field_execution_events',
             'canonical_field_execution_revisions',
             'canonical_field_execution_audit_events',
             'canonical_field_execution_idempotency',
             'canonical_labor_intervals',
             'canonical_labor_events',
             'canonical_labor_revisions',
             'canonical_labor_audit_events',
             'canonical_labor_idempotency',
             'canonical_learning_purpose_consents',
             'canonical_labor_outcome_observations',
             'canonical_equipment_learning_consents',
             'canonical_native_equipment_utilization_observations',
             'canonical_material_learning_consents',
             'canonical_native_material_outcome_observations',
             'canonical_material_movements',
             'canonical_material_events',
             'canonical_material_revisions',
             'canonical_material_audit_events',
             'canonical_material_idempotency',
             'canonical_material_authority_fence',
             'polaris_provider_monthly_usage',
             'polaris_provider_requests',
             'polaris_provider_security_events'
           )) AS table_dml,
       (to_regclass('public.canonical_schedule_mutation_previews') IS NULL OR COALESCE((SELECT bool_and(
          has_table_privilege($1, relation.oid, 'SELECT')
          AND NOT has_table_privilege($1, relation.oid, 'INSERT')
          AND NOT has_table_privilege($1, relation.oid, 'UPDATE')
          AND NOT has_table_privilege($1, relation.oid, 'DELETE')
        )
          FROM pg_catalog.pg_class relation
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'public'
           AND relation.relkind IN ('r', 'p')
           AND relation.relname IN (
             'canonical_schedule_approvals',
             'canonical_schedule_assignment_revisions',
             'canonical_schedule_audit_events',
             'canonical_schedule_idempotency',
             'canonical_schedule_mutation_previews',
             'canonical_schedule_human_approvals',
             'canonical_schedule_human_audit_events',
             'canonical_schedule_human_idempotency'
           )), TRUE)) AS schedule_evidence_read_only,
       (to_regclass('public.canonical_schedule_mutation_previews') IS NULL OR (
         has_table_privilege($1, 'public.canonical_schedule_assignments', 'SELECT')
         AND has_table_privilege($1, 'public.canonical_schedule_assignments', 'UPDATE')
         AND NOT has_table_privilege($1, 'public.canonical_schedule_assignments', 'INSERT')
         AND NOT has_table_privilege($1, 'public.canonical_schedule_assignments', 'DELETE')))
         AS schedule_assignment_guarded_dml,
       (to_regprocedure('public.canonical_schedule_create_mutation_preview(uuid,uuid,uuid,text,uuid,text,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,jsonb,text,text,jsonb,text,jsonb,jsonb,text,text,text)') IS NULL OR has_function_privilege($1,
         'public.canonical_schedule_create_mutation_preview(uuid,uuid,uuid,text,uuid,text,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,jsonb,text,text,jsonb,text,jsonb,jsonb,text,text,text)',
         'EXECUTE')) AS preview_entry_execute,
       (to_regprocedure('public.canonical_schedule_apply_mutation_approval(uuid,uuid,uuid,text,uuid,text,uuid,text,jsonb,jsonb,text,text,text,text,text)') IS NULL OR has_function_privilege($1,
         'public.canonical_schedule_apply_mutation_approval(uuid,uuid,uuid,text,uuid,text,uuid,text,jsonb,jsonb,text,text,text,text,text)',
         'EXECUTE')) AS approval_entry_execute,
        (to_regprocedure('public.canonical_schedule_part4_actor_authority(uuid,uuid,text,uuid,text,text)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_actor_authority(uuid,uuid,text,uuid,text,text)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_reason_valid(text)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_reason_valid(text)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_hard_authority(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_hard_authority(uuid,uuid,text,uuid,timestamp with time zone,timestamp with time zone)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_normalize_digest_list(jsonb)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_normalize_digest_list(jsonb)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_preview_request_digest(uuid,uuid,uuid,uuid,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,jsonb,text,text)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_preview_request_digest(uuid,uuid,uuid,uuid,bigint,text,text,text,text,uuid,timestamp with time zone,timestamp with time zone,jsonb,text,text)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_approval_request_digest(uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb,text,text)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_approval_request_digest(uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb,text,text)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_schedule_contract_valid(timestamp with time zone,timestamp with time zone,jsonb,text)') IS NULL OR
           NOT has_function_privilege($1,'public.canonical_schedule_part4_schedule_contract_valid(timestamp with time zone,timestamp with time zone,jsonb,text)','EXECUTE'))
          AND (to_regprocedure('public.canonical_schedule_part4_target_current(uuid,text,uuid)') IS NULL OR
          NOT has_function_privilege($1,'public.canonical_schedule_part4_target_current(uuid,text,uuid)','EXECUTE'))
         AND (to_regclass('public.canonical_schedule_mutation_previews') IS NULL OR
          (NOT has_function_privilege($1,'public.canonical_schedule_guard_assignment()','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_schedule_create_for_appointment()','EXECUTE')
           AND (to_regprocedure('public.canonical_schedule_validate_human_approval_completion()') IS NULL OR
            NOT has_function_privilege($1,'public.canonical_schedule_validate_human_approval_completion()','EXECUTE'))))
         AS schedule_helpers_withheld,
       (to_regclass('public.canonical_field_executions') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_field_executions','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_field_executions','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_field_executions','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_field_executions','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_events','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_events','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_events','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_events','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_revisions','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_revisions','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_revisions','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_revisions','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_audit_events','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_audit_events','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_audit_events','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_audit_events','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_idempotency','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_idempotency','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_idempotency','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_field_execution_idempotency','DELETE')
       )) AS field_execution_tables_withheld,
       (to_regprocedure('public.canonical_field_execution_initialize(uuid,uuid,text,uuid,text,uuid,bigint,text,text,text,text)') IS NULL OR
         has_function_privilege($1,'public.canonical_field_execution_initialize(uuid,uuid,text,uuid,text,uuid,bigint,text,text,text,text)','EXECUTE'))
         AND (to_regprocedure('public.canonical_field_execution_transition(uuid,uuid,text,uuid,text,uuid,bigint,text,bigint,text,text,text,text,text)') IS NULL OR
         has_function_privilege($1,'public.canonical_field_execution_transition(uuid,uuid,text,uuid,text,uuid,bigint,text,bigint,text,text,text,text,text)','EXECUTE'))
         AND (to_regprocedure('public.canonical_field_execution_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_field_execution_read(uuid,uuid,text,uuid,uuid)','EXECUTE'))
         AND (to_regprocedure('public.canonical_field_execution_read_by_appointment(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_field_execution_read_by_appointment(uuid,uuid,text,uuid,uuid)','EXECUTE'))
         AND (to_regprocedure('public.canonical_operational_overview_read(uuid,uuid,text,uuid,text,integer,jsonb)') IS NULL OR
         has_function_privilege($1,'public.canonical_operational_overview_read(uuid,uuid,text,uuid,text,integer,jsonb)','EXECUTE'))
         AS field_execution_entry_execute,
       (to_regclass('public.canonical_field_executions') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_field_execution_reason_valid(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_digest(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_request_digest(uuid,uuid,uuid,text,text,uuid,bigint,text,bigint,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_actor_authority(uuid,uuid,text,uuid,text,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_actor_in_scope(uuid,text,uuid,public.canonical_schedule_assignments)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_replay_authorized(uuid,text,uuid,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_projection(public.canonical_field_executions)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_immutable_evidence()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_guard_current()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_field_execution_validate_complete()','EXECUTE')
       )) AS field_execution_helpers_withheld,
       (to_regclass('public.canonical_labor_intervals') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_labor_intervals','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_labor_intervals','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_labor_intervals','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_labor_intervals','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_labor_events','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_labor_events','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_labor_events','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_labor_events','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_labor_revisions','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_labor_revisions','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_labor_revisions','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_labor_revisions','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_labor_audit_events','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_labor_audit_events','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_labor_audit_events','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_labor_audit_events','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_labor_idempotency','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_labor_idempotency','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_labor_idempotency','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_labor_idempotency','DELETE')
       )) AS labor_tables_withheld,
       (to_regclass('public.canonical_labor_intervals') IS NULL OR (
         has_function_privilege($1,'public.canonical_labor_time_mutate(uuid,uuid,text,uuid,text,uuid,text,uuid,text,text,text,bigint,text,bigint,text,uuid,bigint,text,text,text,text,uuid,bigint,text,text,text,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_labor_time_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS labor_entry_execute,
       (to_regclass('public.canonical_labor_intervals') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_labor_reason_valid(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_interval_digest(uuid,uuid,uuid,uuid,text,text,text,text,timestamp with time zone,timestamp with time zone,text,text,uuid,bigint,text,text,text,bigint,text,bigint,text,bigint)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_projection(public.canonical_labor_intervals)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_immutable_evidence()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_guard_current()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_validate_complete()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_request_digest(uuid,uuid,uuid,uuid,text,uuid,text,bigint,text,bigint,text,uuid,bigint,text,text,text,text,uuid,bigint,text,text,text,text)','EXECUTE')
         AND (to_regprocedure('public.canonical_labor_transcript_source_normalized(text)') IS NULL
           OR NOT has_function_privilege($1,'public.canonical_labor_transcript_source_normalized(text)','EXECUTE'))
       )) AS labor_helpers_withheld,
       (to_regclass('public.canonical_learning_purpose_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_learning_purpose_consents','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_learning_purpose_consents','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_learning_purpose_consents','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_learning_purpose_consents','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_labor_outcome_observations','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_labor_outcome_observations','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_labor_outcome_observations','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_labor_outcome_observations','DELETE')
       )) AS learning_tables_withheld,
       (to_regclass('public.canonical_learning_purpose_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_learning_consent_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_learning_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_labor_outcome_observe(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_labor_outcome_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS learning_entry_execute,
       (to_regclass('public.canonical_learning_purpose_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_learning_text_valid(text,integer)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_learning_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_learning_consent_projection(public.canonical_learning_purpose_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_plan_worker_hours(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_learning_basis(uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_labor_outcome_projection(public.canonical_labor_outcome_observations)','EXECUTE')
       )) AS learning_helpers_withheld,
       (to_regclass('public.canonical_equipment_learning_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_equipment_learning_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_native_equipment_utilization_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS native_equipment_learning_tables_withheld,
       (to_regclass('public.canonical_equipment_learning_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_equipment_learning_consent_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_equipment_learning_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_native_equipment_utilization_observe(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_native_equipment_utilization_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS native_equipment_learning_entry_execute,
       (to_regclass('public.canonical_equipment_learning_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_equipment_learning_consent_projection(public.canonical_equipment_learning_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_native_equipment_utilization_basis(uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_native_equipment_utilization_projection(public.canonical_native_equipment_utilization_observations)','EXECUTE')
       )) AS native_equipment_learning_helpers_withheld,
       (to_regclass('public.canonical_material_learning_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_material_learning_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_native_material_outcome_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS native_material_learning_tables_withheld,
       (to_regclass('public.canonical_material_learning_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_material_learning_consent_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_material_learning_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_native_material_outcome_observe(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,jsonb,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_native_material_outcome_read(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE')
       )) AS native_material_learning_entry_execute,
       (to_regclass('public.canonical_material_learning_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_material_learning_consent_projection(public.canonical_material_learning_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_native_material_bindings_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_native_material_outcome_basis(uuid,uuid,uuid,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_native_material_outcome_projection(public.canonical_native_material_outcome_observations)','EXECUTE')
       )) AS native_material_learning_helpers_withheld,
       (to_regclass('public.canonical_external_crm_field_service_import_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_crm_field_service_import_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_crm_field_service_import_runs','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_crm_field_service_import_records','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_crm_field_service_import_tables_withheld,
       (to_regclass('public.canonical_external_crm_field_service_import_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_crm_field_service_import_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_crm_field_service_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_crm_field_service_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_crm_field_service_import_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS external_crm_field_service_import_entry_execute,
       (to_regclass('public.canonical_external_crm_field_service_import_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_crm_field_service_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_crm_field_service_consent_projection(public.canonical_external_crm_field_service_import_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_crm_field_service_run_projection(public.canonical_external_crm_field_service_import_runs)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_crm_field_service_record_projection(public.canonical_external_crm_field_service_import_records)','EXECUTE')
       )) AS external_crm_field_service_import_helpers_withheld,
       (to_regclass('public.canonical_external_project_change_order_import_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_project_change_order_import_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_project_change_order_import_runs','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_project_change_order_import_records','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_project_change_order_import_tables_withheld,
       (to_regclass('public.canonical_external_project_change_order_import_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_project_change_order_import_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_project_change_order_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_project_change_order_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_project_change_order_import_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS external_project_change_order_import_entry_execute,
       (to_regclass('public.canonical_external_project_change_order_import_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_project_change_order_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_change_order_consent_projection(public.canonical_external_project_change_order_import_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_change_order_run_projection(public.canonical_external_project_change_order_import_runs)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_change_order_record_projection(public.canonical_external_project_change_order_import_records)','EXECUTE')
       )) AS external_project_change_order_import_helpers_withheld,
       (to_regclass('public.canonical_external_communication_import_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_communication_import_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_communication_import_runs','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_communication_import_records','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_communication_time_zones','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_communication_import_tables_withheld,
       (to_regclass('public.canonical_external_communication_import_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_communication_import_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_communication_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_communication_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_communication_import_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS external_communication_import_entry_execute,
       (to_regclass('public.canonical_external_communication_import_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_communication_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_communication_consent_projection(public.canonical_external_communication_import_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_communication_run_projection(public.canonical_external_communication_import_runs)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_communication_record_projection(public.canonical_external_communication_import_records)','EXECUTE')
       )) AS external_communication_import_helpers_withheld,
       (to_regclass('public.canonical_external_financial_import_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_financial_import_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_financial_import_runs','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_financial_import_records','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_financial_time_zones','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_financial_import_tables_withheld,
       (to_regclass('public.canonical_external_financial_import_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_financial_import_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_financial_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_financial_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_financial_import_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS external_financial_import_entry_execute,
       (to_regclass('public.canonical_external_financial_import_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_financial_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_consent_projection(public.canonical_external_financial_import_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_run_projection(public.canonical_external_financial_import_runs)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_record_projection(public.canonical_external_financial_import_records)','EXECUTE')
       )) AS external_financial_import_helpers_withheld,
       (to_regclass('public.canonical_external_business_reference_matches') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_business_reference_matches','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_business_match_table_withheld,
       (to_regclass('public.canonical_external_business_reference_matches') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_business_reference_matches_read(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_reference_match_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
       )) AS external_business_match_entry_execute,
       (to_regclass('public.canonical_external_business_reference_matches') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_business_reconciliation_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_reconciliation_insert_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_source_consent_basis(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_source_references(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_reference_target_basis(uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_reference_match_projection(public.canonical_external_business_reference_matches,jsonb,jsonb,jsonb)','EXECUTE')
       )) AS external_business_match_helpers_withheld,
       (to_regclass('public.canonical_external_customer_outcome_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_customer_outcome_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_customer_outcome_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_customer_outcome_tables_withheld,
       (to_regclass('public.canonical_external_customer_outcome_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_customer_outcome_consent_read(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_customer_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_customer_outcome_observe(uuid,uuid,text,uuid,text,text,text,text,uuid,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_customer_outcome_read(uuid,uuid,text,uuid,text,text,uuid,text,text)','EXECUTE')
       )) AS external_customer_outcome_entry_execute,
       (to_regclass('public.canonical_external_customer_outcome_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_customer_outcome_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_dimension_valid(jsonb,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcomes_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_consent_projection(public.canonical_external_customer_outcome_consents,jsonb,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_consent_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_basis(uuid,text,text,uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_projection(public.canonical_external_customer_outcome_observations,jsonb,public.canonical_external_customer_outcome_consents,jsonb,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_customer_outcome_observation_guard()','EXECUTE')
       )) AS external_customer_outcome_helpers_withheld,
       (to_regclass('public.canonical_external_project_outcome_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_project_outcome_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_project_outcome_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_project_outcome_tables_withheld,
       (to_regclass('public.canonical_external_project_outcome_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_project_outcome_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_project_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_project_outcome_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_project_outcome_read(uuid,uuid,text,uuid,text,uuid,text)','EXECUTE')
       )) AS external_project_outcome_entry_execute,
       (to_regclass('public.canonical_external_project_outcome_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_project_outcome_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_money_claim_valid(jsonb,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcomes_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcome_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcome_consent_projection(public.canonical_external_project_outcome_consents,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcome_consent_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcome_basis(uuid,text,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcome_projection(public.canonical_external_project_outcome_observations,jsonb,public.canonical_external_project_outcome_consents,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_project_outcome_observation_guard()','EXECUTE')
       )) AS external_project_outcome_helpers_withheld,
       (to_regclass('public.canonical_external_financial_outcome_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_financial_outcome_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_financial_outcome_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_financial_outcome_tables_withheld,
       (to_regclass('public.canonical_external_financial_outcome_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_financial_outcome_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_financial_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_financial_outcome_observe(uuid,uuid,text,uuid,text,text,text,uuid,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_financial_outcome_read(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
       )) AS external_financial_outcome_entry_execute,
       (to_regclass('public.canonical_external_financial_outcome_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_financial_outcome_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_amount_valid(jsonb,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcomes_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_consent_projection(public.canonical_external_financial_outcome_consents,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_consent_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_basis(uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_projection(public.canonical_external_financial_outcome_observations,jsonb,public.canonical_external_financial_outcome_consents,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_financial_outcome_observation_guard()','EXECUTE')
       )) AS external_financial_outcome_helpers_withheld,
       (to_regclass('public.canonical_external_business_calibration_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_business_calibration_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_calibration_proposals','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_business_calibration_tables_withheld,
       (to_regclass('public.canonical_external_business_calibration_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_business_calibration_consent_read(uuid,uuid,text,uuid,text,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_calibration_consent_mutate(uuid,uuid,text,uuid,text,text,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_calibration_propose(uuid,uuid,text,uuid,text,text,text,text,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_calibration_read(uuid,uuid,text,uuid,text,text,text,text)','EXECUTE')
       )) AS external_business_calibration_entry_execute,
       (to_regclass('public.canonical_external_business_calibration_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_business_calibration_outcome_consent_basis(uuid,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_numeric_metric(jsonb,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_categorical_metric(jsonb,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_basis(uuid,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_projection(public.canonical_external_business_calibration_proposals)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_hidden_projection(public.canonical_external_business_calibration_proposals)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_consent_projection(public.canonical_external_business_calibration_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_metric_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_metrics_valid(text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_consent_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_calibration_proposal_guard()','EXECUTE')
       )) AS external_business_calibration_helpers_withheld,
       (to_regclass('public.canonical_job_outcome_graph_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_job_outcome_graph_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_job_outcome_graphs','SELECT,INSERT,UPDATE,DELETE')
       )) AS job_outcome_graph_tables_withheld,
       (to_regclass('public.canonical_job_outcome_graph_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_job_outcome_graph_consent_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_graph_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_graph_build(uuid,uuid,text,uuid,text,text,uuid,bigint,text,jsonb,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_graph_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS job_outcome_graph_entry_execute,
       (to_regclass('public.canonical_job_outcome_graph_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_job_outcome_graph_locator_valid(text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_node_input_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_node_manifest_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_manifest_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_consent_projection(public.canonical_job_outcome_graph_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_resolve_node(uuid,uuid,text,uuid,uuid,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_resolve_nodes(uuid,uuid,text,uuid,uuid,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_consent_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_projection(public.canonical_job_outcome_graphs,uuid,text,uuid)','EXECUTE')
       )) AS job_outcome_graph_helpers_withheld,
       (to_regclass('public.canonical_job_outcome_graph_evaluations') IS NULL OR NOT has_table_privilege($1,'public.canonical_job_outcome_graph_evaluations','SELECT,INSERT,UPDATE,DELETE')) AS job_outcome_graph_evaluation_table_withheld,
       (to_regclass('public.canonical_job_outcome_graph_evaluations') IS NULL OR (
         has_function_privilege($1,'public.canonical_job_outcome_graph_evaluation_build(uuid,uuid,text,uuid,text,text,uuid,bigint,text,jsonb,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_graph_evaluation_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS job_outcome_graph_evaluation_entry_execute,
       (to_regclass('public.canonical_job_outcome_graph_evaluations') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_job_outcome_graph_required_domains_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_evaluate_manifest(jsonb,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_evaluation_guard()','EXECUTE')
       AND NOT has_function_privilege($1,'public.canonical_job_outcome_graph_evaluation_projection(public.canonical_job_outcome_graph_evaluations,uuid,text,uuid)','EXECUTE')
       )) AS job_outcome_graph_evaluation_helpers_withheld,
       (to_regclass('public.canonical_job_outcome_summaries') IS NULL OR NOT has_table_privilege($1,'public.canonical_job_outcome_summaries','SELECT,INSERT,UPDATE,DELETE')) AS job_outcome_summary_table_withheld,
       (to_regclass('public.canonical_job_outcome_summaries') IS NULL OR (
         has_function_privilege($1,'public.canonical_job_outcome_summary_build(uuid,uuid,text,uuid,text,text,uuid,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_summary_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS job_outcome_summary_entry_execute,
       (to_regclass('public.canonical_job_outcome_summaries') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_job_outcome_summary_domains_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_summary_claim_slot(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_summary_source(uuid,uuid,text,uuid,uuid,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_summary_compose(uuid,uuid,text,uuid,public.canonical_job_outcome_graphs,public.canonical_job_outcome_graph_evaluations)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_summary_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_summary_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_summary_projection(public.canonical_job_outcome_summaries,uuid,text,uuid)','EXECUTE')
       )) AS job_outcome_summary_helpers_withheld,
       (to_regclass('public.canonical_forecast_source_snapshots') IS NULL OR
         NOT has_table_privilege($1,'public.canonical_forecast_source_snapshots','SELECT,INSERT,UPDATE,DELETE')) AS forecast_snapshot_table_withheld,
       (to_regclass('public.canonical_forecast_source_snapshots') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_estimate_decision_snapshot_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_source_snapshot_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS forecast_snapshot_entries_allowed,
       (to_regclass('public.canonical_forecast_source_snapshots') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_forecast_utc_instant(timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_estimate_decision_pins(uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_source_snapshot_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_source_snapshot_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_source_snapshot_projection(public.canonical_forecast_source_snapshots)','EXECUTE')
       )) AS forecast_snapshot_helpers_withheld,
       (to_regclass('public.canonical_forecast_approved_estimate_v2_snapshots') IS NOT NULL
         AND to_regclass('public.canonical_forecast_approved_estimate_v2_epochs') IS NOT NULL
         AND to_regclass('public.canonical_forecast_approved_estimate_v2_current_sources') IS NOT NULL
         AND to_regclass('public.canonical_forecast_approved_estimate_v2_states') IS NOT NULL
         AND NOT has_table_privilege('public','public.canonical_forecast_approved_estimate_v2_snapshots','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege('public','public.canonical_forecast_approved_estimate_v2_epochs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege('public','public.canonical_forecast_approved_estimate_v2_current_sources','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege('public','public.canonical_forecast_approved_estimate_v2_states','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_approved_estimate_v2_snapshots','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_approved_estimate_v2_epochs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_approved_estimate_v2_current_sources','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_approved_estimate_v2_states','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_lineage_replay(uuid,uuid,text,uuid,jsonb)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_approved_estimate_v2_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_approved_estimate_v2_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_approved_estimate_v2_lineage_replay(uuid,uuid,text,uuid,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_pins(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_gap(uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_epoch_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_epoch_for_new_org()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_current_track()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_access(uuid,uuid,text,uuid,text,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_approved_estimate_v2_projection(public.canonical_forecast_approved_estimate_v2_snapshots)','EXECUTE')
       ) AS approved_estimate_v2_private,
       (to_regclass('public.canonical_forecast_comparable_month_v2_receipts') IS NOT NULL
         AND NOT has_table_privilege('public','public.canonical_forecast_comparable_month_v2_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_comparable_month_v2_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_capture(uuid,uuid,text,uuid,text,text,uuid,date,date)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_comparable_month_v2_capture(uuid,uuid,text,uuid,text,text,uuid,date,date)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_comparable_month_v2_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_events(uuid,timestamptz,timestamptz,timestamptz,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_unique_instant(text,timestamp without time zone)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_comparable_month_v2_unique_instant(text,timestamp without time zone)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_window(uuid,uuid,date)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_windows_digest(uuid,uuid,jsonb,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_projection(public.canonical_forecast_comparable_month_v2_receipts)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_comparable_month_v2_guard()','EXECUTE')
       ) AS comparable_month_v2_private,
       (to_regclass('public.canonical_forecast_integrated_commercial_positions') IS NULL OR (
         to_regclass('public.canonical_forecast_integrated_method_registration') IS NOT NULL
         AND
         NOT has_table_privilege('public','public.canonical_forecast_integrated_commercial_positions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_integrated_commercial_positions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege('public','public.canonical_forecast_integrated_method_registration','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_integrated_method_registration','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_capture_integrated_commercial_position(uuid,uuid,text,uuid,text,uuid,text,text,boolean,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_commercial_position_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_integrated_issued_source_fence()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_integrated_source_bound(text,integer,integer)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_integrated_commercial_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_integrated_commercial_closure_digest()','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_issued_source_fence()','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_source_bound(text,integer,integer)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_commercial_sources(uuid,uuid,text,uuid,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_future_price_origin(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_commercial_immutable()','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_integrated_commercial_closure_digest()','EXECUTE')
        )) AS integrated_commercial_baseline_private,
       (to_regclass('public.canonical_forecast_pipeline_scenario_origins') IS NULL OR (
         to_regclass('public.canonical_forecast_pipeline_estimate_sources') IS NOT NULL
         AND to_regclass('public.canonical_forecast_pipeline_scenario_test_clock') IS NOT NULL
         AND to_regclass('public.canonical_forecast_pipeline_scenario_method_registration') IS NOT NULL
         AND to_regclass('public.canonical_forecast_pipeline_scenario_policy_reviews') IS NOT NULL
         AND to_regclass('public.canonical_forecast_pipeline_scenario_evaluations') IS NOT NULL
         AND to_regclass('public.canonical_forecast_pipeline_estimate_source_sequence') IS NOT NULL
         AND NOT has_sequence_privilege('public','public.canonical_forecast_pipeline_estimate_source_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_pipeline_estimate_source_sequence','USAGE,SELECT,UPDATE')
         AND NOT EXISTS(SELECT 1 FROM (VALUES
           ('public.canonical_forecast_pipeline_estimate_sources'),
           ('public.canonical_forecast_pipeline_scenario_test_clock'),
           ('public.canonical_forecast_pipeline_scenario_method_registration'),
           ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
           ('public.canonical_forecast_pipeline_scenario_origins'),
           ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
           WHERE has_table_privilege('public',required.relation_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
              OR has_table_privilege($1,required.relation_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
         AND NOT EXISTS(SELECT 1 FROM (VALUES
           ('public.canonical_forecast_pipeline_estimate_sources'),
           ('public.canonical_forecast_pipeline_scenario_test_clock'),
           ('public.canonical_forecast_pipeline_scenario_method_registration'),
           ('public.canonical_forecast_pipeline_scenario_policy_reviews'),
           ('public.canonical_forecast_pipeline_scenario_origins'),
           ('public.canonical_forecast_pipeline_scenario_evaluations')) required(relation_name)
           JOIN pg_catalog.pg_attribute attribute
             ON attribute.attrelid=required.relation_name::regclass
            AND attribute.attnum>0 AND NOT attribute.attisdropped
           WHERE has_column_privilege('public',required.relation_name,
               attribute.attname,'SELECT,INSERT,UPDATE,REFERENCES')
              OR has_column_privilege($1,required.relation_name,
               attribute.attname,'SELECT,INSERT,UPDATE,REFERENCES'))
         AND NOT EXISTS(SELECT 1 FROM (VALUES
           ('public.canonical_forecast_pipeline_scenario_immutable()'),
           ('public.canonical_forecast_pipeline_estimate_source_insert()'),
           ('public.canonical_forecast_pipeline_scenario_clock()'),
           ('public.canonical_forecast_pipeline_scenario_test_clock_set(timestamptz)'),
           ('public.canonical_forecast_pipeline_scenario_booking_review_clock()'),
           ('public.canonical_forecast_pipeline_scenario_method_closure_digest()'),
           ('public.canonical_forecast_pipeline_scenario_weighted_micro(jsonb,text,integer)'),
           ('public.canonical_forecast_pipeline_scenario_total_weighted_micro(jsonb,integer,integer)'),
           ('public.canonical_forecast_pipeline_scenario_sources(uuid,uuid,text,uuid,text,timestamptz)'),
           ('public.canonical_forecast_pipeline_scenario_origin_input_current(uuid,public.canonical_forecast_pipeline_scenario_origins)'),
           ('public.canonical_forecast_pipeline_scenario_outcome(uuid,public.canonical_forecast_pipeline_scenario_origins)')) required(signature)
           WHERE has_function_privilege('public',required.signature,'EXECUTE')
              OR has_function_privilege($1,required.signature,'EXECUTE'))
         AND NOT EXISTS(SELECT 1 FROM (VALUES
           ('public.canonical_forecast_pipeline_scenario_policy_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer,boolean,text)'),
           ('public.canonical_forecast_pipeline_scenario_policy_read(uuid,uuid,text,uuid)'),
           ('public.canonical_forecast_pipeline_scenario_origin_capture(uuid,uuid,text,uuid,text,text,text,boolean,text)'),
           ('public.canonical_forecast_pipeline_scenario_origin_read(uuid,uuid,text,uuid,uuid)'),
           ('public.canonical_forecast_pipeline_scenario_evaluation_capture(uuid,uuid,text,uuid,text,text,uuid,text,boolean,text)'),
           ('public.canonical_forecast_pipeline_scenario_evaluation_read(uuid,uuid,text,uuid,uuid)')) required(signature)
           WHERE has_function_privilege('public',required.signature,'EXECUTE')
              OR NOT has_function_privilege($1,required.signature,'EXECUTE'))
       )) AS pipeline_scenario_private,
       (to_regclass('public.canonical_operating_cost_schedule_revisions') IS NULL OR (
         NOT has_table_privilege('public','public.canonical_operating_cost_schedule_revisions',
           'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_operating_cost_schedule_revisions',
           'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_attribute attribute
           WHERE attribute.attrelid='public.canonical_operating_cost_schedule_revisions'::regclass
             AND attribute.attnum>0 AND NOT attribute.attisdropped
             AND (has_column_privilege('public','public.canonical_operating_cost_schedule_revisions',
                    attribute.attname,'SELECT,INSERT,UPDATE,REFERENCES')
               OR has_column_privilege($1,'public.canonical_operating_cost_schedule_revisions',
                    attribute.attname,'SELECT,INSERT,UPDATE,REFERENCES')))
         AND NOT has_function_privilege('public',
           'public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_cost_snapshot_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_cost_snapshot_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_cost_snapshot_read_latest_recorded(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_cost_snapshot_read_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_cost_reference_basis_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_forecast_overhead_cash_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_forecast_overhead_cash_v1_as_of(uuid,uuid,text,uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_operating_cost_schedule_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_operating_cost_snapshot_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_operating_cost_mission24_manifest(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_operating_cost_reconcile(uuid,jsonb,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_operating_cost_source_projection(public.canonical_operating_cost_schedule_revisions)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_forecast_overhead_cash_v1_unavailable(text,timestamptz,text,text,bigint,text,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_forecast_overhead_cash_v1_evaluate(uuid,timestamptz,text,boolean)','EXECUTE')
       )) AS overhead_cash_authority_private,
       (to_regclass('public.canonical_operating_profit_policy_revisions') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_operating_profit_policy_revisions','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_function_privilege('public',
           'public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_profit_policy_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_operating_profit_policy_read(uuid,uuid,text,uuid,timestamptz)','EXECUTE')
         AND has_function_privilege($1,
           'public.canonical_forecast_operating_profit_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_operating_profit_policy_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_operating_profit_policy_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_operating_profit_policy_projection(public.canonical_operating_profit_policy_revisions)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_signed_money(numeric)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_margin(numeric,numeric)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_conserved_scenario_allocation(jsonb,integer)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_forecast_conserved_scenario_allocation(jsonb,integer)','EXECUTE')
         AND NOT has_function_privilege($1,
           'public.canonical_forecast_operating_profit_v1_unavailable(text,timestamptz,text)','EXECUTE')
       )) AS operating_profit_authority_private,
       (to_regprocedure(
         'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)') IS NULL OR (
         NOT has_function_privilege('public',
          'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)','EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_material_demand_risk_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_material_demand_risk_v1_unavailable(text,timestamptz,timestamptz,text)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_material_demand_risk_v1_lock_sources(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_material_quantity_v1(numeric)','EXECUTE')
       )) AS material_demand_risk_authority_private,
       (to_regprocedure(
         'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)') IS NULL OR (
         NOT has_function_privilege('public',
           'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_asset_hours_v1(numeric)','EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_asset_utilization_risk_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_asset_utilization_risk_v1_unavailable(text,timestamptz,timestamptz,text)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_asset_utilization_risk_v1_lock_sources(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_asset_hours_v1(numeric)','EXECUTE')
       )) AS asset_utilization_risk_authority_private,
       (to_regprocedure(
         'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)') IS NULL OR (
         NOT has_function_privilege('public',
           'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_route_load_risk_v1_lock_sources(uuid)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text)','EXECUTE')
         AND NOT has_function_privilege('public',
           'public.canonical_forecast_route_quantity_v1(numeric)','EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_route_load_risk_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_route_load_risk_v1_unavailable(text,timestamptz,timestamptz,text)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_route_load_risk_v1_lock_sources(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_route_quantity_v1(numeric)','EXECUTE')
       )) AS route_load_risk_authority_private,
       (to_regprocedure(
         'public.canonical_forecast_deterministic_baseline_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL OR (
         NOT has_table_privilege($1,
          'public.canonical_forecast_deterministic_baseline_algorithms_v1',
          'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_deterministic_baseline_v1_chronology(timestamptz,timestamptz,timestamptz)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_deterministic_baseline_v1_unavailable(uuid,text,timestamptz)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_deterministic_baseline_v1_read(uuid,uuid,text,uuid,uuid)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_deterministic_baseline_v1_read(uuid,uuid,text,uuid,uuid)',
          'EXECUTE')
       )) AS deterministic_baseline_authority_private,
       CASE
        WHEN to_regprocedure(
          'public.canonical_forecast_calibrated_range_v1_read(uuid,uuid,text,uuid,uuid)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_calibrated_range_v1_unavailable(jsonb,text)'
         ) IS NULL THEN FALSE
        ELSE
         NOT has_function_privilege('public',
          'public.canonical_forecast_calibrated_range_v1_read(uuid,uuid,text,uuid,uuid)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_calibrated_range_v1_unavailable(jsonb,text)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_calibrated_range_v1_read(uuid,uuid,text,uuid,uuid)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_calibrated_range_v1_unavailable(jsonb,text)',
          'EXECUTE')
       END AS calibrated_range_authority_private,
       CASE
        WHEN to_regclass(
          'public.canonical_forecast_named_scenario_reviews_v1'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_named_scenario_v1_amount(numeric)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_named_scenario_v1_value(jsonb,jsonb,text,text)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_named_scenario_v1_unavailable(text,timestamp with time zone)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_named_scenario_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,integer,text,jsonb,text,boolean,text)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_named_scenario_v1_current(uuid,uuid,text,uuid)'
         ) IS NULL THEN FALSE
        ELSE
         NOT has_table_privilege($1,
          'public.canonical_forecast_named_scenario_reviews_v1',
          'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_named_scenario_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,integer,text,jsonb,text,boolean,text)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_named_scenario_v1_current(uuid,uuid,text,uuid)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_named_scenario_v1_amount(numeric)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_named_scenario_v1_value(jsonb,jsonb,text,text)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_named_scenario_v1_unavailable(text,timestamp with time zone)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_named_scenario_v1_review_mutate(uuid,uuid,text,uuid,text,text,text,integer,text,jsonb,text,boolean,text)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_named_scenario_v1_current(uuid,uuid,text,uuid)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_named_scenario_v1_amount(numeric)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_named_scenario_v1_value(jsonb,jsonb,text,text)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_named_scenario_v1_unavailable(text,timestamp with time zone)',
          'EXECUTE')
       END AS named_scenario_authority_private,
       CASE
        WHEN to_regprocedure(
          'public.canonical_forecast_pipeline_sensitivity_v1_signed_amount(numeric)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_pipeline_sensitivity_v1_value(jsonb,jsonb,uuid,integer,text)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_pipeline_sensitivity_v1_unavailable(text,timestamp with time zone)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_pipeline_sensitivity_v1_read(uuid,uuid,text,uuid,jsonb)'
         ) IS NULL THEN FALSE
        ELSE
         NOT has_function_privilege('public',
          'public.canonical_forecast_pipeline_sensitivity_v1_signed_amount(numeric)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_pipeline_sensitivity_v1_value(jsonb,jsonb,uuid,integer,text)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_pipeline_sensitivity_v1_unavailable(text,timestamp with time zone)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_pipeline_sensitivity_v1_read(uuid,uuid,text,uuid,jsonb)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_pipeline_sensitivity_v1_read(uuid,uuid,text,uuid,jsonb)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_pipeline_sensitivity_v1_signed_amount(numeric)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_pipeline_sensitivity_v1_value(jsonb,jsonb,uuid,integer,text)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_pipeline_sensitivity_v1_unavailable(text,timestamp with time zone)',
          'EXECUTE')
       END AS pipeline_sensitivity_authority_private,
       CASE
        WHEN to_regprocedure(
          'public.canonical_forecast_timeline_v1_unavailable(uuid,jsonb,text)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_timeline_v1_read(uuid,uuid,text,uuid,uuid)'
         ) IS NULL THEN FALSE
        ELSE
         NOT has_function_privilege('public',
          'public.canonical_forecast_timeline_v1_unavailable(uuid,jsonb,text)',
          'EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_timeline_v1_read(uuid,uuid,text,uuid,uuid)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_timeline_v1_read(uuid,uuid,text,uuid,uuid)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_timeline_v1_unavailable(uuid,jsonb,text)',
          'EXECUTE')
       END AS forecast_timeline_authority_private,
       CASE
        WHEN to_regprocedure(
          'public.canonical_forecast_monthly_kpis_v1_slots(text)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_monthly_kpis_v1_unavailable(uuid,jsonb,text)'
         ) IS NULL OR to_regprocedure(
          'public.canonical_forecast_monthly_kpis_v1_read(uuid,uuid,text,uuid,uuid)'
         ) IS NULL THEN FALSE
        ELSE
         NOT has_function_privilege('public',
          'public.canonical_forecast_monthly_kpis_v1_slots(text)','EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_monthly_kpis_v1_unavailable(uuid,jsonb,text)','EXECUTE')
         AND NOT has_function_privilege('public',
          'public.canonical_forecast_monthly_kpis_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_monthly_kpis_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_monthly_kpis_v1_slots(text)','EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_monthly_kpis_v1_unavailable(uuid,jsonb,text)','EXECUTE')
       END AS forecast_monthly_kpis_authority_private,
       CASE
        WHEN to_regclass('public.canonical_forecast_settings_revisions_v1') IS NULL OR
          to_regprocedure('public.canonical_forecast_settings_v1_read(uuid,uuid,text,uuid)') IS NULL OR
          to_regprocedure('public.canonical_forecast_settings_v1_capture(uuid,uuid,text,uuid,text,text,text,integer,text,text,jsonb)') IS NULL THEN FALSE
        ELSE
         NOT has_table_privilege($1,
          'public.canonical_forecast_settings_revisions_v1',
          'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,
          'public.canonical_forecast_settings_v1_read(uuid,uuid,text,uuid)',
          'EXECUTE')
         AND has_function_privilege($1,
          'public.canonical_forecast_settings_v1_capture(uuid,uuid,text,uuid,text,text,text,integer,text,text,jsonb)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_settings_v1_immutable()',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_settings_v1_authority()',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_settings_v1_source_current(uuid)',
          'EXECUTE')
         AND NOT has_function_privilege($1,
          'public.canonical_forecast_settings_v1_settings_valid(jsonb,uuid)',
          'EXECUTE')
       END AS forecast_settings_authority_private,
       CASE
        WHEN to_regclass('public.canonical_forecast_runs_v1') IS NULL OR
          to_regclass('public.canonical_forecast_run_outputs_v1') IS NULL OR
          to_regclass('public.canonical_forecast_run_supersessions_v1') IS NULL OR
          to_regclass('public.canonical_forecast_run_calculators_v1') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_calculate(jsonb)') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_prepare(uuid,uuid,text,uuid,text,text,text,integer,text,date,uuid,text)') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_commit(uuid,uuid,text,uuid,text,text,integer,text,date,uuid,jsonb,jsonb,text,text,text,text)') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_list(uuid,uuid,text,uuid)') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_compare(uuid,uuid,text,uuid,uuid,uuid)') IS NULL OR
          to_regprocedure('public.canonical_forecast_run_v1_controlled_rerun(uuid,uuid,text,uuid,text,uuid)') IS NULL THEN FALSE
        ELSE
         NOT has_table_privilege($1,'public.canonical_forecast_runs_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_run_outputs_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_run_supersessions_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_run_calculators_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_run_v1_calculate(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_run_v1_paid_authority(uuid,uuid,text,uuid,text,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_run_v1_prepare(uuid,uuid,text,uuid,text,text,text,integer,text,date,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_run_v1_commit(uuid,uuid,text,uuid,text,text,integer,text,date,uuid,jsonb,jsonb,text,text,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_run_v1_list(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_run_v1_compare(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_run_v1_controlled_rerun(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND CASE
          WHEN to_regclass('public.canonical_forecast_run_dependencies_v1') IS NULL THEN
           has_function_privilege($1,'public.canonical_forecast_run_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
          ELSE
           NOT has_table_privilege($1,'public.canonical_forecast_run_dependencies_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           AND NOT has_table_privilege($1,'public.canonical_forecast_run_currentness_events_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           AND NOT has_function_privilege($1,'public.canonical_forecast_run_dependency_v1_capture()','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_forecast_run_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_forecast_run_v1_compare_11b_raw(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_forecast_run_v1_controlled_rerun_11b_raw(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_forecast_run_currentness_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
           AND has_function_privilege($1,'public.canonical_forecast_run_currentness_v1_latest(uuid,uuid,text,uuid)','EXECUTE')
           AND has_function_privilege($1,'public.canonical_forecast_run_v1_current_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         END
       END AS forecast_runs_authority_private,
       CASE
        WHEN to_regclass('public.canonical_forecast_paid_price_algorithms_v1') IS NULL OR
          to_regclass('public.canonical_forecast_paid_journey_runs_v1') IS NULL OR
          to_regclass('public.canonical_forecast_paid_journey_reviews_v1') IS NULL OR
          to_regprocedure('public.canonical_forecast_paid_price_v1_calculate(jsonb)') IS NULL OR
          to_regprocedure('public.canonical_forecast_paid_journey_v1_projection(uuid,public.canonical_forecast_paid_journey_runs_v1)') IS NULL OR
          to_regprocedure('public.canonical_forecast_paid_journey_v1_current(uuid,uuid,text,uuid)') IS NULL OR
          to_regprocedure('public.canonical_forecast_paid_journey_v1_issue(uuid,uuid,text,uuid,text,text,text,integer,text,uuid,text)') IS NULL OR
          to_regprocedure('public.canonical_forecast_paid_journey_v1_rerun(uuid,uuid,text,uuid,text,uuid)') IS NULL OR
          to_regprocedure('public.canonical_forecast_paid_journey_v1_review(uuid,uuid,text,uuid,text,text,text,uuid,text,text,text,integer,text,timestamp with time zone)') IS NULL THEN FALSE
        ELSE
         NOT has_table_privilege($1,'public.canonical_forecast_paid_price_algorithms_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_paid_journey_runs_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_paid_journey_reviews_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_paid_price_v1_calculate(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_paid_journey_v1_projection(uuid,public.canonical_forecast_paid_journey_runs_v1)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_paid_journey_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_paid_journey_v1_issue(uuid,uuid,text,uuid,text,text,text,integer,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_paid_journey_v1_rerun(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_paid_journey_v1_review(uuid,uuid,text,uuid,text,text,text,uuid,text,text,text,integer,text,timestamp with time zone)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_paid_journey_v1_current(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_paid_journey_v1_issue(uuid,uuid,text,uuid,text,text,text,integer,text,uuid,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_paid_journey_v1_rerun(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_forecast_paid_journey_v1_review(uuid,uuid,text,uuid,text,text,text,uuid,text,text,text,integer,text,timestamp with time zone)','EXECUTE')
       END AS forecast_paid_journey_authority_private,
        (to_regclass('public.canonical_customer_financial_billing_parties_v1') IS NULL OR (
          NOT has_table_privilege($1,'public.canonical_customer_financial_billing_capability_grants_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_billing_capability_heads_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_billing_parties_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_billing_identity_snapshots_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_billing_identity_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_billing_identity_reviews_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_billing_review_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_capability_grants_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_capability_heads_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_policies_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_policy_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_sequences_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_reservations_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_customer_financial_numbering_events_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_candidate(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_read(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_establish(uuid,uuid,text,uuid,uuid,bigint,text,text,text,text,uuid,text,timestamp with time zone,text)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_candidate(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_read(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_history(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_accept(uuid,uuid,text,uuid,uuid,bigint,text,text,text,text,uuid,uuid,uuid,text,timestamp with time zone,uuid,text,integer,jsonb,text)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_candidate(uuid,uuid,text,uuid,uuid,bigint,text,text)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_read(uuid,uuid,text,uuid,uuid,bigint,text,text)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_review(uuid,uuid,text,uuid,uuid,bigint,text,text,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_utc(timestamp with time zone)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_source_digest(public.canonical_customers)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_source(public.canonical_customers,uuid,uuid,text,uuid,uuid,uuid,bigint,text,text,timestamp with time zone)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_entitlement(uuid,boolean)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_access(uuid,uuid,text,uuid,text,boolean,uuid,bigint,text,text,uuid)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_grant_lock()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_grant_head()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_effect_grant_fence()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_unavailable(text,uuid,uuid,uuid,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_projection(public.canonical_customers,public.canonical_customer_financial_billing_parties_v1,public.canonical_customer_financial_billing_identity_snapshots_v1)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_identity_v1_saved_projection(public.canonical_customer_financial_billing_parties_v1,public.canonical_customer_financial_billing_identity_snapshots_v1)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_address_valid(jsonb)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_payload_valid(jsonb)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_field(jsonb,jsonb,text,timestamp with time zone,uuid,uuid)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_snapshot(public.canonical_customers,public.canonical_customer_financial_billing_parties_v1,public.canonical_customer_financial_billing_identity_snapshots_v1,public.canonical_customer_financial_billing_identity_reviews_v1,uuid,integer,uuid,uuid,uuid,jsonb,uuid,text,uuid,uuid,uuid,bigint,text,text,text,timestamp with time zone)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_unavailable(text,uuid,uuid,uuid,boolean)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_saved_projection(public.canonical_customer_financial_billing_identity_reviews_v1)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_billing_review_v1_projection(public.canonical_customers,public.canonical_customer_financial_billing_identity_reviews_v1)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_exact_money(text,text)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_contract()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_grant_lock()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_grant_head()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_effect_grant_fence()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_access(uuid,uuid,text,uuid,text,boolean,uuid,bigint,text,text)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_projection(uuid,public.canonical_customer_financial_numbering_policies_v1)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_reservation_event_projection(public.canonical_customer_financial_numbering_reservations_v1,public.canonical_customer_financial_numbering_events_v1)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_reservation_projection(public.canonical_customer_financial_numbering_reservations_v1)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_reserve(uuid,text,text,text)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_transition(uuid,uuid,text,text,uuid,text,text,text,text)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_numbering_v1_recover(uuid,text)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_identity_v1_candidate(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_identity_v1_read(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_identity_v1_establish(uuid,uuid,text,uuid,uuid,bigint,text,text,text,text,uuid,text,timestamp with time zone,text)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_review_v1_candidate(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_review_v1_read(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_review_v1_history(uuid,uuid,text,uuid,uuid,bigint,text,text,uuid)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_billing_review_v1_accept(uuid,uuid,text,uuid,uuid,bigint,text,text,text,text,uuid,uuid,uuid,text,timestamp with time zone,uuid,text,integer,jsonb,text)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_numbering_v1_candidate(uuid,uuid,text,uuid,uuid,bigint,text,text)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_numbering_v1_read(uuid,uuid,text,uuid,uuid,bigint,text,text)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_numbering_v1_review(uuid,uuid,text,uuid,uuid,bigint,text,text,text,text,text,text)','EXECUTE')
       )) AS customer_financial_billing_identity_private,
       (to_regclass('public.canonical_customer_financial_estimate_capability_grants_v1') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_capability_grants_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_capability_heads_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_customer_financial_editable_basis_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_editable_basis_v1_authority(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_editable_basis_v1_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_editable_basis_v1_grant_head()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_editable_basis_v1_issue_grant(uuid,uuid,bigint,uuid,uuid,uuid,text,text,text,text,text,text,text,text,boolean)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_editable_basis_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_editable_basis_v1_authority(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_editable_basis_v1_immutable()','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_editable_basis_v1_grant_head()','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_editable_basis_v1_issue_grant(uuid,uuid,bigint,uuid,uuid,uuid,text,text,text,text,text,text,text,text,boolean)','EXECUTE')
       )) AS customer_financial_editable_estimate_private,
       (to_regclass('public.canonical_customer_financial_billable_review_grants_v1') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_customer_financial_billable_review_grants_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_billable_review_grant_heads_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_billable_work_reviews_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_billable_review_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_billable_handoff_receipts_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_read(uuid,uuid,text,uuid,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_accept(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_issue_grant(uuid,uuid,bigint,uuid,uuid,uuid,text,text,text,text,text,text,text,text,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_access(uuid,uuid,text,uuid,text,uuid,uuid,bigint,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_projection(uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_handoff_snapshot(uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_source(uuid,uuid,text,uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_grant_head()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_billable_review_v1_ensure_handoff_receipt(uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_billable_review_v1_read(uuid,uuid,text,uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_billable_review_v1_accept(uuid,uuid,text,uuid,text,text,uuid,uuid,bigint,text,text,text,text,text,text)','EXECUTE')
       )) AS customer_financial_billable_review_private,
       (to_regclass('public.canonical_customer_financial_estimate_journey_grants_v1') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_journey_grants_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_journey_grant_heads_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_journey_drafts_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_journey_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_estimate_journey_revisions_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_read(uuid,uuid,text,uuid,uuid,integer,bigint)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_save_draft(uuid,uuid,text,uuid,text,uuid,uuid,bigint,text,text,text,text,bigint,jsonb,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_issue_grant(uuid,uuid,bigint,uuid,uuid,uuid,text,text,text,text,text,text,text,text,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_access(uuid,uuid,text,uuid,text,uuid,uuid,bigint,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_source_proposal(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_grant_head()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_append_revision()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_customer_financial_estimate_journey_v1_history(uuid,uuid,jsonb,jsonb,integer,bigint)','EXECUTE')
          AND NOT has_function_privilege('public','public.canonical_customer_financial_estimate_journey_v1_read(uuid,uuid,text,uuid,uuid,integer,bigint)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_estimate_journey_v1_save_draft(uuid,uuid,text,uuid,text,uuid,uuid,bigint,text,text,text,text,bigint,jsonb,text,text)','EXECUTE')
       )) AS customer_financial_estimate_journey_private,
       (to_regclass('public.canonical_customer_financial_invoice_draft_origins_v1') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_draft_grants_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_draft_grant_heads_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_draft_origins_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_draft_origin_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_draft_revisions_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND (to_regclass('public.canonical_customer_financial_invoice_tax_reviews_v1') IS NULL OR
          NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_tax_reviews_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
         AND (to_regclass('public.canonical_customer_financial_invoice_tax_review_requests_v1') IS NULL OR
          NOT has_table_privilege($1,'public.canonical_customer_financial_invoice_tax_review_requests_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
         AND has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_capture(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,text,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_v1_save(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,bigint,text,uuid,jsonb,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_components_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)') IS NULL OR
          has_function_privilege($1,'public.canonical_customer_financial_invoice_tax_review_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE'))
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_record(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,text,text,text)') IS NULL OR
          has_function_privilege($1,'public.canonical_customer_financial_invoice_tax_review_v1_record(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,text,text,text)','EXECUTE'))
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_issue_grant(uuid,uuid,bigint,uuid,uuid,uuid,text,text,text,text,text,text,text,text,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_access(uuid,uuid,text,uuid,text,uuid,uuid,bigint,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_source(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_v1_grant_head()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_v1_build(public.canonical_customer_financial_invoice_draft_origins_v1,jsonb,bigint,text,timestamp with time zone)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_v1_current(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_v1_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_revision_v1_exact_money(bigint)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_components_v1_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_components_v1_missing(text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_draft_components_v1_unsupported(text,text)','EXECUTE')
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_source(uuid,uuid,text,uuid,uuid,uuid,text)') IS NULL OR
          NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_tax_review_v1_source(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE'))
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_unavailable(text)') IS NULL OR
          NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_tax_review_v1_unavailable(text)','EXECUTE'))
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_money(text)') IS NULL OR
          NOT has_function_privilege($1,'public.canonical_customer_financial_invoice_tax_review_v1_money(text)','EXECUTE'))
         AND NOT has_function_privilege('public','public.canonical_customer_financial_invoice_draft_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_invoice_draft_v1_capture(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_invoice_draft_revision_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_invoice_draft_revision_v1_save(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,bigint,text,uuid,jsonb,text,text)','EXECUTE')
         AND NOT has_function_privilege('public','public.canonical_customer_financial_invoice_draft_components_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE')
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)') IS NULL OR
          NOT has_function_privilege('public','public.canonical_customer_financial_invoice_tax_review_v1_read(uuid,uuid,text,uuid,uuid,uuid,text)','EXECUTE'))
         AND (to_regprocedure('public.canonical_customer_financial_invoice_tax_review_v1_record(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,text,text,text)') IS NULL OR
          NOT has_function_privilege('public','public.canonical_customer_financial_invoice_tax_review_v1_record(uuid,uuid,text,uuid,text,text,uuid,uuid,text,uuid,bigint,text,text,text,text,text)','EXECUTE'))
       )) AS customer_financial_invoice_draft_private,
       (to_regclass('public.canonical_forecast_price_event_snapshots') IS NULL OR
         NOT has_table_privilege($1,'public.canonical_forecast_price_event_snapshots','SELECT,INSERT,UPDATE,DELETE')) AS price_event_snapshot_table_withheld,
       (to_regclass('public.canonical_forecast_price_event_snapshots') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_price_event_snapshot_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_event_snapshot_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS price_event_snapshot_entries_allowed,
       (to_regclass('public.canonical_forecast_price_event_snapshots') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_forecast_price_decision_events(uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_event_snapshot_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_event_snapshot_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_event_snapshot_projection(public.canonical_forecast_price_event_snapshots)','EXECUTE')
       )) AS price_event_snapshot_helpers_withheld,
       (to_regprocedure('public.canonical_forecast_price_event_currentness_read(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_price_event_currentness_read(uuid,uuid,text,uuid,uuid)','EXECUTE')) AS price_event_currentness_read_allowed,
       (to_regclass('public.canonical_forecast_price_period_anchors') IS NULL OR
         NOT has_table_privilege($1,'public.canonical_forecast_price_period_anchors','SELECT,INSERT,UPDATE,DELETE')) AS price_period_anchor_table_withheld,
       (to_regclass('public.canonical_forecast_price_period_anchors') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_price_period_anchor_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_period_anchor_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_period_anchor_capture()','EXECUTE')
       )) AS price_period_anchor_entry_guarded,
       (to_regclass('public.canonical_forecast_price_decision_orders') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_price_decision_orders','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_price_decision_order_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_decision_order_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_decision_order_insert()','EXECUTE')
       )) AS price_decision_order_private,
       (to_regclass('public.canonical_forecast_booking_approval_orders') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_booking_approval_orders','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_booking_approval_order_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_approval_order_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_approval_order_insert()','EXECUTE')
       )) AS booking_approval_order_private,
       (to_regclass('public.canonical_forecast_commercial_booking_orders') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_commercial_booking_orders','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_commercial_booking_order_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_commercial_booking_order_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_customer_estimate_order_insert()','EXECUTE')
       )) AS commercial_booking_order_private,
       (to_regprocedure('public.canonical_forecast_acceptance_booking_pair(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_acceptance_booking_pair(uuid,uuid,text,uuid,uuid)','EXECUTE')
       ) AS acceptance_booking_pair_guarded,
       (to_regprocedure('public.canonical_forecast_booked_price_candidate(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_booked_price_candidate(uuid,uuid,text,uuid,uuid)','EXECUTE')
       ) AS booked_price_candidate_guarded,
       (to_regprocedure('public.canonical_forecast_booking_status_position(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_booking_status_position(uuid,uuid,text,uuid,uuid)','EXECUTE')
       ) AS booking_status_position_guarded,
       (to_regclass('public.canonical_forecast_commercial_booking_reviews') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_commercial_booking_reviews','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_commercial_review_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_commercial_booking_review_immutable()','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_review_first_booking(uuid,uuid,text,uuid,uuid,text,text,text)','EXECUTE')
       )) AS commercial_booking_reviews_private,
       (to_regprocedure('public.canonical_forecast_commercial_review_currentness(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_commercial_review_currentness(uuid,uuid,text,uuid,uuid)','EXECUTE')
       ) AS commercial_review_currentness_guarded,
       (to_regprocedure('public.canonical_forecast_cancel_booking_review(uuid,uuid,text,uuid,uuid,text,text,text)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_cancel_booking_review(uuid,uuid,text,uuid,uuid,text,text,text)','EXECUTE')
       ) AS commercial_booking_cancellation_guarded,
       (to_regprocedure('public.canonical_forecast_correct_booking_review(uuid,uuid,text,uuid,uuid,uuid,text,text,text)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_correct_booking_review(uuid,uuid,text,uuid,uuid,uuid,text,text,text)','EXECUTE')
       ) AS commercial_booking_correction_guarded,
       (to_regprocedure('public.canonical_forecast_owner_reviewed_booking_position(uuid,uuid,text,uuid,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_owner_reviewed_booking_position(uuid,uuid,text,uuid,uuid)','EXECUTE')
       ) AS owner_reviewed_booking_position_guarded,
       (to_regclass('public.canonical_forecast_commercial_booking_reviews_tenant_order') IS NOT NULL
         AND to_regclass('public.canonical_forecast_commercial_booking_reviews_cohort_candidates') IS NOT NULL
         AND to_regclass('public.canonical_forecast_booking_cancellation_cohorts') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_projection(public.canonical_forecast_booking_cancellation_cohorts,boolean)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND (
         NOT has_table_privilege($1,'public.canonical_forecast_booking_cancellation_cohorts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_cancellation_cohort_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_cancellation_cohort_projection(public.canonical_forecast_booking_cancellation_cohorts,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
           SELECT 1 FROM pg_proc function_value
           CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
             acldefault('f',function_value.proowner))) privilege_value
           WHERE function_value.oid IN (
             to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)'),
             to_regprocedure('public.canonical_forecast_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)')
           ) AND privilege_value.grantee=0
             AND privilege_value.privilege_type='EXECUTE'
         )
       )) AS booking_cancellation_cohort_private,
        (to_regclass('public.canonical_forecast_schedule_booking_events_tenant_order') IS NOT NULL
          AND to_regclass('public.canonical_forecast_schedule_booking_events_tenant_time') IS NOT NULL
          AND to_regclass('public.canonical_forecast_schedule_booking_events_candidates') IS NOT NULL
          AND to_regclass('public.canonical_forecast_schedule_booking_lineage_gaps_tenant_time') IS NOT NULL
          AND to_regclass('public.canonical_forecast_schedule_booking_events') IS NOT NULL
          AND to_regclass('public.canonical_forecast_schedule_booking_lineage_gaps') IS NOT NULL
          AND to_regclass('public.canonical_forecast_schedule_booking_cancellation_cohorts') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_schedule_booking_event_immutable()') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_schedule_booking_lineage_gap_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_event_lock()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_event_capture()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_projection(public.canonical_forecast_schedule_booking_cancellation_cohorts,boolean)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
          AND NOT has_table_privilege($1,'public.canonical_forecast_schedule_booking_events','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_forecast_schedule_booking_lineage_gaps','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_forecast_schedule_booking_cancellation_cohorts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_schedule_booking_event_order_sequence','USAGE,SELECT,UPDATE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_event_immutable()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_lineage_gap_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_event_lock()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_event_capture()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_cancellation_cohort_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_cancellation_cohort_projection(public.canonical_forecast_schedule_booking_cancellation_cohorts,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_schedule_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_schedule_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
           SELECT 1 FROM pg_proc function_value
           CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
             acldefault('f',function_value.proowner))) privilege_value
           WHERE function_value.oid IN (
             to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)'),
             to_regprocedure('public.canonical_forecast_schedule_booking_cancellation_cohort_read(uuid,uuid,text,uuid,uuid)')
           ) AND privilege_value.grantee=0
             AND privilege_value.privilege_type='EXECUTE'
         )
       ) AS schedule_booking_cancellation_cohort_private,
       (to_regclass('public.canonical_forecast_opportunity_eligibility_order_sequence') IS NOT NULL
         AND to_regclass('public.canonical_forecast_opportunity_eligibility_events_tenant_visible') IS NOT NULL
         AND to_regclass('public.canonical_forecast_opportunity_eligibility_events_tenant_order') IS NOT NULL
         AND to_regclass('public.canonical_forecast_opportunity_eligibility_events') IS NOT NULL
         AND to_regclass('public.canonical_forecast_opportunity_eligibility_activations_tenant_visible') IS NOT NULL
         AND to_regclass('public.canonical_forecast_opportunity_eligibility_activations') IS NOT NULL
         AND to_regclass('public.canonical_forecast_schedule_booking_transition_cohorts_tenant') IS NOT NULL
         AND to_regclass('public.canonical_forecast_schedule_booking_transition_cohorts') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_opportunity_eligibility_event_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_opportunity_eligibility_lock()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_opportunity_eligibility_capture()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_opportunity_eligibility_activation_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_opportunity_eligibility_activate(uuid)') IS NOT NULL
         AND EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid='public.canonical_forecast_opportunity_eligibility_events'::regclass
           AND tgname='canonical_forecast_opportunity_eligibility_event_immutable'
           AND NOT tgisinternal)
         AND EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid='public.canonical_operations'::regclass
           AND tgname='a_canonical_forecast_opportunity_eligibility_lock'
           AND NOT tgisinternal)
         AND EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid='public.canonical_operations'::regclass
           AND tgname='canonical_forecast_opportunity_eligibility_capture'
           AND NOT tgisinternal)
         AND EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid='public.canonical_forecast_opportunity_eligibility_activations'::regclass
           AND tgname='canonical_forecast_opportunity_eligibility_activation_immutable'
           AND NOT tgisinternal)
         AND to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_projection(public.canonical_forecast_schedule_booking_transition_cohorts,boolean)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND NOT has_sequence_privilege($1,'public.canonical_forecast_opportunity_eligibility_order_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_forecast_opportunity_eligibility_events','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_opportunity_eligibility_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_schedule_booking_transition_cohorts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_opportunity_eligibility_event_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_opportunity_eligibility_lock()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_opportunity_eligibility_capture()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_opportunity_eligibility_activation_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_opportunity_eligibility_activate(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_transition_cohort_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_schedule_booking_transition_cohort_projection(public.canonical_forecast_schedule_booking_transition_cohorts,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_schedule_booking_transition_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_schedule_booking_transition_cohort_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
          SELECT 1 FROM pg_proc function_value
          CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
            acldefault('f',function_value.proowner))) privilege_value
          WHERE function_value.oid IN (
           to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)'),
           to_regprocedure('public.canonical_forecast_schedule_booking_transition_cohort_read(uuid,uuid,text,uuid,uuid)')
          ) AND privilege_value.grantee=0
           AND privilege_value.privilege_type='EXECUTE'
         )) AS schedule_booking_transition_cohort_private,
       (to_regclass('public.canonical_forecast_current_backlog_booking_positions') IS NOT NULL
         AND to_regclass('public.canonical_forecast_current_backlog_booking_positions_active') IS NOT NULL
         AND to_regclass('public.canonical_forecast_current_backlog_snapshots_tenant_capture') IS NOT NULL
         AND to_regclass('public.canonical_forecast_current_backlog_snapshots') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_current_backlog_booking_event_sync()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_current_backlog_assignment_sync()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_source_lock(public.canonical_forecast_current_backlog_snapshots)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_stale(public.canonical_forecast_current_backlog_snapshots)') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_projection(public.canonical_forecast_current_backlog_snapshots,boolean)') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_capture(uuid,uuid,text,uuid,text,text)') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_capture_v2(uuid,uuid,text,uuid,text,text)') IS NOT NULL
          AND to_regprocedure('public.canonical_forecast_current_backlog_snapshot_read_v2(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_forecast_schedule_booking_events'::regclass
          AND tgname='canonical_forecast_current_backlog_booking_event_sync'
          AND NOT tgisinternal)
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_schedule_assignments'::regclass
          AND tgname='canonical_forecast_current_backlog_assignment_sync'
          AND NOT tgisinternal)
         AND NOT has_table_privilege($1,'public.canonical_forecast_current_backlog_booking_positions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_current_backlog_snapshots','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_current_backlog_booking_event_sync()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_current_backlog_assignment_sync()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_source_lock(public.canonical_forecast_current_backlog_snapshots)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_stale(public.canonical_forecast_current_backlog_snapshots)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_projection(public.canonical_forecast_current_backlog_snapshots,boolean)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_capture_v2(uuid,uuid,text,uuid,text,text)','EXECUTE')
          AND has_function_privilege($1,'public.canonical_forecast_current_backlog_snapshot_read_v2(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
          SELECT 1 FROM pg_proc function_value
          CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
            acldefault('f',function_value.proowner))) privilege_value
          WHERE function_value.oid IN (
            to_regprocedure('public.canonical_forecast_current_backlog_snapshot_capture(uuid,uuid,text,uuid,text,text)'),
            to_regprocedure('public.canonical_forecast_current_backlog_snapshot_read(uuid,uuid,text,uuid,uuid)'),
            to_regprocedure('public.canonical_forecast_current_backlog_snapshot_capture_v2(uuid,uuid,text,uuid,text,text)'),
            to_regprocedure('public.canonical_forecast_current_backlog_snapshot_read_v2(uuid,uuid,text,uuid,uuid)'),
           to_regprocedure('public.canonical_forecast_current_backlog_snapshot_source_lock(public.canonical_forecast_current_backlog_snapshots)'),
           to_regprocedure('public.canonical_forecast_current_backlog_booking_event_sync()'),
           to_regprocedure('public.canonical_forecast_current_backlog_assignment_sync()')
          ) AND privilege_value.grantee=0
           AND privilege_value.privilege_type='EXECUTE'
         )) AS current_backlog_snapshot_private,
       (to_regclass('public.canonical_forecast_current_backlog_person_plan_reviews') IS NOT NULL
         AND to_regclass('public.canonical_forecast_estimate_source_fences') IS NOT NULL
         AND to_regclass('public.canonical_forecast_backlog_person_plan_tenant_current') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_estimate_source_fence_create()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_estimate_source_fence_advance()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_backlog_person_plan_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_backlog_person_plan_stale(public.canonical_forecast_current_backlog_person_plan_reviews)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_backlog_person_plan_projection(public.canonical_forecast_current_backlog_person_plan_reviews,boolean)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_backlog_person_plan_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_backlog_person_plan_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_forecast_current_backlog_person_plan_reviews'::regclass
          AND tgname='canonical_forecast_backlog_person_plan_immutable'
          AND NOT tgisinternal)
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_estimates'::regclass
          AND tgname='canonical_forecast_estimate_source_fence_create'
          AND NOT tgisinternal)
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_estimate_decisions'::regclass
          AND tgname='canonical_forecast_estimate_decision_source_fence'
          AND NOT tgisinternal)
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_labor_plans'::regclass
          AND tgname='canonical_forecast_labor_plan_source_fence'
          AND NOT tgisinternal)
         AND EXISTS(SELECT 1 FROM pg_trigger WHERE
          tgrelid='public.canonical_estimate_revisions'::regclass
          AND tgname='canonical_forecast_estimate_revision_source_fence'
          AND NOT tgisinternal)
         AND NOT has_table_privilege($1,'public.canonical_forecast_current_backlog_person_plan_reviews','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_estimate_source_fences','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_estimate_source_fence_create()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_estimate_source_fence_advance()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_backlog_person_plan_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_backlog_person_plan_stale(public.canonical_forecast_current_backlog_person_plan_reviews)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_backlog_person_plan_projection(public.canonical_forecast_current_backlog_person_plan_reviews,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_backlog_person_plan_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_backlog_person_plan_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
          SELECT 1 FROM pg_proc function_value
          CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
            acldefault('f',function_value.proowner))) privilege_value
          WHERE function_value.oid IN (
           to_regprocedure('public.canonical_forecast_backlog_person_plan_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb)'),
           to_regprocedure('public.canonical_forecast_backlog_person_plan_read(uuid,uuid,text,uuid,uuid)')
          ) AND privilege_value.grantee=0
           AND privilege_value.privilege_type='EXECUTE'
         )) AS current_backlog_person_plan_private,
       (to_regclass('public.canonical_lead_state_reviews_tenant_order') IS NOT NULL
         AND to_regclass('public.canonical_lead_state_reviews_tenant_opportunity_time') IS NOT NULL
         AND to_regclass('public.canonical_lead_state_reviews_tenant_event_revision') IS NOT NULL
         AND to_regclass('public.canonical_lead_state_finalizations_tenant_revision') IS NOT NULL
         AND to_regclass('public.canonical_forecast_lead_qualification_cohorts_tenant_capture') IS NOT NULL
         AND to_regclass('public.canonical_lead_state_reviews') IS NOT NULL
         AND to_regclass('public.canonical_lead_state_finalizations') IS NOT NULL
         AND to_regclass('public.canonical_forecast_lead_qualification_cohorts') IS NOT NULL
         AND to_regprocedure('public.canonical_lead_state_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_lead_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)') IS NOT NULL
         AND to_regprocedure('public.canonical_lead_state_review_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND to_regprocedure('public.canonical_lead_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)') IS NOT NULL
         AND to_regprocedure('public.canonical_lead_state_finalization_read(uuid,uuid,text,uuid)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_lead_qualification_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_lead_qualification_cohort_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND NOT has_table_privilege($1,'public.canonical_lead_state_reviews','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_lead_state_finalizations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_lead_qualification_cohorts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_lead_state_review_order_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_function_privilege($1,'public.canonical_lead_state_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_lead_state_review_projection(public.canonical_lead_state_reviews)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_lead_state_finalization_projection(public.canonical_lead_state_finalizations)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_lead_qualification_cohort_projection(public.canonical_forecast_lead_qualification_cohorts,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_lead_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_lead_state_review_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_lead_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_lead_state_finalization_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_lead_qualification_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_lead_qualification_cohort_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
          SELECT 1 FROM pg_proc function_value
          CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
            acldefault('f',function_value.proowner))) privilege_value
          WHERE function_value.oid IN (
           to_regprocedure('public.canonical_lead_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)'),
           to_regprocedure('public.canonical_lead_state_review_read(uuid,uuid,text,uuid,uuid)'),
           to_regprocedure('public.canonical_lead_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)'),
           to_regprocedure('public.canonical_lead_state_finalization_read(uuid,uuid,text,uuid)'),
           to_regprocedure('public.canonical_forecast_lead_qualification_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)'),
           to_regprocedure('public.canonical_forecast_lead_qualification_cohort_read(uuid,uuid,text,uuid,uuid)')
          ) AND privilege_value.grantee=0
           AND privilege_value.privilege_type='EXECUTE'
         )) AS lead_qualification_authority_private,
       (to_regclass('public.canonical_estimate_request_state_reviews_tenant_order') IS NOT NULL
         AND to_regclass('public.canonical_estimate_request_state_reviews_tenant_opportunity_time') IS NOT NULL
         AND to_regclass('public.canonical_estimate_request_state_reviews_tenant_event_revision') IS NOT NULL
         AND to_regclass('public.canonical_estimate_request_state_finalizations_tenant_revision') IS NOT NULL
         AND to_regclass('public.canonical_forecast_estimate_request_cohorts_tenant_capture') IS NOT NULL
         AND to_regclass('public.canonical_estimate_request_state_reviews') IS NOT NULL
         AND to_regclass('public.canonical_estimate_request_state_finalizations') IS NOT NULL
         AND to_regclass('public.canonical_forecast_estimate_request_cohorts') IS NOT NULL
         AND to_regprocedure('public.canonical_estimate_request_state_immutable()') IS NOT NULL
         AND to_regprocedure('public.canonical_estimate_request_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)') IS NOT NULL
         AND to_regprocedure('public.canonical_estimate_request_state_review_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND to_regprocedure('public.canonical_estimate_request_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)') IS NOT NULL
         AND to_regprocedure('public.canonical_estimate_request_state_finalization_read(uuid,uuid,text,uuid)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_estimate_request_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)') IS NOT NULL
         AND to_regprocedure('public.canonical_forecast_estimate_request_cohort_read(uuid,uuid,text,uuid,uuid)') IS NOT NULL
         AND NOT has_table_privilege($1,'public.canonical_estimate_request_state_reviews','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_estimate_request_state_finalizations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_estimate_request_cohorts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_sequence_privilege($1,'public.canonical_estimate_request_state_review_order_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_function_privilege($1,'public.canonical_estimate_request_state_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_estimate_request_state_review_projection(public.canonical_estimate_request_state_reviews)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_estimate_request_state_finalization_projection(public.canonical_estimate_request_state_finalizations)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_estimate_request_cohort_projection(public.canonical_forecast_estimate_request_cohorts,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_estimate_request_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_estimate_request_state_review_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_estimate_request_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_estimate_request_state_finalization_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_estimate_request_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_estimate_request_cohort_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT EXISTS (
          SELECT 1 FROM pg_proc function_value
          CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
            acldefault('f',function_value.proowner))) privilege_value
          WHERE function_value.oid IN (
           to_regprocedure('public.canonical_estimate_request_state_review_mutate(uuid,uuid,text,uuid,text,text,uuid,text,text,timestamptz,text)'),
           to_regprocedure('public.canonical_estimate_request_state_review_read(uuid,uuid,text,uuid,uuid)'),
           to_regprocedure('public.canonical_estimate_request_state_finalization_mutate(uuid,uuid,text,uuid,text,text,timestamptz,text)'),
           to_regprocedure('public.canonical_estimate_request_state_finalization_read(uuid,uuid,text,uuid)'),
           to_regprocedure('public.canonical_forecast_estimate_request_cohort_capture(uuid,uuid,text,uuid,text,text,timestamptz,timestamptz)'),
           to_regprocedure('public.canonical_forecast_estimate_request_cohort_read(uuid,uuid,text,uuid,uuid)')
          ) AND privilege_value.grantee=0
           AND privilege_value.privilege_type='EXECUTE'
         )) AS estimate_request_authority_private,
       (to_regclass('public.canonical_forecast_booked_work_confirmations') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_booked_work_confirmations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booked_work_confirmation_immutable()','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_confirm_booked_work(uuid,uuid,text,uuid,uuid,text,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_booked_work_confirmation_currentness(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS booked_work_confirmations_private,
       (to_regprocedure('public.canonical_forecast_booked_work_month_observed(uuid,uuid,text,uuid,text)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_booked_work_month_observed(uuid,uuid,text,uuid,text)','EXECUTE')
       ) AS booked_work_month_observed_guarded,
       (to_regclass('public.canonical_forecast_booked_work_anchors') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_booked_work_anchors','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booked_work_anchor_immutable()','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_capture_booked_work_anchor(uuid,uuid,text,uuid,text,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_booked_work_source_month(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS booked_work_source_anchor_private,
       (to_regprocedure('public.canonical_forecast_booking_review_candidates(uuid,uuid,text,uuid)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_booking_review_candidates(uuid,uuid,text,uuid)','EXECUTE')
       ) AS booking_review_candidates_guarded,
       (to_regclass('public.canonical_forecast_booking_ordered_receipts') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_booking_ordered_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_booking_ordered_anchors','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_ordered_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_ordered_events(uuid,bigint,bigint)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_ordered_projection(public.canonical_forecast_booking_ordered_receipts)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_booking_ordered_access(uuid,uuid,text,uuid,text,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_booking_ordered_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_booking_ordered_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS booking_ordered_receipt_guarded,
       (to_regclass('public.canonical_forecast_price_ordered_receipts') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_price_ordered_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_ordered_anchors','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_ordered_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_ordered_events(uuid,bigint,bigint)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_ordered_projection(public.canonical_forecast_price_ordered_receipts)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_ordered_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_ordered_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       AND (to_regprocedure('public.canonical_forecast_price_preanchor_context(uuid,bigint,jsonb)') IS NULL
           OR NOT has_function_privilege($1,'public.canonical_forecast_price_preanchor_context(uuid,bigint,jsonb)','EXECUTE'))
       )) AS price_ordered_receipt_guarded,
       (to_regclass('public.canonical_forecast_profile_month_attestations') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_profile_month_attestations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_profile_month_attestation_immutable()','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_profile_month_attestation_capture(uuid,uuid,text,uuid,text,text,date,text,uuid,text,integer,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_profile_month_attestation_read(uuid,uuid,text,uuid,date)','EXECUTE')
         AND (to_regprocedure('public.canonical_forecast_profile_month_guarded_source(uuid,uuid,text,uuid,date)') IS NULL
           OR has_function_privilege($1,'public.canonical_forecast_profile_month_guarded_source(uuid,uuid,text,uuid,date)','EXECUTE'))
       )) AS profile_month_attestation_guarded,
       (to_regclass('public.canonical_forecast_profile_effective_anchors') IS NULL OR (
         NOT has_sequence_privilege($1,'public.canonical_forecast_profile_change_sequence','USAGE,SELECT,UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_forecast_profile_change_events','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_profile_effective_anchors','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_profile_effective_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_function_privilege($1,'public.canonical_forecast_profile_change_record()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_profile_effective_immutable()','EXECUTE')
       )) AS profile_effective_source_private,
       (to_regclass('public.canonical_forecast_profile_effective_anchors') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_profile_effective_anchor_capture(uuid,uuid,text,uuid,text,text,text,boolean)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_profile_effective_anchor_activate(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_profile_effective_window(uuid,uuid,text,uuid,uuid,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_profile_effective_anchor_pin(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS profile_effective_source_entries_allowed,
       (to_regclass('public.canonical_forecast_price_anchor_activations') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_price_anchor_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_forecast_price_anchor_activate(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_anchor_activation_read(uuid,uuid,text,uuid)','EXECUTE')
       )) AS price_anchor_activation_guarded,
       (to_regclass('public.canonical_forecast_price_flow_saved_origins') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_price_flow_saved_origins','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_origin_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_decision_commit_observations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_actual_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_actual_commit_observations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_profile_witnesses','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_evaluations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND (to_regclass('public.canonical_forecast_complete_window_evaluations_v2') IS NULL OR (
           NOT has_table_privilege($1,'public.canonical_forecast_complete_window_evaluations_v2','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           AND COALESCE(has_function_privilege($1,
             to_regprocedure('public.canonical_forecast_complete_window_evaluation_v2_capture(uuid,uuid,text,uuid,text,text)'),
             'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_evaluation_v2_read(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_measurement_v2(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
           AND NOT COALESCE(has_function_privilege($1,
             to_regprocedure('public.canonical_forecast_complete_window_evidence_v2(uuid,uuid,text,uuid)'),
             'EXECUTE'),FALSE)
           AND NOT COALESCE(has_function_privilege($1,
             to_regprocedure('public.canonical_forecast_price_flow_origin_inventory_fence_v2()'),
             'EXECUTE'),FALSE)
         ))
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_flow_origin_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_price_flow_actual_commit_marker()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_profile_activation_order_lock()','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_capture_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid,text,timestamptz,timestamptz)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_activate_price_flow_origin(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_origin_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_observe_price_decision_commit(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_actual_candidate(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_capture_price_flow_actual(uuid,uuid,text,uuid,text,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_actual_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_observe_price_flow_actual_commit(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_profile_observe(uuid,uuid,text,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_profile_witness_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_pair_source_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_pair_actual_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_evaluation_replay(uuid,uuid,text,uuid,text,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_capture_price_flow_evaluation(uuid,uuid,text,uuid,text,text,uuid,uuid,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_price_flow_evaluation_manifest(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND COALESCE(has_function_privilege($1,
           to_regprocedure('public.canonical_forecast_price_flow_evaluation_private_read(uuid,uuid,text,uuid,uuid)'),
           'EXECUTE'),FALSE)
         AND COALESCE(has_function_privilege($1,
           to_regprocedure('public.canonical_forecast_price_flow_evaluation_population(uuid,uuid,text,uuid,uuid)'),
           'EXECUTE'),FALSE)
         AND COALESCE(has_function_privilege($1,
           to_regprocedure('public.canonical_forecast_price_flow_complete_window(uuid,uuid,text,uuid)'),
           'EXECUTE'),FALSE)
         AND COALESCE(has_function_privilege($1,
           to_regprocedure('public.canonical_forecast_price_flow_event_diversity(uuid,uuid,text,uuid,uuid,jsonb)'),
           'EXECUTE'),FALSE)
        )) AS price_flow_rolling_authority_guarded,
        (to_regclass('public.canonical_forecast_price_flow_algorithms') IS NULL OR (
          NOT has_table_privilege($1,'public.canonical_forecast_price_flow_algorithms','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_function_privilege($1,'public.canonical_forecast_price_flow_registered_insert()','EXECUTE')
          AND has_function_privilege($1,'public.canonical_forecast_capture_price_flow_zero_baseline(uuid,uuid,text,uuid,text,text,uuid)','EXECUTE')
          AND COALESCE(has_function_privilege($1,
            to_regprocedure('public.canonical_forecast_price_flow_matched_algorithms(uuid,uuid,text,uuid,uuid,uuid)'),
            'EXECUTE'),FALSE)
          AND COALESCE(has_function_privilege($1,
            to_regprocedure('public.canonical_forecast_price_flow_matched_population(uuid,uuid,text,uuid,boolean)'),
            'EXECUTE'),FALSE)
          AND COALESCE(has_function_privilege($1,
            to_regprocedure('public.canonical_forecast_price_flow_matched_population_at_anchor(uuid,uuid,text,uuid,uuid)'),
            'EXECUTE'),FALSE)
          AND COALESCE(has_function_privilege($1,
            to_regprocedure('public.canonical_forecast_price_flow_fixed_research_review(uuid,uuid,text,uuid,uuid)'),
            'EXECUTE'),FALSE)
          AND to_regclass('public.canonical_forecast_price_flow_active_algorithms') IS NOT NULL
          AND COALESCE(has_function_privilege($1,
            to_regprocedure('public.canonical_forecast_price_flow_promotion_review(uuid,uuid,text,uuid,uuid)'),
            'EXECUTE'),FALSE)
          AND COALESCE(has_function_privilege($1,
            to_regprocedure('public.canonical_forecast_price_flow_supported_experiment_review(uuid,uuid,text,uuid,uuid)'),
            'EXECUTE'),FALSE)
          AND to_regclass('public.canonical_forecast_price_flow_supported_selections') IS NOT NULL
          AND (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_supported_selections','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_supported_context(jsonb)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_supported_decision_review(uuid,uuid,text,uuid,uuid,text)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_supported_challenge(uuid,uuid,text,uuid,text,uuid,integer,text,text,uuid,text)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_supported_select(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_supported_read(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
          )
          AND to_regclass('public.canonical_forecast_price_flow_supported_origins') IS NOT NULL
          AND to_regclass('public.canonical_forecast_price_flow_supported_origin_activations') IS NOT NULL
          AND (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_supported_origins','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_supported_origin_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_capture_supported_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_activate_supported_price_flow_origin(uuid,uuid,text,uuid,text,uuid)'),
              'EXECUTE'),FALSE)
          )
          AND to_regclass('public.canonical_forecast_price_flow_method_registration') IS NOT NULL
          AND (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_method_registration','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_method_closure_digest()'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_method_closure_current()'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_method_eligibility(uuid,uuid,text,uuid,uuid,text)'),
              'EXECUTE'),FALSE)
          )
          AND (to_regclass('public.canonical_forecast_complete_window_governance_reviews_v2') IS NULL OR (
            to_regclass('public.canonical_forecast_complete_window_governance_methods_v2') IS NOT NULL
            AND to_regclass('public.canonical_forecast_complete_window_governance_selections_v2') IS NOT NULL
            AND NOT has_table_privilege($1,'public.canonical_forecast_complete_window_governance_methods_v2','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT has_table_privilege($1,'public.canonical_forecast_complete_window_governance_reviews_v2','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT has_table_privilege($1,'public.canonical_forecast_complete_window_governance_selections_v2','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_governance_evidence_v2(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
            AND (NOT EXISTS(SELECT 1 FROM public._migrations
              WHERE filename='219_canonical_forecast_complete_window_governance_metrics.sql') OR (
              to_regprocedure('public.canonical_forecast_complete_window_governance_evidence_v3(uuid,uuid,text,uuid,uuid)') IS NOT NULL
              AND NOT COALESCE(has_function_privilege($1,
                to_regprocedure('public.canonical_forecast_complete_window_governance_evidence_v3(uuid,uuid,text,uuid,uuid)'),
                'EXECUTE'),FALSE)))
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_governance_review_v2_capture(uuid,uuid,text,uuid,text,text,uuid)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_governance_review_v2_read(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_governance_select_v2(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_complete_window_governance_selection_v2_read(uuid,uuid,text,uuid)'),
              'EXECUTE'),FALSE)
          ))
          AND (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_active_algorithms','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_active_challenge(uuid,uuid,text,uuid,text,uuid,integer,text,text,uuid,text)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_active_select(uuid,uuid,text,uuid,text,text,uuid,integer,text,text,uuid,text,text,boolean)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_active_read(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
          )
          AND to_regclass('public.canonical_forecast_price_flow_active_origins') IS NOT NULL
          AND to_regclass('public.canonical_forecast_price_flow_active_origin_activations') IS NOT NULL
          AND (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_active_origins','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_active_origin_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_capture_active_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_activate_active_price_flow_origin(uuid,uuid,text,uuid,text,uuid)'),
              'EXECUTE'),FALSE)
          )
          AND (to_regclass('public.canonical_forecast_price_flow_staged_algorithms') IS NULL OR (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_staged_algorithms','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_stage_algorithm(uuid,uuid,text,uuid,text,text,integer,uuid,uuid,text,boolean)'),
              'EXECUTE'),FALSE)
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_price_flow_staged_read(uuid,uuid,text,uuid,uuid)'),
              'EXECUTE'),FALSE)
          ))
          AND (to_regclass('public.canonical_forecast_price_flow_research_selections') IS NULL OR (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_research_selections','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT has_table_privilege($1,'public.canonical_forecast_price_flow_research_key','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND NOT has_function_privilege($1,'public.canonical_forecast_price_flow_research_mac(text,bytea)','EXECUTE')
            AND has_function_privilege($1,'public.canonical_forecast_price_flow_research_review(uuid,uuid,text,uuid)','EXECUTE')
            AND has_function_privilege($1,'public.canonical_forecast_price_flow_research_challenge(uuid,uuid,text,uuid,text,integer,text,text,uuid,text)','EXECUTE')
            AND has_function_privilege($1,'public.canonical_forecast_price_flow_research_select(uuid,uuid,text,uuid,text,text,integer,text,text,uuid,text,text,boolean)','EXECUTE')
          ))
          AND (to_regclass('public.canonical_forecast_price_flow_research_selected_origins') IS NULL OR (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_research_selected_origins','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_capture_research_selected_price_flow_origin(uuid,uuid,text,uuid,text,text,uuid)'),
              'EXECUTE'),FALSE)
          ))
          AND (to_regclass('public.canonical_forecast_price_flow_research_selected_activations') IS NULL OR (
            NOT has_table_privilege($1,'public.canonical_forecast_price_flow_research_selected_activations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            AND COALESCE(has_function_privilege($1,
              to_regprocedure('public.canonical_forecast_activate_research_selected_price_flow_origin(uuid,uuid,text,uuid,text,uuid)'),
              'EXECUTE'),FALSE)
          ))
        )) AS price_flow_algorithm_authority_guarded,
       (to_regclass('public.canonical_forecast_retell_call_snapshots') IS NULL OR
         NOT has_table_privilege($1,'public.canonical_forecast_retell_call_snapshots','SELECT,INSERT,UPDATE,DELETE')) AS retell_snapshot_table_withheld,
       (to_regclass('public.canonical_forecast_retell_call_snapshots') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_retell_call_snapshot_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_retell_call_snapshot_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS retell_snapshot_entries_allowed,
       (to_regprocedure('public.canonical_forecast_retell_scan_inputs_read(uuid,uuid,text,uuid,uuid,timestamptz,timestamptz)') IS NULL OR
         has_function_privilege($1,'public.canonical_forecast_retell_scan_inputs_read(uuid,uuid,text,uuid,uuid,timestamptz,timestamptz)','EXECUTE')) AS retell_scan_entry_allowed,
       (to_regclass('public.canonical_forecast_retell_call_snapshots') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_forecast_retell_call_pins(uuid,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_retell_call_snapshot_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_retell_call_snapshot_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_retell_call_snapshot_projection(public.canonical_forecast_retell_call_snapshots)','EXECUTE')
       )) AS retell_snapshot_helpers_withheld,
       (to_regclass('public.canonical_forecast_retell_call_reviews') IS NULL OR
         NOT has_table_privilege($1,'public.canonical_forecast_retell_call_reviews','SELECT,INSERT,UPDATE,DELETE')) AS retell_review_table_withheld,
       (to_regclass('public.canonical_forecast_retell_call_reviews') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_retell_call_review_mutate(uuid,uuid,text,uuid,text,text,uuid,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_retell_call_reviews_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
       )) AS retell_review_entries_allowed,
       (to_regclass('public.canonical_forecast_retell_call_reviews') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_forecast_retell_call_review_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_retell_call_review_source(uuid,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_retell_call_review_guard()','EXECUTE')
       )) AS retell_review_helpers_withheld,
       (to_regclass('public.canonical_forecast_retell_source_consents') IS NULL OR
         NOT has_table_privilege($1,'public.canonical_forecast_retell_source_consents','SELECT,INSERT,UPDATE,DELETE')) AS retell_consent_table_withheld,
       (to_regclass('public.canonical_forecast_retell_source_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_forecast_retell_source_consent_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_retell_source_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
       )) AS retell_consent_entries_allowed,
       (to_regclass('public.canonical_forecast_retell_source_consents') IS NULL OR
         (NOT has_function_privilege($1,'public.canonical_forecast_retell_source_consent_projection(public.canonical_forecast_retell_source_consents)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_retell_source_permission_current(uuid,uuid,text)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_retell_snapshot_consent_guard()','EXECUTE'))) AS retell_consent_helper_withheld,
       (to_regclass('public.canonical_job_outcome_cross_job_proposals') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_job_outcome_proposal_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_job_outcome_cross_job_proposals','SELECT,INSERT,UPDATE,DELETE')
       )) AS job_outcome_proposal_tables_withheld,
       (to_regclass('public.canonical_job_outcome_cross_job_proposals') IS NULL OR (
         has_function_privilege($1,'public.canonical_job_outcome_proposal_consent_read(uuid,uuid,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_proposal_consent_mutate(uuid,uuid,text,uuid,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_cross_job_proposal_build(uuid,uuid,text,uuid,text,text,text,bigint,text,jsonb,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_cross_job_proposal_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS job_outcome_proposal_entry_execute,
       (to_regclass('public.canonical_job_outcome_cross_job_proposals') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_consent_projection(public.canonical_job_outcome_proposal_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_consent_current(uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_ratio(text,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_percentage(text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_summary_metrics(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_metric(jsonb,integer,text,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_basis(uuid,uuid,text,uuid,text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_manifest_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_metric_valid(jsonb,integer)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_consent_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_cross_job_proposal_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_cross_job_proposal_projection(public.canonical_job_outcome_cross_job_proposals,uuid,text,uuid)','EXECUTE')
       )) AS job_outcome_proposal_helpers_withheld,
       (to_regclass('public.canonical_job_outcome_proposal_registry_versions') IS NULL OR NOT has_table_privilege($1,'public.canonical_job_outcome_proposal_registry_versions','SELECT,INSERT,UPDATE,DELETE')) AS job_outcome_registry_table_withheld,
       (to_regclass('public.canonical_job_outcome_proposal_registry_versions') IS NULL OR (
         has_function_privilege($1,'public.canonical_job_outcome_registry_impact(uuid,uuid,text,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_proposal_registry_create(uuid,uuid,text,uuid,text,text,text,uuid,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_proposal_registry_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS job_outcome_registry_entry_execute,
       (to_regclass('public.canonical_job_outcome_proposal_registry_versions') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_job_outcome_registry_preview_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_registry_guard()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_proposal_registry_projection(public.canonical_job_outcome_proposal_registry_versions,uuid,text,uuid)','EXECUTE')
       )) AS job_outcome_registry_helpers_withheld,
       (to_regclass('public.canonical_job_outcome_planning_value_versions') IS NULL OR NOT has_table_privilege($1,'public.canonical_job_outcome_planning_value_versions','SELECT,INSERT,UPDATE,DELETE')) AS job_outcome_planning_table_withheld,
       (to_regclass('public.canonical_job_outcome_planning_value_versions') IS NULL OR (
         has_function_privilege($1,'public.canonical_job_outcome_planning_selection(uuid,uuid,text,uuid,text,uuid,text,text,text,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_planning_value_adopt(uuid,uuid,text,uuid,text,text,text,uuid,text,text,text,text,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_planning_value_rollback(uuid,uuid,text,uuid,text,text,text,text,text,text,bigint,text,uuid,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_job_outcome_planning_value_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS job_outcome_planning_entry_execute,
       (to_regclass('public.canonical_job_outcome_planning_value_versions') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_job_outcome_planning_value_guard()','EXECUTE')
         AND (to_regprocedure('public.canonical_job_outcome_planning_value_lineage(public.canonical_job_outcome_planning_value_versions,uuid,text,uuid)') IS NULL OR NOT has_function_privilege($1,'public.canonical_job_outcome_planning_value_lineage(public.canonical_job_outcome_planning_value_versions,uuid,text,uuid)','EXECUTE'))
         AND NOT has_function_privilege($1,'public.canonical_job_outcome_planning_value_projection(public.canonical_job_outcome_planning_value_versions,uuid,text,uuid)','EXECUTE')
       )) AS job_outcome_planning_helpers_withheld,
       (to_regprocedure('public.canonical_learning_center_part12_read(uuid,uuid,text,uuid)') IS NULL OR (
         has_function_privilege($1,'public.canonical_learning_center_read(uuid,uuid,text,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_learning_center_part12_read(uuid,uuid,text,uuid)','EXECUTE')
       )) AS learning_center_job_outcome_acl,
       (to_regclass('public.canonical_external_business_adapter_revisions') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_business_adapter_revisions','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_retention_revisions','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_deletion_revisions','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_hold_revisions','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_lifecycle_gates','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_request_keys','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_business_cleanup_runs','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_business_operations_tables_withheld,
       (to_regclass('public.canonical_external_business_adapter_revisions') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_business_adapter_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_retention_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_deletion_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_hold_mutate(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_operations_read(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_business_cleanup_execute(uuid,uuid,text,uuid,text,text,text,text,jsonb)','EXECUTE')
       )) AS external_business_operations_entry_execute,
       (to_regclass('public.canonical_external_business_adapter_revisions') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_business_source_prefix(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_lifecycle_lock(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_request_claim(uuid,uuid,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_operation_projection(text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_cleanup_projection(public.canonical_external_business_cleanup_runs)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_source_exists(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_operation_mutate(uuid,uuid,text,uuid,text,text,text,text,text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_business_deletion_guard()','EXECUTE')
       )) AS external_business_operations_helpers_withheld,
       (to_regclass('public.canonical_external_material_import_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_material_import_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_material_import_runs','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_material_import_records','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_material_import_tables_withheld,
       (to_regclass('public.canonical_external_material_import_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_material_import_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_material_import_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_material_import_batch(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_material_import_read(uuid,uuid,text,uuid,text)','EXECUTE')
       )) AS external_material_import_entry_execute,
       (to_regclass('public.canonical_external_material_import_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_material_immutable()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_quantity_valid(jsonb,boolean)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_cost_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_consent_projection(public.canonical_external_material_import_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_run_projection(public.canonical_external_material_import_runs)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_record_projection(public.canonical_external_material_import_records)','EXECUTE')
       )) AS external_material_import_helpers_withheld,
       (to_regclass('public.canonical_external_material_reference_matches') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_material_reference_matches','SELECT,INSERT,UPDATE,DELETE')
       )) AS external_material_match_table_withheld,
       (to_regclass('public.canonical_external_material_reference_matches') IS NULL OR (
         has_function_privilege($1,'public.canonical_external_material_reference_matches_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_external_material_reference_match_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
       )) AS external_material_match_entry_execute,
       (to_regclass('public.canonical_external_material_reference_matches') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_external_material_reference_source_basis(uuid,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_reference_target_basis(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_external_material_reference_match_projection(public.canonical_external_material_reference_matches,jsonb,jsonb,jsonb)','EXECUTE')
       )) AS external_material_match_helpers_withheld,
       (to_regclass('public.canonical_external_material_quantity_observations') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_material_outcome_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_material_quantity_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS imported_material_outcome_tables_withheld,
       (to_regclass('public.canonical_external_material_quantity_observations') IS NULL OR (
         has_function_privilege($1,'public.canonical_imported_material_outcome_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_outcome_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_quantity_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,jsonb,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_quantity_read(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
       )) AS imported_material_outcome_entry_execute,
       (to_regclass('public.canonical_external_material_quantity_observations') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_imported_material_outcome_consent_projection(public.canonical_external_material_outcome_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_bindings_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_dimension(numeric,text,boolean,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_outcome_basis(uuid,text,uuid,text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_quantity_projection(public.canonical_external_material_quantity_observations)','EXECUTE')
       )) AS imported_material_outcome_helpers_withheld,
       (to_regclass('public.canonical_external_material_cost_observations') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_material_cost_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_material_cost_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS imported_material_cost_tables_withheld,
       (to_regclass('public.canonical_external_material_cost_observations') IS NULL OR (
         has_function_privilege($1,'public.canonical_imported_material_cost_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_cost_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_cost_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,jsonb,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_cost_read(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
       )) AS imported_material_cost_entry_execute,
       (to_regclass('public.canonical_external_material_cost_observations') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_imported_material_cost_consent_projection(public.canonical_external_material_cost_consents)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_cost_bindings_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_cost_match(uuid,text,uuid,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_cost_basis(uuid,text,uuid,text,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_cost_projection(public.canonical_external_material_cost_observations)','EXECUTE')
       )) AS imported_material_cost_helpers_withheld,
       (to_regclass('public.canonical_external_material_calibration_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_material_calibration_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_material_calibration_proposals','SELECT,INSERT,UPDATE,DELETE')
       )) AS imported_material_calibration_tables_withheld,
       (to_regclass('public.canonical_external_material_calibration_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_imported_material_calibration_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_calibration_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_calibration_propose(uuid,uuid,text,uuid,text,text,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_material_calibration_read(uuid,uuid,text,uuid,text,text)','EXECUTE')
       )) AS imported_material_calibration_entry_execute,
       (to_regclass('public.canonical_external_material_calibration_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_imported_material_calibration_job_metrics(jsonb,jsonb,jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_calibration_basis(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_calibration_metric(jsonb,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_calibration_projection(public.canonical_external_material_calibration_proposals)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_material_calibration_hidden_projection(public.canonical_external_material_calibration_proposals)','EXECUTE')
       )) AS imported_material_calibration_helpers_withheld,
       (to_regclass('public.canonical_external_asset_outcome_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_asset_outcome_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_asset_outcome_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS imported_asset_outcome_tables_withheld,
       (to_regclass('public.canonical_external_asset_outcome_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_imported_asset_learning_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_learning_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_outcome_observe(uuid,uuid,text,uuid,text,text,text,uuid,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_outcome_read(uuid,uuid,text,uuid,text,uuid)','EXECUTE')
       )) AS imported_asset_outcome_entry_execute,
       (to_regclass('public.canonical_external_asset_outcome_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_imported_asset_learning_basis(uuid,text,uuid,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_planned_operating_cost(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_target_coverage(jsonb,jsonb,jsonb,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_outcome_projection(public.canonical_external_asset_outcome_observations)','EXECUTE')
       )) AS imported_asset_outcome_helpers_withheld,
       (to_regclass('public.canonical_external_asset_health_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_asset_health_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_asset_health_observations','SELECT,INSERT,UPDATE,DELETE')
       )) AS imported_asset_health_tables_withheld,
       (to_regclass('public.canonical_external_asset_health_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_imported_asset_health_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_health_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_health_observe(uuid,uuid,text,uuid,text,text,text,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_health_read(uuid,uuid,text,uuid,text,text,text)','EXECUTE')
       )) AS imported_asset_health_entry_execute,
       (to_regclass('public.canonical_external_asset_health_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_imported_asset_health_basis(uuid,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_health_unavailable(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_health_maintenance_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_health_downtime_valid(jsonb)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_health_projection(public.canonical_external_asset_health_observations,jsonb,public.canonical_external_asset_health_consents,public.canonical_external_asset_import_consents)','EXECUTE')
       )) AS imported_asset_health_helpers_withheld,
       (to_regclass('public.canonical_external_asset_calibration_consents') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_external_asset_calibration_consents','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_external_asset_calibration_proposals','SELECT,INSERT,UPDATE,DELETE')
       )) AS imported_asset_calibration_tables_withheld,
       (to_regclass('public.canonical_external_asset_calibration_consents') IS NULL OR (
         has_function_privilege($1,'public.canonical_imported_asset_calibration_consent_read(uuid,uuid,text,uuid,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_calibration_consent_mutate(uuid,uuid,text,uuid,text,text,text,jsonb)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_calibration_propose(uuid,uuid,text,uuid,text,text,text,text,bigint,text,text,boolean,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_imported_asset_calibration_read(uuid,uuid,text,uuid,text,text)','EXECUTE')
       )) AS imported_asset_calibration_entry_execute,
       (to_regclass('public.canonical_external_asset_calibration_consents') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_imported_asset_calibration_basis(uuid,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_calibration_metric(jsonb,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_calibration_projection(public.canonical_external_asset_calibration_proposals)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_imported_asset_calibration_hidden_projection(public.canonical_external_asset_calibration_proposals)','EXECUTE')
       )) AS imported_asset_calibration_helpers_withheld,
       (to_regclass('public.canonical_material_movements') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_material_movements','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_material_movements','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_material_movements','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_material_movements','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_material_events','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_material_events','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_material_events','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_material_events','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_material_revisions','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_material_revisions','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_material_revisions','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_material_revisions','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_material_audit_events','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_material_audit_events','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_material_audit_events','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_material_audit_events','DELETE')
         AND NOT has_table_privilege($1,'public.canonical_material_idempotency','SELECT')
         AND NOT has_table_privilege($1,'public.canonical_material_idempotency','INSERT')
         AND NOT has_table_privilege($1,'public.canonical_material_idempotency','UPDATE')
         AND NOT has_table_privilege($1,'public.canonical_material_idempotency','DELETE')
         AND (to_regclass('public.canonical_material_authority_fence') IS NULL OR (
           NOT has_table_privilege($1,'public.canonical_material_authority_fence','SELECT')
           AND NOT has_table_privilege($1,'public.canonical_material_authority_fence','INSERT')
           AND NOT has_table_privilege($1,'public.canonical_material_authority_fence','UPDATE')
           AND NOT has_table_privilege($1,'public.canonical_material_authority_fence','DELETE')
         ))
       )) AS material_tables_withheld,
       (to_regclass('public.canonical_material_movements') IS NULL OR (
         has_function_privilege($1,'public.canonical_material_inventory_mutate(uuid,uuid,text,uuid,text,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,uuid,bigint,text,text,bigint,text,bigint,text,text,text,text)','EXECUTE')
         AND ((to_regprocedure('public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid,integer,integer)') IS NOT NULL
           AND has_function_privilege($1,'public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid,integer,integer)','EXECUTE'))
          OR (to_regprocedure('public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid,integer,integer)') IS NULL
           AND has_function_privilege($1,'public.canonical_material_inventory_read(uuid,uuid,text,uuid,uuid)','EXECUTE')))
       )) AS material_entry_execute,
       (to_regclass('public.canonical_material_movements') IS NULL OR (
         NOT has_function_privilege($1,'public.canonical_material_text_valid(text)','EXECUTE')
         AND (to_regprocedure('public.canonical_material_text_unicode_contract()') IS NULL OR (
           NOT has_function_privilege($1,'public.canonical_material_text_unicode_contract()','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_material_supporting_authority_read_lock()','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_material_supporting_authority_write_lock()','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_material_inventory_mutate_v042(uuid,uuid,text,uuid,text,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,uuid,bigint,text,text,bigint,text,bigint,text,text,text,text)','EXECUTE')
           AND NOT has_function_privilege($1,'public.canonical_material_inventory_read_v042(uuid,uuid,text,uuid,uuid)','EXECUTE')
         ))
         AND NOT has_function_privilege($1,'public.canonical_material_key_valid(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_quantity_text_valid(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_signed_quantity(text,text,numeric,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_movement_digest(uuid,uuid,uuid,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,timestamp with time zone,text,bigint,text,bigint,text,bigint)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_projection(public.canonical_material_movements)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_immutable_evidence()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_guard_current()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_validate_complete()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_balance_issue(uuid,uuid,text,text,text,numeric,text,text,text,text,text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_material_request_digest(uuid,uuid,uuid,uuid,text,uuid,text,text,text,text,text,text,text,text,text,text,text,uuid,bigint,text,text,bigint,text,bigint,text,text,text)','EXECUTE')
       )) AS material_helpers_withheld,
       (to_regclass('public.canonical_forecast_seasonal_origins_v1') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_forecast_demand_schedule_epochs_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_demand_schedule_methods_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_demand_schedule_method_reviews_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_demand_schedule_backlog_facts_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_seasonal_origins_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_seasonal_evaluations_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_pipeline_origins_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_pipeline_evaluations_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_pipeline_eligibility_visibility_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_forecast_pipeline_booking_visibility_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_forecast_seasonal_certification_visibility_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_table_privilege($1,'public.canonical_forecast_seasonal_call_visibility_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_demand_schedule_test_clock_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND NOT has_table_privilege($1,'public.canonical_forecast_demand_schedule_source_test_clock_v1','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         AND has_function_privilege($1,'public.canonical_forecast_demand_schedule_method_review_v1_mutate(uuid,uuid,text,uuid,text,text,text,text,integer,text,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_demand_schedule_epoch_v1_capture(uuid,uuid,text,uuid,text,text,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_demand_schedule_backlog_v1_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_demand_schedule_backlog_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_seasonal_origin_v1_capture(uuid,uuid,text,uuid,text,text,date)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_seasonal_origin_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_seasonal_evaluation_v1_capture(uuid,uuid,text,uuid,text,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_seasonal_evaluation_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_pipeline_origin_v1_capture(uuid,uuid,text,uuid,text,text)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_pipeline_origin_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_pipeline_evaluation_v1_capture(uuid,uuid,text,uuid,text,text,uuid)','EXECUTE')
         AND has_function_privilege($1,'public.canonical_forecast_pipeline_evaluation_v1_read(uuid,uuid,text,uuid,uuid)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_demand_schedule_clock_v1()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_demand_schedule_test_clock_v1_set(timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_demand_schedule_source_test_clock_v1_set(timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_demand_schedule_source_clock_v1_apply()','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_pipeline_eligibility_visibility_v1_capture()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_pipeline_booking_visibility_v1_capture()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_seasonal_certification_visibility_v1_capture()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_seasonal_call_visibility_v1_capture()','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_seasonal_call_generation_v1(uuid,timestamp with time zone,timestamp with time zone)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_demand_schedule_child_key_v1(text,text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_seasonal_signal_v1(numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_seasonal_training_v1(uuid,uuid,text,uuid,date)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_seasonal_input_current_v1(uuid,uuid,text,uuid,public.canonical_forecast_seasonal_origins_v1)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_demand_schedule_epoch_current_v1(uuid,public.canonical_forecast_demand_schedule_epochs_v1)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_pipeline_cohort_v1(uuid,timestamptz,timestamptz,timestamptz)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_forecast_pipeline_risk_v1(uuid,timestamptz,timestamptz)','EXECUTE')
          AND NOT has_function_privilege($1,'public.canonical_forecast_pipeline_outcome_v1(uuid,public.canonical_forecast_pipeline_origins_v1)','EXECUTE')
          AND (to_regprocedure('public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid)') IS NULL OR (
            has_function_privilege($1,'public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid)','EXECUTE')
            AND NOT EXISTS (
              SELECT 1 FROM pg_proc function_value
              CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
                acldefault('f',function_value.proowner))) privilege_value
              WHERE function_value.oid=to_regprocedure(
                'public.canonical_forecast_demand_ui_prerequisites_v1_read(uuid,uuid,text,uuid)')
               AND privilege_value.grantee=0
               AND privilege_value.privilege_type='EXECUTE'
            )
          ))
        )) AS demand_schedule_v1_private,
       (to_regclass('public.canonical_automation_policy_versions_v1') IS NULL OR (
         NOT has_table_privilege($1,'public.canonical_automation_retention_classes_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_policy_versions_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_source_bindings_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_source_sets_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_lifecycle_events_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_records_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_historical_run_bindings_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_table_privilege($1,'public.canonical_automation_legacy_conversion_reviews_v1','SELECT,INSERT,UPDATE,DELETE')
         AND NOT has_function_privilege($1,'public.canonical_automation_store_policy_v1(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_automation_store_source_binding_v1(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_automation_store_source_set_v1(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_automation_store_lifecycle_event_v1(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_automation_store_record_v1(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_automation_store_historical_run_binding_v1(text)','EXECUTE')
         AND NOT has_function_privilege($1,'public.canonical_automation_storage_snapshot_v1(uuid,uuid)','EXECUTE')
       )) AS automation_authority_private,
        (to_regprocedure('public.canonical_automation_center_v1_read(uuid,uuid,text,uuid)') IS NULL OR (
          has_function_privilege($1,
            'public.canonical_automation_center_v1_read(uuid,uuid,text,uuid)','EXECUTE')
          AND NOT EXISTS (
            SELECT 1 FROM pg_proc function_value
            CROSS JOIN LATERAL aclexplode(COALESCE(function_value.proacl,
              acldefault('f',function_value.proowner))) privilege_value
            WHERE function_value.oid=to_regprocedure(
              'public.canonical_automation_center_v1_read(uuid,uuid,text,uuid)')
              AND privilege_value.grantee=0
              AND privilege_value.privilege_type='EXECUTE'
          )
        )) AS automation_center_entry_execute,
       (to_regclass('public.polaris_provider_requests') IS NULL OR (
         NOT has_table_privilege($1, 'public.polaris_provider_monthly_usage', 'SELECT')
         AND NOT has_table_privilege($1, 'public.polaris_provider_monthly_usage', 'INSERT')
         AND NOT has_table_privilege($1, 'public.polaris_provider_monthly_usage', 'UPDATE')
         AND NOT has_table_privilege($1, 'public.polaris_provider_monthly_usage', 'DELETE')
         AND NOT has_table_privilege($1, 'public.polaris_provider_requests', 'SELECT')
         AND NOT has_table_privilege($1, 'public.polaris_provider_requests', 'INSERT')
         AND NOT has_table_privilege($1, 'public.polaris_provider_requests', 'UPDATE')
         AND NOT has_table_privilege($1, 'public.polaris_provider_requests', 'DELETE')
         AND NOT has_table_privilege($1, 'public.polaris_provider_security_events', 'SELECT')
         AND NOT has_table_privilege($1, 'public.polaris_provider_security_events', 'INSERT')
         AND NOT has_table_privilege($1, 'public.polaris_provider_security_events', 'UPDATE')
         AND NOT has_table_privilege($1, 'public.polaris_provider_security_events', 'DELETE')
         AND has_function_privilege($1,
           'public.polaris_provider_reserve_usage(uuid,uuid,uuid,text,text,text,bigint)', 'EXECUTE')
         AND has_function_privilege($1,
           'public.polaris_provider_reconcile_usage(uuid,uuid,uuid,bigint,integer,integer,smallint,text,text,integer)', 'EXECUTE')
         AND has_function_privilege($1,
           'public.polaris_provider_usage_policy_status(uuid,uuid)', 'EXECUTE')
       )) AS polaris_provider_usage_guarded,
       (SELECT bool_and(
          NOT has_table_privilege($1, relation.oid, 'TRUNCATE')
          AND NOT has_table_privilege($1, relation.oid, 'REFERENCES')
          AND NOT has_table_privilege($1, relation.oid, 'TRIGGER')
        )
          FROM pg_catalog.pg_class relation
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'public'
           AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')) AS table_ddl_withheld,
       NOT has_table_privilege($1, 'public._migrations', 'SELECT')
         AND NOT has_table_privilege($1, 'public._migrations', 'INSERT')
         AND NOT has_table_privilege($1, 'public._migrations', 'UPDATE')
         AND NOT has_table_privilege($1, 'public._migrations', 'DELETE')
         AND NOT has_table_privilege($1, 'public._migrations', 'TRUNCATE') AS ledger_withheld,
       NOT has_sequence_privilege($1, 'public._migrations_id_seq', 'USAGE')
         AND NOT has_sequence_privilege($1, 'public._migrations_id_seq', 'SELECT')
         AND NOT has_sequence_privilege($1, 'public._migrations_id_seq', 'UPDATE') AS ledger_sequence_withheld`,
    [authority.runtimeRole]
  )).rows[0];
  if (!runtimePrivileges.schema_usage || runtimePrivileges.schema_create ||
      runtimePrivileges.replication_role_set ||
      runtimePrivileges.database_create || !runtimePrivileges.table_dml ||
      !runtimePrivileges.schedule_evidence_read_only ||
      !runtimePrivileges.schedule_assignment_guarded_dml ||
      !runtimePrivileges.preview_entry_execute || !runtimePrivileges.approval_entry_execute ||
      !runtimePrivileges.schedule_helpers_withheld ||
      !runtimePrivileges.field_execution_tables_withheld ||
      !runtimePrivileges.field_execution_entry_execute ||
      !runtimePrivileges.field_execution_helpers_withheld ||
      !runtimePrivileges.labor_tables_withheld ||
      !runtimePrivileges.labor_entry_execute ||
      !runtimePrivileges.labor_helpers_withheld ||
      !runtimePrivileges.learning_tables_withheld ||
      !runtimePrivileges.learning_entry_execute ||
      !runtimePrivileges.learning_helpers_withheld ||
      !runtimePrivileges.native_equipment_learning_tables_withheld ||
      !runtimePrivileges.native_equipment_learning_entry_execute ||
      !runtimePrivileges.native_equipment_learning_helpers_withheld ||
      !runtimePrivileges.native_material_learning_tables_withheld ||
      !runtimePrivileges.native_material_learning_entry_execute ||
      !runtimePrivileges.native_material_learning_helpers_withheld ||
      !runtimePrivileges.external_crm_field_service_import_tables_withheld ||
      !runtimePrivileges.external_crm_field_service_import_entry_execute ||
      !runtimePrivileges.external_crm_field_service_import_helpers_withheld ||
      !runtimePrivileges.external_project_change_order_import_tables_withheld ||
      !runtimePrivileges.external_project_change_order_import_entry_execute ||
      !runtimePrivileges.external_project_change_order_import_helpers_withheld ||
      !runtimePrivileges.external_communication_import_tables_withheld ||
      !runtimePrivileges.external_communication_import_entry_execute ||
      !runtimePrivileges.external_communication_import_helpers_withheld ||
      !runtimePrivileges.external_financial_import_tables_withheld ||
      !runtimePrivileges.external_financial_import_entry_execute ||
      !runtimePrivileges.external_financial_import_helpers_withheld ||
      !runtimePrivileges.external_business_match_table_withheld ||
      !runtimePrivileges.external_business_match_entry_execute ||
      !runtimePrivileges.external_business_match_helpers_withheld ||
      !runtimePrivileges.external_customer_outcome_tables_withheld ||
      !runtimePrivileges.external_customer_outcome_entry_execute ||
      !runtimePrivileges.external_customer_outcome_helpers_withheld ||
      !runtimePrivileges.external_project_outcome_tables_withheld ||
      !runtimePrivileges.external_project_outcome_entry_execute ||
      !runtimePrivileges.external_project_outcome_helpers_withheld ||
      !runtimePrivileges.external_financial_outcome_tables_withheld ||
      !runtimePrivileges.external_financial_outcome_entry_execute ||
      !runtimePrivileges.external_financial_outcome_helpers_withheld ||
      !runtimePrivileges.external_business_calibration_tables_withheld ||
      !runtimePrivileges.external_business_calibration_entry_execute ||
      !runtimePrivileges.external_business_calibration_helpers_withheld ||
      !runtimePrivileges.job_outcome_graph_tables_withheld ||
      !runtimePrivileges.job_outcome_graph_entry_execute ||
      !runtimePrivileges.job_outcome_graph_helpers_withheld ||
      !runtimePrivileges.job_outcome_graph_evaluation_table_withheld ||
      !runtimePrivileges.job_outcome_graph_evaluation_entry_execute ||
      !runtimePrivileges.job_outcome_graph_evaluation_helpers_withheld ||
      !runtimePrivileges.job_outcome_summary_table_withheld ||
      !runtimePrivileges.job_outcome_summary_entry_execute ||
      !runtimePrivileges.job_outcome_summary_helpers_withheld ||
      !runtimePrivileges.forecast_snapshot_table_withheld ||
      !runtimePrivileges.forecast_snapshot_entries_allowed ||
      !runtimePrivileges.forecast_snapshot_helpers_withheld ||
      !runtimePrivileges.approved_estimate_v2_private ||
       !runtimePrivileges.comparable_month_v2_private ||
       !runtimePrivileges.integrated_commercial_baseline_private ||
       !runtimePrivileges.pipeline_scenario_private ||
      !runtimePrivileges.overhead_cash_authority_private ||
      !runtimePrivileges.operating_profit_authority_private ||
      !runtimePrivileges.material_demand_risk_authority_private ||
      !runtimePrivileges.asset_utilization_risk_authority_private ||
      !runtimePrivileges.route_load_risk_authority_private ||
      !runtimePrivileges.deterministic_baseline_authority_private ||
      !runtimePrivileges.calibrated_range_authority_private ||
      !runtimePrivileges.named_scenario_authority_private ||
      !runtimePrivileges.pipeline_sensitivity_authority_private ||
      !runtimePrivileges.forecast_timeline_authority_private ||
      !runtimePrivileges.forecast_monthly_kpis_authority_private ||
      !runtimePrivileges.forecast_settings_authority_private ||
      !runtimePrivileges.forecast_runs_authority_private ||
      !runtimePrivileges.forecast_paid_journey_authority_private ||
      !runtimePrivileges.customer_financial_billing_identity_private ||
      !runtimePrivileges.customer_financial_editable_estimate_private ||
      !runtimePrivileges.customer_financial_billable_review_private ||
      !runtimePrivileges.customer_financial_estimate_journey_private ||
      !runtimePrivileges.customer_financial_invoice_draft_private ||
      !runtimePrivileges.price_event_snapshot_table_withheld ||
      !runtimePrivileges.price_event_snapshot_entries_allowed ||
      !runtimePrivileges.price_event_snapshot_helpers_withheld ||
      !runtimePrivileges.price_event_currentness_read_allowed ||
      !runtimePrivileges.price_period_anchor_table_withheld ||
      !runtimePrivileges.price_period_anchor_entry_guarded ||
      !runtimePrivileges.price_decision_order_private ||
      !runtimePrivileges.booking_approval_order_private ||
      !runtimePrivileges.commercial_booking_order_private ||
      !runtimePrivileges.acceptance_booking_pair_guarded ||
      !runtimePrivileges.booked_price_candidate_guarded ||
      !runtimePrivileges.booking_status_position_guarded ||
      !runtimePrivileges.commercial_booking_reviews_private ||
      !runtimePrivileges.commercial_review_currentness_guarded ||
      !runtimePrivileges.commercial_booking_cancellation_guarded ||
      !runtimePrivileges.commercial_booking_correction_guarded ||
      !runtimePrivileges.owner_reviewed_booking_position_guarded ||
      !runtimePrivileges.booking_cancellation_cohort_private ||
      !runtimePrivileges.schedule_booking_cancellation_cohort_private ||
      !runtimePrivileges.schedule_booking_transition_cohort_private ||
      !runtimePrivileges.current_backlog_snapshot_private ||
      !runtimePrivileges.current_backlog_person_plan_private ||
      !runtimePrivileges.lead_qualification_authority_private ||
      !runtimePrivileges.estimate_request_authority_private ||
      !runtimePrivileges.booked_work_confirmations_private ||
      !runtimePrivileges.booked_work_month_observed_guarded ||
      !runtimePrivileges.booked_work_source_anchor_private ||
      !runtimePrivileges.booking_review_candidates_guarded ||
      !runtimePrivileges.booking_ordered_receipt_guarded ||
      !runtimePrivileges.price_ordered_receipt_guarded ||
      !runtimePrivileges.profile_month_attestation_guarded ||
      !runtimePrivileges.profile_effective_source_private ||
      !runtimePrivileges.profile_effective_source_entries_allowed ||
       !runtimePrivileges.price_anchor_activation_guarded ||
       !runtimePrivileges.price_flow_rolling_authority_guarded ||
       !runtimePrivileges.price_flow_algorithm_authority_guarded ||
      !runtimePrivileges.retell_snapshot_table_withheld ||
      !runtimePrivileges.retell_snapshot_entries_allowed ||
      !runtimePrivileges.retell_snapshot_helpers_withheld ||
      !runtimePrivileges.retell_review_table_withheld ||
      !runtimePrivileges.retell_review_entries_allowed ||
      !runtimePrivileges.retell_review_helpers_withheld ||
      !runtimePrivileges.retell_consent_table_withheld ||
      !runtimePrivileges.retell_consent_entries_allowed ||
      !runtimePrivileges.retell_consent_helper_withheld ||
      !runtimePrivileges.job_outcome_proposal_tables_withheld ||
      !runtimePrivileges.job_outcome_proposal_entry_execute ||
      !runtimePrivileges.job_outcome_proposal_helpers_withheld ||
      !runtimePrivileges.job_outcome_registry_table_withheld ||
      !runtimePrivileges.job_outcome_registry_entry_execute ||
      !runtimePrivileges.job_outcome_registry_helpers_withheld ||
      !runtimePrivileges.job_outcome_planning_table_withheld ||
      !runtimePrivileges.job_outcome_planning_entry_execute ||
      !runtimePrivileges.job_outcome_planning_helpers_withheld ||
      !runtimePrivileges.learning_center_job_outcome_acl ||
      !runtimePrivileges.external_business_operations_tables_withheld ||
      !runtimePrivileges.external_business_operations_entry_execute ||
      !runtimePrivileges.external_business_operations_helpers_withheld ||
      !runtimePrivileges.external_material_import_tables_withheld ||
      !runtimePrivileges.external_material_import_entry_execute ||
      !runtimePrivileges.external_material_import_helpers_withheld ||
      !runtimePrivileges.imported_material_cost_tables_withheld ||
      !runtimePrivileges.imported_material_cost_entry_execute ||
      !runtimePrivileges.imported_material_cost_helpers_withheld ||
      !runtimePrivileges.imported_material_calibration_tables_withheld ||
      !runtimePrivileges.imported_material_calibration_entry_execute ||
      !runtimePrivileges.imported_material_calibration_helpers_withheld ||
      !runtimePrivileges.imported_asset_outcome_tables_withheld ||
      !runtimePrivileges.imported_asset_outcome_entry_execute ||
      !runtimePrivileges.imported_asset_outcome_helpers_withheld ||
      !runtimePrivileges.imported_asset_health_tables_withheld ||
      !runtimePrivileges.imported_asset_health_entry_execute ||
      !runtimePrivileges.imported_asset_health_helpers_withheld ||
      !runtimePrivileges.imported_asset_calibration_tables_withheld ||
      !runtimePrivileges.imported_asset_calibration_entry_execute ||
      !runtimePrivileges.imported_asset_calibration_helpers_withheld ||
      !runtimePrivileges.material_tables_withheld ||
      !runtimePrivileges.material_entry_execute ||
      !runtimePrivileges.material_helpers_withheld ||
      !runtimePrivileges.demand_schedule_v1_private ||
      !runtimePrivileges.automation_authority_private ||
       !runtimePrivileges.automation_center_entry_execute ||
      !runtimePrivileges.polaris_provider_usage_guarded ||
      !runtimePrivileges.table_ddl_withheld || !runtimePrivileges.ledger_withheld ||
      !runtimePrivileges.ledger_sequence_withheld) {
    throw new Error(`Runtime database role privilege verification failed: ${JSON.stringify(runtimePrivileges)}`);
  }
}

const REVIEWED_MIGRATION_TIMEOUT_FILES = new Set(['057_canonical_estimate_decisions.sql','058_canonical_material_plans.sql','059_canonical_estimate_revisions.sql','060_demo_schedule_times.sql','061_canonical_multi_material_plans.sql','062_canonical_material_cost_sources.sql','063_canonical_material_availability.sql','064_owner_operations_demo_parity.sql','065_canonical_labor_plans.sql','066_canonical_cost_composition.sql','067_canonical_equipment_plans.sql','068_canonical_equipment_costs.sql','069_canonical_equipment_readiness.sql','070_canonical_travel_plans.sql','071_canonical_pricing_plans.sql','072_canonical_pricing_policies.sql','073_canonical_commercial_terms.sql','074_connected_reasoning.sql','075_tax_applicability.sql','076_canonical_proposal_adoptions.sql','077_provider_canary_accounting.sql','078_canonical_customer_estimate_versions.sql','079_demo_estimate_issue_operation_capacity.sql','080_customer_estimate_delivery.sql','081_job_control_authority.sql','082_demo_estimate_state_capacity.sql','083_canonical_labor_outcome_learning.sql','084_canonical_external_labor_import_authority.sql','085_canonical_external_labor_reconciliation.sql','086_canonical_imported_labor_outcomes.sql','087_canonical_imported_labor_calibration.sql','088_canonical_learning_center.sql','089_canonical_external_labor_import_operations.sql','090_canonical_external_travel_import_authority.sql','091_canonical_external_travel_reconciliation.sql','092_canonical_imported_travel_outcomes.sql','093_canonical_imported_travel_calibration.sql','094_canonical_external_travel_import_operations.sql','095_canonical_learning_center_travel.sql','096_canonical_native_equipment_utilization.sql','097_canonical_external_asset_import_authority.sql','098_canonical_external_asset_reconciliation.sql','099_canonical_imported_asset_outcomes.sql','100_canonical_imported_asset_health_outcomes.sql','101_canonical_imported_asset_calibration.sql','102_canonical_external_asset_import_operations.sql','103_canonical_learning_center_assets.sql','104_canonical_learning_match_labels.sql','105_canonical_native_material_outcomes.sql','106_canonical_external_material_import_authority.sql','107_canonical_external_material_reconciliation.sql','108_canonical_imported_material_quantity_outcomes.sql','109_canonical_imported_material_cost_observations.sql','110_canonical_imported_material_calibration.sql','111_canonical_external_material_import_operations.sql','112_canonical_learning_center_materials.sql','113_canonical_external_crm_field_service_import_authority.sql','114_canonical_external_project_change_order_import_authority.sql','115_canonical_external_communication_import_authority.sql','116_canonical_external_financial_import_authority.sql','117_canonical_external_business_reconciliation.sql','118_canonical_external_customer_outcomes.sql','119_canonical_external_project_outcomes.sql','120_canonical_external_financial_outcomes.sql','121_canonical_external_business_calibration.sql','122_canonical_external_business_source_operations.sql','123_canonical_learning_center_business_systems.sql','124_canonical_job_outcome_graph.sql','125_canonical_job_outcome_graph_evaluation.sql','126_canonical_job_outcome_summary.sql','127_canonical_job_outcome_cross_job_proposals.sql','128_canonical_job_outcome_proposal_registry.sql','129_canonical_job_outcome_planning_adoption.sql','130_canonical_job_outcome_lifecycle_propagation.sql','131_canonical_learning_center_job_outcomes.sql','132_canonical_paid_learning_calibration_lineage.sql','133_demo_learning_journey.sql','134_canonical_external_labor_recovery.sql','135_canonical_external_labor_cleanup_projection.sql']);

// The additive M26 snapshot migration has the same bounded startup lock lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('136_canonical_forecast_as_of_snapshots.sql');
// The read-only Part 2D lineage entry also uses the bounded startup lock lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('137_canonical_forecast_lineage_current_source.sql');
// The Part 4A source receipt DDL and privilege checks use the same bounded startup lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('138_canonical_forecast_retell_call_source.sql');
// The additive call-review history and guarded entries use the bounded startup lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('139_canonical_forecast_retell_call_reviews.sql');
// Forecast-only source permission uses the same bounded startup lock lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('140_canonical_forecast_retell_source_consent.sql');
// Read-only hashed call scan inputs use the reviewed bounded startup lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('141_canonical_forecast_retell_scan_inputs.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('142_canonical_forecast_retell_review_time.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('143_canonical_forecast_price_event_snapshots.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('144_canonical_forecast_price_event_currentness.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('145_canonical_forecast_price_period_coverage.sql');
// The source-order trigger installation touches the active M24 decision table.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('146_canonical_forecast_price_decision_order.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('147_canonical_forecast_price_ordered_receipts.sql');
// The additive lineage helper and guarded read replacement have no table
// rewrite; bound their entire startup transaction and advisory wait as well.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('149_canonical_forecast_price_preanchor_lineage.sql');
// The calendar-authority backfill takes a bounded lock on the append-only
// Business Profile table and installs one insert trigger.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('150_canonical_business_profile_calendar_authority.sql');
// The additive profile-month review table and guarded functions use the
// bounded startup transaction so lock contention fails for a later retry.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('151_canonical_forecast_profile_month_attestations.sql');
// The guarded reviewed-profile source takes the tenant-month advisory lock and
// installs runtime grants; keep the complete startup transaction bounded.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('152_canonical_forecast_profile_month_guarded_source.sql');
// Installing an additive trigger touches the active Mission 22 approval table.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('153_canonical_forecast_booking_approval_order.sql');
// The deferred approval validator's privilege correction changes an active
// trigger function; keep the migration transaction and lock wait bounded.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('154_schedule_deferred_approval_validator_owner.sql');
// The guarded booking receipt installs append-only evidence and takes the
// booking-approval source lock; bound startup migration and lock waits.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('155_canonical_forecast_booking_ordered_receipts.sql');
// The additive shared-order triggers attach to active scheduling and customer
// estimate response tables; bound the migration's lock and statement waits.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('156_canonical_forecast_commercial_booking_order.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('157_canonical_forecast_acceptance_booking_pair.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('158_canonical_forecast_booked_price_candidate.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('159_canonical_forecast_booking_status_position.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('160_canonical_forecast_commercial_booking_review.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('161_canonical_forecast_commercial_review_currentness.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('162_canonical_forecast_commercial_booking_cancellation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('163_canonical_forecast_commercial_booking_correction.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('164_canonical_forecast_owner_reviewed_booking_position.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('165_canonical_forecast_booked_work_confirmation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('166_canonical_forecast_booked_work_month_observed.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('167_canonical_forecast_booked_work_source_anchor.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('168_canonical_forecast_booking_review_candidates.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('169_canonical_forecast_profile_effective_source.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('170_canonical_forecast_price_anchor_activation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('171_canonical_forecast_price_flow_saved_origin.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('172_canonical_forecast_price_flow_origin_activation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('173_canonical_forecast_price_decision_commit_observation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('174_canonical_forecast_price_flow_actual_candidate.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('175_canonical_forecast_price_flow_actual_receipts.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('176_canonical_forecast_price_flow_profile_witness.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('177_canonical_forecast_price_flow_evaluation_revisions.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('178_canonical_forecast_price_flow_evaluation_manifest.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('179_canonical_forecast_guarded_evaluation_measurement.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('180_canonical_forecast_price_flow_evaluation_population.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('181_canonical_forecast_price_flow_complete_window.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('182_canonical_forecast_price_flow_event_diversity.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('183_canonical_forecast_price_flow_actual_commit_observation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('184_canonical_forecast_price_flow_deterministic_registry.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('185_canonical_forecast_price_flow_matched_algorithms.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('186_canonical_forecast_price_flow_matched_population.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('187_canonical_forecast_price_flow_research_selection.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('188_canonical_forecast_price_flow_research_selected_origin.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('189_canonical_forecast_price_flow_research_selection_activation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('190_canonical_forecast_price_flow_fixed_review_population.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('191_canonical_forecast_price_flow_fixed_research_review.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('192_canonical_forecast_price_flow_staged_algorithm.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('193_canonical_forecast_price_flow_staged_origin_execution.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('194_canonical_forecast_price_flow_promotion_policy.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('195_canonical_forecast_price_flow_active_algorithm.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('196_canonical_forecast_price_flow_active_origin_execution.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('197_canonical_forecast_price_flow_internal_experiment.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('198_canonical_forecast_price_flow_supported_internal_experiment.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('199_canonical_forecast_price_flow_supported_internal_selection.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('200_canonical_forecast_price_flow_supported_internal_origin.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('201_canonical_forecast_price_flow_method_identity.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('202_canonical_forecast_booking_cancellation_cohort.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('203_canonical_forecast_schedule_booking_cancellation.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('204_canonical_lead_qualification_authority.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('205_canonical_estimate_request_authority.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('206_canonical_forecast_schedule_booking_transition.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('207_canonical_forecast_current_backlog_position.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('208_canonical_forecast_current_backlog_person_plan.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('209_canonical_forecast_current_backlog_person_plan_composition.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('210_canonical_forecast_current_backlog_composition_marker.sql');
// The target-complete M24 baseline must drain active decision writers before
// installing its immutable coverage epoch and entry-only v2 authority.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('211_canonical_forecast_approved_estimate_asof_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('212_canonical_forecast_comparable_months_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('213_canonical_forecast_approved_estimate_lineage_replay_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('214_canonical_forecast_complete_window_evaluation_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('215_canonical_forecast_complete_window_measurement_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('216_canonical_forecast_complete_window_measurement_drift_gate.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('217_canonical_forecast_complete_window_measurement_tenant_identity.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('218_canonical_forecast_complete_window_governance_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('219_canonical_forecast_complete_window_governance_metrics.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('220_canonical_forecast_retell_future_origin_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('221_canonical_forecast_transition_future_origins_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('222_canonical_forecast_demand_to_schedule_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('223_canonical_forecast_demand_ui_prerequisites_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('224_canonical_forecast_workload_capacity_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('225_canonical_forecast_constrained_capacity_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('226_canonical_forecast_capacity_advisory_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('228_canonical_forecast_capacity_ui_v2.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('229_canonical_forecast_capacity_ui_v3.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('230_canonical_forecast_capacity_ui_v4.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('231_canonical_forecast_capacity_ui_v5.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('232_canonical_forecast_capacity_ui_v6.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('233_canonical_forecast_capacity_ui_v7.sql');
// The integrated commercial capture drains both issued-estimate and booking-
// confirmation writers before installing their shared source fence.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('234_canonical_forecast_integrated_commercial_baseline.sql');
// The Part 6B identity fence drains active estimate writers before installing
// its source-order sidecar and complete immutable scenario authority.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('235_canonical_forecast_pipeline_scenarios.sql');
// The read-only founder Part 3 projection follows the established Part 6B
// advisory-lock order while revalidating the newest Part 6A/6B evidence.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('236_canonical_forecast_revenue_cash_outlook.sql');
// The founder Part 6 read projection briefly fences its two existing human-review writers.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('238_canonical_forecast_customer_opportunity_outlook.sql');
// The additive location ledger also bounds its complete startup/ACL lane.
REVIEWED_MIGRATION_TIMEOUT_FILES.add('290_enterprise_location_lifecycle_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('291_enterprise_custom_role_lifecycle_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('292_enterprise_scoped_assignments_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('293_enterprise_delegation_approval_governance_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('294_enterprise_session_assurance_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('295_enterprise_access_recovery_audit_v1.sql');
REVIEWED_MIGRATION_TIMEOUT_FILES.add('296_enterprise_region_definitions_v1.sql');

function reviewedMigrationTimeoutValues(file, inherited) {
  if (!REVIEWED_MIGRATION_TIMEOUT_FILES.has(file)) return null;
  return Object.freeze({
    lockTimeout: String(Math.min(Number(inherited.lock_timeout) || 5000, 5000)) + 'ms',
    statementTimeout: String(Math.min(Number(inherited.statement_timeout) || 20000, 20000)) + 'ms',
  });
}

async function runMigrations(options = {}) {
  const targetPool = options.pool || getPool();
  if (!targetPool) throw new Error('DATABASE_URL is required for PostgreSQL authority');
  const roleSeparated = Boolean(options.runtimePool);
  if (!roleSeparated && process.env.NODE_ENV !== 'test') {
    throw new Error('Separate migration and runtime database roles are required');
  }
  const migrationsDirectory = options.migrationsDirectory || DEFAULT_MIGRATIONS_DIRECTORY;
  const migrations = loadMigrations(migrationsDirectory);
  const migrationNames = new Set(migrations.map(migration => migration.file));
  const appliedNow = [];
  const runtimeAuthorityPool = roleSeparated ? protectRuntimePool(options.runtimePool) : null;
  const client = await targetPool.connect();
  let runtimeClient = null;
  let transactionOpen = false;

  try {
    if (roleSeparated) runtimeClient = await runtimeAuthorityPool.connect();
    const authority = roleSeparated
      ? await assertSeparatedDatabaseRoles(client, runtimeClient)
      : null;
    await client.query('BEGIN');
    transactionOpen = true;
    // Bound the reviewed Mission 24-26 migrations' complete transaction lane, including
    // the startup advisory wait and grant verification. No persistent settings.
    // A later candidate must review its own timeout/recovery policy explicitly.
    if (REVIEWED_MIGRATION_TIMEOUT_FILES.has(migrations[migrations.length - 1]?.file)) {
      const settings = await client.query(
        "SELECT name,setting FROM pg_catalog.pg_settings WHERE name IN ('lock_timeout','statement_timeout')"
      );
      const inherited = Object.fromEntries(settings.rows.map(row => [row.name, row.setting]));
      const boundedTimeouts = reviewedMigrationTimeoutValues(migrations[migrations.length - 1]?.file, inherited);
      await client.query(
        "SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true)",
        [boundedTimeouts.lockTimeout, boundedTimeouts.statementTimeout]
      );
    }
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    // Forward ACL migrations use the already validated runtime identity, never
    // a caller-supplied role name. Scope it to the same migration transaction.
    if (authority) await client.query(
      "SELECT pg_catalog.set_config('northstar.runtime_role', $1, true)",
      [authority.runtimeRole]
    );
    await normalizeMigrationLedger(client);

    const appliedResult = await client.query('SELECT filename, checksum FROM public._migrations ORDER BY filename');
    const applied = new Map();
    for (const row of appliedResult.rows) {
      if (!migrationNames.has(row.filename)) {
        throw new Error(`Applied migration source is missing: ${row.filename}`);
      }
      if (applied.has(row.filename)) throw new Error(`Duplicate applied migration: ${row.filename}`);
      applied.set(row.filename, row.checksum === null ? null : String(row.checksum).trim());
    }

    for (const migration of migrations) {
      if (applied.has(migration.file)) {
        const recorded = applied.get(migration.file);
        if (recorded === null) {
          if (!PROTECTED_LEGACY_MIGRATION_CHECKSUMS[migration.file] ||
              PROTECTED_LEGACY_MIGRATION_CHECKSUMS[migration.file] !== migration.digest) {
            throw new Error(`Applied migration checksum is missing: ${migration.file}`);
          }
          const updated = await client.query(
            'UPDATE public._migrations SET checksum = $2 WHERE filename = $1 AND checksum IS NULL',
            [migration.file, migration.digest]
          );
          if (updated.rowCount !== 1) throw new Error(`Migration checksum backfill failed: ${migration.file}`);
        } else if (!/^[0-9a-f]{64}$/.test(recorded) || recorded !== migration.digest) {
          throw new Error(`Applied migration checksum mismatch: ${migration.file}`);
        }
        continue;
      }

      // Frozen 045 takes all supporting-authority table locks before waiting
      // for its advisory barrier. Bound that complete operation in the runner
      // so a lingering shared session cannot leave authority writers excluded
      // indefinitely. Preserve tighter operator timeouts and restore them on
      // success; transaction rollback restores them on any failure.
      let upgradeTimeouts = null;
      if (migration.file === '045_canonical_material_authority_upgrade_fence.sql') {
        const settings = await client.query(
          "SELECT name,setting FROM pg_catalog.pg_settings WHERE name IN ('lock_timeout','statement_timeout')"
        );
        upgradeTimeouts = Object.fromEntries(settings.rows.map(row => [row.name, row.setting]));
        await client.query(
          "SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true)",
          [String(Math.min(Number(upgradeTimeouts.lock_timeout) || 5000, 5000)) + 'ms',
            String(Math.min(Number(upgradeTimeouts.statement_timeout) || 20000, 20000)) + 'ms']
        );
      }
      await client.query(migration.sql);
      if (upgradeTimeouts) {
        await client.query(
          "SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true)",
          [upgradeTimeouts.lock_timeout + 'ms', upgradeTimeouts.statement_timeout + 'ms']
        );
      }
      await client.query(
        'INSERT INTO public._migrations (filename, checksum) VALUES ($1, $2)',
        [migration.file, migration.digest]
      );
      appliedNow.push(migration.file);
    }

    if (authority) await grantAndVerifyRuntimeAuthority(client, authority);

    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // The original migration failure remains authoritative if the connection died.
      }
    }
    throw new Error(`Migration run failed: ${error.message}`);
  } finally {
    if (runtimeClient) runtimeClient.release();
    client.release();
  }

  for (const file of appliedNow) console.log(`[DB] Migration applied: ${file}`);
  return true;
}

async function initDatabase(options = {}) {
  dbAvailable = false;
  readinessFailure = null;
  const targetPool = getPool();
  if (!targetPool) {
    readinessFailure = 'database_url_missing';
    return false;
  }

  const migrationConnectionString = process.env.MIGRATION_DATABASE_URL;
  const testOnlySingleRole = process.env.NODE_ENV === 'test' && !migrationConnectionString;
  if (!migrationConnectionString && !testOnlySingleRole) {
    readinessFailure = 'migration_database_url_missing';
    return false;
  }

  const migrationPool = migrationConnectionString
    ? createPool(migrationConnectionString, 2)
    : null;
  if (migrationPool) {
    migrationPool.on('error', (error) => {
      console.error('[DB] Migration pool error:', error.message);
    });
  }

  try {
    await targetPool.query('SELECT 1');
    if (migrationPool) {
      await runMigrations({ pool: migrationPool, runtimePool: targetPool,
        migrationsDirectory: options.migrationsDirectory });
    } else {
      await runMigrations({ pool: targetPool, migrationsDirectory: options.migrationsDirectory });
    }
    dbAvailable = true;
    return true;
  } catch (error) {
    readinessFailure = 'postgres_initialization_failed';
    console.error('[DB] PostgreSQL initialization failed:', error.message);
    dbAvailable = false;
    return false;
  } finally {
    if (migrationPool) await migrationPool.end().catch(() => {});
  }
}

function isAvailable() {
  return dbAvailable;
}

function readiness() {
  return Object.freeze({ ready: dbAvailable, failure: readinessFailure });
}

async function query(text, params) {
  const targetPool = getPool();
  if (!targetPool || !dbAvailable) return null;
  return targetPool.query(text, params);
}

async function close() {
  const targetPool = pool;
  pool = null;
  dbAvailable = false;
  readinessFailure = null;
  if (targetPool) await targetPool.end();
}

function resetForTests() {
  if (process.env.NODE_ENV !== 'test') throw new Error('resetForTests is test-only');
  pool = null;
  dbAvailable = false;
  readinessFailure = null;
}

async function grantAndVerifyRuntimeAuthorityForTests(client, authority) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Runtime authority verification helper is test-only');
  return grantAndVerifyRuntimeAuthority(client, authority);
}

module.exports = {
  PROTECTED_LEGACY_MIGRATION_CHECKSUMS,
  canonicalizeMigrationChecksumBytes,
  close,
  getPool,
  grantAndVerifyRuntimeAuthorityForTests,
  initDatabase,
  isAvailable,
  query,
  readiness,
  reviewedMigrationTimeoutValues,
  resetForTests,
  loadMigrations,
  runMigrations,
  stripOuterTransaction,
};
