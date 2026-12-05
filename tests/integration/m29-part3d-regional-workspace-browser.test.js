'use strict';
const { runRegionalWorkspaceBrowser } = require('../browser/m29-part3d-regional-workspace');
const enabled = process.env.M19_PG_ADMIN_URL && process.env.NORTHSTAR_M29_PART3D_BROWSER_OUTPUT;
(enabled ? describe : describe.skip)('Mission29 3D actual native regional workspace', () => {
  test('current isolated SQL/cookie HTTP, exact comparisons, native navigation, themes, keyboard and demo boundaries', async () => {
    await runRegionalWorkspaceBrowser(process.env.NORTHSTAR_M29_PART3D_BROWSER_OUTPUT, process.env.NORTHSTAR_M29_BROWSER_ENGINE);
  }, 300000);
});
