'use strict';
// Genuine Jest supplies the existing test-only canonical composition/data
// adapter. Browser availability/output are explicit, never inferred as green.
const enabled = process.env.M19_PG_ADMIN_URL && process.env.NORTHSTAR_M29_BROWSER_OUTPUT;
(enabled ? describe : describe.skip)('Mission29 1E genuine local browser/canonical SQL campaign', () => {
  test('mounted selection, native interactions, currentness and recovery in the requested real engine', async () => {
    await require('../browser/m29-part1e-location-context').run();
  }, 300000);
});
