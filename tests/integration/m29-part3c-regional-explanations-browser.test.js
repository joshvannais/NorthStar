'use strict';
// Genuine browser networking/current-cookie enforcement. No new3D UI,
// simulated DOM, pointer/accessibility certification or founder approval claim.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { resolveBrowserRuntime } = require('../helpers/playwright-runtime');
const { currentSource } = require('../helpers/m29-part2f-process-fixture');
const enabled = process.env.M19_PG_ADMIN_URL && process.env.NORTHSTAR_M29_PART3C_BROWSER_OUTPUT;
(enabled ? describe : describe.skip)('Mission29 3C genuine browser owning regional evidence boundary', () => {
  test('actual same-origin cookie/CSRF, role, company, pin and unavailable evidence controls in the selected real engine', async () => {
    const output = process.env.NORTHSTAR_M29_PART3C_BROWSER_OUTPUT, engine = process.env.NORTHSTAR_M29_BROWSER_ENGINE;
    expect(['chrome', 'webkit']).toContain(engine); expect(path.isAbsolute(output)).toBe(true); expect(fs.existsSync(output)).toBe(false); fs.mkdirSync(output);
    const source = currentSource(); if (process.env.M29_PART3C_REQUIRE_CLEAN_SOURCE === '1') expect(source.worktreeMatchesHead).toBe(true);
    let f, browser, passed = false; const contexts = [], checks = [], errors = [], blocked = new Set();
    try {
      f = await createEnterpriseUiFixture(); const accounts = createNormalAccountClient(f), regions = createRegionClient(f.json);
      const raw = await f.actor('Fictional browser3C company'), other = await f.actor('Different browser3C company');
      const issued = await Promise.all([raw, other, await f.actor('Fictional browser3C member', { organizationId: raw.organizationId, role: 'member' })].map(actor => accounts.login(actor))); issued.forEach(value => expect(value.status).toBe(200));
      const [owner, foreign, member] = issued.map(value => value.actor), queries = [];
      for (const actor of [owner, foreign]) {
        const location = await f.location(actor, 'Fictional browser current canonical member');
        const draft = (await regions.apply(actor, 'create', null, { name: 'Fictional browser current region', overlapRule: 'allow_same_company', locations: [{ locationId: location.locationId, pin: location.pin }] })).receipt;
        const head = (await regions.apply(actor, 'activate', draft)).receipt;
        const side = { contract: 'northstar.enterprise.regional-read.v1', regions: [{ reference: { kind: 'region_identity', organizationId: actor.organizationId, id: head.regionId }, pin: head.pin }],
          window: { fromInclusive: new Date(Date.now() - 86400000).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z'), untilExclusive: new Date(Date.now()).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z') }, displayTimeZone: 'UTC' };
        queries.push({ contract: 'northstar.enterprise.regional-explanations.v1', left: side, right: JSON.parse(JSON.stringify(side)), learningEstimates: [], forecast: 'current_paid_journey', drilldowns: [{ reference: { kind: 'location_identity', organizationId: actor.organizationId, id: location.locationId }, pin: location.pin }] });
      }
      const runtime = resolveBrowserRuntime(engine); browser = await runtime.browserType.launch({ headless: true, executablePath: runtime.executablePath, timeout: 20000 });
      async function context(actor) {
        const context = await browser.newContext(); contexts.push(context);
        await context.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin !== f.origin) { blocked.add(url.origin); return route.abort(); } return route.continue(); });
        if (actor) await context.addCookies(actor.session.headers.Cookie.split('; ').map(part => { const at = part.indexOf('='); return { name: part.slice(0, at), value: decodeURIComponent(part.slice(at + 1)), url: f.origin }; }));
        const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message)); await page.goto(f.origin + '/settings', { waitUntil: 'domcontentloaded' }); return { context, page };
      }
      async function submit(page, actor, body, endpoint = '/api/enterprise/regional/explanations', token = actor?.session.csrfToken || 'not-issued') {
        return page.evaluate(async ({ body, endpoint, token }) => { const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify(body), credentials: 'same-origin' });
          return { status: response.status, cache: response.headers.get('cache-control'), vary: response.headers.get('vary'), body: await response.json() }; }, { body, endpoint, token });
      }
      const own = await context(owner), alien = await context(foreign), limited = await context(member), anonymous = await context(null);
      const positive = await submit(own.page, owner, queries[0]); expect(positive.status).toBe(200); expect(positive.cache).toBe('no-store'); expect(positive.vary).toContain('Cookie');
      expect(positive.body.data.comparison.metrics.location_lifecycle_records).toMatchObject({ state: 'available', left: 2, right: 2, rightMinusLeft: 0 });
      expect(positive.body.data.companyEvidence.forecasting).toMatchObject({ state: 'unavailable', forecast: null }); checks.push('genuine browser cookie200/no-store/current counts/no invented forecast');
      expect((await submit(own.page, owner, queries[0], '/API/ENTERPRISE/REGIONAL/EXPLANATIONS/')).status).toBe(200); checks.push('actual server case/slash alias');
      expect((await submit(own.page, owner, queries[0], undefined, 'forged')).status).toBe(403); checks.push('forgedCSRF403');
      expect((await submit(limited.page, member, queries[0])).status).toBe(403); checks.push('member403');
      expect((await submit(anonymous.page, null, queries[0])).status).toBe(401); checks.push('anonymous401');
      expect((await submit(alien.page, foreign, queries[0])).status).toBe(404); checks.push('foreign company404');
      expect((await submit(alien.page, foreign, queries[1])).status).toBe(200); checks.push('foreign own positive200');
      const unknown = JSON.parse(JSON.stringify(queries[0])); unknown.drilldowns[0].reference.id = crypto.randomUUID(); expect((await submit(own.page, owner, unknown)).status).toBe(404); checks.push('unknown drilldown404');
      const stale = JSON.parse(JSON.stringify(queries[0])); stale.drilldowns[0].pin.digest = 'f'.repeat(64); expect((await submit(own.page, owner, stale)).status).toBe(409); checks.push('stale drilldown409');
      expect((await submit(own.page, owner, queries[0], '/api/enterprise/regional/explanations?unknown=1')).status).toBe(400); checks.push('query400');
      await own.context.clearCookies(); await own.context.addCookies(foreign.session.headers.Cookie.split('; ').map(part => { const at = part.indexOf('='); return { name: part.slice(0, at), value: decodeURIComponent(part.slice(at + 1)), url: f.origin }; }));
      expect((await submit(own.page, foreign, queries[0])).status).toBe(404); expect((await submit(own.page, foreign, queries[1])).status).toBe(200); checks.push('actual different-company cookie replacement rejects old scope and permits new exact scope');
      expect(errors).toEqual([]); expect(f.outbound).toEqual([]); passed = true;
    } finally {
      const cleanup = [], finish = async work => { try { await work(); } catch (error) { cleanup.push(error); } }; let contextsClosed = 0;
      for (const context of contexts) await finish(async () => { await context.close(); contextsClosed++; });
      const version = browser?.version() || 'unavailable'; if (browser) await finish(() => browser.close());
      if (f) await finish(() => f.close());
      fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ writerOnly: true, fictionalOnly: true, engine, version, source, checks, errors, blockedNonLoopbackOrigins: [...blocked], contextsClosed,
        controlledHttpResponses: false, newUiOrVisualApprovalClaimed: false, physicalDeviceOrManualAtClaimed: false, cleanupFailures: cleanup.map(error => ({ name: error.name, code: error.code || null })), passed: passed && cleanup.length === 0 }, null, 2) + '\n', { flag: 'wx' });
      if (cleanup.length) throw new AggregateError(cleanup, 'Every3C browser cleanup stage was attempted');
    }
  }, 180000);
});
