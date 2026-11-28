'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { provisionDurableSession } = require('../helpers/account-session-fixture');
const { resolveBrowserRuntime } = require('../helpers/playwright-runtime');
const output = process.env.NORTHSTAR_M29_BROWSER_OUTPUT;
const engine = process.env.NORTHSTAR_M29_BROWSER_ENGINE === 'webkit' ? 'webkit' : 'chrome';
assert(output && !fs.existsSync(output), 'Supply a new fictional evidence output directory');
fs.mkdirSync(output, { recursive: true });
const checks = [], screenshots = [], contrastChecks = [], blockedExternalOrigins = new Set(), errors = [];
let cancelledControlledRoutes = 0;
const record = name => { checks.push(name); process.stdout.write('PASS ' + name + '\n'); };
const pendingReleases = new Set();
const deferred = () => { let finish; const promise = new Promise(done => { finish = done; }); const resolve = value => { pendingReleases.delete(resolve); finish(value); }; pendingReleases.add(resolve); return { promise, resolve }; };
async function bounded(promise, label) { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Browser fixture observation deadline: ' + label)), 5000); })]); } finally { clearTimeout(timer); } }
const viewports = [
  { name: 'desktop-light', width: 1280, height: 900, colorScheme: 'light' },
  { name: 'mobile-light', width: 390, height: 844, colorScheme: 'light', mobile: true },
  { name: 'desktop-dark', width: 1280, height: 900, colorScheme: 'dark' },
  { name: 'mobile-dark', width: 390, height: 844, colorScheme: 'dark', mobile: true },
];
async function main() {
  let fixture, browser;
  try {
    fixture = await createEnterpriseUiFixture();
    const runtime = resolveBrowserRuntime(engine);
    browser = await runtime.browserType.launch({ headless: true, executablePath: runtime.executablePath, timeout: 20000 });
    const version = browser.version();
    async function cookies(context, actor) {
      await context.addCookies(Object.entries(actor.session.cookies).map(([name, value]) => ({ name, value, url: fixture.origin, httpOnly: name === 'northstar_access', sameSite: 'Lax' })));
    }
    async function ready(page) { await page.waitForFunction(() => document.querySelector('#northstar-location-context')?.dataset.state === 'ready', null, { timeout: 15000 }); }
    async function selected(page) {
      try { await page.waitForFunction(() => ['selected', 'history-ready'].includes(document.querySelector('#northstar-location-context')?.dataset.state), null, { timeout: 15000 }); }
      catch (error) {
        const state = await page.evaluate(() => ({ phase: document.querySelector('#northstar-location-context')?.dataset.state, text: document.querySelector('#northstar-location-context')?.innerText, value: document.querySelector('#locationContextSelect')?.value, active: document.activeElement?.id }));
        fs.writeFileSync(path.join(output, 'selection-timeout.json'), JSON.stringify(state, null, 2) + '\n'); throw error;
      }
    }
    async function pointer(locator, viewport) { if (viewport.mobile) await locator.tap(); else await locator.click(); }
    async function checkContrast(page, viewport, mount) {
      assert.equal(await page.locator('html').getAttribute('data-theme'), viewport.colorScheme);
      const hoverAvailable = await page.evaluate(() => matchMedia('(hover: hover)').matches);
      assert.equal(hoverAvailable, !viewport.mobile);
      const region = page.locator('#northstar-location-context'), controls = region.locator('button:not(:disabled):visible, a:visible, select:not(:disabled):visible');
      let canonicalCaptured = false;
      for (let index = 0; index < await controls.count(); index++) {
        const control = controls.nth(index), name = await control.evaluate(node => node.getAttribute('aria-label') || node.textContent.trim() || node.id);
        const canonicalCapture = !canonicalCaptured && name.startsWith('Registered location · '), capture = mount === 'full-reference collision controls' && (name === 'Refresh locations' || canonicalCapture);
        for (const state of hoverAvailable ? ['normal', 'hover', 'focus'] : ['normal', 'focus']) {
          await page.mouse.move(0, 0); await control.evaluate(node => { node.blur(); node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); });
          if (state === 'hover') { await control.hover(); assert.equal(await control.evaluate(node => node.matches(':hover')), true); }
          if (state === 'focus') { await page.keyboard.press('Tab'); await control.focus(); assert.equal(await control.evaluate(node => node.matches(':focus-visible')), true); }
          await control.evaluate(node => node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
          const actual = await control.evaluate(node => {
            function rgba(value) {
              const values = value.match(/[\d.]+/g)?.map(Number); if (!values || ![3, 4].includes(values.length)) throw new Error('Unsupported computed color: ' + value);
              return [values[0], values[1], values[2], values.length === 4 ? values[3] : 1];
            }
            const mix = (top, bottom) => top.slice(0, 3).map((channel, index) => channel * top[3] + bottom[index] * (1 - top[3]));
            const luminance = rgb => rgb.map(value => { const s = value / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
            const ratio = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
            function backgrounds(element) {
              const layers = []; for (let current = element; current; current = current.parentElement) {
                const style = getComputedStyle(current); if (style.opacity !== '1') throw new Error('Unmeasured opacity layer');
                if (style.backgroundImage !== 'none') break;
                layers.push(rgba(style.backgroundColor)); if (layers.at(-1)[3] === 1) break;
              }
              // Bound unknown underlying paint (including ancestor gradients)
              // by black and white; never assume an unmeasured image is white.
              return [[0, 0, 0], [255, 255, 255]].map(base => layers.slice().reverse().reduce((color, layer) => mix(layer, color), base));
            }
            const style = getComputedStyle(node), samples = [node, ...node.querySelectorAll('*')].filter(element => [...element.childNodes].some(child => child.nodeType === 3 && child.textContent.trim()));
            if (!samples.length) samples.push(node);
            const text = samples.map(element => { const color = getComputedStyle(element).color; return { foreground: color, backgrounds: backgrounds(element), minimum: Math.min(...backgrounds(element).map(bg => ratio(mix(rgba(color), bg), bg))) }; });
            const outline = { style: style.outlineStyle, width: parseFloat(style.outlineWidth), color: style.outlineColor, minimum: Math.min(...backgrounds(node.parentElement).map(bg => ratio(mix(rgba(style.outlineColor), bg), bg))) };
            return { tag: node.tagName, background: style.backgroundColor, text, outline, border: { color: style.borderTopColor, minimum: Math.min(...backgrounds(node).map(bg => ratio(mix(rgba(style.borderTopColor), bg), bg))) }, underline: style.textDecorationLine };
          });
          contrastChecks.push({ viewport: viewport.name, theme: viewport.colorScheme, mount, name, hoverAvailable, state, actual });
          assert(actual.text.every(sample => sample.minimum >= 4.5), mount + '/' + viewport.name + '/' + name + '/' + state + ' text contrast');
          if (state === 'focus') assert(actual.outline.style !== 'none' && actual.outline.width >= 3 && actual.outline.minimum >= 3, 'visible contrasting focus outline');
          if (actual.tag === 'A') assert(actual.underline.includes('underline'), 'link remains visibly underlined');
          else assert(actual.border.minimum >= 3, 'control boundary contrast');
          if (capture) {
            const box = await control.boundingBox(), pad = 5, x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
            const screenshot = viewport.name + '-' + (canonicalCapture ? 'full-reference' : 'refresh') + '-' + state + '.png';
            await page.screenshot({ path: path.join(output, screenshot), clip: { x, y, width: Math.min(viewport.width - x, box.width + 2 * pad), height: Math.min(viewport.height - y, box.height + 2 * pad) }, animations: 'disabled' }); screenshots.push(screenshot);
          }
        }
        if (canonicalCapture) canonicalCaptured = true;
      }
      await page.mouse.move(0, 0); await page.evaluate(() => document.activeElement?.blur());
      record(viewport.name + ': ' + mount + ' actual normal/' + (hoverAvailable ? 'pointer-hover/' : 'touch-without-hover/') + 'keyboard-focus text, control-boundary and focus contrast');
    }
    async function releaseRoute(route, response) {
      try { await route.fulfill({ response }); }
      catch (error) { if (!/already handled|Target.*closed|aborted|cancelled/i.test(error.message)) throw error; cancelledControlledRoutes++; }
    }
    for (const viewport of viewports) {
      const suffix = crypto.randomBytes(3).toString('hex'), actor = await fixture.actor('Fictional local company ' + suffix), foreign = await fixture.actor('Foreign fictional company ' + suffix);
      const longLabel = ('North · 北 · 🌲 ' + '長い場所名 '.repeat(18)).trim();
      const first = await fixture.location(actor, longLabel), second = await fixture.location(actor, '<img src=x onerror=alert(1)> · registered');
      await fixture.location(foreign, 'FOREIGN_PRIVATE_SITE_' + suffix);
      const secondSession = await provisionDurableSession(fixture.owner, { organizationId: actor.organizationId, userId: actor.userId, role: 'owner' });
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, colorScheme: viewport.colorScheme, reducedMotion: 'reduce', isMobile: Boolean(viewport.mobile), hasTouch: Boolean(viewport.mobile), serviceWorkers: 'block' });
      try {
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.origin !== fixture.origin) { blockedExternalOrigins.add(url.origin); return route.abort(); }
          return route.continue();
        });
        await cookies(context, actor); const page = await context.newPage(); page.setDefaultTimeout(15000);
        page.on('pageerror', error => errors.push({ viewport: viewport.name, message: error.message }));
        await page.goto(fixture.origin + '/dashboard', { waitUntil: 'domcontentloaded' }); await ready(page);
        await pointer(page.getByRole('button', { name: 'Close quick start', exact: true }), viewport);
        let region = page.locator('#northstar-location-context');
        assert.equal(await region.locator('.location-context-selected').textContent(), '');
        assert((await region.innerText()).includes('Jobs, customers and financial records keep their existing scope.'));
        assert(!(await region.innerText()).includes('FOREIGN_PRIVATE_SITE_'));
        assert.equal(await region.locator('optgroup[label="Registered locations"] option').count(), 2);
        assert.equal(await region.locator('optgroup[label="Business Profile offices"] option').count(), 2);
        await checkContrast(page, viewport, 'Command Center');
        record(viewport.name + ': mounted actual Command Center, explicit distinct scope/no default/foreign disclosure');
        const select = region.getByLabel('Location to review', { exact: true });
        await select.focus(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter'); await selected(page);
        assert.equal(await select.evaluate(node => node === document.activeElement), true);
        assert((await region.locator('.location-context-selected').textContent()).startsWith('Registered location:'));
        await pointer(region.getByRole('button', { name: 'View location history', exact: true }), viewport);
        await page.waitForFunction(() => document.querySelector('#northstar-location-context')?.dataset.state === 'history-ready');
        assert.equal(await region.locator('.location-context-history li').count(), 2);
        assert.equal(await region.locator('h3').evaluate(node => node === document.activeElement), true);
        record(viewport.name + ': genuine keyboard native select, pointer/touch history, focus and actual SQL history');
        await pointer(region.getByRole('button', { name: 'Clear selection', exact: true }), viewport);
        assert.equal(await region.locator('.location-context-selected').textContent(), '');
        assert.equal(await region.locator('.location-context-history').isVisible(), false);
        await Promise.all([page.waitForURL(url => url.pathname === '/dashboard/settings'), pointer(region.getByRole('link', { name: 'Company settings', exact: true }), viewport)]); await ready(page);
        assert.equal(new URL(page.url()).pathname, '/dashboard/settings');
        await checkContrast(page, viewport, 'Settings');
        assert.equal(await region.locator('.location-context-selected').textContent(), '');
        const draft = page.locator('#companyName'); await draft.waitFor({ state: 'visible' });
        await page.waitForFunction(() => !document.getElementById('companyName').disabled);
        await draft.fill('Unrelated unsaved company draft ' + suffix);
        const dirtyBefore = await page.locator('#settingsDirtyStatus').textContent();
        const options = await select.locator('option').evaluateAll(nodes => nodes.map(node => ({ value: node.value, text: node.textContent })));
        const value = options.find(option => option.text === longLabel).value;
        await select.selectOption(value); await selected(page);
        assert((await region.locator('.location-context-selected').textContent()).includes(longLabel));
        assert.equal(await draft.inputValue(), 'Unrelated unsaved company draft ' + suffix);
        assert.equal(await page.locator('#settingsDirtyStatus').textContent(), dirtyBefore);
        assert.equal(await region.locator('img').count(), 0);
        const before = await region.boundingBox(); assert(before && before.x >= -1 && before.x + before.width <= viewport.width + 1);
        await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
        const titleBox = await region.locator('h2').boundingBox(), fixedHeader = await page.locator('.mobile-header').boundingBox();
        if (viewport.mobile) assert(titleBox && fixedHeader && titleBox.y >= fixedHeader.y + fixedHeader.height);
        const screenshot = viewport.name + '.png'; await page.screenshot({ path: path.join(output, screenshot), animations: 'disabled' }); screenshots.push(screenshot);
        record(viewport.name + ': actual Settings navigation, long/unicode rendering, unchanged unrelated draft and contained layout');

        const held = deferred(), entered = deferred(), finished = deferred();
        await page.route('**/api/enterprise/locations/*/history', async route => {
          const response = await route.fetch(); entered.resolve(); await held.promise; await releaseRoute(route, response); finished.resolve();
        }, { times: 1 });
        await pointer(region.getByRole('button', { name: 'View location history', exact: true }), viewport); await bounded(entered.promise, 'history reached');
        assert.equal(await region.locator('.location-context-selected').textContent(), '');
        await pointer(region.getByRole('button', { name: 'Clear selection', exact: true }), viewport); held.resolve();
        await bounded(finished.promise, 'history released'); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await region.locator('.location-context-selected').textContent(), ''); assert.equal(await region.locator('.location-context-history').isVisible(), false);
        assert.equal(await draft.inputValue(), 'Unrelated unsaved company draft ' + suffix);
        record(viewport.name + ': real delayed history transport/reset never restores cached scope or edits draft');

        await page.route('**/api/enterprise/context', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"success":false}' }), { times: 1 });
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport);
        await page.waitForFunction(() => document.querySelector('#northstar-location-context')?.dataset.state === 'unavailable');
        assert.equal(await select.locator('option').count(), 1); assert.equal(await region.locator('.location-context-selected').textContent(), '');
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await ready(page);
        assert.equal(await draft.inputValue(), 'Unrelated unsaved company draft ' + suffix);
        record(viewport.name + ': controlled browser outage/cleared values/explicit recovery preserves draft');

        const accountHeld = deferred(), accountEntered = deferred(), accountFinished = deferred();
        await page.route('**/api/auth/me', async route => { const response = await route.fetch(); accountEntered.resolve(); await accountHeld.promise; await releaseRoute(route, response); accountFinished.resolve(); }, { times: 1 });
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await bounded(accountEntered.promise, 'account reached');
        await pointer(region.getByRole('button', { name: 'Clear selection', exact: true }), viewport); accountHeld.resolve(); await bounded(accountFinished.promise, 'account released');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await region.getAttribute('data-state'), 'idle'); assert.equal(await select.locator('option').count(), 1);
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await ready(page);
        record(viewport.name + ': reset cancels the outer account-response continuation as well as context bodies');

        const lifecycleHeld = deferred(), lifecycleEntered = deferred(), lifecycleFinished = deferred();
        await page.route('**/api/enterprise/context', async route => { const response = await route.fetch(); lifecycleEntered.resolve(); await lifecycleHeld.promise; await releaseRoute(route, response); lifecycleFinished.resolve(); }, { times: 1 });
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await bounded(lifecycleEntered.promise, 'lifecycle body reached');
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        lifecycleHeld.resolve(); await bounded(lifecycleFinished.promise, 'lifecycle body released'); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await region.getAttribute('data-state'), 'idle'); assert.equal(await select.locator('option').count(), 1);
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))); await ready(page);
        await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
        assert.equal(await region.getAttribute('data-state'), 'idle');
        await page.evaluate(() => { delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); }); await ready(page);
        assert.equal(await region.locator('.location-context-selected').textContent(), '');
        record(viewport.name + ': controlled bfcache/visibility events deny delayed bodies and require fresh foreground context');

        const oldBody = deferred(), oldEntered = deferred();
        await page.route('**/api/enterprise/context', async route => { const response = await route.fetch(); oldEntered.resolve(); await oldBody.promise; await releaseRoute(route, response); }, { times: 1 });
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await bounded(oldEntered.promise, 'old session body reached');
        await cookies(context, { ...actor, session: secondSession }); oldBody.resolve();
        await page.waitForFunction(() => document.querySelector('#northstar-location-context')?.dataset.state === 'unavailable');
        assert.equal(await select.locator('option').count(), 1); assert.equal(await region.locator('.location-context-selected').textContent(), '');
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await ready(page);
        record(viewport.name + ': actual same-actor second session/CSRF swap denies delayed body without account event');
        const htmlSafeValue = (await select.locator('option').evaluateAll(nodes => nodes.map(node => ({ value: node.value, text: node.textContent })))).find(option => option.text.includes('<img src=x')).value;
        await select.selectOption(htmlSafeValue); await selected(page); assert.equal(await region.locator('img').count(), 0);
        assert((await region.locator('.location-context-selected').textContent()).includes('<img src=x'));
        await fixture.owner.query("UPDATE public.organization_memberships SET status='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
        await pointer(region.getByRole('button', { name: 'View location history', exact: true }), viewport);
        await page.waitForFunction(() => document.querySelector('#northstar-location-context')?.dataset.state === 'denied');
        assert.equal(await region.locator('.location-context-selected').textContent(), ''); assert.equal(await region.locator('.location-context-history').isVisible(), false);
        await fixture.owner.query("UPDATE public.organization_memberships SET status='active',revoked_at=NULL,updated_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
        await pointer(region.getByRole('button', { name: 'Refresh locations', exact: true }), viewport); await ready(page);
        record(viewport.name + ': safe literal labels and actual SQL revocation/denial/explicit recovery');
        const stored = await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]);
        assert(!stored.some(value => value.includes(first.locationId) || value.includes(second.locationId)));
        // Exercise the ordinary mounted navigation with explicit user consent to
        // leave the unrelated unsaved draft; no selector initiates this handoff.
        page.once('dialog', dialog => dialog.accept());
        await Promise.all([page.waitForURL(url => url.pathname === '/dashboard/business-profile'), pointer(region.getByRole('link', { name: 'Business Profile offices', exact: true }), viewport)]); await ready(page);
        assert.equal(new URL(page.url()).pathname, '/dashboard/business-profile'); assert.equal(await region.locator('.location-context-selected').textContent(), '');
        await checkContrast(page, viewport, 'Business Profile');
        record(viewport.name + ': actual Business Profile navigation resets page-local review without persisted preference');
      } finally { pendingReleases.forEach(release => release()); await context.close(); }
    }
    // Real duplicate-name declarations and reference collisions: no response,
    // repository or SQL mocks. Each viewport gets an isolated fictional actor.
    for (const viewport of viewports) {
      const keys = ['OfficeAA.middle-one.ZZZZZZZZ', 'OfficeAA.middle-two.ZZZZZZZZ'];
      const actor = await fixture.actor('Fictional duplicate-name workspace', { offices: [...keys.map(id => ({ id, name: 'Headquarters' })), { id: 'Office.CafeA', name: 'Café office' }, { id: 'Office.CafeB', name: 'Cafe\u0301  office' }] });
      const north = await fixture.location(actor, 'Shared registered name', '1 Fictional North Street'), south = await fixture.location(actor, 'Shared registered name', '99 Fictional South Street');
      const prefix = crypto.randomUUID().slice(0, 8), collisionIds = [prefix + '-1111-4000-8000-000000001111', prefix + '-2222-4000-8000-000000001111'];
      const longName = ('Same long registered name · 北 🌲 ' + '長い名前 '.repeat(18)).trim();
      for (const id of collisionIds) await fixture.location(actor, longName, null, id);
      await fixture.location(actor, 'Ordinary unique registered name');
      const before = (await fixture.owner.query('SELECT count(*)::INTEGER AS count FROM public.canonical_enterprise_location_revisions_v1 WHERE organization_id=$1', [actor.organizationId])).rows[0].count;
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, colorScheme: viewport.colorScheme, reducedMotion: 'reduce', isMobile: Boolean(viewport.mobile), hasTouch: Boolean(viewport.mobile), serviceWorkers: 'block' });
      try {
        await context.route('**/*', route => new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort());
        await cookies(context, actor); const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push({ viewport: viewport.name + '-duplicates', message: error.message }));
        await page.goto(fixture.origin + '/dashboard', { waitUntil: 'domcontentloaded' }); await ready(page);
        await pointer(page.getByRole('button', { name: 'Close quick start', exact: true }), viewport);
        const region = page.locator('#northstar-location-context'), select = region.getByLabel('Location to review', { exact: true });
        await checkContrast(page, viewport, 'full-reference collision controls');
        async function options(group) { return select.locator('optgroup[label="' + group + '"] option').evaluateAll(nodes => nodes.map(node => ({ value: node.value, text: node.textContent }))); }
        const registered = await options('Registered locations'), duplicateOptions = registered.filter(row => row.text.endsWith(' · Shared registered name'));
        assert.equal(duplicateOptions.length, 2); assert.equal(new Set(duplicateOptions.map(row => row.text)).size, 2);
        for (const receipt of [north, south]) {
          const option = duplicateOptions.find(row => row.text.startsWith(receipt.locationId.slice(0, 8) + '…' + receipt.locationId.slice(-8)));
          assert(option); const resolved = page.waitForRequest(request => request.url().endsWith('/api/enterprise/context/resolve-canonical') && request.method() === 'POST');
          await select.selectOption(option.value); assert.equal((await resolved).postDataJSON().location.reference.id, receipt.locationId); await selected(page);
          assert.equal(await region.locator('.location-context-selected').textContent(), 'Registered location: ' + option.text);
          assert.equal(await region.locator('p.location-context-reference').textContent(), 'Full reference: ' + receipt.locationId);
          const actual = await fixture.json(actor, '/api/enterprise/locations/' + receipt.locationId + '/history');
          assert.equal(actual.body.data.history[0].address, receipt === north ? '1 Fictional North Street' : '99 Fictional South Street');
        }
        record(viewport.name + ': actual same-name/different-address registered choices and selected scope distinguish exact API UUIDs');
        assert(registered.some(row => row.text === 'Ordinary unique registered name'));
        for (let index = 0; index < collisionIds.length; index++) {
          const id = collisionIds[index], button = region.getByRole('button', { name: 'Registered location · ' + id + ' ' + longName, exact: true });
          await button.scrollIntoViewIfNeeded(); assert.equal(await button.isVisible(), true);
          const box = await button.boundingBox(); assert(box && box.width <= viewport.width && box.x >= -1 && box.x + box.width <= viewport.width + 1);
          assert.equal(await button.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
          assert.equal(await button.locator('span').first().textContent(), 'Registered location · ' + id);
          if (index) { await button.focus(); await page.keyboard.press('Enter'); } else await pointer(button, viewport);
          await selected(page); assert.equal(await select.evaluate(node => node === document.activeElement), true);
          assert.equal(await region.locator('.location-context-selected').textContent(), 'Registered location: ' + id + ' · ' + longName);
        }
        record(viewport.name + ': colliding UUID abbreviations fall back to visible wrapped full-reference native buttons with pointer/keyboard/focus');
        const legacy = await options('Business Profile offices');
        assert.equal(legacy.filter(row => row.text.endsWith(' · Headquarters')).length, 3);
        for (const key of keys) {
          const button = region.getByRole('button', { name: 'Profile office · ' + key + ' Headquarters', exact: true });
          await button.scrollIntoViewIfNeeded(); assert.equal(await button.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
          const resolved = page.waitForRequest(request => request.url().endsWith('/api/enterprise/context/resolve') && request.method() === 'POST');
          await pointer(button, viewport); assert.equal((await resolved).postDataJSON().location.locationKey, key); await selected(page);
          assert.equal(await region.locator('.location-context-selected').textContent(), 'Profile office reference: ' + key + ' · Headquarters');
        }
        const equivalent = legacy.filter(row => /Office\.Cafe[AB] · /.test(row.text)); assert.equal(equivalent.length, 2); assert.equal(new Set(equivalent.map(row => row.text)).size, 2);
        for (const option of equivalent) { await select.selectOption(option.value); await selected(page); assert.equal(await region.locator('.location-context-selected').textContent(), 'Profile office reference: ' + option.text); }
        record(viewport.name + ': permitted duplicate office names and NFC/whitespace-equivalent names retain distinct raw legacy keys and labels');
        const screenshot = viewport.name + '-duplicate-reference.png'; await region.scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(output, screenshot), animations: 'disabled' }); screenshots.push(screenshot);
        await pointer(region.getByRole('button', { name: 'Clear selection', exact: true }), viewport);
        assert.equal(await region.locator('.location-context-selected').textContent(), ''); assert.equal(await region.locator('p.location-context-reference').textContent(), '');
        const after = (await fixture.owner.query('SELECT count(*)::INTEGER AS count FROM public.canonical_enterprise_location_revisions_v1 WHERE organization_id=$1', [actor.organizationId])).rows[0].count;
        assert.equal(after, before); record(viewport.name + ': unique ordinary name unchanged, duplicate review clears fully and appends no lifecycle history');
      } finally { await context.close(); }
    }
    // Empty state and loader recovery use additional isolated real accounts.
    const empty = await fixture.actor('Fictional empty registered workspace'), context = await browser.newContext();
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort());
      await cookies(context, empty); const page = await context.newPage();
      await page.route('**/js/location-context.js?*', route => route.abort(), { times: 1 });
      await page.goto(fixture.origin + '/dashboard', { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Close quick start', exact: true }).click();
      const retry = page.getByRole('button', { name: 'Retry location context', exact: true }); await retry.waitFor({ state: 'visible' }); await retry.click(); await ready(page);
      assert((await page.locator('#northstar-location-context').innerText()).includes('No active registered locations.'));
      assert.equal(await page.locator('#locationContextSelect optgroup[label="Registered locations"]').count(), 0);
      record('loader error explicit retry and actual empty registered scope retain separate office references');
      await page.addScriptTag({ url: fixture.origin + '/js/location-context.js?v=late-duplicate-module' });
      assert.equal(await page.evaluate(() => Boolean(window.NorthStarLocationContext.mount({ activePage: 'command-center' }))), true);
      assert.equal(await page.locator('#northstar-location-context').count(), 1); assert.equal(await page.locator('#locationContextSelect').count(), 1);
      record('late duplicate real module response reuses one document instance without extra controls or listeners');
      for (const mode of ['headers', 'body']) {
        const fault = fixture.transportFault('/api/enterprise/context', mode);
        try {
          const started = Date.now();
          await page.locator('#northstar-location-context').getByRole('button', { name: 'Refresh locations', exact: true }).click(); await bounded(fault.seen, 'never-' + mode + ' reached');
          await page.waitForFunction(() => document.querySelector('#northstar-location-context')?.dataset.state === 'unavailable', null, { timeout: 17000 });
          assert(Date.now() - started >= 11000 && Date.now() - started < 17000);
          await bounded(fault.closed, 'never-' + mode + ' native abort'); assert.equal(fault.aborted, true); assert.equal(await page.locator('#locationContextSelect option').count(), 1);
        } finally { fault.clear(); }
        await page.locator('#northstar-location-context').getByRole('button', { name: 'Refresh locations', exact: true }).click(); await ready(page);
        record('actual never-' + mode + ' loopback transport reaches production-default deadline, aborts and recovers');
      }
      await page.goto(fixture.origin + '/demo', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.documentElement.dataset.northstarNavigation === 'ready');
      assert.equal(await page.locator('#northstar-location-context,#northstar-location-context-startup').count(), 0);
      record('isolated demo navigation adds no paid enterprise selector or authority');
    } finally { pendingReleases.forEach(release => release()); await context.close(); }
    assert.deepEqual(fixture.outbound, []); assert.deepEqual(errors, []);
    const report = { engine, version, genuineBrowser: true, physicalDeviceOrSafariOrManualAt: false, founderApproval: false, fixture: 'actual disposable role-separated PostgreSQL/canonical HTTP with synthetic accounts; controlled delayed/failure/lifecycle and explicit never-headers/body loopback transport faults are separate browser evidence', requestDeadlineMs: 12000, cancelledControlledRoutes, checks, screenshots, contrastChecks, contrastThresholds: { text: 4.5, focusAndControlBoundary: 3, focusWidthPx: 3, paint: 'computed RGBA layers bounded over black/white behind unmeasured paint; no whole-product compliance claim' }, blockedExternalOrigins: [...blockedExternalOrigins], pageErrors: errors, serverOutboundAttempts: fixture.outbound, passed: true };
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ engine, checks: checks.length, screenshots: screenshots.length, passed: true }) + '\n');
  } catch (error) {
    fs.writeFileSync(path.join(output, 'failure.json'), JSON.stringify({ engine, passed: false, error: error.message, checks, contrastChecks, pageErrors: errors }, null, 2) + '\n'); throw error;
  } finally { if (browser) await browser.close(); if (fixture) await fixture.close(); }
}
module.exports = { run: main };
if (require.main === module) throw new Error('Run the environment-gated m29-part1e-location-context-browser.test.js through genuine Jest; direct server composition is unavailable.');
