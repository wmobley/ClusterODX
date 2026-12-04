"use strict";
const { isVerifiedIdentity, sameIdentity } = require('./tapisIdentity');

// Task ownership and the single gate in front of task-scoped routes.
//
// A task belongs to the Tapis user (username and tenant) whose token Tapis
// accepted when the task was submitted. The owner is read from the Tapis job
// registry; tasks that have no registry record yet (an upload in progress, or a
// submit that has not reached Tapis) use an in-memory record written when the
// verified user created them. Tokens are never compared.

const PLACEHOLDER_TTL_MS = 48 * 60 * 60 * 1000;
const MAX_PLACEHOLDERS = 1000;

// Registry states reached only after Tapis accepted the job, for records
// written before ownership was recorded with `ownerVerified`.
const POST_SUBMIT_STATES = new Set(['submitted', 'registered', 'cancelRequested', 'cancelFailed', 'unreachable', 'done']);

const normalize = value => String(value || '').trim().toLowerCase();

// Owner of a registry record, or null when the record does not name one.
const ownerFromRecord = record => {
    if (!record) return null;
    if (record.ownerVerified === true){
        return record.ownerUsername && record.ownerTenant
            ? { username: String(record.ownerUsername), tenantId: String(record.ownerTenant) } : null;
    }
    if (record.ownerVerified !== undefined) return null; // written before the submit was accepted
    // Older record: trusted only once the job exists in a post-submit state.
    if (!record.owner || !record.ownerTenant || !POST_SUBMIT_STATES.has(record.state)) return null;
    let username = normalize(record.owner);
    if (username.includes('@')) username = username.split('@')[0];
    return username ? { username, tenantId: String(record.ownerTenant) } : null;
};

module.exports = function createTaskAuth({ asrProvider, now = () => Date.now(), maxPlaceholders = MAX_PLACEHOLDERS }){
    const placeholders = new Map(); // taskId -> { identity, at }

    const registry = () => {
        const provider = asrProvider.get();
        return provider && provider.registry && typeof provider.registry.forTask === 'function' ? provider.registry : null;
    };

    const sweepPlaceholders = () => {
        const cutoff = now() - PLACEHOLDER_TTL_MS;
        for (const [taskId, entry] of placeholders.entries()){
            if (entry.at < cutoff) placeholders.delete(taskId);
        }
    };

    // Expired entries go first; when the table is still full no new task is accepted.
    const hasPlaceholderRoom = () => {
        if (placeholders.size < maxPlaceholders) return true;
        sweepPlaceholders();
        return placeholders.size < maxPlaceholders;
    };

    // Remember who created a task before Tapis has a record of it.
    const recordPlaceholderOwner = (taskId, identity) => {
        if (!taskId || !isVerifiedIdentity(identity)) return false;
        if (!placeholders.has(taskId) && !hasPlaceholderRoom()) return false;
        placeholders.set(taskId, { identity, at: now() });
        return true;
    };

    // Owner of a task as { username, tenantId }, or null (nobody can claim it).
    const ownerOf = taskId => {
        const reg = registry();
        const records = reg ? reg.forTask(taskId) : [];
        // Newest record only. One written for a submit Tapis has not accepted yet
        // (ownerVerified false) names nobody; the verified user who created the task
        // still owns it meanwhile. Older records without the field name nobody.
        if (records.length){
            const owner = ownerFromRecord(records[0]);
            if (owner || records[0].ownerVerified !== false) return owner;
        }
        const entry = placeholders.get(taskId);
        return entry && entry.at >= now() - PLACEHOLDER_TTL_MS ? entry.identity : null;
    };

    // A task id is claimed once any record names it.
    const isClaimedByOther = (taskId, identity) => {
        const reg = registry();
        const known = (reg && reg.forTask(taskId).length > 0) || placeholders.has(taskId);
        return known && !sameIdentity(ownerOf(taskId), identity);
    };

    const ownedBy = identity => taskId => sameIdentity(ownerOf(taskId), identity);

    // principal: { type: 'service' } | { type: 'user', identity, token }
    // service: true when the route accepts the service credential.
    // Returns { ok: true, adopt } or { ok: false, status, error }.
    const authorizeTask = (taskId, principal, { service = false } = {}) => {
        if (principal && principal.type === 'service'){
            return service ? { ok: true, adopt: false } : { ok: false, status: 401, error: 'auth_required' };
        }
        if (!principal || principal.type !== 'user' || !isVerifiedIdentity(principal.identity)){
            return { ok: false, status: 401, error: 'auth_required' };
        }
        if (!taskId || !sameIdentity(ownerOf(taskId), principal.identity)){
            return { ok: false, status: 404, error: 'not_found' };
        }
        return { ok: true, adopt: true };
    };

    return { authorizeTask, recordPlaceholderOwner, hasPlaceholderRoom, ownerOf, ownedBy, isClaimedByOther };
};

module.exports.ownerFromRecord = ownerFromRecord;
