'use strict';

const crypto = require('crypto');

// Cancel state of a task that has no worker yet (the task table entry is all
// ClusterODX holds). A cancel is:
//
//   requested   sent, or waiting for something to be sent (a submission whose
//               Tapis job is not known yet); Tapis has not confirmed the job is gone
//   confirmed   Tapis confirmed it (rules in libs/tapisCancel.js); the task is finalized
//   failed      the attempt did not go through; `reason` says why
//
// A cancel is re-issued at most once per `reissueMs` and never while an earlier
// attempt is still running, so a caller that repeats the request does not repeat
// the Tapis call. A different credential is a new attempt and goes out at once.
//
// State is kept in memory, bound to the task table entry it was requested for. A
// state only acts on the entry that is still the task's live entry: once the entry
// has been replaced (the task was resumed or recreated) the state is dropped and
// never writes over the newer entry. `rebind` moves a state to the replacement of
// an entry within the same run (a failure rewrites the entry).

const RETENTION_MS = 2 * 24 * 3600 * 1000;
const DEFAULT_REISSUE_MS = 30 * 1000;
const DEFAULT_WAIT_MS = 5 * 1000;

const states = new Map(); // taskId -> state
let entryLookup = null;   // taskId -> live task table entry (set by the proxy)

const fingerprint = token => token ? crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16) : null;

const viewOf = state => {
    if (!state) return null;
    const view = { cancel: state.state };
    if (state.state === 'failed' || (state.state === 'requested' && state.reason)) view.reason = state.reason;
    return view;
};

const prune = now => {
    for (const [taskId, state] of states.entries()) {
        if (!state.inFlight && now - state.updatedAt > RETENTION_MS) states.delete(taskId);
    }
};

// The entry is held weakly so a finished state does not keep a task's data alive.
const entryOf = state => state.entryRef.deref();

const forEntry = (taskId, entry) => {
    const state = states.get(taskId);
    return state && entry && entryOf(state) === entry ? state : null;
};

// The state of a task when it still belongs to the task's live entry; a stale state is dropped.
const liveState = async taskId => {
    const state = states.get(taskId);
    if (!state) return null;
    if (entryLookup) {
        let live = null;
        try {
            live = await entryLookup(taskId);
        } catch (_error) { /* no live entry */ }
        if (!live || entryOf(state) !== live) {
            states.delete(taskId);
            return null;
        }
    }
    return state;
};

// Nothing more will run for this state: let go of what it closed over.
const release = state => {
    state.finalize = null;
    prune(Date.now());
};

const confirmState = async state => {
    if (state.state === 'confirmed') return;
    state.state = 'confirmed';
    state.reason = null;
    state.updatedAt = Date.now();
    const finalize = state.finalize;
    release(state);
    if (typeof finalize === 'function') {
        try {
            await finalize();
        } catch (error) {
            require('./logger').warn(`Task cancel confirmed but could not be finalized: ${error.message}`);
        }
    }
};

// Interpret what a task's abort function returned.
const apply = async (state, outcome) => {
    // The task may have been replaced while the attempt ran; a stale state does nothing.
    if (await liveState(state.taskId) !== state) return;
    if (outcome && outcome.confirmed === false) {
        state.state = outcome.awaiting ? 'requested' : 'failed';
        state.reason = outcome.awaiting ? 'awaiting_submission' : (outcome.reason || 'failed');
        state.updatedAt = Date.now();
        return;
    }
    await confirmState(state);
};

module.exports = {
    DEFAULT_REISSUE_MS,
    DEFAULT_WAIT_MS,

    // Ask for a cancel of `taskId` (whose task table entry is `entry`).
    //   run()       performs one cancel attempt; resolves to the abort outcome
    //   finalize()  runs once, when the cancel is confirmed
    //   token       the credential this attempt uses (only compared, never kept)
    // Resolves to { cancel, reason? } after the attempt finished or `waitMs` passed.
    async request(taskId, entry, { run, finalize, token = null, reissueMs = DEFAULT_REISSUE_MS, waitMs = DEFAULT_WAIT_MS, now = Date.now() }) {
        prune(now);
        let state = forEntry(taskId, entry);
        const credential = fingerprint(token);
        if (state) {
            if (state.state === 'confirmed') return viewOf(state);
            state.finalize = finalize;
            if (!state.inFlight) {
                // Nothing is sent without a credential, so there is nothing to throttle.
                const recent = now - state.issuedAt < reissueMs;
                if (recent && state.credential === credential && state.reason !== 'no_token') return viewOf(state);
            }
        } else {
            state = { taskId, entryRef: new WeakRef(entry), state: 'requested', reason: null, requestedAt: now, issuedAt: 0, updatedAt: now, credential: null, inFlight: null, finalize };
            states.set(taskId, state);
        }

        if (!state.inFlight) {
            state.state = 'requested';
            state.reason = null;
            state.issuedAt = now;
            state.updatedAt = now;
            state.credential = credential;
            state.finalize = finalize;
            const attempt = state.inFlight = (async () => {
                let outcome;
                try {
                    outcome = await run();
                } catch (error) {
                    outcome = { confirmed: false, reason: 'failed' };
                }
                await apply(state, outcome);
            })().finally(() => { if (state.inFlight === attempt) state.inFlight = null; });
        }

        let timer = null;
        await Promise.race([
            state.inFlight || Promise.resolve(),
            new Promise(resolve => { timer = setTimeout(resolve, waitMs); })
        ]);
        clearTimeout(timer);
        return viewOf(state);
    },

    // Current state for a task entry, or null when no cancel was requested.
    view(taskId, entry) {
        return viewOf(forEntry(taskId, entry));
    },

    // Set once by the proxy: how to find a task's live table entry.
    useEntryLookup(lookup) {
        entryLookup = lookup;
    },

    // The entry of the same run was replaced by `replacement`: keep the state with it.
    rebind(taskId, replacement) {
        const state = states.get(taskId);
        if (state && replacement) state.entryRef = new WeakRef(replacement);
    },

    // True while a cancel was requested for the task's live entry and Tapis has not confirmed it.
    async isRequested(taskId) {
        const state = await liveState(taskId);
        return !!state && state.state !== 'confirmed';
    },

    // Called when Tapis confirmed that the task's job is gone.
    async confirm(taskId) {
        const state = await liveState(taskId);
        if (!state || state.state === 'confirmed') return false;
        await confirmState(state);
        return true;
    },

    // Called when a requested cancel did not go through. `final` means nothing will
    // retry it (the waiting submission was closed); otherwise a later confirmation
    // from the vacuum can still finish it.
    async fail(taskId, reason, { final = false } = {}) {
        const state = await liveState(taskId);
        if (!state || state.state === 'confirmed') return false;
        state.state = 'failed';
        state.reason = reason || 'failed';
        state.updatedAt = Date.now();
        if (final) release(state); else prune(Date.now());
        return true;
    },

    reset() {
        states.clear();
        entryLookup = null;
    }
};
