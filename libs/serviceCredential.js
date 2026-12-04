"use strict";
const crypto = require('crypto');
const config = require('../config');

// Service credential: a shared value sent by trusted server-side callers in the
// `X-ODX-Service` request header. Up to two values are accepted at once so a
// new one can be rolled out before the old one is retired. Values come from the
// untracked configuration key `service-secrets` (an array of strings) and are
// never read from config-default.json, logged, or placed in a URL.
const HEADER = 'x-odx-service';
const MAX_VALUES = 2;

const digest = value => crypto.createHash('sha256').update(String(value)).digest();

const configuredValues = (cfg = config) => {
    const values = cfg && cfg.service_secrets;
    if (!Array.isArray(values)) return [];
    return values.filter(value => typeof value === 'string' && value.length > 0).slice(0, MAX_VALUES);
};

// Constant-time comparison: both sides are hashed to a fixed length first, and
// every configured value is compared so timing does not reveal which matched.
const matches = (supplied, values = configuredValues()) => {
    if (typeof supplied !== 'string' || supplied.length === 0) return false;
    const suppliedDigest = digest(supplied);
    let matched = false;
    for (const value of values){
        if (crypto.timingSafeEqual(suppliedDigest, digest(value))) matched = true;
    }
    return matched;
};

// Reads the header from a request and removes it, so it is never forwarded to a
// worker or visible to later handlers. True when it carries an accepted value.
const consume = (req, values) => {
    const supplied = req.headers[HEADER];
    delete req.headers[HEADER];
    return matches(supplied, values);
};

module.exports = { HEADER, matches, consume, configuredValues };
