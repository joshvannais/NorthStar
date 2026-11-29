'use strict';
// A real, separately launched Jest process supplies the existing test-only
// canonical composition/data adapter. No production/bootstrap proof is forged.
const enabled = process.env.M29_PART2F_PROCESS_WORKER === '1';
(enabled ? describe : describe.skip)('Mission29 2F genuine mounted child process', () => {
  test('starts from the same durable database and closes on the parent command', async () => {
    const assert = require('node:assert/strict'), http = require('node:http'), fs = require('node:fs'), path = require('node:path');
    const { providers } = require('../helpers/m29-part1f-fixture');
    const { spawnSync } = require('node:child_process');
    providers.forEach(key => { delete process.env[key]; });
    const config = JSON.parse(process.env.M29_PART2F_PROCESS_CONFIG), database = new URL(process.env.DATABASE_URL), migration = new URL(process.env.MIGRATION_DATABASE_URL);
    assert(/^[0-9a-f]{32}$/.test(config.nonce)); assert(new RegExp('^process-control-[1-9][0-9]*-' + config.nonce + '$').test(path.basename(config.control))); assert(fs.statSync(config.control).isDirectory());
    const actualSource = spawnSync(process.env.M29_GIT_PATH || 'git', ['-C', path.resolve(__dirname, '../..'), 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(actualSource.status, 0); assert.equal(actualSource.stdout.trim(), config.source);
    const actualWorktree = require('../helpers/m29-part2f-process-fixture').currentSource();
    assert.equal(actualWorktree.worktreeRawManifestSha256, config.sourceWorktreeManifest);
    assert.equal(actualWorktree.head, config.source);
    function publish(name, value) { const temporary = path.join(config.control, name + '.tmp'); fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx' }); fs.renameSync(temporary, path.join(config.control, name + '.json')); }
    assert.equal(database.hostname, '127.0.0.1'); assert.notEqual(Number(database.port), 5432); assert.equal(database.port, process.env.M19_EXPECTED_PG_PORT);
    assert(config.database.startsWith('northstar_m19_')); assert(config.owner.startsWith('m29p1f_owner_')); assert(config.runtime.startsWith('m29p1f_runtime_'));
    assert.equal(database.pathname, '/' + config.database); assert.equal(database.username, config.runtime); assert.equal(migration.pathname, database.pathname); assert.equal(migration.username, config.owner);
    const db = require('../../src/db'), nativeFetch = global.fetch, outbound = []; let server, origin;
    try {
      assert.equal(await db.initDatabase(), true);
      const identity = (await db.getPool().query("SELECT current_database() AS database,current_user AS runtime,current_setting('port')::int AS port,host(inet_server_addr()) AS address,current_setting('server_version_num')::int AS version,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
      assert.equal(identity.database, config.database); assert.equal(identity.runtime, config.runtime); assert.equal(identity.rolsuper, false); assert.equal(identity.rolbypassrls, false);
      assert.equal(identity.port, Number(process.env.M19_EXPECTED_PG_PORT)); assert.equal(identity.address, '127.0.0.1'); assert.equal(Math.floor(identity.version / 10000), 17);
      global.fetch = (url, options) => { const target = new URL(typeof url === 'string' ? url : url.url); if (!origin || target.origin !== origin) { outbound.push(target.protocol + '//' + target.hostname); return Promise.reject(new Error('Non-loopback child fixture transport denied')); } return nativeFetch(url, options); };
      const app = require('../../src/server').app, crypto = require('node:crypto');
      const rawMaterials = process.env.M29_PART2F_CONTROLLED_MATERIALS; delete process.env.M29_PART2F_CONTROLLED_MATERIALS;
      const registry = require('../../src/enterprise/assuranceAdapter').createAssuranceAdapterRegistry();
      for (const material of JSON.parse(rawMaterials || '[]')) {
        const keys = { publicKey: crypto.createPublicKey(material.publicKey), privateKey: crypto.createPrivateKey(material.privateKey) };
        const controlled = require('../helpers/m29-part2e-controlled-adapter').createControlledMaterial({ pair: keys, bridgeKey: Buffer.from(material.bridgeKey, 'base64'), description: material.description });
        registry.install(controlled.adapter);
      }
      app.locals.enterpriseAssuranceAdapters = registry;
      server = http.createServer(app); server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
      origin = 'http://127.0.0.1:' + server.address().port;
      publish('ready', { pid: process.pid, source: actualSource.stdout.trim(), nonce: config.nonce, port: identity.port, database: identity.database, runtime: identity.runtime, origin });
      const stopDeadline = Date.now() + 240000;
      while (!fs.existsSync(path.join(config.control, 'stop'))) { if (Date.now() >= stopDeadline) throw new Error('Bounded 2F fixture: parent must stop mounted child'); await new Promise(resolve => setTimeout(resolve, 25)); }
    } catch (error) { publish('failure', { message: error.message }); throw error; }
    finally {
      if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await db.close(); global.fetch = nativeFetch; publish('stopped', { outbound });
    }
    assert.deepEqual(outbound, []);
  }, 280000);
});
