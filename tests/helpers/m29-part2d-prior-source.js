'use strict';
// Genuine accepted prior canonical process. Never substitute a current-source
// migration prefix, synthetic response, repository mock or caller source label.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { roleUrl, bounded, providers } = require('./m29-part1f-fixture');
const BASE = '03a22f7476ee64c6b032a1887e02c67c78515e86', TREE = 'cc2b93511cc1c67ed0a49322a74080d99b937268';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function verifyPriorSource() {
  assert(process.env.M29_PART2D_PRIOR_SOURCE_ROOT, 'Exact accepted prior canonical source is mandatory; no prefix fallback');
  const root = fs.realpathSync(path.resolve(process.env.M29_PART2D_PRIOR_SOURCE_ROOT)), current = fs.realpathSync(path.resolve(__dirname, '../..'));
  assert.notEqual(root.toLowerCase(), current.toLowerCase(), 'Prior source must be a separate genuine checkout');
  const git = process.env.M29_GIT_PATH || 'git', gt = (...args) => execFileSync(git, ['-C', root, ...args], { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).trim();
  assert.equal(gt('rev-parse', 'HEAD'), BASE); assert.equal(gt('rev-parse', 'HEAD^{tree}'), TREE); assert.equal(gt('rev-parse', '--is-shallow-repository'), 'false'); assert.equal(gt('status', '--porcelain=v1'), '');
  const entries = gt('ls-tree', '-r', 'HEAD', '--', 'src', 'migrations', 'data', 'tests/helpers', 'tests/integration/m29-part1f-mounted-process.test.js', 'package.json', 'package-lock.json', 'jest.config.js').split('\n').map(line => {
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
  assert.equal(sql.length, 288); assert.equal(sql.at(-1).file, 'migrations/292_enterprise_scoped_assignments_v1.sql'); assert(!sql.some(row => row.file.includes('/293_')));
  assert.equal(entries.filter(row => row.file.startsWith('data/')).length, 11);
  return { root, head: BASE, tree: TREE, clean: true, nonshallow: true, actualRuntimeAndMigrationFiles: manifest.length, runtimeManifestSha256: sha(Buffer.from(JSON.stringify(manifest))), sourceMigrations: 288, latest: 292, no293: true,
    commonGitDir: gt('rev-parse', '--path-format=absolute', '--git-common-dir'), independentFreshCloneClaimed: false };
}
async function startAcceptedPriorProcess(fixture, options = {}) {
  const ordinal = options.expectMissing293 ? 2 : 1;
  const source = verifyPriorSource(), log = path.join(fixture.evidence, 'prior-accepted03a-canonical-' + ordinal + '.log'), descriptor = fs.openSync(log, 'wx');
  const nonce = crypto.randomBytes(16).toString('hex'), control = path.join(fixture.evidence, 'process-control-' + ordinal + '-' + nonce); fs.mkdirSync(control);
  const config = { database: fixture.database.databaseName, owner: fixture.roles.owner, runtime: fixture.roles.runtime, control, nonce, source: BASE };
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: roleUrl(fixture.database.connectionString, fixture.roles.runtime), MIGRATION_DATABASE_URL: roleUrl(fixture.database.connectionString, fixture.roles.owner),
    M29_PART1F_PROCESS_WORKER: '1', M29_PART1F_PROCESS_CONFIG: JSON.stringify(config) };
  providers.forEach(key => { delete env[key]; });
  const child = spawn(process.execPath, [path.join(source.root, 'node_modules/jest/bin/jest.js'), '--no-cache', '--config', path.join(source.root, 'jest.config.js'), '--runInBand', '--runTestsByPath', path.join(source.root, 'tests/integration/m29-part1f-mounted-process.test.js')],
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
        if (options.expectMissing293) {
          assert(!ready); assert.equal(ended.code, 1); assert(fs.existsSync(path.join(control, 'failure.json')));
          assert(fs.readFileSync(log, 'utf8').includes('Applied migration source is missing: 293_enterprise_delegation_approval_governance_v1.sql'));
        } else assert.equal(ended.code, 0);
        assert.deepEqual(verifyPriorSource(), source); return { pid: child.pid, nonce, source, normalExit: ended.code === 0, childExitCode: ended.code,
          expectedMissing293StartupDenied: Boolean(options.expectMissing293), outbound: [] };
      })(); return stopping;
    } };
  try {
    const deadline = Date.now() + 60000;
    while (!fs.existsSync(path.join(control, 'ready.json'))) {
      // Observe the asynchronously published failure once per poll. A second
      // read could turn the expected missing293 refusal into a setup failure.
      const failed = fs.existsSync(path.join(control, 'failure.json'));
      if (options.expectMissing293 && failed) return { ...await value.stop(), startupDenied: true };
      assert(!exited && Date.now() < deadline && !failed, 'Accepted prior process startup failed; inspect immutable child log'); await new Promise(resolve => setTimeout(resolve, 25));
    }
    ready = JSON.parse(fs.readFileSync(path.join(control, 'ready.json'), 'utf8')); assert.equal(ready.pid, child.pid); assert.equal(ready.nonce, nonce); assert.equal(ready.source, BASE);
    assert.equal(ready.database, fixture.database.databaseName); assert.equal(ready.runtime, fixture.roles.runtime); assert.equal(ready.port, Number(process.env.M19_EXPECTED_PG_PORT));
    const origin = new URL(ready.origin); assert.equal(origin.hostname, '127.0.0.1'); assert.equal(origin.protocol, 'http:'); assert(Number(origin.port) > 0);
    assert(!options.expectMissing293, 'Old accepted source unexpectedly started with missing293');
    value.request = async (actor, endpoint, options = {}) => {
      assert(endpoint.startsWith('/') && !endpoint.startsWith('//')); const response = await fetch(ready.origin + endpoint, { ...options, headers: { ...actor?.session.headers, ...options.headers }, signal: AbortSignal.timeout(10000) });
      const bytes = await response.text(); return { status: response.status, headers: response.headers, bytes, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes) : null };
    };
    return value;
  } catch (error) { try { await value.stop(); } catch (_cleanupError) { /* Preserve startup error; child log remains. */ } throw error; }
}
module.exports = { verifyPriorSource, startAcceptedPriorProcess };
