/**
 *  ClusterODX - A reverse proxy, load balancer and task tracker for NodeODX
 *  Copyright (C) 2018-present WebODM Contributors
 *
 *  This program is free software: you can redistribute it and/or modify
 *  it under the terms of the GNU Affero General Public License as
 *  published by the Free Software Foundation, either version 3 of the
 *  License, or (at your option) any later version.
 *
 *  This program is distributed in the hope that it will be useful,
 *  but WITHOUT ANY WARRANTY; without even the implied warranty of
 *  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *  GNU Affero General Public License for more details.
 *
 *  You should have received a copy of the GNU Affero General Public License
 *  along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
"use strict";
const crypto = require('crypto');
const axios = require('axios');
const AbstractCloudProvider = require('../classes/AbstractCloudProvider');
const logger = require('../logger');
const { extractUserFromToken, markVerified } = require('../tapisIdentity');

const MAX_CACHE_SECONDS = 300;
const MAX_CACHE_ENTRIES = 5000;
const REFUSED_SECONDS = 60;     // a token Tapis refused (401/403) is not asked about again for this long
const MAX_INFLIGHT = 20;        // concurrent Tapis checks; beyond this requests are answered "unavailable"

const DEFAULTS = Object.freeze({
    baseUrl: 'https://portals.tapis.io',
    tenantId: 'portals',
    cacheSeconds: MAX_CACHE_SECONDS,
    timeoutMs: 8000
});

// Reasons a request token is not accepted; the proxy maps each to a response.
const REASONS = Object.freeze({
    REQUIRED: 'auth_required',
    INVALID: 'token_invalid',
    EXPIRED: 'token_expired',
    UNAVAILABLE: 'auth_unavailable'
});

const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');

// Cloud provider `tapis`: a request token is accepted when Tapis accepts it
// (the same cheap call as the Tapis ASR provider's validateToken), it is an
// access token, and it belongs to the configured tenant. The result is a
// verified identity (username, tenant). Settings come from the `tapis` block of
// the ASR configuration unless passed as options (used by tests).
module.exports = class TapisCloudProvider extends AbstractCloudProvider{
    constructor(options = {}){
        super();
        this.options = options;
        this.now = options.now || (() => Date.now());
        this.cache = new Map();     // sha256(token) -> { identity, cachedUntil }
        this.inflight = new Map();  // sha256(token) -> Promise of an outcome
        this.refused = new Map();   // sha256(token) -> time until which Tapis's refusal is remembered
        this.maxInflight = options.maxInflight || MAX_INFLIGHT;
    }

    get verifiesTokens(){
        return true;
    }

    settings(){
        const fromAsr = key => {
            try{
                const provider = require('../asrProvider').get();
                return provider && typeof provider.getConfig === 'function' ? provider.getConfig(key) : undefined;
            }catch(_e){
                return undefined;
            }
        };
        const pick = (option, key, fallback) => {
            if (this.options[option] !== undefined) return this.options[option];
            const value = fromAsr(key);
            return value === undefined || value === null || value === '' ? fallback : value;
        };
        const cacheSeconds = Number(pick('cacheSeconds', 'tapis.authz.cacheSeconds', DEFAULTS.cacheSeconds));
        return {
            baseUrl: String(pick('baseUrl', 'tapis.baseUrl', DEFAULTS.baseUrl)),
            tenantId: String(pick('tenantId', 'tapis.authz.tenantId', pick('tenantId', 'tapis.tenantId', DEFAULTS.tenantId))),
            cacheSeconds: Number.isFinite(cacheSeconds) && cacheSeconds >= 0 ? Math.min(cacheSeconds, MAX_CACHE_SECONDS) : DEFAULTS.cacheSeconds,
            timeoutMs: Number(this.options.timeoutMs) || DEFAULTS.timeoutMs
        };
    }

    clearCache(token){
        if (token && typeof token === 'string'){
            this.cache.delete(hashToken(token));
            this.refused.delete(hashToken(token));
        }
    }

    // @return {Object} { valid: true, limits, identity } or { valid: false, reason }
    async validate(token){
        if (!token || typeof token !== 'string') return { valid: false, reason: REASONS.REQUIRED };

        // Cheap local checks first; they only ever refuse. Acceptance below always
        // needs Tapis, so a token that merely looks right is never enough.
        const claims = extractUserFromToken(token);
        if (!claims) return { valid: false, reason: REASONS.INVALID };
        const settings = this.settings();
        if (String(claims.tenantId).toLowerCase() !== settings.tenantId.toLowerCase()) return { valid: false, reason: REASONS.INVALID };
        if (!claims.expiresAt) return { valid: false, reason: REASONS.INVALID };
        if (claims.expiresAt <= this.now()) return { valid: false, reason: REASONS.EXPIRED };
        if (this.tokenType(token) !== 'access') return { valid: false, reason: REASONS.INVALID };

        const key = hashToken(token);
        const cached = this.cache.get(key);
        if (cached && cached.cachedUntil > this.now() && cached.identity.expiresAt > this.now()){
            return { valid: true, limits: {}, identity: cached.identity };
        }
        this.cache.delete(key);
        const refusedUntil = this.refused.get(key);
        if (refusedUntil && refusedUntil > this.now()) return { valid: false, reason: REASONS.INVALID };
        this.refused.delete(key);

        // One Tapis call per token at a time; concurrent requests share its outcome.
        let flight = this.inflight.get(key);
        if (!flight){
            // Bound the number of simultaneous Tapis calls; over the bound nothing is
            // known about the token, so the answer is "unavailable" without asking.
            if (this.inflight.size >= this.maxInflight) return { valid: false, reason: REASONS.UNAVAILABLE };
            flight = this.askTapis(token, claims, settings).finally(() => this.inflight.delete(key));
            this.inflight.set(key, flight);
        }
        const outcome = await flight;
        if (!outcome.valid) return outcome;
        return { valid: true, limits: {}, identity: outcome.identity };
    }

    tokenType(token){
        try{
            const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
            return payload['tapis/token_type'];
        }catch(_e){
            return undefined;
        }
    }

    async askTapis(token, claims, settings){
        try{
            await axios.create({
                baseURL: settings.baseUrl,
                headers: { 'X-Tapis-Token': token },
                timeout: settings.timeoutMs,
                maxRedirects: 0 // never follow a redirect carrying the token to another host
            }).get('/v3/systems');
        }catch(error){
            const status = error.response && error.response.status;
            // Tapis answered and refused the token.
            if (status && status >= 400 && status < 500 && status !== 408 && status !== 429){
                // Only an outright refusal is remembered; errors, timeouts and rate limits are not.
                if (status === 401 || status === 403) this.rememberRefusal(hashToken(token));
                return { valid: false, reason: REASONS.INVALID };
            }
            // Timeout, no answer, rate limit or a server error: nothing is known about the token.
            logger.warn(`Tapis token check unavailable: ${status || error.code || error.message}`);
            return { valid: false, reason: REASONS.UNAVAILABLE };
        }

        const identity = markVerified({
            username: claims.username,
            tenantId: claims.tenantId,
            fullUser: claims.fullUser,
            expiresAt: claims.expiresAt
        });
        // Cache the identity only, never the token; it lives no longer than the
        // token itself or the configured time, and failures are not cached.
        const ttlMs = Math.min(claims.expiresAt - this.now(), settings.cacheSeconds * 1000);
        if (ttlMs > 0){
            if (this.cache.size >= MAX_CACHE_ENTRIES) this.pruneCache();
            this.cache.set(hashToken(token), { identity, cachedUntil: this.now() + ttlMs });
        }
        return { valid: true, identity };
    }

    rememberRefusal(key){
        if (this.refused.size >= MAX_CACHE_ENTRIES){
            const now = this.now();
            for (const [item, until] of this.refused.entries()) if (until <= now) this.refused.delete(item);
            if (this.refused.size >= MAX_CACHE_ENTRIES) this.refused.clear();
        }
        this.refused.set(key, this.now() + REFUSED_SECONDS * 1000);
    }

    pruneCache(){
        const now = this.now();
        for (const [key, entry] of this.cache.entries()){
            if (entry.cachedUntil <= now) this.cache.delete(key);
        }
        if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
    }

    async approveNewTask(token, imagesCount){
        return { approved: true, error: "" };
    }

    async taskFinished(token, taskInfo){}
};

module.exports.REASONS = REASONS;
