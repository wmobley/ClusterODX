'use strict';

// Cloud provider `tapis`: a token is accepted only when Tapis accepts it, it is an
// access token for the pinned tenant, and it has not expired. Uses a fake Tapis
// HTTP server; nothing leaves the machine.

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const TapisCloudProvider = require('../libs/cloud-providers/TapisCloudProvider');
const { isVerifiedIdentity, extractUserFromToken } = require('../libs/tapisIdentity');

const jwt = ({ username = 'alice', tenant = 'portals', type = 'access', expiresIn = 3600, noExp = false, nonce = '' } = {}, now = Date.now()) => {
    const claims = { 'tapis/username': username, 'tapis/tenant_id': tenant, 'tapis/token_type': type, nonce };
    if (!noExp) claims.exp = Math.floor(now / 1000) + expiresIn;
    return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
};

const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const close = server => new Promise(resolve => server.close(resolve));

(async () => {
    const accepted = new Set();
    const calls = [];
    let mode = 'normal'; // normal | error500 | hang
    const tapis = http.createServer((req, res) => {
        calls.push({ url: req.url, token: req.headers['x-tapis-token'] });
        if (mode === 'hang') return; // never answers
        if (mode === 'error500') { res.writeHead(500); res.end('{}'); return; }
        const ok = req.url === '/v3/systems' && accepted.has(req.headers['x-tapis-token']);
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
        res.end('{}');
    });
    await listen(tapis);
    const baseUrl = `http://127.0.0.1:${tapis.address().port}`;
    let clock = Date.now();
    const provider = new TapisCloudProvider({ baseUrl, tenantId: 'portals', cacheSeconds: 300, timeoutMs: 300, now: () => clock });
    assert.strictEqual(provider.verifiesTokens, true);

    try {
        // Accepted access token for the pinned tenant: a verified identity.
        const good = jwt({ nonce: 'a' }, clock);
        accepted.add(good);
        let result = await provider.validate(good);
        assert.strictEqual(result.valid, true);
        assert.ok(isVerifiedIdentity(result.identity));
        assert.strictEqual(result.identity.username, 'alice');
        assert.strictEqual(result.identity.tenantId, 'portals');
        // A decoded-only identity is never "verified".
        assert.strictEqual(isVerifiedIdentity(extractUserFromToken(good)), false);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].url, '/v3/systems');

        // Cache: same token inside the TTL asks Tapis once; the cache never holds the token.
        await provider.validate(good);
        await provider.validate(good);
        assert.strictEqual(calls.length, 1, 'one Tapis call per token per TTL');
        const keys = [...provider.cache.keys()];
        assert.deepStrictEqual(keys, [crypto.createHash('sha256').update(good).digest('hex')]);
        assert.ok(!JSON.stringify([...provider.cache.values()]).includes(good), 'the token is not cached');

        // After the TTL (300 s at most) Tapis is asked again, and a revoked token is refused.
        clock += 301 * 1000;
        accepted.delete(good);
        result = await provider.validate(good);
        assert.deepStrictEqual(result, { valid: false, reason: 'token_invalid' });
        assert.strictEqual(calls.length, 2);

        // The TTL is also bounded by the token's own lifetime and by cacheSeconds.
        const longLived = jwt({ expiresIn: 86400, nonce: 'long' }, clock);
        accepted.add(longLived);
        const capped = new TapisCloudProvider({ baseUrl, tenantId: 'portals', cacheSeconds: 99999, timeoutMs: 300, now: () => clock });
        await capped.validate(longLived);
        const entry = [...capped.cache.values()][0];
        assert.ok(entry.cachedUntil - clock <= 300 * 1000, 'cache lifetime never exceeds 300 s');
        const shortLived = jwt({ expiresIn: 20, nonce: 'short' }, clock);
        accepted.add(shortLived);
        await capped.validate(shortLived);
        assert.ok([...capped.cache.values()][1].cachedUntil - clock <= 20 * 1000, 'cache lifetime never outlives the token');

        // Tapis refusals (401) are remembered briefly, other failures are not.
        const late = jwt({ nonce: 'late' }, clock);
        const before = calls.length;
        assert.strictEqual((await provider.validate(late)).valid, false);
        accepted.add(late);
        assert.strictEqual((await provider.validate(late)).valid, false, 'a refusal is remembered');
        assert.strictEqual((await provider.validate(late)).valid, false);
        assert.strictEqual(calls.length, before + 1, 'repeated refused tokens cost one Tapis call');
        clock += 61 * 1000;
        assert.strictEqual((await provider.validate(late)).valid, true, 'asked again after the refusal expires');
        assert.strictEqual(calls.length, before + 2);
        const later = jwt({ nonce: 'later' }, clock);
        assert.strictEqual((await provider.validate(later)).valid, false);
        accepted.add(later);
        provider.clearCache(later);
        assert.strictEqual((await provider.validate(later)).valid, true, 'clearCache forgets a refusal');

        // Concurrent requests for one token share a single Tapis call.
        const shared = jwt({ nonce: 'shared' }, clock);
        accepted.add(shared);
        const callsBefore = calls.length;
        const results = await Promise.all([1, 2, 3, 4, 5].map(() => provider.validate(shared)));
        assert.ok(results.every(item => item.valid));
        assert.strictEqual(calls.length, callsBefore + 1);

        // Local refusals never reach Tapis.
        const refused = calls.length;
        accepted.add(jwt({ type: 'refresh', nonce: 'r' }, clock));
        assert.deepStrictEqual(await provider.validate(jwt({ type: 'refresh', nonce: 'r' }, clock)), { valid: false, reason: 'token_invalid' });
        assert.deepStrictEqual(await provider.validate(jwt({ tenant: 'other', nonce: 't' }, clock)), { valid: false, reason: 'token_invalid' }, 'tenant pin');
        assert.deepStrictEqual(await provider.validate(jwt({ noExp: true, nonce: 'n' }, clock)), { valid: false, reason: 'token_invalid' });
        assert.deepStrictEqual(await provider.validate(jwt({ expiresIn: -5, nonce: 'e' }, clock)), { valid: false, reason: 'token_expired' });
        assert.deepStrictEqual(await provider.validate('not-a-jwt'), { valid: false, reason: 'token_invalid' });
        assert.deepStrictEqual(await provider.validate(''), { valid: false, reason: 'auth_required' });
        assert.deepStrictEqual(await provider.validate(undefined), { valid: false, reason: 'auth_required' });
        assert.strictEqual(calls.length, refused);

        // A token that looks right but Tapis does not accept is refused.
        assert.deepStrictEqual(await provider.validate(jwt({ username: 'carol', nonce: 'unaccepted' }, clock)), { valid: false, reason: 'token_invalid' });

        // Tapis unavailable: fail closed as "unavailable", never as accepted or as invalid.
        const unknown = jwt({ nonce: 'down' }, clock);
        accepted.add(unknown);
        mode = 'error500';
        assert.deepStrictEqual(await provider.validate(unknown), { valid: false, reason: 'auth_unavailable' });
        mode = 'hang';
        assert.deepStrictEqual(await provider.validate(unknown), { valid: false, reason: 'auth_unavailable' });
        mode = 'normal';
        assert.strictEqual((await provider.validate(unknown)).valid, true, 'recovers when Tapis is back');

        // Server errors and timeouts are never remembered.
        const flaky = jwt({ nonce: 'flaky' }, clock);
        accepted.add(flaky);
        mode = 'error500';
        await provider.validate(flaky);
        await provider.validate(flaky);
        mode = 'normal';
        assert.strictEqual((await provider.validate(flaky)).valid, true, 'a 5xx is not cached as a refusal');

        // At most maxInflight checks run at once; extra requests are "unavailable" without a Tapis call.
        const capped2 = new TapisCloudProvider({ baseUrl, tenantId: 'portals', timeoutMs: 400, maxInflight: 2, now: () => clock });
        const hung = [1, 2, 3].map(n => jwt({ nonce: `hung${n}` }, clock));
        hung.forEach(token => accepted.add(token));
        const beforeHang = calls.length;
        mode = 'hang';
        const outcomes = await Promise.all(hung.map(token => capped2.validate(token)));
        mode = 'normal';
        assert.strictEqual(calls.length - beforeHang, 2, 'only two checks reached Tapis');
        assert.ok(outcomes.every(item => item.reason === 'auth_unavailable'));

        // Nothing listening is also "unavailable".
        const dead = new TapisCloudProvider({ baseUrl: 'http://127.0.0.1:1', tenantId: 'portals', timeoutMs: 300, now: () => clock });
        assert.deepStrictEqual(await dead.validate(jwt({ nonce: 'dead' }, clock)), { valid: false, reason: 'auth_unavailable' });

        // clearCache drops one token.
        provider.clearCache(unknown);
        const afterClear = calls.length;
        await provider.validate(unknown);
        assert.strictEqual(calls.length, afterClear + 1);

        console.log('TAPIS CLOUD PROVIDER TEST PASSED');
    } finally {
        await close(tapis);
    }
})().catch(error => {
    console.error(error);
    process.exit(1);
});
