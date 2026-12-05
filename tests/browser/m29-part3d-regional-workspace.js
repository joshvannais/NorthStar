'use strict';
// Genuine local browser/HTTP/SQL evidence; controlled network faults are labeled.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createRegionClient } = require('../helpers/m29-part3a-region-client');
const { createStoredLearningEvaluation } = require('../helpers/m29-part3c-learning-fixture');
const { resolveBrowserRuntime } = require('../helpers/playwright-runtime');
const { currentSource } = require('../helpers/m29-part2f-process-fixture');
async function runRegionalWorkspaceBrowser(output, engine) {
  assert(path.isAbsolute(output) && !fs.existsSync(output)); fs.mkdirSync(output);
  const source = currentSource(); if (process.env.M29_PART3D_REQUIRE_CLEAN_SOURCE === '1') assert(source.worktreeMatchesHead); const contexts = [], checks = [], measurements = [], screenshots = [], errors = [], aliases = [], blocked = new Set();
  let f, browser, passed = false;
  const record = value => checks.push(value), iso = value => new Date(value).toISOString().replace(/\.([0-9]{3})Z$/, '.$1000Z');
  try {
    f = await createEnterpriseUiFixture(); const accounts = createNormalAccountClient(f), regions = createRegionClient(f.json);
    const rawA = await f.actor('Fictional native regional A'), rawB = await f.actor('Fictional private regional B');
    const issued = await Promise.all([rawA, rawB, ...await Promise.all(['admin', 'member', 'viewer'].map(role => f.actor('Fictional native ' + role, { organizationId: rawA.organizationId, role })))].map(actor => accounts.login(actor)));
    issued.forEach(value => assert.equal(value.status, 200)); const [owner, foreign, admin, member, viewer] = issued.map(value => value.actor);
    const original = await f.location(owner, 'Actual native source A'), second = await f.location(owner, 'Actual native source B');
    let [busy, shared] = [original, second].sort((a, b) => a.locationId.localeCompare(b.locationId));
    const profile = (await f.json(owner, '/api/enterprise/context')).body.data.source.profilePin, connection = await f.db.getPool().connect();
    try {
      while (busy.pin.revision < 200) {
        let open = false;
        try {
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); open = true;
          const body = { contract: 'northstar.enterprise.location-lifecycle.v1', action: 'rename', locationId: busy.locationId, expected: busy.pin, change: { name: 'Fictional native bounded source ' + (busy.pin.revision + 1) }, reason: 'Explicit local native coverage source', profilePin: profile };
          const args = [owner.organizationId, owner.userId, owner.role, owner.session.sessionId, owner.session.csrfToken];
          const preview = (await connection.query('SELECT public.canonical_enterprise_location_v1_preview($1,$2,$3,$4,$5,$6::JSONB) result', [...args, body])).rows[0].result;
          busy = (await connection.query('SELECT public.canonical_enterprise_location_v1_commit($1,$2,$3,$4,$5,$6,$7::JSONB) result', [...args, crypto.randomUUID(), { ...body, review: { ...preview.review, confirmed: true } }])).rows[0].result.receipt;
          await connection.query('COMMIT'); open = false;
        } finally { if (open) await connection.query('ROLLBACK'); }
      }
    } finally { connection.release(); }
    async function region(actor, members, name = 'Duplicate regional name 北') {
      const definition = { name, overlapRule: 'allow_same_company', locations: [...members].sort((a, b) => a.locationId.localeCompare(b.locationId)).map(row => ({ locationId: row.locationId, pin: row.pin })) };
      return (await regions.apply(actor, 'activate', (await regions.apply(actor, 'create', null, definition)).receipt)).receipt;
    }
    const broad = await region(owner, [busy, shared]), narrow = await region(owner, [shared]), empty = await region(owner, [], 'Known empty region');
    const foreignLocation = await f.location(foreign, 'Private B location'); const foreignRegion = await region(foreign, [foreignLocation], 'Private B region must not leak');
    const learning = await createStoredLearningEvaluation(f, owner, { projectSources: 2 });
    const runtime = resolveBrowserRuntime(engine); browser = await runtime.browserType.launch({ headless: true, executablePath: runtime.executablePath, timeout: 20000 });
    async function context(actor, viewport = { width: 1280, height: 900 }, theme = 'light') {
      const value = await browser.newContext({ viewport, colorScheme: theme }); contexts.push(value);
      await value.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin !== f.origin) { blocked.add(url.origin); return route.abort(); } return route.continue(); });
      if (actor) await cookies(value, actor); return value;
    }
    async function cookies(ctx, actor) { await ctx.clearCookies(); await ctx.addCookies(actor.session.headers.Cookie.split('; ').map(part => { const at = part.indexOf('='); return { name: part.slice(0, at), value: decodeURIComponent(part.slice(at + 1)), url: f.origin }; })); }
    async function pageFor(ctx) { const page = await ctx.newPage(); page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(10000); return page; }
    async function ready(page) { await page.waitForFunction(() => document.getElementById('regionalStatus')?.textContent === 'Choose exact current regions and intervals, then compare.'); }
    async function query(page, left = narrow, right = narrow, estimate = '') {
      const fromInclusive = iso(Date.now() - 86400000), untilExclusive = iso(Date.now() - 1000);
      for (const [side, head] of [['Left comparison', left], ['Right comparison', right]]) {
        const group = page.getByRole('group', { name: side, exact: true });
        for (const check of await group.locator('input[type=checkbox]:checked').all()) await check.uncheck();
        await group.locator('input[type=checkbox][value="' + head.regionId + '"]').check();
        await group.getByLabel('From, inclusive (UTC, six fractional digits)', { exact: true }).fill(fromInclusive);
        await group.getByLabel('Until, exclusive (UTC, six fractional digits)', { exact: true }).fill(untilExclusive);
      }
      await page.getByLabel('Up to two exact authorized estimate UUIDs, separated by a comma', { exact: true }).fill(estimate);
      await page.getByRole('button', { name: 'Compare current evidence', exact: true }).click();
      await page.waitForFunction(() => document.getElementById('regionalStatus')?.textContent.startsWith('Comparison observed.'));
      assert(await page.locator('#regionalResults').isVisible());
    }
    async function contrast(page, name, selector) {
      const target = page.locator(selector).first(); assert(await target.isVisible() && await target.isEnabled());
      for (const state of ['normal', 'hover', 'keyboard-focus']) {
        if (state === 'normal') await page.mouse.move(0, 0); if (state === 'hover') await target.hover();
        if (state === 'keyboard-focus') { await target.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab'); assert(await target.evaluate(element => element === document.activeElement)); }
        const value = await target.evaluate(element => {
          const rgba = value => { const row = value.match(/[\d.]+/g)?.map(Number); return row?.length >= 3 ? [row[0], row[1], row[2], row[3] === undefined ? 1 : row[3]] : [0, 0, 0, 0]; };
          const blend = (front, back) => front.slice(0, 3).map((n, i) => n * front[3] + back[i] * (1 - front[3]));
          const chain = []; for (let current = element; current; current = current.parentElement) chain.unshift(current);
          let background = [255, 255, 255]; for (const item of chain) background = blend(rgba(getComputedStyle(item).backgroundColor), background);
          const style = getComputedStyle(element), foreground = blend(rgba(style.color), background), light = rgb => rgb.map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4).reduce((s, n, i) => s + n * [.2126, .7152, .0722][i], 0);
          const fg = light(foreground), bg = light(background), outline = light(blend(rgba(style.outlineColor), background));
          return { ratio: (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05), outlineRatio: (Math.max(outline, bg) + .05) / (Math.min(outline, bg) + .05), focusVisible: element.matches(':focus-visible'), outlineWidth: style.outlineWidth, outlineStyle: style.outlineStyle };
        }); measurements.push({ name, selector, state, ...value }); assert(value.ratio >= 4.5, name + '/' + state + ' text contrast ' + value.ratio);
        if (state === 'keyboard-focus') assert(value.focusVisible && parseFloat(value.outlineWidth) >= 2 && value.outlineStyle !== 'none' && value.outlineRatio >= 3, name + ' focus contrast');
      }
    }
    async function shot(page, name) { const file = name + '.png'; await page.screenshot({ path: path.join(output, file), fullPage: true }); screenshots.push(file); }
    for (const theme of ['light', 'dark']) for (const size of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
      const name = size.name + '-' + theme, ctx = await context(owner, { width: size.width, height: size.height }, theme), page = await pageFor(ctx);
      await page.goto(f.origin + '/dashboard/regional'); await ready(page); assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await page.locator('#northstar-location-context').count(), 0);
      const labels = await page.getByRole('group', { name: 'Left comparison', exact: true }).locator('label.rw-check').allTextContents(); assert(labels.some(value => value.includes(broad.regionId))); assert(labels.some(value => value.includes(narrow.regionId))); assert(!labels.some(value => value.includes(foreignRegion.regionId)));
      await contrast(page, name + '-refresh', '#regionalRefresh'); await contrast(page, name + '-settings', '#regionalSettingsLink');
      await page.getByRole('button', { name: 'Compare current evidence', exact: true }).click();
      await page.waitForFunction(() => document.getElementById('regionalStatus')?.textContent.startsWith('Check the exact region selections'));
      assert(await page.locator('#regionalStatus').evaluate(element => element === document.activeElement)); assert(await page.locator('#regionalFilters').isVisible()); record(name + ' native invalid-filter submission announces/focuses error and retains authorized choices');
      for (let cycle = 0; cycle < 3; cycle++) { await query(page); assert((await page.locator('#regionalResults').innerText()).includes('2 records')); }
      record(name + ' three native edit/compare cycles preserve complete results and duplicate-name full references');
      await query(page, broad, narrow, learning.estimateId); const text = await page.locator('#regionalResults').innerText(); assert(text.includes('Partial · at least')); assert(text.includes('unscanned; budget 200')); assert(text.includes('insufficient')); assert(text.includes('conflicting evidence')); assert(!text.includes('Private B region'));
      await contrast(page, name + '-submit', '#regionalFilters button[type=submit]'); await contrast(page, name + '-handoff', '#regionalResults a[href*="location-review="]'); await shot(page, name + '-partial-learning'); record(name + ' real persisted200-record partial and genuine required-overlap owning learning render honestly');
      await query(page, empty, empty); assert((await page.locator('#regionalResults').innerText()).includes('0 records')); record(name + ' active empty mapping remains complete zero');
      await query(page); await page.getByRole('button', { name: 'Read this location in both windows', exact: true }).click(); await page.waitForFunction(() => document.querySelector('#regionalResults')?.textContent.includes('Location lifecycle drilldown · available'));
      assert((await page.locator('#regionalResults').innerText()).includes('left: inside · right: inside')); await shot(page, name + '-drilldown');
      await page.getByRole('link', { name: 'Open current location review in Settings', exact: true }).click(); await page.getByRole('button', { name: 'Review requested location', exact: true }).click(); await page.waitForFunction(() => document.querySelector('.location-context-selected')?.textContent.includes('Registered location:'));
      assert((await page.locator('.location-context-selected').innerText()).includes('Actual native source')); record(name + ' real current location handoff requires destination confirmation and canonical resolve');
      await contrast(page, name + '-settings-entry', '#regionalWorkspaceLink'); await page.locator('#regionalWorkspaceLink').click(); await ready(page);
      await page.locator('#regionalPermissionsLink').click(); await page.waitForFunction(() => document.getElementById('permissionsStatus')?.textContent.startsWith('Current evidence loaded.'));
      await contrast(page, name + '-permissions-entry', '#permissionsRegionalLink'); await page.locator('#permissionsRegionalLink').click(); await ready(page);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)); record(name + ' real Settings/Permissions entry journeys and narrow layout');
    }
    for (const actor of [member, viewer]) {
      const page = await pageFor(await context(actor)); await page.goto(f.origin + '/dashboard/regional'); await page.waitForFunction(() => document.getElementById('regionalStatus')?.textContent.startsWith('Access denied'));
      assert(await page.locator('#regionalFilters').isHidden()); assert(!(await page.locator('main').innerText()).includes(broad.regionId)); record(actor.role + ' denied with no region/count disclosure');
    }
    const currentCtx = await context(admin), current = await pageFor(currentCtx); await current.goto(f.origin + '/dashboard/regional'); await ready(current); await query(current);
    await cookies(currentCtx, foreign); await current.waitForFunction(() => document.getElementById('regionalStatus')?.textContent.startsWith('Evidence cleared.'));
    assert(!(await current.locator('main').innerText()).includes(narrow.regionId)); await current.locator('#regionalRefresh').click(); await ready(current); assert((await current.locator('#regionalFilters').innerText()).includes(foreignRegion.regionId)); record('genuine cross-company cookie replacement plus actual Refresh adopts only new current company');
    await currentCtx.route('**/api/enterprise/regions', route => route.abort()); await current.locator('#regionalRefresh').click(); await current.waitForFunction(() => document.getElementById('regionalStatus')?.textContent.startsWith('Current evidence could not be verified.'));
    assert(await current.locator('#regionalFilters').isHidden()); await currentCtx.unroute('**/api/enterprise/regions'); await current.locator('#regionalRefresh').click(); await ready(current); record('controlled browser network abort clears evidence and genuine restored HTTP recovers');
    const destinationCtx = await context(owner), destination = await pageFor(destinationCtx), resolves = [];
    destination.on('request', request => { if (new URL(request.url()).pathname === '/api/enterprise/context/resolve-canonical') resolves.push(request.method()); });
    const intent = (company, location, revision) => '#location-review=' + encodeURIComponent([company, location, revision.id, revision.revision, revision.digest].join(':'));
    const unknownId = crypto.randomUUID(), fragments = [intent(foreign.organizationId, foreignLocation.locationId, foreignLocation.pin), intent(owner.organizationId, unknownId, shared.pin), intent(owner.organizationId, shared.locationId, { ...shared.pin, digest: 'f'.repeat(64) }), '#location-review=%ZZ'];
    for (const fragment of fragments) {
      await destination.goto(f.origin + '/dashboard/settings' + fragment);
      await destination.waitForFunction(() => document.querySelector('.location-context-handoff')?.textContent.includes('cannot be verified'));
      const text = await destination.locator('.location-context-handoff').innerText();
      assert(!text.includes(foreign.organizationId) && !text.includes(foreignLocation.locationId) && !text.includes(unknownId));
      assert.equal(await destination.getByRole('button', { name: 'Review requested location', exact: true }).count(), 0);
    }
    assert.deepEqual(resolves, []); record('foreign/unknown/stale/malformed Settings intents fail generically with zero resolve POSTs');
    let observed, releaseDelivery, completedDelivery, held = true;
    const seen = new Promise(resolve => { observed = resolve; }), delivery = new Promise(resolve => { releaseDelivery = resolve; }), settledDelivery = new Promise(resolve => { completedDelivery = resolve; });
    await destinationCtx.route('**/api/enterprise/context', async route => {
      if (!held) return route.continue(); held = false;
      try { const response = await route.fetch(); assert.equal(response.status(), 200); const body = await response.body(); assert.equal(JSON.parse(body.toString('utf8')).success, true); observed(); await delivery; await route.fulfill({ response, body }); }
      catch (error) { if (!/closed|cancel|abort|invalid|intercept/i.test(error.message)) throw error; }
      finally { completedDelivery(); }
    });
    try {
      await destination.goto(f.origin + '/dashboard/settings' + intent(owner.organizationId, shared.locationId, shared.pin));
      await Promise.race([seen, new Promise((_, reject) => setTimeout(() => reject(new Error('Actual destination response was not observed')), 1500))]);
      await destination.evaluate(fragment => { location.hash = fragment; }, fragments[0]);
      await destination.waitForFunction(() => document.querySelector('.location-context-handoff')?.textContent.includes('cannot be verified'));
      releaseDelivery(); await Promise.race([settledDelivery, new Promise((_, reject) => setTimeout(() => reject(new Error('Held actual response delivery did not settle')), 1500))]);
      assert.equal(await destination.getByRole('button', { name: 'Review requested location', exact: true }).count(), 0); assert.deepEqual(resolves, []);
      record('controlled delayed delivery of unchanged real destination response cannot revive prior intent after actual hashchange');
    } finally { releaseDelivery(); await destinationCtx.unroute('**/api/enterprise/context'); }
    const demoPaths = ['/demo/regional', '/demo/regional/', '/DEMO/regional', '/demo/Regional', '/DEMO/REGIONAL/', '/demo/regional?from=private#location-review=unknown'];
    const rejected = ['/%64emo/regional', '/demo%2fregional', '/demo-region/regional', '/demonstration/regional'];
    for (const actor of [null, owner]) for (const pathValue of [...demoPaths, ...rejected]) {
      const ctx = await context(actor), page = await pageFor(ctx), privateRequests = [];
      page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/') || ['/js/auth-session.js', '/js/nav-component.js'].includes(url.pathname)) privateRequests.push(url.pathname); });
      const response = await page.goto(f.origin + pathValue); if (demoPaths.includes(pathValue)) { assert.equal(response.status(), 200); await page.waitForFunction(() => document.getElementById('regionalStatus')?.textContent.includes('isolated demo')); assert(await page.locator('#regionalFilters').isHidden()); assert.equal(await page.locator('input,select,form,.sidebar').count(), 0); assert.equal(await page.locator('#regionalSettingsLink').getAttribute('href'), '/demo/settings'); }
      else assert.equal(response.status(), 404);
      assert.deepEqual(privateRequests, []); assert(!(await page.locator('body').innerText()).includes(owner.organizationId)); aliases.push({ path: pathValue, paidCookies: !!actor, status: response.status(), privateRequests: 0 });
    }
    assert.deepEqual(errors, []); assert.deepEqual(f.outbound, []); passed = true;
  } finally {
    const cleanup = [], finish = async work => { try { await work(); } catch (error) { cleanup.push({ name: error.name, code: error.code || null }); } };
    for (const context of contexts) await finish(() => context.close()); const version = browser?.version() || 'unavailable'; if (browser) await finish(() => browser.close()); if (f) await finish(() => f.close());
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ source, writerOnly: true, fictionalOnly: true, engine, version, actualCanonicalHttpAndRestrictedPostgres: true, genuineIssuedCookies: true, controlledBrowserAbortCases: 1, controlledUnchangedResponseDeliveryHolds: 1, controlledHashChanges: 1, fabricatedResponseBodies: false, checks, measurements, screenshots, aliases, pageErrors: errors, blockedNonLoopbackOrigins: [...blocked], contextsClosed: contexts.length, cleanupFailures: cleanup, founderApproval: false, physicalDeviceOrManualAT: false, passed: passed && !cleanup.length }, null, 2) + '\n', { flag: 'wx' });
    if (cleanup.length) throw new Error('Every regional browser cleanup stage attempted; see immutable report');
  }
}
module.exports = { runRegionalWorkspaceBrowser };
