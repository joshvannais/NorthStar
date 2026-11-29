'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createEnterpriseUiFixture } = require('../helpers/m29-enterprise-ui-fixture');
const { createNormalAccountClient } = require('../helpers/m29-part2f-account-client');
const { createDelegationClient } = require('../helpers/m29-part2d-delegation-client');
const { resolveBrowserRuntime } = require('../helpers/playwright-runtime');
const output = process.env.NORTHSTAR_M29_PART2G_BROWSER_OUTPUT, engine = process.env.NORTHSTAR_M29_BROWSER_ENGINE === 'webkit' ? 'webkit' : 'chrome';
assert(output && path.isAbsolute(output) && !fs.existsSync(output), 'Fresh explicit fictional browser output required'); fs.mkdirSync(output);
const checks = [], measurements = [], screenshots = [], pageErrors = [], demoVariants = [], blocked = new Set();
const record = name => { checks.push(name); process.stdout.write('PASS ' + name + '\n'); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function bounded(work, name) { let timer; try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Bounded browser observation not reached: ' + name)), 5000); })]); } finally { clearTimeout(timer); } }
async function run() {
  let f, browser, completed = false; const contexts = [], releases = [];
  try {
    f = await createEnterpriseUiFixture(); const accounts = createNormalAccountClient(f), d = createDelegationClient(f.json);
    const ownerRaw = await f.actor('Fictional permissions company'), foreignRaw = await f.actor('Foreign private company');
    const memberRaw = await f.actor('Fictional member', { organizationId: ownerRaw.organizationId, role: 'member' }), viewerRaw = await f.actor('Fictional viewer', { organizationId: ownerRaw.organizationId, role: 'viewer' }), adminRaw = await f.actor('Fictional admin', { organizationId: ownerRaw.organizationId, role: 'admin' });
    const issued = await Promise.all([ownerRaw, foreignRaw, memberRaw, viewerRaw, adminRaw].map(actor => accounts.login(actor))); issued.forEach(item => assert.equal(item.status, 200));
    const [owner, foreign, initialMember, viewer, admin] = issued.map(item => item.actor), sameName = ('Shared registered role · 北 🌲 ' + 'long name '.repeat(8)).trim(); let member = initialMember;
    async function roleFor(actor, name) { const made = await d.roleTransition(actor, 'create', crypto.randomUUID(), { id: null, revision: 0, digest: null }, { name, capabilityContract: 'northstar.enterprise.capability-contract.v1', requirements: require('../../src/enterprise/customRoleContract').catalogue() }); const reviewed = await d.roleTransition(actor, 'review', made.roleId, made.pin); return d.roleTransition(actor, 'activate', made.roleId, reviewed.pin); }
    const duplicate = [await roleFor(owner, sameName), await roleFor(owner, sameName)], foreignRole = await roleFor(foreign, 'FOREIGN_PRIVATE_ROLE_CANARY_2G');
    const governedLocation = await f.location(owner, 'Shared registered location · 北', '1 Fictional North'); await f.location(owner, 'Shared registered location · 北', '99 Fictional South');
    const approverLogin = await accounts.login(await f.actor('Fictional distinct approver', { organizationId: owner.organizationId, role: 'admin' })); assert.equal(approverLogin.status, 200); const approver = approverLogin.actor;
    const world = { owner, executor: admin, approvers: [approver], location: governedLocation, role: duplicate[0], assignments: { owner: await d.assign(owner, owner, duplicate[0]), executor: await d.assign(owner, admin, duplicate[0]), approvers: [await d.assign(owner, approver, duplicate[0])] } };
    const ticket = (await d.apply(owner, 'issue', null, await d.intent(world, { threshold: 1, change: { name: 'Distinct reviewed future rename' } }))).ticket;
    const runtime = resolveBrowserRuntime(engine); browser = await runtime.browserType.launch({ headless: true, executablePath: runtime.executablePath, timeout: 20000 });
    const version = browser.version();
    async function context(actor, viewport, theme) {
      const value = await browser.newContext({ viewport, colorScheme: theme }); contexts.push(value);
      await value.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin !== f.origin) { blocked.add(url.origin); return route.abort(); } return route.continue(); });
      if (actor) await cookies(value, actor); return value;
    }
    async function cookies(contextValue, actor) { const raw = actor.session.headers.Cookie.split('; ').map(part => { const at = part.indexOf('='); return { name: part.slice(0, at), value: decodeURIComponent(part.slice(at + 1)), url: f.origin, httpOnly: part.startsWith('northstar_access=') || part.startsWith('northstar_refresh='), sameSite: 'Lax' }; }); await contextValue.addCookies(raw); }
    async function pageFor(contextValue) {
      const page = await contextValue.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
      await page.addInitScript(() => {
        window.__permissionsNativeEvents = []; window.__permissionsNativeScroll = [];
        document.addEventListener('scroll', () => { const rows = window.__permissionsNativeScroll; rows.push({ time: performance.now(), y: scrollY }); if (rows.length > 120) rows.shift(); }, { passive: true, capture: true });
        for (const type of ['input', 'change', 'click', 'submit']) document.addEventListener(type, event => {
          const row = { type, time: performance.now(), y: scrollY, trusted: event.isTrusted, target: event.target.id || event.target.tagName, form: event.target.closest('form')?.getAttribute('aria-label'), before: document.getElementById('permissionsStatus')?.textContent };
          window.__permissionsNativeEvents.push(row); if (window.__permissionsNativeEvents.length > 80) window.__permissionsNativeEvents.shift();
          queueMicrotask(() => { row.after = document.getElementById('permissionsStatus')?.textContent; });
        }, true);
      }); return page;
    }
    async function ready(page) {
      try { await page.waitForFunction(() => document.getElementById('permissionsStatus')?.textContent.startsWith('Current evidence loaded.'), null, { timeout: 20000 }); }
      catch (error) {
        const diagnostic = await page.evaluate(() => ({ url: location.pathname, status: document.getElementById('permissionsStatus')?.textContent, account: document.getElementById('permissionsAccount')?.textContent, workspaceHidden: document.getElementById('permissionsWorkspace')?.hidden, currentRole: window.NorthStarAccountSession?.getAccount()?.membership?.role }));
        fs.writeFileSync(path.join(output, 'ready-failure-' + Date.now() + '.json'), JSON.stringify(diagnostic, null, 2) + '\n', { flag: 'wx' }); await shot(page, 'ready-failure-' + Date.now()); throw error;
      }
    }
    async function refresh(page) { await page.getByRole('button', { name: 'Refresh current evidence', exact: true }).click(); await ready(page); }
    async function preview(page, form) {
      await form.getByRole('button', { name: 'Review consequences', exact: true }).click();
      try { await page.getByRole('heading', { name: 'Review exact consequences', exact: true }).waitFor(); }
      catch (error) {
        const name = 'preview-failure-' + Date.now(), observation = await page.evaluate(() => ({ path: location.pathname, status: document.getElementById('permissionsStatus')?.textContent, reviewHidden: document.getElementById('permissionsReview')?.hidden, workspaceHidden: document.getElementById('permissionsWorkspace')?.hidden, active: document.activeElement?.id, events: window.__permissionsNativeEvents }));
        fs.writeFileSync(path.join(output, name + '.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' }); await shot(page, name); throw error;
      }
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'permissionsReviewHeading'); assert.equal(await page.getByRole('button', { name: 'Confirm reviewed change', exact: true }).isEnabled(), false);
    }
    async function commit(page) { await page.getByLabel('I reviewed the exact identities, scope, expiry and consequences above.', { exact: true }).check(); await page.getByRole('button', { name: 'Confirm reviewed change', exact: true }).click(); await page.getByRole('heading', { name: 'Change recorded', exact: true }).waitFor(); }
    async function shot(page, name) { const file = name + '.png'; await page.screenshot({ path: path.join(output, file), fullPage: true }); screenshots.push(file); }
    async function contrast(page, name, selector) {
      const target = page.locator(selector).first(); if (!await target.isVisible() || !await target.isEnabled()) return;
      for (const state of ['normal', 'hover', 'keyboard-focus']) {
        if (state === 'normal') await page.mouse.move(0, 0);
        if (state === 'hover') await target.hover();
        if (state === 'keyboard-focus') { await target.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab'); assert(await target.evaluate(element => element === document.activeElement), 'Native Tab/Shift+Tab must return to the measured control'); }
        const value = await target.evaluate(element => {
          const rgba = text => { const m = text.match(/[\d.]+/g)?.map(Number); return m?.length >= 3 ? [m[0], m[1], m[2], m[3] === undefined ? 1 : m[3]] : [0, 0, 0, 0]; };
          const blend = (front, back) => front.slice(0, 3).map((n, i) => n * front[3] + back[i] * (1 - front[3]));
          const chain = []; for (let current = element; current; current = current.parentElement) chain.unshift(current);
          let background = [255, 255, 255]; for (const current of chain) background = blend(rgba(getComputedStyle(current).backgroundColor), background);
          const style = getComputedStyle(element), foreground = blend(rgba(style.color), background);
          const light = rgb => rgb.map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4).reduce((s, n, i) => s + n * [.2126, .7152, .0722][i], 0);
          const fg = light(foreground), bg = light(background), outline = blend(rgba(style.outlineColor), background), ol = light(outline); return { foreground, background, ratio: (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05), outline, outlineRatio: (Math.max(ol, bg) + .05) / (Math.min(ol, bg) + .05), outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, focusVisible: element.matches(':focus-visible') };
        }); measurements.push({ name, selector, state, ...value }); assert(value.ratio >= 4.5, 'Actual text contrast below4.5: ' + name + '/' + state + ' ratio' + value.ratio);
        if (state === 'keyboard-focus') assert(value.focusVisible && parseFloat(value.outlineWidth) >= 2 && value.outlineStyle !== 'none' && value.outlineRatio >= 3, 'Visible native keyboard focus and3:1 outline contrast required');
      }
    }
    for (const theme of ['light', 'dark']) for (const size of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
      const name = size.name + '-' + theme, ctx = await context(owner, { width: size.width, height: size.height }, theme), page = await pageFor(ctx);
      if (name === 'desktop-light') {
        const entered = deferred(), release = deferred(); releases.push(release.resolve); let held = false;
        await page.route('**/api/auth/me', async route => { if (held) return route.continue(); held = true; const response = await route.fetch(); entered.resolve(); await release.promise; try { await route.fulfill({ response }); } catch (_) {} });
        await page.goto(f.origin + '/dashboard/permissions'); await bounded(entered.promise, 'initial genuine shared account response'); assert(await page.locator('#permissionsWorkspace').isHidden()); release.resolve(); await ready(page); await page.unroute('**/api/auth/me'); record('controlled delayed initial normal-account completion stays coherently loading then resolves without competing forced load');
      } else { await page.goto(f.origin + '/dashboard/permissions'); await ready(page); }
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior), 'auto');
      assert(!await page.locator('#permissionsWorkspace').innerText().then(text => text.includes('FOREIGN_PRIVATE_ROLE_CANARY_2G'))); assert(!await page.content().then(text => text.includes(foreignRole.roleId)));
      const roleForm = page.getByRole('form', { name: 'Role definition change', exact: true }), select = roleForm.getByLabel('Existing role (not needed for create)', { exact: true });
      const texts = await select.locator('option').allTextContents(); assert(texts.filter(text => text.includes(sameName)).length === 2); assert(new Set(texts).size === texts.length);
      for (const item of duplicate) { await select.selectOption(item.roleId); assert((await page.locator('#rolesSection > .pa-reference').innerText()).includes(item.roleId)); }
      await select.focus(); await page.keyboard.press('Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter'); assert(await select.inputValue()); record(name + ' genuine native selection, full duplicate IDs and foreign isolation');
      assert(await page.locator('#securitySection input[data-acting="true"]').isDisabled()); record(name + ' exact normally-issued acting session visibly disabled');
      for (const selector of ['#permissionsRefresh', '#permissionsSettingsLink', '#permissionsTeamLink', '.pa-sections a', '#rolesSection form button', '#rolesSection input[type="text"]', '#rolesSection select', '#rolesSection textarea']) await contrast(page, name, selector);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'No horizontal overflow on narrow long identifiers');
      await shot(page, name + '-overview'); record(name + ' light/dark normal/hover/native-focus computed contrast and responsive long labels');
      if (name === 'desktop-light') {
        await roleForm.getByLabel('Role action', { exact: true }).selectOption('create'); await roleForm.getByLabel('Custom definition name (create or revise)', { exact: true }).fill('Visible fictional draft <safe text>');
        await roleForm.locator('fieldset input[type="checkbox"]').first().check(); await roleForm.getByLabel('Reason for this reviewed change', { exact: true }).fill('Browser exact reviewed draft'); await preview(page, roleForm);
        assert((await page.locator('#permissionsReview').innerText()).includes('Visible fictional draft <safe text>')); assert.equal(await page.locator('#permissionsReview safe').count(), 0);
        await shot(page, 'owner-review'); await commit(page); record('actual pointer review/explicit confirmation creates one attributable role draft with safe text'); await refresh(page);
        const policy = page.getByRole('form', { name: 'Assurance policy change', exact: true }); await policy.getByLabel('Exact configured adapter ID', { exact: true }).fill('unconfigured.local'); await policy.getByLabel('Exact configured audience', { exact: true }).fill('fictional.local'); await policy.getByLabel('Reason for this reviewed change', { exact: true }).fill('OWNER_PRIVATE_POLICY_NOTE_2G_BROWSER'); await preview(page, policy); await commit(page); await refresh(page);
        assert((await page.locator('#policySection').innerText()).includes('adapter_unavailable')); record('actual reviewed policy remains explicitly adapter-unavailable with no fabricated provider assertion');
        const grant = page.getByRole('form', { name: 'Scoped assignment change', exact: true });
        await page.locator('#assignmentsSection').getByLabel('Exact company user ID', { exact: true }).fill(member.userId); await page.locator('#assignmentsSection').getByRole('button', { name: 'Load exact current subject', exact: true }).click(); await ready(page);
        await grant.getByLabel('Active custom role for a new grant', { exact: true }).selectOption(duplicate[0].roleId); await grant.getByLabel('New grant expiry (UTC, YYYY-MM-DDTHH:MM:SS.000Z)', { exact: true }).fill('2030-01-01T00:00:00.000Z');
        await grant.locator('fieldset').filter({ has: page.locator('legend', { hasText: 'Explicit subset' }) }).locator('input[type="checkbox"]').first().check(); await grant.getByLabel('Reason for this reviewed change', { exact: true }).fill('Read-only current member grant'); await preview(page, grant); await commit(page); await refresh(page); record('actual role-pinned member company-read assignment via current subject lookup and explicit native confirmation');
        const security = page.getByRole('form', { name: 'Security recovery change', exact: true });
        await security.locator('input[data-acting="false"]').first().check(); await security.getByLabel('Reason for this reviewed change', { exact: true }).fill('Explicit old fictional session revocation'); await preview(page, security); await commit(page); await refresh(page);
        assert.equal((await f.json(ownerRaw, '/api/enterprise/recovery/mine')).status, 401); assert.equal((await f.json(owner, '/api/enterprise/recovery/mine')).status, 200); record('native own-session revocation preserves acting access and genuinely denies selected old cookies');
        async function subjectInSecurity() { await page.locator('#securitySection').getByLabel('Exact company user ID', { exact: true }).fill(member.userId); await page.locator('#securitySection').getByRole('button', { name: 'Load exact current subject', exact: true }).click(); await ready(page); }
        await subjectInSecurity(); await security.getByLabel('Security action', { exact: true }).selectOption('revoke_membership'); await security.getByLabel('Reason for this reviewed change', { exact: true }).fill('Explicit non-owner revocation'); await preview(page, security); await commit(page); await refresh(page); assert.equal((await f.json(member, '/api/enterprise/recovery/mine')).status, 401);
        await subjectInSecurity(); await security.getByLabel('Security action', { exact: true }).selectOption('restore_membership'); await security.getByLabel('Reason for this reviewed change', { exact: true }).fill('Exact attributable same-role restoration'); await preview(page, security); await commit(page); await refresh(page);
        assert.equal((await f.json(member, '/api/enterprise/recovery/mine')).status, 401); const newMember = await accounts.login(member); assert.equal(newMember.status, 200); member = newMember.actor; record('native attributable revoke/restore keeps member role and old sessions unusable until a new normal login');
        const oldGrant = (await f.json(owner, '/api/enterprise/assignments')).body.data.assignments.find(item => item.grant.actorUserId === member.userId); assert(oldGrant);
        await grant.getByLabel('Assignment action', { exact: true }).selectOption('revoke'); await grant.getByLabel('Existing assignment to revoke', { exact: true }).selectOption(oldGrant.assignmentId); await grant.getByLabel('Reason for this reviewed change', { exact: true }).fill('Revoke old grant before new bounded replacement'); await preview(page, grant); await commit(page); await refresh(page);
        await subjectInSecurity(); await security.getByLabel('Security action', { exact: true }).selectOption('recover_assignment'); await security.getByLabel('Exact old assignment for a NEW bounded replacement', { exact: true }).selectOption(oldGrant.assignmentId);
        await security.getByLabel('Replacement expiry (UTC, maximum 24 hours)', { exact: true }).fill(new Date(Math.floor(Date.now() / 1000) * 1000 + 1200000).toISOString()); await security.getByLabel('Reason for this reviewed change', { exact: true }).fill('Separately reviewed new replacement within old read ceiling'); await preview(page, security);
        assert((await page.locator('#permissionsReview').innerText()).includes('Original assignment review for the new replacement')); await page.getByLabel('I reviewed the exact identities, scope, expiry and consequences above.', { exact: true }).check(); assert(await page.getByRole('button', { name: 'Confirm reviewed change', exact: true }).isDisabled());
        await page.getByLabel('I separately confirm the original assignment review for this NEW replacement grant.', { exact: true }).check(); await shot(page, 'new-assignment-dual-review'); await page.getByRole('button', { name: 'Confirm reviewed change', exact: true }).click(); await page.getByRole('heading', { name: 'Change recorded', exact: true }).waitFor(); await refresh(page);
        const grants = (await f.json(owner, '/api/enterprise/assignments')).body.data.assignments.filter(item => item.grant.actorUserId === member.userId); assert.equal(grants.length, 2); assert.equal(grants.find(item => item.assignmentId === oldGrant.assignmentId).state, 'revoked'); assert(grants.some(item => item.assignmentId !== oldGrant.assignmentId && item.state === 'granted')); record('native dual confirmation records a NEW bounded assignment without reviving its revoked predecessor');
        const edit = page.getByRole('form', { name: 'Role definition change', exact: true }); await edit.getByLabel('Custom definition name (create or revise)', { exact: true }).fill('Discarded draft'); await edit.locator('fieldset input[type="checkbox"]').first().check(); await edit.getByLabel('Reason for this reviewed change', { exact: true }).fill('Review invalidates on edit'); await preview(page, edit);
        await edit.getByLabel('Reason for this reviewed change', { exact: true }).fill('Changed after preview'); assert(await page.locator('#permissionsReview').isHidden()); record('input change discards prior confirmation without auto commit');
        const rolePins = async () => (await f.json(owner, '/api/enterprise/roles')).body.data.roles.map(item => ({ id: item.roleId, pin: item.pin })); const beforeNativeReviews = await rolePins();
        for (let repeat = 0; repeat < 3; repeat++) { await edit.getByLabel('Reason for this reviewed change', { exact: true }).fill('Native immediate edited review ' + repeat); assert(await page.locator('#permissionsReview').isHidden()); await preview(page, edit); }
        assert.deepEqual(await rolePins(), beforeNativeReviews); record('three ordinary native edit-to-review cycles preserve attributable role rows without blur, forced clicks or synthetic events');
        await page.locator('#assignmentsSection').getByLabel('Exact company user ID', { exact: true }).fill(foreign.userId); assert(await page.locator('#permissionsReview').isHidden()); record('editing an exact subject lookup also discards a prior unrelated review');
        const loaded = deferred(), release = deferred(); releases.push(release.resolve);
        await page.route('**/api/enterprise/roles', async route => { const response = await route.fetch(); loaded.resolve(); await release.promise; try { await route.fulfill({ response }); } catch (_) { /* obsolete page/request may be aborted */ } });
        await page.getByRole('button', { name: 'Refresh current evidence', exact: true }).click(); await bounded(loaded.promise, 'actual SQL response held at controlled browser transport');
        const replacement = (await accounts.login(owner)).actor; await cookies(ctx, replacement); release.resolve(); await page.waitForFunction(() => !document.getElementById('permissionsStatus')?.textContent.startsWith('Checking current'), null, { timeout: 15000 });
        assert(await page.locator('#permissionsWorkspace').isHidden()); assert(await page.locator('#permissionsReview').isHidden()); record('controlled held real response cannot publish after same-actor normal-session cookie replacement');
        await page.unroute('**/api/enterprise/roles'); await refresh(page); record('fresh current same-actor session recovers without adopting an old review');
        await page.route('**/api/enterprise/roles', route => route.abort('connectionfailed')); await refresh(page); assert.equal(await page.getByRole('form', { name: 'Role definition change', exact: true }).count(), 0); assert((await page.locator('#permissionsStatus').innerText()).includes('roles'));
        await page.unroute('**/api/enterprise/roles'); await refresh(page); assert(await page.getByRole('form', { name: 'Role definition change', exact: true }).isVisible()); record('controlled transport outage withholds unavailable role controls and explicit refresh recovers');
        const fault = f.transportFault('/api/auth/me', 'body');
        try { await page.getByRole('button', { name: 'Refresh current evidence', exact: true }).click(); await bounded(fault.seen, 'real partial JSON transport fault'); await page.waitForFunction(() => document.getElementById('permissionsStatus')?.textContent.startsWith('Current evidence is unavailable.'), null, { timeout: 16000 }); assert(await page.locator('#permissionsWorkspace').isHidden()); }
        finally { fault.clear(); }
        await refresh(page); record('actual non-settling HTTP JSON body reaches bounded unavailable state and explicit recovery');
        await cookies(ctx, foreign); await page.waitForFunction(() => document.getElementById('permissionsWorkspace')?.hidden === true, null, { timeout: 2500 }); await refresh(page);
        assert((await page.locator('#permissionsAccount').innerText()).includes('Foreign private company')); assert((await page.locator('#rolesSection').innerText()).includes('FOREIGN_PRIVATE_ROLE_CANARY_2G'));
        assert(!(await page.locator('#rolesSection').innerText()).includes(duplicate[0].roleId)); await cookies(ctx, replacement); await refresh(page); assert((await page.locator('#permissionsAccount').innerText()).includes('Fictional permissions company'));
        record('different-company normal-login cookie replacement clears old view and actual Refresh loads only the new authorized company');
      }
      await page.goto(f.origin + '/dashboard/settings'); await contrast(page, name + '-settings-entry', '#permissionsAdministrationLink'); await page.getByRole('link', { name: 'Open permissions and security', exact: true }).click(); await ready(page);
      await page.goto(f.origin + '/dashboard/team'); await contrast(page, name + '-team-entry', '#teamPermissionsAdministrationLink'); await page.getByRole('link', { name: 'Review permissions and security', exact: true }).click(); await ready(page); record(name + ' mounted Settings and Team navigation preserve canonical destination with normal, hover and native keyboard focus contrast');
      await ctx.close();
    }
    const approverContext = await context(approver, { width: 390, height: 844 }, 'dark'), approverPage = await pageFor(approverContext); await approverPage.goto(f.origin + '/dashboard/permissions'); await ready(approverPage);
    const decision = approverPage.getByRole('form', { name: 'Delegation decision', exact: true }); await decision.getByLabel('Exact visible ticket', { exact: true }).selectOption(ticket.delegationId); await decision.getByLabel('Reason for this reviewed change', { exact: true }).fill('Distinct current actor approval with original gates intact'); await preview(approverPage, decision);
    assert((await approverPage.locator('#permissionsReview').innerText()).includes(governedLocation.locationId)); await commit(approverPage); const ticketHistory = (await f.json(owner, '/api/enterprise/delegations/' + ticket.delegationId + '/history')).body.data.history; assert(ticketHistory.some(item => item.action === 'approve')); assert(!ticketHistory.some(item => item.action === 'execute')); await shot(approverPage, 'distinct-approval-receipt'); await approverContext.close(); record('native distinct-duty ticket approval exposes exact original request and never executes it');
    for (const actor of [admin, member, viewer]) {
      const ctx = await context(actor, { width: 390, height: 844 }, 'dark'), page = await pageFor(ctx); await page.goto(f.origin + '/dashboard/permissions'); await ready(page);
      assert.equal(await page.getByRole('form', { name: 'Role definition change', exact: true }).count(), 0); assert.equal(await page.getByRole('form', { name: 'Assurance policy change', exact: true }).count(), 0);
      if (actor !== admin) { assert(!(await page.locator('#permissionsWorkspace').innerText()).includes('OWNER_PRIVATE_POLICY_NOTE_2G_BROWSER')); assert.equal(await page.getByRole('form', { name: 'Scoped assignment change', exact: true }).count(), 0); }
      assert(await page.getByRole('form', { name: 'Security recovery change', exact: true }).isVisible()); await shot(page, actor.role + '-dark-own-security'); record(actor.role + ' real current role read boundaries, minimal own assurance and safe own security'); await ctx.close();
    }
    const demoPaidLogin = await accounts.login(owner); assert.equal(demoPaidLogin.status, 200); const demoPaid = demoPaidLogin.actor;
    for (const url of ['/dashboard/permissions', '/DASHBOARD/PERMISSIONS/']) {
      const paid = await context(demoPaid, { width: 390, height: 844 }, 'dark'), paidPage = await pageFor(paid), paths = [];
      paidPage.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) paths.push(path); }); const response = await paidPage.goto(f.origin + url); assert.equal(response.status(), 200); await ready(paidPage);
      assert((await paidPage.locator('#permissionsCompany').innerText()).includes(owner.organizationId)); assert.equal(await paidPage.getByRole('form', { name: 'Role definition change', exact: true }).count(), 1); assert(paths.includes('/api/auth/me'));
      record('canonical paid positive ' + url + ' uses the genuinely current normal session'); await paid.close();
    }
    const aliases = ['/demo/permissions', '/demo/permissions/', '/DEMO/permissions', '/demo/Permissions', '/DEMO/PERMISSIONS/', '/DeMo/PeRmIsSiOnS/?source=fictional#review', '/demo/permissions?source=fictional#review', '/demo/permissions/?source=fictional#review'];
    for (const actor of [null, demoPaid]) for (const url of aliases) {
      const demo = await context(actor, { width: 390, height: 844 }, 'dark'), demoPage = await pageFor(demo), privateRequests = [];
      demoPage.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) privateRequests.push({ method: request.method(), path }); });
      const response = await demoPage.goto(f.origin + url); assert.equal(response.status(), 200); await demoPage.waitForLoadState('networkidle', { timeout: 10000 });
      assert((await demoPage.locator('#permissionsStatus').innerText()).includes('no paid account')); assert(await demoPage.locator('#permissionsWorkspace').isHidden()); assert(await demoPage.locator('#permissionsReview').isHidden()); assert(await demoPage.locator('#permissionsHistory').isHidden());
      assert.equal(await demoPage.locator('form').count(), 0); assert.equal(await demoPage.locator('.sidebar').count(), 0); assert(!(await demoPage.content()).includes(owner.organizationId)); assert(!(await demoPage.content()).includes('Fictional permissions company'));
      assert.equal(await demoPage.locator('#permissionsSettingsLink').getAttribute('href'), '/demo/settings'); assert.equal(await demoPage.locator('#permissionsTeamLink').getAttribute('href'), '/demo/team'); assert.deepEqual(privateRequests, []);
      if (!actor && url === '/demo/permissions') await shot(demoPage, 'demo-unavailable');
      demoVariants.push({ url, paidCookie: Boolean(actor), expectedStatus: 200, actualStatus: response.status(), privateRequests, privateCompanyRendered: false, mutationForms: 0, navigationInitialized: false });
      record((actor ? 'paid-cookie' : 'anonymous') + ' demo alias ' + url + ' stays unavailable with zero private requests/data/controls'); await demo.close();
    }
    for (const actor of [null, demoPaid]) for (const url of ['/demo/permissions//', '/demoish/permissions', '/demolition/permissions', '/demo-permissions']) {
      const rejected = await context(actor, { width: 390, height: 844 }, 'dark'), page = await pageFor(rejected), requests = [];
      page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) requests.push(path); }); const response = await page.goto(f.origin + url); assert.equal(response.status(), 404); await page.waitForLoadState('networkidle', { timeout: 10000 }); assert.deepEqual(requests, []); assert(!(await page.content()).includes(owner.organizationId));
      demoVariants.push({ url, paidCookie: Boolean(actor), expectedStatus: 404, actualStatus: response.status(), privateRequests: requests }); record((actor ? 'paid-cookie' : 'anonymous') + ' rejected/lookalike ' + url + ' remains unmounted'); await rejected.close();
    }
    assert.deepEqual(pageErrors, []); assert.deepEqual(f.outbound, []); completed = true;
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ at: new Date().toISOString(), writerOnly: true, engine, version, actualBrowser: true, actualCanonicalHttpAndRoleSeparatedPostgres: true, normalIssuedLogin: true, controlledTransportHoldCases: 2, controlledBrowserAbortCases: 1, actualPartialBodyFaultCases: 1, checks, measurements, screenshots, demoVariants, blockedExternalOrigins: [...blocked], pageErrors, providerFederationDemonstrated: false, founderApproval: false, physicalDeviceOrManualAT: false }, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    let ordinal = 0;
    for (const contextValue of contexts) for (const page of contextValue.pages()) if (!page.isClosed()) {
      const name = 'native-failure-' + (++ordinal), observation = await page.evaluate(() => ({ path: location.pathname, status: document.getElementById('permissionsStatus')?.textContent, active: document.activeElement?.id, scrollY, scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior, events: window.__permissionsNativeEvents, scroll: window.__permissionsNativeScroll,
        checks: [...document.querySelectorAll('#permissionsReview input')].map(input => { const rect = input.getBoundingClientRect(), hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return { checked: input.checked, type: input.type, x: rect.x, y: rect.y, width: rect.width, height: rect.height, hit: hit && { tag: hit.tagName, id: hit.id, className: hit.className } }; }) }));
      fs.writeFileSync(path.join(output, name + '.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' }); await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, timeout: 5000 });
    } throw error;
  } finally {
    releases.forEach(release => release()); for (const contextValue of contexts) await contextValue.close().catch(() => {}); if (browser) await browser.close(); if (f) await f.close();
    fs.writeFileSync(path.join(output, 'observations.json'), JSON.stringify({ writerOnly: true, completed, checks, measurements, screenshots, demoVariants, pageErrors }, null, 2) + '\n', { flag: 'wx' });
    fs.writeFileSync(path.join(output, 'cleanup.json'), JSON.stringify({ at: new Date().toISOString(), completed, fixtureClosed: true, browserClosed: true, checks: checks.length, measurements: measurements.length }, null, 2) + '\n', { flag: 'wx' });
  }
}
module.exports = { run };
