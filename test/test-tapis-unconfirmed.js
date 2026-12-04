'use strict';

// Submissions whose outcome Tapis never reported (timeout, no response, 5xx), and the
// status the vacuum records on every read. A fake Tapis client stands in for Tapis.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../libs/logger');
const statusCodes = require('../libs/statusCodes');
const taskCancel = require('../libs/taskCancel');
const TapisProvider = require('../libs/asr-providers/tapis');
const TapisJobRegistry = require('../libs/tapisJobRegistry');

const { STATES } = TapisJobRegistry;
const HOUR = 3600 * 1000;
const makeJwt = (username, ttlSeconds = 3600) => {
    const payload = Buffer.from(JSON.stringify({ 'tapis/username': username, 'tapis/tenant_id': 'portals', exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url');
    return `header.${payload}.signature`;
};
const timeoutError = () => { const e = new Error('timeout of 1ms exceeded'); e.code = 'ECONNABORTED'; return e; };
const httpError = status => { const e = new Error(`Request failed with status code ${status}`); e.response = { status, data: {} }; return e; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const makeProvider = async (extra = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-unconfirmed-'));
    const provider = new TapisProvider({
        tapis: Object.assign({ baseUrl: 'https://example.tapis.io', tenantId: 'portals', registryPath: path.join(dir, 'registry.json'),
            vacuumIntervalSeconds: 0, submitReconcileSeconds: 1, reconcilePollMs: 5 }, extra.tapis || {}),
        app: { appId: 'nodeodx-ls6', appVersion: '1.0.18' },
        system: { executionSystemId: 'ls6', archiveSystemId: 'ls6' },
        worker: extra.worker || {},
        maxUploadTime: 3600,
        imageSizeMapping: [{ maxImages: 100, nodeCount: 1, logicalQueue: 'vm-small' }]
    });
    await provider.initialize();
    provider.validateToken = async () => true;
    return provider;
};

(async () => {
    const messages = [];
    const original = { info: logger.info, warn: logger.warn, error: logger.error };
    logger.info = m => messages.push(String(m));
    logger.warn = m => messages.push(String(m));
    logger.error = m => messages.push(String(m));
    const token = makeJwt('alice');

    try {
        // One fake Tapis shared by the scenarios below.
        const jobs = new Map();        // uuid -> job object (GET /v3/jobs/<uuid>)
        let searchHits = [];           // jobs returned by the name search
        const searches = [];
        const cancels = [];
        const install = provider => {
            provider.createApiClient = () => ({
                post: async url => {
                    if (url.endsWith('/cancel')) { cancels.push(url); return { status: 200 }; }
                    throw timeoutError(); // every submit gets no answer
                },
                get: async (url, options) => {
                    if (url === '/v3/jobs/search') {
                        searches.push(options.params.search);
                        return { data: { result: searchHits } };
                    }
                    const uuid = decodeURIComponent(url.split('/').pop());
                    if (!jobs.has(uuid)) throw httpError(404);
                    return { data: { result: jobs.get(uuid) } };
                }
            });
        };
        const tasks = new Map();
        const tasktable = { lookup: async id => (tasks.get(id) || {}).obj || null, add: async (id, obj, t) => tasks.set(id, { obj, token: t }) };
        const deps = {
            nodes: { find: () => undefined, filter: () => [], remove() {} },
            routetable: { findByNode: async () => ({}), removeByNode: async () => {} },
            tasktable
        };
        const hit = (jobName, uuid, status = 'QUEUED') => ({ uuid, name: jobName, owner: 'alice', appId: 'nodeodx-ls6', appVersion: '1.0.18', status, created: new Date().toISOString() });
        const submit = async (provider, hostname, taskId, taskStatus) => {
            tasks.set(taskId, { obj: { taskInfo: { uuid: taskId, status: { code: taskStatus } } } });
            await assert.rejects(provider.createNode({}, 10, token, hostname, { aborted: false }, [], [], null, taskId, '/corral/x', {}), /timeout/);
            await provider.registry.flush();
        };

        // ===== a submit with no answer and no job found stays open and is reported unconfirmed =====
        let provider = await makeProvider();
        install(provider);
        await submit(provider, 'clusterodx-10-late-failed', 'task-failed', statusCodes.FAILED);
        let record = provider.registry.get('clusterodx-10-late-failed');
        assert.strictEqual(record.state, STATES.SUBMITTING);
        assert.ok(record.submitFailedAt);
        assert.ok(provider.hasUnconfirmedSubmission('task-failed'));
        assert.deepStrictEqual(provider.taskStatusFields('task-failed'), { tapisStatus: 'UNCONFIRMED', tapisStatusAt: record.submitFailedAt });
        assert.deepStrictEqual(provider.statusFields(record), { tapisStatus: 'UNCONFIRMED', tapisStatusAt: record.submitFailedAt });

        // ===== L.5a: every sweep looks again; a job that turns up late for a failed task is cancelled =====
        searches.length = 0;
        await provider.vacuum(deps);
        await provider.vacuum(deps);
        assert.strictEqual(searches.length, 2, 'one lookup per sweep while the job is not found');
        assert.strictEqual(provider.registry.get('clusterodx-10-late-failed').state, STATES.SUBMITTING);
        assert.deepStrictEqual(cancels, []);
        searchHits = [hit('clusterodx-10-late-failed', 'late-failed-uuid')];
        await provider.vacuum(deps);
        await provider.registry.flush();
        assert.deepStrictEqual(cancels, ['/v3/jobs/late-failed-uuid/cancel'], 'cancelled through the Tapis API');
        record = provider.registry.get('clusterodx-10-late-failed');
        assert.strictEqual(record.state, STATES.DONE);
        assert.strictEqual(record.tapisJobId, 'late-failed-uuid');
        assert.strictEqual(provider.hasUnconfirmedSubmission('task-failed'), false);
        assert.strictEqual(provider.findPendingTask('task-failed'), null, 'a failed task is not given the job');

        // ===== a job that turns up late is cancelled even when its task still looks active =====
        cancels.length = 0;
        searchHits = [];
        await submit(provider, 'clusterodx-10-late-live', 'task-live', statusCodes.RUNNING);
        assert.ok(provider.hasUnconfirmedSubmission('task-live'));
        searchHits = [hit('clusterodx-10-late-live', 'late-live-uuid')];
        await provider.vacuum(deps);
        await provider.registry.flush();
        assert.deepStrictEqual(cancels, ['/v3/jobs/late-live-uuid/cancel'], 'always cancelled through the Tapis API');
        record = provider.registry.get('clusterodx-10-late-live');
        assert.strictEqual(record.state, STATES.DONE);
        assert.strictEqual(record.ownerVerified, true);
        assert.strictEqual(provider.findPendingTask('task-live'), null, 'no pending entry is left behind');
        assert.strictEqual(provider.hasUnconfirmedSubmission('task-live'), false);

        // ===== an expired held token is dropped; with no usable token the record closes after the bound =====
        searchHits = [];
        searches.length = 0;
        const expired = makeJwt('alice', -30);
        await assert.rejects(provider.createNode({}, 10, expired, 'clusterodx-10-expired', { aborted: false }, [], [], null, 'task-expired', '/corral/x', {}), /timeout/);
        assert.ok(provider.hasUnconfirmedSubmission('task-expired'));
        searches.length = 0;
        await provider.vacuum(deps);
        assert.deepStrictEqual(searches.filter(q => q.includes('expired')), [], 'an expired token is not used for lookups');
        assert.strictEqual(provider.unconfirmedSubmissions.has('clusterodx-10-expired'), false, 'the expired token is dropped');
        assert.ok(provider.hasUnconfirmedSubmission('task-expired'), 'still held back inside the bound');
        provider.registry.upsert({ jobName: 'clusterodx-10-expired', submitFailedAt: Date.now() - 40 * 60 * 1000 });
        messages.length = 0;
        await provider.vacuum(deps);
        assert.strictEqual(provider.registry.get('clusterodx-10-expired').state, STATES.DONE);
        assert.strictEqual(provider.registry.get('clusterodx-10-expired').doneReason, 'unconfirmed, no usable token');
        assert.strictEqual(provider.hasUnconfirmedSubmission('task-expired'), false, 'the task can be started again');
        assert.ok(messages.some(m => m.includes('no usable token') && m.includes('clusterodx-10-expired')), 'the closure is logged');

        // After a restart there is no held token at all; the bound is configurable.
        provider = await makeProvider({ tapis: { unconfirmedNoLookupMinutes: 5 } });
        install(provider);
        provider.registry.upsert({ jobName: 'clusterodx-10-restart', taskId: 'task-restart', state: STATES.SUBMITTING, owner: 'alice', ownerTenant: 'portals',
            queue: 'vm-small', submittedAt: Date.now() - 20 * 60 * 1000, submitFailedAt: Date.now() - 3 * 60 * 1000 });
        await provider.vacuum(deps);
        assert.ok(provider.hasUnconfirmedSubmission('task-restart'), 'inside the bound');
        provider.registry.upsert({ jobName: 'clusterodx-10-restart', submitFailedAt: Date.now() - 6 * 60 * 1000 });
        await provider.vacuum(deps);
        assert.strictEqual(provider.hasUnconfirmedSubmission('task-restart'), false, 'past tapis.unconfirmedNoLookupMinutes');

        // ===== lookups per sweep are bounded; the rest wait for the next sweep =====
        provider = await makeProvider({ tapis: { maxReconcileConcurrency: 2 } });
        install(provider);
        searchHits = [];
        for (let i = 0; i < 4; i++) {
            provider.registry.upsert({ jobName: `clusterodx-10-many-${i}`, taskId: `task-many-${i}`, state: STATES.SUBMITTING, owner: 'alice', ownerTenant: 'portals',
                queue: 'vm-small', submittedAt: Date.now(), submitFailedAt: Date.now() });
            provider.unconfirmedSubmissions.set(`clusterodx-10-many-${i}`, { token, startedAt: Date.now() });
        }
        searches.length = 0;
        await provider.vacuum(deps);
        assert.strictEqual(searches.length, 2, 'only the per-sweep budget of lookups runs');
        await provider.vacuum(deps);
        assert.strictEqual(searches.length, 4, 'the next sweep continues');
        assert.strictEqual(new Set(searches).size >= 3, true);

        // ===== a cancel waiting on one job is not confirmed by another job of the task closing =====
        provider = await makeProvider();
        install(provider);
        let finalized = 0;
        const entry = {};
        provider.registry.upsert({ jobName: 'clusterodx-10-first', taskId: 'task-two', tapisJobId: 'first-uuid', state: STATES.DONE, owner: 'alice', ownerTenant: 'portals' });
        provider.registry.upsert({ jobName: 'clusterodx-10-second', taskId: 'task-two', tapisJobId: 'second-uuid', state: STATES.SUBMITTED, owner: 'alice', ownerTenant: 'portals' });
        taskCancel.reset();
        const view = await taskCancel.request('task-two', entry, { run: async () => ({ confirmed: false, awaiting: true }), finalize: async () => { finalized++; }, waitMs: 20 });
        assert.strictEqual(view.cancel, 'requested');
        await provider.settleTaskCancel('task-two', true);
        assert.strictEqual(finalized, 0, 'another job of the task is still open');
        assert.strictEqual(taskCancel.view('task-two', entry).cancel, 'requested');
        provider.registry.setState('second-uuid', STATES.DONE);
        await provider.settleTaskCancel('task-two', true);
        assert.strictEqual(finalized, 1, 'confirmed once no job of the task is open');
        assert.strictEqual(taskCancel.view('task-two', entry).cancel, 'confirmed');
        await provider.settleTaskCancel('task-two', true);
        assert.strictEqual(finalized, 1, 'finalized once');
        taskCancel.reset();

        // A state for an entry that is no longer the live one is dropped and never finalizes.
        let live = {};
        taskCancel.useEntryLookup(async () => live);
        const old = {};
        live = old;
        await taskCancel.request('task-stale', old, { run: async () => ({ confirmed: false, awaiting: true }), finalize: async () => { finalized++; }, waitMs: 20 });
        live = {}; // replaced by a newer entry
        assert.strictEqual(await taskCancel.isRequested('task-stale'), false);
        assert.strictEqual(await taskCancel.confirm('task-stale'), false);
        assert.strictEqual(finalized, 1);
        taskCancel.reset();

        // ===== never found: closed after the queue wait plus grace, not looked up again =====
        searchHits = [];
        await submit(provider, 'clusterodx-10-never', 'task-never', statusCodes.FAILED);
        provider.registry.upsert({ jobName: 'clusterodx-10-never', submittedAt: Date.now() - 20 * HOUR });
        searches.length = 0;
        await provider.vacuum(deps);
        assert.strictEqual(provider.registry.get('clusterodx-10-never').state, STATES.DONE);
        assert.strictEqual(provider.registry.get('clusterodx-10-never').doneReason, 'never confirmed');
        assert.deepStrictEqual(searches.filter(s => s.includes('never')), []);
        assert.strictEqual(provider.hasUnconfirmedSubmission('task-never'), false);

        // ===== a definite rejection is not unconfirmed =====
        const rejecting = await makeProvider();
        rejecting.createApiClient = () => ({ post: async () => { throw httpError(400); }, get: async () => ({ data: { result: [] } }) });
        await assert.rejects(rejecting.createNode({}, 10, token, 'clusterodx-10-rejected', { aborted: false }, [], [], null, 'task-rejected', '/corral/x', {}), /400/);
        assert.strictEqual(rejecting.hasUnconfirmedSubmission('task-rejected'), false);
        assert.strictEqual(rejecting.registry.get('clusterodx-10-rejected').state, STATES.DONE);

        // ===== L.5b: a lookup skipped at the concurrency cap is deferred to the vacuum =====
        provider = await makeProvider({ tapis: { maxReconcileConcurrency: 1, submitReconcileSeconds: 1, reconcilePollMs: 300 } });
        install(provider);
        searchHits = [];
        searches.length = 0;
        tasks.set('task-a', { obj: { taskInfo: { uuid: 'task-a', status: { code: statusCodes.FAILED } } } });
        tasks.set('task-b', { obj: { taskInfo: { uuid: 'task-b', status: { code: statusCodes.FAILED } } } });
        const first = provider.createNode({}, 10, token, 'clusterodx-10-cap-a', { aborted: false }, [], [], null, 'task-a', '/corral/x', {});
        await sleep(100); // the first lookup now holds the only slot
        await assert.rejects(provider.createNode({}, 10, token, 'clusterodx-10-cap-b', { aborted: false }, [], [], null, 'task-b', '/corral/x', {}), /timeout/);
        assert.ok(!searches.some(s => s.includes('cap-b')), 'the second lookup was skipped, not run');
        assert.ok(messages.some(m => m.includes('deferred to the vacuum') && m.includes('cap-b')));
        assert.ok(provider.registry.get('clusterodx-10-cap-b').reconcileDeferredAt, 'the deferral is recorded');
        assert.ok(provider.hasUnconfirmedSubmission('task-b'), 'and the submission stays open');
        // While the slot is taken, a sweep does not run it either.
        await provider.vacuum(deps);
        assert.ok(!searches.some(s => s.includes('cap-b')), 'no room in the sweep: left for the next one');
        await assert.rejects(first, /timeout/);
        // Now there is room: the sweep runs the deferred lookup and finds the job.
        searchHits = [hit('clusterodx-10-cap-b', 'cap-b-uuid')];
        cancels.length = 0;
        // The per-sweep budget equals the cap (1 here); the sweeps take the submissions in turn.
        await provider.vacuum(deps);
        await provider.vacuum(deps);
        assert.ok(searches.some(s => s.includes('cap-b')), 'the sweep ran the deferred lookup');
        assert.ok(cancels.includes('/v3/jobs/cap-b-uuid/cancel'), 'and cancelled the late job of the failed task');

        // ===== worker.cancelUnknownJobs: on cancels the job at registration, off leaves it idling =====
        const orphanJob = name => ({ uuid: 'orphan-uuid', name, owner: 'alice', tenant: 'portals', appId: 'nodeodx-ls6', appVersion: '1.0.18', status: 'RUNNING' });
        const identity = { username: 'alice', tenantId: 'portals' };
        for (const enabled of [false, true]) {
            const p = await makeProvider({ worker: { cancelUnknownJobs: enabled } });
            install(p);
            searchHits = [];
            await submit(p, 'clusterodx-10-orphan', 'task-orphan', statusCodes.FAILED);
            jobs.set('orphan-uuid', orphanJob('clusterodx-10-orphan'));
            cancels.length = 0;
            const answer = await p.cancelUnknownJob(token, identity, 'orphan-uuid');
            await p.registry.flush();
            if (enabled) {
                assert.strictEqual(answer.handled, true, 'on: the unknown job is cancelled at registration');
                assert.deepStrictEqual(cancels, ['/v3/jobs/orphan-uuid/cancel']);
                assert.strictEqual(p.hasUnconfirmedSubmission('task-orphan'), false);
                assert.strictEqual(p.registry.get('clusterodx-10-orphan').state, STATES.DONE);
            } else {
                assert.deepStrictEqual(answer, { handled: false, reason: 'disabled' }, 'off: registration is refused without a cancel');
                assert.deepStrictEqual(cancels, []);
                assert.strictEqual(p.hasUnconfirmedSubmission('task-orphan'), true, 'off: the record is reported unconfirmed');
                assert.strictEqual(p.taskStatusFields('task-orphan').tapisStatus, 'UNCONFIRMED');
                // The vacuum still finds the job and cancels it for the failed task.
                searchHits = [hit('clusterodx-10-orphan', 'orphan-uuid')];
                await p.vacuum(deps);
                assert.deepStrictEqual(cancels, ['/v3/jobs/orphan-uuid/cancel']);
            }
        }

        // ===== every vacuum read records the Tapis status and its time =====
        provider = await makeProvider();
        install(provider);
        provider.registry.upsert({ jobName: 'clusterodx-10-status', taskId: 'task-status', tapisJobId: 'status-uuid', state: STATES.REGISTERED,
            owner: 'alice', ownerTenant: 'portals', queue: 'vm-small', submittedAt: Date.now() });
        provider.activeJobs.set('status-uuid', { jobId: 'clusterodx-10-status', token, status: 'SUBMITTING' });
        const node = { getTapisJobId: () => 'status-uuid', isOnline: () => true, getInfoProperty: (k, d) => k === 'taskQueueCount' ? 1 : d, toString: () => 'n' };
        const busyDeps = Object.assign({}, deps, {
            nodes: { find: fn => [node].find(fn), filter: fn => [node].filter(fn), remove() {} },
            routetable: { findByNode: async () => ({ 'task-status': {} }), removeByNode: async () => {} }
        });
        jobs.set('status-uuid', { status: 'RUNNING' });
        await provider.vacuum(Object.assign({ now: () => 1000 }, busyDeps));
        assert.deepStrictEqual(provider.statusFields(provider.registry.get('status-uuid')), { tapisStatus: 'RUNNING', tapisStatusAt: 1000 });
        jobs.set('status-uuid', { status: 'ARCHIVING' });
        await provider.vacuum(Object.assign({ now: () => 2000 }, busyDeps));
        assert.deepStrictEqual(provider.statusFields(provider.registry.get('status-uuid')), { tapisStatus: 'ARCHIVING', tapisStatusAt: 2000 }, 'a non-terminal status is recorded on each read');
        jobs.set('status-uuid', { status: 'ARCHIVING' });
        await provider.vacuum(Object.assign({ now: () => 3000 }, busyDeps));
        assert.strictEqual(provider.registry.get('status-uuid').tapisStatusAt, 3000, 'an unchanged status still updates the read time');
        assert.strictEqual(provider.registry.get('status-uuid').state, STATES.REGISTERED);
        await provider.registry.flush();

        assert.ok(messages.every(m => !m.includes(token)), 'no log line contains the token');
        assert.ok(!fs.readFileSync(provider.registry.filePath, 'utf8').includes(token), 'the registry never contains the token');
    } finally {
        logger.info = original.info;
        logger.warn = original.warn;
        logger.error = original.error;
    }
    console.log('TAPIS UNCONFIRMED SUBMISSION TEST PASSED');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
