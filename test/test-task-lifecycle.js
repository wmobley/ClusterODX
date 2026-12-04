'use strict';

// Task status and cancel answers for a task that has no worker yet: the Tapis status
// on /info and /tapis, the cancel states (requested, confirmed, failed), the re-issue
// throttle, and the hold on an unconfirmed submission. Uses a fake Tapis HTTP server,
// the real proxy, Tapis provider and job registry; nothing leaves the machine.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Module = require('module');
const config = require('../config');
const utils = require('../libs/utils');
const statusCodes = require('../libs/statusCodes');
const taskCancel = require('../libs/taskCancel');
const TapisProvider = require('../libs/asr-providers/tapis');

const jwt = (username, nonce) => {
    const claims = { 'tapis/username': username, 'tapis/tenant_id': 'portals', 'tapis/token_type': 'access', nonce, exp: Math.floor(Date.now() / 1000) + 3600 };
    return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
};
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const timeoutError = () => { const e = new Error('timeout of 1ms exceeded'); e.code = 'ECONNABORTED'; return e; };
const httpError = status => { const e = new Error(`status ${status}`); e.response = { status, data: {} }; return e; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const call = (port, method, route, body = null) => new Promise((resolve, reject) => {
    const headers = body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {};
    const req = http.request({ hostname: '127.0.0.1', port, path: `${route}${route.includes('?') ? '&' : '?'}token=owner`, method, headers }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(body);
});

(async () => {
    // ---- fake Tapis ---------------------------------------------------------
    let cancelMode = 'ok'; // ok | fail | slow
    let jobStatus = 'QUEUED';
    let searchResult = [];
    const cancelCalls = [];
    const tapis = http.createServer((req, res) => {
        const reply = (status, payload = {}) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
        req.resume();
        if (req.method === 'POST' && /\/cancel$/.test(req.url)) {
            cancelCalls.push(req.url);
            if (cancelMode === 'fail') return reply(500, { message: 'boom' });
            if (cancelMode === 'slow') return setTimeout(() => reply(200, {}), 700);
            return reply(200, {});
        }
        if (req.url.startsWith('/v3/jobs/search')) return reply(200, { result: searchResult });
        if (req.method === 'GET' && req.url.startsWith('/v3/jobs/')) return reply(200, { result: { status: jobStatus } });
        reply(200, { result: [] });
    });
    await listen(tapis);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-lifecycle-'));
    const provider = new TapisProvider({
        tapis: { baseUrl: `http://127.0.0.1:${tapis.address().port}`, tenantId: 'portals', registryPath: path.join(dir, 'jobs.json'),
            vacuumIntervalSeconds: 0, cancelWaitSeconds: 0.15, cancelReissueSeconds: 60, submitReconcileSeconds: 0.2, reconcilePollMs: 20 },
        app: { appId: 'nodeodx-ls6', appVersion: '1.0.18' },
        system: { executionSystemId: 'ls6', archiveSystemId: 'ls6' },
        imageSizeMapping: [{ maxImages: 100, nodeCount: 1, logicalQueue: 'normal' }]
    });
    await provider.initialize();
    const registry = provider.registry;
    const alice = jwt('alice', 'a1');

    // ---- task table and proxy ---------------------------------------------------
    const tasks = new Map();
    const removedDirs = [];
    const tasktableMock = {
        initialize: async () => {},
        lookup: async id => (tasks.get(id) || {}).obj || null,
        lookupToken: async id => (tasks.get(id) || {}).token || null,
        add: async (id, obj, token) => tasks.set(id, { obj, token }),
        delete: async id => tasks.delete(id),
        findByToken: async () => ({}), findWhere: async () => ({})
    };
    const mocks = {
        '../config': { ...config, use_ssl: false, debug: false },
        './taskNew': {},
        './classes/ValueCache': class {},
        './utils': { ...utils, cleanupTemporaryDirectory() {}, rmdir: dirPath => removedDirs.push(dirPath) },
        './accessLog': () => {},
        './logger': { warn() {}, info() {}, error() {}, debug() {} },
        './routetable': { initialize: async () => {}, lookupNode: async () => null, lookupToken: async () => 'owner' },
        './tasktable': tasktableMock,
        './concurrencyMonitor': { decreaseCount() {} },
        './asrProvider': { initialize: async () => {}, get: () => provider, downloadsPath: () => null, onCommit: async () => {}, cleanup: async () => {} }
    };
    const filename = require.resolve('../libs/proxy');
    const loaded = new Module(filename, module);
    const realRequire = Module.createRequire(filename);
    loaded.filename = filename;
    loaded.paths = module.paths;
    loaded.require = name => Object.prototype.hasOwnProperty.call(mocks, name) ? mocks[name] : realRequire(name);
    loaded._compile('const setInterval = () => {};\n' + fs.readFileSync(filename, 'utf8'), filename);
    const servers = await loaded.exports.initialize({ validate: async token => ({ valid: token === 'owner', limits: {} }) });
    await listen(servers[0].server);
    const port = servers[0].server.address().port;

    // The real taskNew, so a failed submission leaves the entry exactly as the service writes it.
    const taskNewFile = require.resolve('../libs/taskNew');
    const realTaskNew = new Module(taskNewFile, module);
    const taskNewRequire = Module.createRequire(taskNewFile);
    realTaskNew.filename = taskNewFile;
    realTaskNew.paths = module.paths;
    realTaskNew.require = name => ({
        'node-libcurl': { Curl: class {} },
        '../config': { ...config, splitmerge: false },
        './nodes': { findBestAvailableNode: async () => null, referenceNode: () => ({}), updateInfo: async () => {}, filter: () => [] },
        './asrProvider': { get: () => provider, isAllowedToCreateNewNodes: () => true, canHandle: () => true, cleanup() {} },
        './utils': mocks['./utils'],
        './logger': mocks['./logger'],
        './tasktable': tasktableMock,
        './routetable': { add: async () => {} }
    }[name] || taskNewRequire(name));
    realTaskNew._compile(fs.readFileSync(taskNewFile, 'utf8'), taskNewFile);
    const startRealTask = taskId => realTaskNew.exports.process({ headers: {} }, { writeHead() {}, setHeader() {}, end() {} },
        { approveNewTask: async () => ({ approved: true }) }, taskId,
        { options: [], taskName: 'real', fileNames: ['a.jpg'], imagesCount: 1, dateCreated: null }, alice, {}, async () => []);
    const waitFor = async (condition, what) => {
        for (let i = 0; i < 100 && !(await condition()); i++) await sleep(20);
        assert.ok(await condition(), what);
    };
    // Every submit gets no answer, as with a timeout.
    const realCreateApiClient = provider.createApiClient.bind(provider);
    provider.createApiClient = token => {
        const client = realCreateApiClient(token);
        return { get: (...args) => client.get(...args), post: (url, ...args) => url === '/v3/jobs/submit' ? Promise.reject(timeoutError()) : client.post(url, ...args) };
    };

    let counter = 0;
    // A task waiting for its worker: one Tapis job, a pending entry, a registry record, a task table entry.
    const seedTask = ({ token = alice, status = statusCodes.RUNNING } = {}) => {
        counter++;
        const taskId = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
        const jobName = `clusterodx-0-t${counter}`;
        const tapisJobId = `tj-${counter}`;
        registry.upsert({ jobName, taskId, tapisJobId, state: 'submitted', owner: 'alice', ownerTenant: 'portals', queue: 'normal', submittedAt: Date.now() });
        const pending = { taskId, jobId: jobName, tapisJobId, token, tapisJobOwner: 'alice', tapisJobOwnerTenant: 'portals' };
        for (const key of [jobName, tapisJobId, taskId]) provider.pendingTasks.set(key, pending);
        provider.activeJobs.set(tapisJobId, { jobId: jobName, tapisJobId, token });
        const entry = { taskInfo: { uuid: taskId, name: 't', status: { code: status } }, output: [], abort: options => provider.destroyMachine(jobName, options) };
        tasks.set(taskId, { token: 'owner', obj: entry });
        return { taskId, jobName, tapisJobId, entry };
    };
    const cancel = taskId => call(port, 'POST', '/task/cancel', JSON.stringify({ uuid: taskId }));
    const info = taskId => call(port, 'GET', `/task/${taskId}/info`);
    const codeOf = entry => entry.taskInfo.status.code;

    try {
        // ===== L.3: status on /info and /tapis =====
        let t = seedTask();
        let result = await info(t.taskId);
        assert.strictEqual(result.status, 200);
        assert.strictEqual(result.body.tapisStatus, null, 'no status read yet: present and null');
        assert.strictEqual(result.body.tapisStatusAt, null);
        assert.ok(!('cancel' in result.body), 'no cancel field before a cancel');
        registry.upsert({ jobName: t.jobName, tapisStatus: 'QUEUED', tapisStatusAt: 1700000000000 });
        result = await info(t.taskId);
        assert.strictEqual(result.body.tapisStatus, 'QUEUED');
        assert.strictEqual(result.body.tapisStatusAt, 1700000000000);
        assert.strictEqual(result.body.status.code, statusCodes.RUNNING, 'the task status is untouched');
        result = await call(port, 'GET', `/task/${t.taskId}/tapis`);
        assert.strictEqual(result.body.tapisStatus, 'QUEUED');
        assert.strictEqual(result.body.tapisStatusAt, 1700000000000);
        assert.strictEqual(result.body.state, 'submitted', '/tapis keeps the registry state');
        assert.strictEqual(result.body.tapisJobId, t.tapisJobId);

        // ===== L.4: confirmed cancel, answered 200 with the body =====
        cancelMode = 'ok';
        let before = cancelCalls.length;
        result = await cancel(t.taskId);
        assert.deepStrictEqual([result.status, result.body], [200, { success: true, cancel: 'confirmed' }]);
        assert.strictEqual(codeOf(t.entry), statusCodes.CANCELED);
        assert.strictEqual(t.entry.abort, null);
        assert.strictEqual(cancelCalls.length, before + 1);
        assert.ok(removedDirs.includes(`tmp/${t.taskId}`), 'the directory goes once the cancel is confirmed');
        result = await cancel(t.taskId);
        assert.deepStrictEqual([result.status, result.body], [200, { success: true, cancel: 'confirmed' }], 'a later cancel answers confirmed');
        assert.strictEqual(cancelCalls.length, before + 1, 'and does not call Tapis again');
        result = await info(t.taskId);
        assert.strictEqual(result.body.cancel, 'confirmed');
        assert.strictEqual(result.body.status.code, statusCodes.CANCELED);

        // ===== L.4: requested, not confirmed: nothing is closed, repeats do not call Tapis =====
        cancelMode = 'slow';
        t = seedTask();
        removedDirs.length = 0;
        before = cancelCalls.length;
        result = await cancel(t.taskId);
        assert.deepStrictEqual([result.status, result.body], [200, { success: false, cancel: 'requested' }]);
        assert.strictEqual(codeOf(t.entry), statusCodes.RUNNING, 'not marked canceled before Tapis confirms');
        assert.deepStrictEqual(removedDirs, [], 'the directory is kept before Tapis confirms');
        assert.ok(tasks.has(t.taskId));
        result = await info(t.taskId);
        assert.strictEqual(result.body.cancel, 'requested');
        assert.strictEqual(result.body.status.code, statusCodes.RUNNING);
        result = await cancel(t.taskId);
        assert.deepStrictEqual(result.body, { success: false, cancel: 'requested' });
        assert.strictEqual(cancelCalls.length, before + 1, 'a repeat while the cancel is in flight does not call Tapis again');
        await sleep(900);
        assert.strictEqual(codeOf(t.entry), statusCodes.CANCELED, 'confirmed in the background: now canceled');
        assert.deepStrictEqual(removedDirs, [`tmp/${t.taskId}`]);
        result = await info(t.taskId);
        assert.strictEqual(result.body.cancel, 'confirmed');
        result = await cancel(t.taskId);
        assert.deepStrictEqual(result.body, { success: true, cancel: 'confirmed' });
        assert.strictEqual(cancelCalls.length, before + 1);

        // ===== L.4: failed, throttle, re-issue =====
        cancelMode = 'fail';
        t = seedTask();
        before = cancelCalls.length;
        result = await cancel(t.taskId);
        assert.deepStrictEqual([result.status, result.body], [200, { success: false, cancel: 'failed', reason: 'failed' }]);
        assert.strictEqual(codeOf(t.entry), statusCodes.RUNNING);
        assert.strictEqual(cancelCalls.length, before + 1);
        result = await info(t.taskId);
        assert.deepStrictEqual([result.body.cancel, result.body.cancelReason], ['failed', 'failed']);
        result = await cancel(t.taskId); // WebODM resends every 60 s; the throttle is 60 s here
        assert.deepStrictEqual(result.body, { success: false, cancel: 'failed', reason: 'failed' });
        assert.strictEqual(cancelCalls.length, before + 1, 'a repeat inside the throttle does not call Tapis');
        provider.config.tapis.cancelReissueSeconds = 0.05;
        await sleep(80);
        cancelMode = 'ok';
        result = await cancel(t.taskId);
        assert.deepStrictEqual(result.body, { success: true, cancel: 'confirmed' }, 'after the throttle the cancel is sent again');
        assert.strictEqual(cancelCalls.length, before + 2);
        assert.strictEqual(codeOf(t.entry), statusCodes.CANCELED);
        provider.config.tapis.cancelReissueSeconds = 60;

        // ===== no usable token keeps its own answer =====
        t = seedTask({ token: null });
        before = cancelCalls.length;
        result = await cancel(t.taskId);
        assert.deepStrictEqual([result.status, result.body], [200, { success: false, error: 'cancel_not_confirmed' }]);
        assert.strictEqual(cancelCalls.length, before, 'no token: nothing is sent');
        assert.strictEqual(codeOf(t.entry), statusCodes.RUNNING);

        // ===== L.5c: an unconfirmed submission, as left by the real submit path =====
        const taskId = '00000000-0000-4000-8000-0000000000ff';
        await startRealTask(taskId);
        await waitFor(() => (tasks.get(taskId).obj.taskInfo.status.code === statusCodes.FAILED), 'the failed submit marks the task FAILED');
        const entry = tasks.get(taskId).obj;
        assert.strictEqual(entry.abort, undefined, 'the entry written after a failed submit has no abort function');
        const unconfirmed = provider.registry.forTask(taskId)[0];
        const jobName = unconfirmed.jobName;
        assert.strictEqual(unconfirmed.state, 'submitting');
        assert.ok(provider.hasUnconfirmedSubmission(taskId));
        result = await info(taskId);
        assert.strictEqual(result.body.tapisStatus, 'UNCONFIRMED');
        assert.strictEqual(result.body.tapisStatusAt, unconfirmed.submitFailedAt);
        const tapisAnswer = await call(port, 'GET', `/task/${taskId}/tapis`);
        assert.strictEqual(tapisAnswer.body.tapisStatus, 'UNCONFIRMED', '/tapis and /info report the same record');
        assert.strictEqual(tapisAnswer.body.tapisJobId, null);
        assert.strictEqual(tapisAnswer.body.jobName, jobName);
        result = await call(port, 'POST', '/task/restart', JSON.stringify({ uuid: taskId }));
        assert.match(result.body.error, /submission_unconfirmed/, 'a restart is refused while the submission is unconfirmed');
        assert.strictEqual(result.body.success, undefined);

        // A cancel for the failed task waits for the job: requested, nothing closed, no Tapis call.
        before = cancelCalls.length;
        removedDirs.length = 0;
        result = await cancel(taskId);
        assert.deepStrictEqual([result.status, result.body], [200, { success: false, cancel: 'requested' }]);
        assert.strictEqual(codeOf(entry), statusCodes.FAILED, 'not canceled while the job may exist');
        assert.deepStrictEqual(removedDirs, []);
        assert.strictEqual(cancelCalls.length, before);
        result = await cancel(taskId); // WebODM resends
        assert.deepStrictEqual(result.body, { success: false, cancel: 'requested' }, 'a resent cancel is still not confirmed');
        assert.strictEqual(codeOf(entry), statusCodes.FAILED);
        result = await info(taskId);
        assert.deepStrictEqual([result.body.cancel, result.body.cancelReason], ['requested', 'awaiting_submission']);

        // The vacuum finds the job and cancels it: the waiting cancel is confirmed.
        const vacuumDeps = {
            nodes: { find: () => undefined, filter: () => [], remove() {} },
            routetable: { findByNode: async () => ({}), removeByNode: async () => {} },
            tasktable: tasktableMock
        };
        searchResult = [{ uuid: 'tj-late', name: jobName, appId: 'nodeodx-ls6', appVersion: '1.0.18', owner: 'alice', status: 'QUEUED', created: new Date().toISOString() }];
        cancelMode = 'ok';
        await provider.vacuum(vacuumDeps);
        assert.deepStrictEqual(cancelCalls.slice(before), ['/v3/jobs/tj-late/cancel']);
        assert.strictEqual(codeOf(entry), statusCodes.CANCELED, 'the cancel completes once the job is cancelled');
        result = await info(taskId);
        assert.strictEqual(result.body.cancel, 'confirmed');
        assert.notStrictEqual(result.body.tapisStatus, 'UNCONFIRMED');
        result = await cancel(taskId);
        assert.deepStrictEqual(result.body, { success: true, cancel: 'confirmed' });

        // ===== a first cancel on a failed task with an unconfirmed submission also waits =====
        searchResult = [];
        const failedId = '00000000-0000-4000-8000-0000000000fe';
        await startRealTask(failedId);
        await waitFor(() => (tasks.get(failedId).obj.taskInfo.status.code === statusCodes.FAILED), 'second failed submit');
        result = await cancel(failedId);
        assert.deepStrictEqual(result.body, { success: false, cancel: 'requested' });
        assert.strictEqual(codeOf(tasks.get(failedId).obj), statusCodes.FAILED);

        // ===== a cancel before the submission is recorded is not confirmed until the submit ends =====
        const earlyId = '00000000-0000-4000-8000-0000000000fd';
        const realValidate = provider.validateToken;
        provider.validateToken = async () => { await sleep(400); throw httpError(401); };
        removedDirs.length = 0;
        const early = startRealTask(earlyId);
        await sleep(100); // the submission is under way; no job is recorded yet
        result = await cancel(earlyId);
        assert.deepStrictEqual(result.body, { success: false, cancel: 'requested' }, 'not confirmed while createNode may still create the job');
        assert.strictEqual(codeOf(tasks.get(earlyId).obj), statusCodes.RUNNING);
        await early;
        await waitFor(() => (tasks.get(earlyId).obj.taskInfo.status.code === statusCodes.CANCELED), 'no job was created, so the cancel completes');
        result = await info(earlyId);
        assert.strictEqual(result.body.cancel, 'confirmed');
        assert.strictEqual(codeOf(tasks.get(earlyId).obj), statusCodes.CANCELED, 'the failed submit does not overwrite the canceled status');
        assert.strictEqual(provider.creatingNodes.size, 0);
        provider.validateToken = realValidate;

        // ===== a cancel state never acts on a newer entry of the same task =====
        cancelMode = 'slow';
        t = seedTask();
        result = await cancel(t.taskId);
        assert.deepStrictEqual(result.body, { success: false, cancel: 'requested' });
        const newer = { taskInfo: { uuid: t.taskId, name: 'again', status: { code: statusCodes.RUNNING } }, output: [], abort: () => {} };
        tasks.set(t.taskId, { token: 'owner', obj: newer }); // the task was started again
        await sleep(900);
        assert.strictEqual(tasks.get(t.taskId).obj, newer, 'the old cancel did not replace the new entry');
        assert.strictEqual(codeOf(newer), statusCodes.RUNNING, 'nor change its status');
        assert.strictEqual(await taskCancel.isRequested(t.taskId), false);
        result = await info(t.taskId);
        assert.ok(!('cancel' in result.body), 'the new entry reports no cancel');
        cancelMode = 'ok';

        // ===== the cancel state belongs to the task table entry =====
        taskCancel.reset();
        assert.strictEqual(taskCancel.view('x', {}), null);
    } finally {
        servers[0].server.close();
        tapis.close();
    }
    console.log('TASK LIFECYCLE TEST PASSED');
    process.exit(0);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
