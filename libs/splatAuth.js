'use strict';
const crypto = require('crypto');
const {UUID} = require('./splatTaskStore');
// Training levers, shared with WebODM and NodeSplat: integers only (so every side's canonical JSON agrees),
// num_iterations and image_size required, the rest optional and defaulted by the worker. A value of 0 for
// image_size, max_gaussians or densify_until means "let OpenSplat decide".
const LEVERS = {
    num_iterations: {min: 1, max: 30000, required: true},                      // OpenSplat's own default is 30000
    image_size: {min: 0, max: 4096, required: true, minNonZero: 16},
    sh_degree: {min: 1, max: 3},
    max_gaussians: {min: 0, max: 20000000, minNonZero: 100000},
    densify_until: {min: 0, max: 30000, minNonZero: 100},
    seed_points: {min: 10000, max: 2000000},
    validate: {min: 0, max: 1}
};
const validSettings = s => !!s && typeof s === 'object' && !Array.isArray(s) && Object.keys(s).every(key => LEVERS[key]) &&
    Object.entries(LEVERS).every(([key, rule]) => s[key] === undefined ? !rule.required :
        Number.isInteger(s[key]) && s[key] >= rule.min && s[key] <= rule.max && !(rule.minNonZero && s[key] > 0 && s[key] < rule.minNonZero));

class SplatError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new SplatError(status, code, message); };
const canonical = value => {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    throw new Error('Unsupported canonical value');
};
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// knownProfile(id) says whether a node profile is configured; the default accepts only the base profile.
function validateRequest(body, config, knownProfile = id => id === config.profileId) {
    if (!body || !UUID.test(body.run_id) || !UUID.test(body.source_task_id) || !/^[a-f0-9]{64}$/.test(body.manifest_sha256 || '')) fail(400, 'invalid_input', 'Invalid training input identifiers.');
    if (typeof body.profile_id !== 'string' || !knownProfile(body.profile_id)) fail(400, 'invalid_profile', 'Unsupported training profile.');
    const s = body.settings;
    if (!validSettings(s)) fail(400, 'invalid_settings', 'Invalid training settings.');
    const allowed = ['run_id', 'source_task_id', 'manifest_sha256', 'profile_id', 'settings', 'grant'];
    if (Object.keys(body).some(key => !allowed.includes(key))) fail(400, 'invalid_input', 'Unexpected training fields.');
    return hash(canonical({run_id: body.run_id, source_task_id: body.source_task_id, manifest_sha256: body.manifest_sha256, profile_id: body.profile_id, settings: s}));
}
function verifyGrant(grant, body, owner, config, replay = false) {
    if (!grant || grant.version !== 1 || typeof grant.key_id !== 'string' || !grant.payload || typeof grant.signature !== 'string') fail(403, 'invalid_grant', 'Training authorization is invalid.');
    const p = grant.payload;
    const issuerKeys = config.grantKeys[p.issuer];
    const secret = issuerKeys && issuerKeys[grant.key_id];
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) fail(403, 'invalid_grant', 'Training authorization is invalid.');
    const signature = crypto.createHmac('sha256', secret).update(canonical({version:1,key_id:grant.key_id,payload:p})).digest('base64url');
    // The grant pins the node size, so a signed request cannot be moved to a larger (costlier) profile.
    // Grants from WebODM builds that predate node profiles carry no profile_id; they authorize only the
    // base profile. Remove that allowance once every WebODM sends profile_id (expected after 2027-01).
    const grantProfile = p.profile_id === undefined ? config.profileId : p.profile_id;
    if (!same(signature, grant.signature) || grantProfile !== body.profile_id || p.audience !== config.instanceId || p.run_id !== body.run_id || p.source_task_id !== body.source_task_id || p.manifest_sha256 !== body.manifest_sha256 || !p.owner || p.owner.username !== owner.username || p.owner.tenant !== owner.tenant || canonical(p.settings) !== canonical(body.settings)) fail(403, 'invalid_grant', 'Training authorization does not match this request.');
    const now = Math.floor(Date.now()/1000);
    if (!Number.isInteger(p.issued_at) || !Number.isInteger(p.expires_at) || p.expires_at - p.issued_at > config.grantMaxAgeSeconds || p.expires_at <= p.issued_at || (!replay && (p.expires_at < now || p.issued_at > now + 30))) fail(403, 'expired_grant', 'Training authorization has expired.');
    return hash(canonical(grant));
}
module.exports = {SplatError, fail, canonical, hash, same, validateRequest, verifyGrant};
