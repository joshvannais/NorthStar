'use strict';
// Fictional process-local key material only. No provider/account/network setup.
// Keys, expanded pads, opaque assertions and bridge MACs never enter reports.
const crypto = require('node:crypto'), c = require('../../src/enterprise/assuranceContract');
const { createControlledAssuranceAdapter } = require('../../src/enterprise/assuranceAdapter');
const pendingCounters = new Set();
function createControlledMaterial(options = {}) {
  const pair = options.pair || crypto.generateKeyPairSync('ed25519'), bridgeKey = options.bridgeKey ? Buffer.from(options.bridgeKey) : crypto.randomBytes(32);
  const description = options.description || { contract: c.ADAPTER, adapterId: 'local-controlled-ed25519', adapterVersion: 1, keyId: crypto.randomUUID(), audience: 'northstar-enterprise-controlled', tier: c.TIER };
  let pending = 0; pendingCounters.add(() => pending);
  const beforeVerify = async info => { pending++; try { if (options.beforeVerify) await options.beforeVerify(info); } finally { pending--; } };
  const adapter = createControlledAssuranceAdapter({ descriptor: description, publicKey: pair.publicKey, bridgeKey, beforeVerify, timeoutMs: options.timeoutMs || 5000 });
  function sign(challenge, changes = {}) {
    const payload = { contract: c.ASSERTION, challenge: c.challengeDocument(challenge), assertionId: crypto.randomUUID(), authenticatedAt: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(), expiresAt: challenge.expiresAt, federated: true, factorKinds: ['knowledge', 'possession'], ...changes };
    return c.assertion({ payload, signature: crypto.sign(null, Buffer.from(c.canonicalJSON(payload), 'utf8'), pair.privateKey).toString('base64url') });
  }
  async function installTrust(owner, organizationId, options = {}) {
    const client = options.client || await owner.connect(), owned = !options.client;
    const inner = Buffer.alloc(64, 0x36), outer = Buffer.alloc(64, 0x5c); for (let i = 0; i < bridgeKey.length; i++) { inner[i] ^= bridgeKey[i]; outer[i] ^= bridgeKey[i]; }
    try {
      if (owned) await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query('SELECT public.canonical_enterprise_assignment_v1_fence($1)', [organizationId]);
      await client.query("SELECT set_config('northstar.enterprise_assurance_company_id',$1,true)", [organizationId]);
      const current = (await client.query('SELECT id,revision,digest FROM public.canonical_enterprise_assurance_trust_revisions_v1 WHERE organization_id=$1 ORDER BY revision DESC LIMIT 1', [organizationId])).rows[0];
      const rowId = crypto.randomUUID(), revision = (current?.revision || 0) + 1, expiry = options.expiresAt || new Date(Date.now() + 3600000).toISOString();
      const safe = { organizationId, id: rowId, revision, previousId: current?.id || null, descriptor: adapter.descriptor, enabled: options.enabled !== false, expiresAt: expiry };
      const result = (await client.query(`INSERT INTO public.canonical_enterprise_assurance_trust_revisions_v1(organization_id,revision,id,previous_id,adapter_id,adapter_version,key_id,audience,tier,enabled,expires_at,inner_pad,outer_pad,key_fingerprint,verification_key_fingerprint,digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,public.canonical_enterprise_assurance_v1_digest($16::jsonb)) RETURNING id,revision,digest`,
      [organizationId, revision, rowId, current?.id || null, description.adapterId, description.adapterVersion, description.keyId, description.audience, description.tier, options.enabled !== false, expiry, inner, outer, adapter.descriptor.keyFingerprint, adapter.descriptor.verificationKeyFingerprint, safe])).rows[0];
      if (owned) await client.query('COMMIT'); return result;
    } catch (error) {
      if (owned) await client.query('ROLLBACK');
      // Never propagate PostgreSQL detail that could contain a private row.
      throw new Error('Controlled trust fixture setup failed; SQLSTATE ' + (error.code || 'unavailable'));
    } finally { inner.fill(0); outer.fill(0); if (owned) client.release(); }
  }
  return Object.freeze({ adapter, descriptor: adapter.descriptor, sign, installTrust,
    verifyBridgeMac(message, mac) { const expected = crypto.createHmac('sha256', bridgeKey).update(message, 'utf8').digest(); const supplied = Buffer.from(mac, 'hex'); return supplied.length === 32 && crypto.timingSafeEqual(expected, supplied); },
    changedVerificationKey() { return createControlledMaterial({ bridgeKey, description }); },
    processMaterial() { return { description, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }), privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), bridgeKey: bridgeKey.toString('base64') }; },
  });
}
const pendingControlledVerifications = () => [...pendingCounters].reduce((total, count) => total + count(), 0);
module.exports = { createControlledMaterial, pendingControlledVerifications };
