'use strict';
// Current-source compatibility gate: exact accepted2G b318 starts291/295,
// then must refuse missing296 after the current3A upgrade. Source-era2G's
// accepted98eeda/same295 proof remains historical; f317 refuses missing295.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { roleUrl, bounded, providers } = require('./m29-part1f-fixture');
const { currentSource } = require('./m29-part2f-process-fixture');
const BASE = 'b318565624f7d42f326405d37c2ae2104df3d934', TREE = 'c33e56fc88637fee084a6fb7787ddf3042569718';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function priorSource() {
  assert(process.env.M29_PART2G_PRIOR_SOURCE_ROOT, 'Genuine acceptedb318 checkout is required; no prefix fallback');
  const root = fs.realpathSync(path.resolve(process.env.M29_PART2G_PRIOR_SOURCE_ROOT)); assert.notEqual(root.toLowerCase(), path.resolve(__dirname, '../..').toLowerCase());
  const git = process.env.M29_GIT_PATH || 'git', gt = (...args) => execFileSync(git, ['-C', root, ...args], { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).trim();
  assert.equal(gt('rev-parse', 'HEAD'), BASE); assert.equal(gt('rev-parse', 'HEAD^{tree}'), TREE); assert.equal(gt('rev-parse', '--is-shallow-repository'), 'false'); assert.equal(gt('status', '--porcelain=v1'), '');
  const entries = gt('ls-tree', '-r', 'HEAD').split('\n').map(line => { const tab = line.indexOf('\t'), [mode, kind, object] = line.slice(0, tab).split(' '); assert.equal(kind, 'blob'); assert(['100644', '100755'].includes(mode)); return { file: line.slice(tab + 1), object }; });
  const bytes = execFileSync(git, ['-C', root, 'cat-file', '--batch'], { input: entries.map(row => row.object).join('\n') + '\n', timeout: 30000, windowsHide: true, maxBuffer: 320 * 1024 * 1024 }); let offset = 0;
  const manifest = entries.map(row => { const end = bytes.indexOf(10, offset), header = bytes.subarray(offset, end).toString('utf8').split(' '); assert.equal(header[0], row.object); assert.equal(header[1], 'blob'); const size = Number(header[2]); assert(Number.isSafeInteger(size) && size >= 0); const raw = bytes.subarray(end + 1, end + 1 + size); offset = end + 1 + size + 1;
    const target = path.resolve(root, row.file); assert(target.startsWith(root + path.sep)); assert(!fs.lstatSync(target).isSymbolicLink()); const actual = fs.readFileSync(target);
    if (!actual.equals(raw)) { const text = actual.toString('utf8'); assert(Buffer.from(text).equals(actual)); assert(!text.replaceAll('\r\n', '').includes('\r')); assert(Buffer.from(text.replaceAll('\r\n', '\n')).equals(raw), 'Prior source bytes differ: ' + row.file); }
    return { file: row.file, gitObject: row.object, rawGitSha256: sha(raw), worktreeSha256: sha(actual) }; }); assert.equal(offset, bytes.length);
  const migrations = entries.filter(row => /^migrations\/.*\.sql$/.test(row.file)); assert.equal(migrations.length, 291); assert.equal(migrations.at(-1).file, 'migrations/295_enterprise_access_recovery_audit_v1.sql'); assert(entries.some(row => row.file === 'public/dashboard/permissions.html'));
  const current = require(path.join(root, 'tests/helpers/m29-part2f-process-fixture')).currentSource(); assert.equal(current.head, BASE); assert.equal(current.worktreeMatchesHead, true);
  return { ...current, tree: TREE, fullPriorTrackedFiles: manifest.length, fullPriorManifestSha256: sha(Buffer.from(JSON.stringify(manifest))), sourceMigrations: 291, latest: 295, commonGitDir: gt('rev-parse', '--path-format=absolute', '--git-common-dir'), independentFreshCloneClaimed: false };
}
let sequence = 10;
async function startProcess(fixture, kind, materials = [], options = {}) {
  assert(['prior', 'current'].includes(kind)); const source = kind === 'prior' ? priorSource() : currentSource();
  assert(Object.keys(options).every(key => key === 'expectMissing296'));
  const expectMissing296 = options.expectMissing296 === true; assert(!expectMissing296 || kind === 'prior');
  const ordinal = ++sequence, nonce = crypto.randomBytes(16).toString('hex'), control = path.join(fixture.evidence, 'process-control-' + ordinal + '-' + nonce), log = path.join(fixture.evidence, 'part2g-' + kind + '-' + ordinal + '.log'); fs.mkdirSync(control);
  const config = { database: fixture.database.databaseName, owner: fixture.roles.owner, runtime: fixture.roles.runtime, control, nonce, source: source.head, sourceWorktreeManifest: source.worktreeRawManifestSha256 };
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: roleUrl(fixture.database.connectionString, fixture.roles.runtime), MIGRATION_DATABASE_URL: roleUrl(fixture.database.connectionString, fixture.roles.owner), M29_PART2F_PROCESS_WORKER: '1', M29_PART2F_PROCESS_CONFIG: JSON.stringify(config), M29_PART2F_CONTROLLED_MATERIALS: JSON.stringify(materials.map(material => material.processMaterial())) };
  providers.forEach(key => { delete env[key]; });
  const descriptor = fs.openSync(log, 'wx'), child = spawn(process.execPath, [path.join(source.root, 'node_modules/jest/bin/jest.js'), '--no-cache', '--config', path.join(source.root, 'jest.config.js'), '--runInBand', '--runTestsByPath', path.join(source.root, 'tests/integration/m29-part2f-mounted-process.test.js')], { cwd: source.root, env, stdio: ['ignore', descriptor, descriptor], windowsHide: true }); fs.closeSync(descriptor);
  let exited = false, stopping; const exit = new Promise(resolve => { child.once('error', error => { exited = true; resolve({ code: null, error: error.message }); }); child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }); });
  const value = { pid: child.pid, nonce, source, kind, async stop() { if (stopping) return stopping; stopping = (async () => {
    if (!exited) fs.writeFileSync(path.join(control, 'stop'), 'stop\n'); let ended;
    try { ended = await bounded(exit, '2G owned process normal stop', 20000); } catch (error) { child.kill('SIGTERM'); await bounded(exit, '2G owned failed child termination', 10000); throw error; }
    const stopped = JSON.parse(fs.readFileSync(path.join(control, 'stopped.json'), 'utf8')); assert.equal(ended.code, expectMissing296 ? 1 : 0); assert.deepEqual(stopped.outbound, []); assert.deepEqual(kind === 'prior' ? priorSource() : currentSource(), source);
    if (expectMissing296) {
      assert(!fs.existsSync(path.join(control, 'ready.json'))); const failure = JSON.parse(fs.readFileSync(path.join(control, 'failure.json'), 'utf8'));
      assert.equal(failure.message, new assert.AssertionError({ actual: false, expected: true, operator: 'strictEqual' }).message);
      assert(fs.readFileSync(log, 'utf8').includes('Applied migration source is missing: 296_enterprise_region_definitions_v1.sql'));
    }
    return { kind, pid: child.pid, nonce, source, normalExit: !expectMissing296, expectedMissing296Refusal: expectMissing296, exitCode: ended.code, outbound: [] };
  })(); return stopping; } };
  try {
    if (expectMissing296) { await bounded(exit, 'accepted b318 missing296 startup refusal', 60000); value.startupDenied = true; await value.stop(); return value; }
    const deadline = Date.now() + 60000;
    while (!fs.existsSync(path.join(control, 'ready.json'))) { assert(!exited && Date.now() < deadline && !fs.existsSync(path.join(control, 'failure.json')), 'Genuine2G process failed startup; inspect retained child log'); await new Promise(resolve => setTimeout(resolve, 25)); }
    const ready = JSON.parse(fs.readFileSync(path.join(control, 'ready.json'), 'utf8')); assert.equal(ready.pid, child.pid); assert.equal(ready.nonce, nonce); assert.equal(ready.source, source.head); assert.equal(ready.database, fixture.database.databaseName); assert.equal(ready.runtime, fixture.roles.runtime); assert.equal(ready.port, Number(process.env.M19_EXPECTED_PG_PORT));
    const origin = new URL(ready.origin); assert.equal(origin.hostname, '127.0.0.1'); assert.equal(origin.protocol, 'http:'); assert(Number(origin.port) > 0); value.origin = ready.origin;
    value.request = async (actor, endpoint, options = {}) => { assert(endpoint.startsWith('/') && !endpoint.startsWith('//')); const response = await fetch(value.origin + endpoint, { ...options, headers: { ...actor?.session.headers, ...options.headers }, signal: AbortSignal.timeout(10000) }); const bytes = await response.text(); return { status: response.status, headers: response.headers, bytes, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes) : null }; }; return value;
  } catch (error) { try { await value.stop(); } catch (_) {} throw error; }
}
module.exports = { priorSource, startProcess };
