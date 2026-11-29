'use strict';
// Genuine local login/refresh/logout. Secret material stays in process memory.
const assert = require('node:assert/strict');
function createNormalAccountClient(fixture) {
  const credentials = require('../../src/auth/credentials');
  const password = 'LocalOnly_2F_Valid_20261129!', accounts = new Map(); let passwordHash;
  async function prepare(actor) {
    if (!accounts.has(actor.userId)) {
      passwordHash ||= require('../../src/accounts/service').hashPassword(password);
      await fixture.owner.query('UPDATE public.users SET password_hash=$2,updated_at=clock_timestamp() WHERE id=$1', [actor.userId, await passwordHash]);
      accounts.set(actor.userId, (await fixture.owner.query('SELECT email FROM public.users WHERE id=$1', [actor.userId])).rows[0].email);
    }
  }
  function issued(actor, response) {
    const cookies = credentials.parseCookies(response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; '));
    assert(cookies[credentials.ACCESS_COOKIE] && cookies[credentials.REFRESH_COOKIE] && cookies[credentials.CSRF_COOKIE], 'Normal account cookies missing');
    const access = credentials.verifyAccess(cookies[credentials.ACCESS_COOKIE]); assert.equal(access.sub, actor.userId); assert.equal(access.typ, 'access');
    return { ...actor, session: { sessionId: access.sid, csrfToken: cookies[credentials.CSRF_COOKIE], headers: { Cookie: Object.entries(cookies).map(([key, value]) => key + '=' + encodeURIComponent(value)).join('; '), 'X-CSRF-Token': cookies[credentials.CSRF_COOKIE] } } };
  }
  async function login(actor) {
    await prepare(actor); const response = await global.fetch(fixture.origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: accounts.get(actor.userId), password }) });
    const body = await response.json(); return { status: response.status, body, actor: response.status === 200 ? issued(actor, response) : null };
  }
  async function refresh(actor) {
    const response = await fixture.fetchAs(actor, '/api/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const body = await response.json(); return { status: response.status, body, actor: response.status === 200 ? issued(actor, response) : null };
  }
  const logout = actor => fixture.json(actor, '/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  return { prepare, login, refresh, logout };
}
module.exports = { createNormalAccountClient };
