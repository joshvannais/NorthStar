'use strict';
// Genuine accepted prior canonical process. Never substitute a current-source
// migration prefix, synthetic response, repository mock or caller source label.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { roleUrl, bounded, providers } = require('./m29-part1f-fixture');
const BASE = 'f317732a45b70ff010aeec29e91e878f672fe60e', TREE = 'a9c0e97ed1cbaf016dd12b6d552b6b5b16ac0037';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function verifyPriorSource() {
  assert(process.env.M29_PART2F_PRIOR_SOURCE_ROOT, 'Exact accepted prior canonical source is mandatory; no prefix fallback');
  const root = fs.realpathSync(path.resolve(process.env.M29_PART2F_PRIOR_SOURCE_ROOT)), current = fs.realpathSync(path.resolve(__dirname, '../..'));
  assert.notEqual(root.toLowerCase(), current.toLowerCase(), 'Prior source must be a separate genuine checkout');
  const git = process.env.M29_GIT_PATH || 'git', gt = (...args) => execFileSync(git, ['-C', root, ...args], { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).trim();
  assert.equal(gt('rev-parse', 'HEAD'), BASE); assert.equal(gt('rev-parse', 'HEAD^{tree}'), TREE); assert.equal(gt('rev-parse', '--is-shallow-repository'), 'false'); assert.equal(gt('status', '--porcelain=v1'), '');
  const entries = gt('ls-tree', '-r', 'HEAD', '--', 'src', 'migrations', 'data', 'tests/helpers', 'tests/integration/m29-part1f-mounted-process.test.js', 'tests/integration/m29-part2e-mounted-process.test.js', 'package.json', 'package-lock.json', 'jest.config.js').split('\n').map(line => {
    const tab = line.indexOf('\t'), [mode, kind, object] = line.slice(0, tab).split(' '); assert.equal(kind, 'blob'); assert(['100644', '100755'].includes(mode)); return { file: line.slice(tab + 1), object };
  });
  const blobs = execFileSync(git, ['-C', root, 'cat-file', '--batch'], { input: entries.map(row => row.object).join('\n') + '\n', timeout: 20000, windowsHide: true, maxBuffer: 128 * 1024 * 1024 });
  let offset = 0;
  const manifest = entries.map(row => {
    const newline = blobs.indexOf(10, offset), header = blobs.subarray(offset, newline).toString('utf8').split(' '); assert.equal(header[0], row.object); assert.equal(header[1], 'blob');
    const size = Number(header[2]); assert(Number.isSafeInteger(size) && size >= 0); const raw = blobs.subarray(newline + 1, newline + 1 + size); offset = newline + 1 + size + 1;
    const target = path.resolve(root, row.file); assert(target.startsWith(root + path.sep)); assert(!fs.lstatSync(target).isSymbolicLink());
    const bytes = fs.readFileSync(target);
    if (!bytes.equals(raw)) { const text = bytes.toString('utf8'); assert(Buffer.from(text).equals(bytes)); assert(!text.replaceAll('\r\n', '').includes('\r')); assert(Buffer.from(text.replaceAll('\r\n', '\n')).equals(raw), 'Prior runtime source bytes differ: ' + row.file); }
    return { file: row.file, object: row.object, rawGitSha256: sha(raw), worktreeSha256: sha(bytes) };
  });
  assert.equal(offset, blobs.length); const sql = entries.filter(row => row.file.startsWith('migrations/') && row.file.endsWith('.sql'));
  assert.equal(sql.length, 290); assert.equal(sql.at(-1).file, 'migrations/294_enterprise_session_assurance_v1.sql'); assert(!sql.some(row => row.file.includes('/295_')));
  assert.equal(entries.filter(row => row.file.startsWith('data/')).length, 11);
  return { root, head: BASE, tree: TREE, clean: true, nonshallow: true, actualRuntimeAndMigrationFiles: manifest.length, runtimeManifestSha256: sha(Buffer.from(JSON.stringify(manifest))), sourceMigrations: 290, latest: 294, no295: true,
    commonGitDir: gt('rev-parse', '--path-format=absolute', '--git-common-dir'), independentFreshCloneClaimed: false };
}
let currentSequence = 2;
function currentSource() {
  const root = path.resolve(__dirname, '../..'), git = process.env.M29_GIT_PATH || 'git';
  const gt = (...args) => execFileSync(git, ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 16 * 1024 * 1024 }).trim();
  const names = [...new Set([...gt('ls-files').split('\n'), ...gt('ls-files', '--others', '--exclude-standard').split('\n')])].filter(Boolean).sort();
  const manifest = names.map(file => { const target = path.resolve(root, file); assert(target.startsWith(root + path.sep)); assert(!fs.lstatSync(target).isSymbolicLink()); const bytes = fs.readFileSync(target); return { file, size: bytes.length, sha256: sha(bytes) }; });
  return { root, head: gt('rev-parse', 'HEAD'), headTree: gt('rev-parse', 'HEAD^{tree}'), worktreeMatchesHead: gt('status', '--porcelain=v1') === '',
    worktreeFiles: manifest.length, worktreeRawManifestSha256: sha(Buffer.from(JSON.stringify(manifest))), independentFreshCloneClaimed: false };
}
async function startCanonicalProcess(fixture, options) {
  assert(["prior","current"].includes(options.kind)); const prior = options.kind === "prior";
  assert(!options.expectMissing295 || prior);
  const ordinal = prior ? (options.expectMissing295 ? 2 : 1) : ++currentSequence;
  const source = prior ? verifyPriorSource() : currentSource(), log = path.join(fixture.evidence, (prior ? 'prior-acceptedf317-canonical-' : 'current-recovery-canonical-') + ordinal + '.log'), descriptor = fs.openSync(log, 'wx');
  const nonce = crypto.randomBytes(16).toString('hex'), control = path.join(fixture.evidence, 'process-control-' + ordinal + '-' + nonce); fs.mkdirSync(control);
  const config = { database: fixture.database.databaseName, owner: fixture.roles.owner, runtime: fixture.roles.runtime, control, nonce, source: source.head, sourceWorktreeManifest: prior ? require(path.join(source.root,'tests/helpers/m29-part2e-process-fixture')).currentSource().worktreeRawManifestSha256 : source.worktreeRawManifestSha256 };
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: roleUrl(fixture.database.connectionString, fixture.roles.runtime), MIGRATION_DATABASE_URL: roleUrl(fixture.database.connectionString, fixture.roles.owner),
    ...(prior ? { M29_PART2E_PROCESS_WORKER: '1', M29_PART2E_PROCESS_CONFIG: JSON.stringify(config), M29_PART2E_CONTROLLED_MATERIALS: JSON.stringify((options.materials || []).map(material => material.processMaterial())) } : { M29_PART2F_PROCESS_WORKER: '1', M29_PART2F_PROCESS_CONFIG: JSON.stringify(config), M29_PART2F_CONTROLLED_MATERIALS: JSON.stringify((options.materials || []).map(material => material.processMaterial())) }) };
  providers.forEach(key => { delete env[key]; });
  const child = spawn(process.execPath, [path.join(source.root, 'node_modules/jest/bin/jest.js'), '--no-cache', '--config', path.join(source.root, 'jest.config.js'), '--runInBand', '--runTestsByPath', path.join(source.root, prior ? 'tests/integration/m29-part2e-mounted-process.test.js' : 'tests/integration/m29-part2f-mounted-process.test.js')],
    { cwd: source.root, env, stdio: ['ignore', descriptor, descriptor], windowsHide: true }); fs.closeSync(descriptor);
  let exited = false, ready, stopping;
  const exit = new Promise(resolve => { child.once('error', error => { exited = true; resolve({ code: null, error: error.message }); }); child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }); });
  const value = { pid: child.pid, nonce, source,
    async stop() {
      if (stopping) return stopping;
      stopping = (async () => {
        if (!exited) fs.writeFileSync(path.join(control, 'stop'), 'stop\n'); let ended;
        try { ended = await bounded(exit, 'accepted prior process normal stop', 20000); }
        catch (error) { child.kill('SIGTERM'); await bounded(exit, 'accepted prior failed process stop', 10000); throw error; }
        const stopped = JSON.parse(fs.readFileSync(path.join(control, 'stopped.json'), 'utf8')); assert.deepEqual(stopped.outbound, []);
        if (options.expectMissing295) {
          assert(!ready); assert.equal(ended.code, 1); assert(fs.existsSync(path.join(control, 'failure.json')));
          assert(fs.readFileSync(log, 'utf8').includes('Applied migration source is missing: 295_enterprise_access_recovery_audit_v1.sql'));
        } else assert.equal(ended.code, 0);
        assert.deepEqual(prior ? verifyPriorSource() : currentSource(), source); return { pid: child.pid, nonce, source, normalExit: ended.code === 0, childExitCode: ended.code,
          expectedMissing295StartupDenied: Boolean(options.expectMissing295), outbound: [] };
      })(); return stopping;
    } };
  try {
    const deadline = Date.now() + 60000;
    while (!fs.existsSync(path.join(control, 'ready.json'))) {
      if (options.expectMissing295 && fs.existsSync(path.join(control, 'failure.json'))) return { ...await value.stop(), startupDenied: true };
      assert(!exited && Date.now() < deadline && !fs.existsSync(path.join(control, 'failure.json')), 'Accepted prior process startup failed; inspect immutable child log'); await new Promise(resolve => setTimeout(resolve, 25));
    }
    ready = JSON.parse(fs.readFileSync(path.join(control, 'ready.json'), 'utf8')); assert.equal(ready.pid, child.pid); assert.equal(ready.nonce, nonce); assert.equal(ready.source, source.head);
    assert.equal(ready.database, fixture.database.databaseName); assert.equal(ready.runtime, fixture.roles.runtime); assert.equal(ready.port, Number(process.env.M19_EXPECTED_PG_PORT));
    const origin = new URL(ready.origin); assert.equal(origin.hostname, '127.0.0.1'); assert.equal(origin.protocol, 'http:'); assert(Number(origin.port) > 0);
    assert(!options.expectMissing295, 'Old accepted source unexpectedly started with missing295');
    value.origin = ready.origin;
    value.request = async (actor, endpoint, options = {}) => {
      assert(endpoint.startsWith('/') && !endpoint.startsWith('//')); const response = await fetch(ready.origin + endpoint, { ...options, headers: { ...actor?.session.headers, ...options.headers }, signal: AbortSignal.timeout(10000) });
      const bytes = await response.text(); return { status: response.status, headers: response.headers, bytes, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes) : null };
    };
    return value;
  } catch (error) { try { await value.stop(); } catch (_cleanupError) { /* Preserve startup error; child log remains. */ } throw error; }
}
const startAcceptedPriorProcess = (fixture, options = {}) => startCanonicalProcess(fixture, { ...options, kind: "prior" });
const startCurrentRecoveryProcess = (fixture, materials) => startCanonicalProcess(fixture, { kind: "current", materials });
module.exports = { verifyPriorSource, startAcceptedPriorProcess, startCurrentRecoveryProcess, currentSource };
