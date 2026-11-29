'use strict';
const enabled = process.env.M19_PG_ADMIN_URL && process.env.NORTHSTAR_M29_PART2G_BROWSER_OUTPUT;
(enabled ? describe : describe.skip)('Mission29 2G genuine local browser and canonical permissions administration', () => {
  test('native mounted administration, privacy, currentness and accessible theme states in the requested engine', async () => {
    await require('../browser/m29-part2g-permissions-admin').run();
  }, 300000);
});
