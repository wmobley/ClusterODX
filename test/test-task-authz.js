'use strict';

// Task routes with cloud-provider `tapis`: every task-scoped route needs the task
// owner (a Tapis-accepted token of the user who submitted it) or, on the routes
// that allow it, the service credential. Uses a fake Tapis server and a real
// proxy, Tapis provider, job registry and cloud provider; nothing leaves the machine.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const Module = require('module');
const config = require('../config');
const utils = require('../libs/utils');
const statusCodes = require('../libs/statusCodes');
const TapisCloudProvider = require('../libs/cloud-providers/TapisCloudProvider');
const TapisProvider = require('../libs/asr-providers/tapis');
const serviceCredential = require('../libs/serviceCredential');
const { markVerified, extractUserFromToken } = require('../libs/tapisIdentity');

const SERVICE_CURRENT = 'svc-current-value';
const SERVICE_NEXT = 'svc-next-value';
const T_TABLE = '11111111-1111-4111-8111-111111111111';
const T_ROUTED = '22222222-2222-4222-8222-222222222222';
const T_BOB = '33333333-3333-4333-8333-333333333333';
const T_UNKNOWN = '44444444-4444-4444-8444-444444444444';
const T_PENDING = '55555555-5555-4555-8555-555555555555';
const T_LEGACY = '66666666-6666-4666-8666-666666666666';
const T_LEGACY_SUBMITTING = '77777777-7777-4777-8777-777777777777';
const T_NO_OWNER = '88888888-8888-4888-8888-888888888888';
const T_UNVERIFIED = '99999999-9999-4999-8999-999999999999';
const T_EXACT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const T_NEW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const jwt = ({ username, tenant = 'portals', type = 'access', expiresIn = 600, nonce = '' }) => {
    const claims = { 'tapis/username': username, 'tapis/tenant_id': tenant, 'tapis/token_type': type, nonce,
        exp: Math.floor(Date.now() / 1000) + expiresIn };
    return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
};

const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const close = server => new Promise(resolve => server.close(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const request = (port, method, route, { token, service, headers = {}, body = null, contentType = 'application/json' } = {}) => new Promise((resolve, reject) => {
    const query = token === undefined ? '' : `${route.includes('?') ? '&' : '?'}token=${token}`;
    const allHeaders = Object.assign({}, headers);
    if (service !== undefined) allHeaders['X-ODX-Service'] = service;
    if (body !== null) {
        allHeaders['Content-Type'] = contentType;
        allHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: `${route}${query}`, method, headers: allHeaders }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
            let parsed = data;
            try { parsed = data ? JSON.parse(data) : null; } catch (_e) { /* keep text */ }
            resolve({ status: res.statusCode, body: parsed });
        });
    });
    req.setTimeout(3000, () => req.destroy(new Error(`Request timed out: ${method} ${route}`)));
    req.on('error', reject);
    req.end(body);
});

const loadModule = (file, mocks) => {
    const filename = require.resolve(file);
    const loaded = new Module(filename, module);
    const realRequire = Module.createRequire(filename);
    loaded.filename = filename;
    loaded.paths = module.paths;
    loaded.require = name => Object.prototype.hasOwnProperty.call(mocks, name) ? mocks[name] : realRequire(name);
    loaded._compile('const setInterval = () => {};\n' + fs.readFileSync(filename, 'utf8'), filename);
    return loaded.exports;
};

const AUTH_ERRORS = new Set(['auth_required', 'token_invalid', 'token_expired', 'auth_unavailable', 'not_found']);
const refusedByGate = result => (result.status === 401 || result.status === 404 || result.status === 503) &&
    !!result.body && AUTH_ERRORS.has(result.body.error);

(async () => {
    // ---- fake Tapis -----------------------------------------------------------
    const accepted = new Set();
    const tapisCalls = [];
    let tapisDown = false;
    let submitResult = 'ok'; // ok | reject
    const tapis = http.createServer((req, res) => {
        const token = req.headers['x-tapis-token'];
        tapisCalls.push({ method: req.method, url: req.url, token });
        const reply = (status, payload = {}) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
        if (tapisDown) return reply(503);
        if (!accepted.has(token)) return reply(401);
        if (req.method === 'POST' && req.url === '/v3/jobs/submit') {
            req.resume();
            return submitResult === 'ok' ? reply(200, { result: { uuid: 'tapis-job-new' } }) : reply(400, { message: 'rejected' });
        }
        reply(200, { result: [] });
    });
    await listen(tapis);
    const baseUrl = `http://127.0.0.1:${tapis.address().port}`;
    const tapisSystemCalls = () => tapisCalls.filter(call => call.url === '/v3/systems').length;

    // ---- tokens ---------------------------------------------------------------
    const alice1 = jwt({ username: 'alice', expiresIn: 600, nonce: 'a1' });
    const alice2 = jwt({ username: 'Alice', expiresIn: 1200, nonce: 'a2' }); // rotated, later expiry, other case
    const bob = jwt({ username: 'bob', nonce: 'b' });
    const unacceptedAlice = jwt({ username: 'alice', expiresIn: 3000, nonce: 'unaccepted' }); // names the owner but Tapis does not accept it
    const wrongTenantAlice = jwt({ username: 'alice', tenant: 'other', nonce: 'wt' });
    const refreshAlice = jwt({ username: 'alice', type: 'refresh', nonce: 'rf' });
    const expiredAlice = jwt({ username: 'alice', expiresIn: -30, nonce: 'ex' });
    [alice1, alice2, bob, wrongTenantAlice, refreshAlice].forEach(token => accepted.add(token));
    const identityOf = token => markVerified(extractUserFromToken(token));

    // ---- provider, registry, tables ---------------------------------------------
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-authz-'));
    const provider = new TapisProvider({
        tapis: { baseUrl, tenantId: 'portals', submitReconcileSeconds: 0, registryPath: path.join(dir, 'tapis-jobs.json') },
        app: { appId: 'nodeodx-ls6', appVersion: '1.0.18' },
        system: { executionSystemId: 'ls6', archiveSystemId: 'ls6', logicalQueue: 'normal', queueFilter: ['normal'] },
        scheduler: { defaultAllocation: 'PT2050-DataX' },
        job: { maxJobTime: '02:00:00', nodeCount: 1, coresPerNode: 16, memoryMB: 8192, maxNodesPerJob: 4,
            appArgs: [{ name: 'cluster_control_url', arg: 'https://cluster.example/webhook/register-node' }], envVariables: [] },
        imageSizeMapping: [{ maxImages: 1000, jobCount: 1, nodeCount: 1, logicalQueue: 'normal', coresPerNode: 16, maxConcurrency: 16, memoryMB: 8192, maxJobTime: '02:00:00' }]
    });
    await provider.initialize();
    const registry = provider.registry;

    const record = (taskId, extra) => registry.upsert(Object.assign({
        jobName: `job-${taskId}`, taskId, tapisJobId: `tj-${taskId}`, state: 'registered',
        owner: 'alice', ownerTenant: 'portals', ownerUsername: 'alice', ownerVerified: true
    }, extra));

    const workerRequests = [];
    const worker = http.createServer((req, res) => {
        workerRequests.push({ url: req.url, headers: req.headers });
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, from: 'worker' }));
    });
    await listen(worker);
    const node = {
        getToken: () => 'worker-token', proxyTargetUrl: () => `http://127.0.0.1:${worker.address().port}`,
        isOnline: () => true, taskInfo: async () => ({ uuid: 'x' })
    };

    const routes = new Map();
    const tasks = new Map();
    const aborts = [];
    const routetableMock = {
        initialize: async () => {},
        lookup: async id => routes.get(id) || null,
        lookupNode: async id => (routes.get(id) || {}).node || null,
        lookupToken: async id => (routes.get(id) || {}).token || null,
        findWhere: async (predicate, activeOnly) => {
            const result = {};
            for (const [id, entry] of routes.entries()) if (predicate(id)) result[id] = entry;
            return result;
        },
        findByToken: async () => ({})
    };
    const tasktableMock = {
        initialize: async () => {},
        lookup: async id => (tasks.get(id) || {}).obj || null,
        lookupToken: async id => (tasks.get(id) || {}).token || null,
        findWhere: async predicate => {
            const result = {};
            for (const [id, entry] of tasks.entries()) if (predicate(id)) result[id] = entry.obj;
            return result;
        },
        findByToken: async () => ({}),
        add: async (id, obj, token) => tasks.set(id, { obj, token }),
        delete: async id => tasks.delete(id)
    };
    const seedTable = (id, token = alice1) => tasks.set(id, {
        token,
        obj: {
            taskInfo: { uuid: id, name: 'task', status: { code: statusCodes.RUNNING } }, output: ['line'],
            abort: options => aborts.push({ id, options })
        }
    });
    const reseed = () => {
        routes.clear(); tasks.clear(); aborts.length = 0;
        seedTable(T_TABLE);
        seedTable(T_BOB, bob);
        routes.set(T_ROUTED, { node, token: alice1 });
    };

    const createdContexts = [];
    const taskNewMock = {
        getTaskIdFromPath: p => { const m = p.match(/\/([\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+)$/); return m ? m[1] : null; },
        createContext: async (req, res) => {
            const uuid = req.headers['set-uuid'] || T_NEW;
            createdContexts.push(uuid);
            return { uuid, tmpPath: path.join(dir, uuid), die: error => utils.json(res, { error }) };
        },
        formDataParser: (req, onFinish) => { req.resume(); onFinish({ error: 'stop here' }); },
        process: async () => {}
    };
    const warnings = [];
    node.getInfo = () => ({ engineVersion: '1', engine: 'odm' });
    node.getOptions = async () => [];
    const mocks = {
        '../config': { ...config, use_ssl: false, debug: false, splitmerge: false, service_secrets: [SERVICE_CURRENT, SERVICE_NEXT, 'svc-third-ignored'] },
        './taskNew': taskNewMock,
        './utils': { ...utils, cleanupTemporaryDirectory() {}, rmdir() {}, markTaskAsCommitted() {} },
        './accessLog': () => {},
        './logger': { warn: message => warnings.push(message), info() {}, error() {}, debug() {} },
        './nodes': { referenceNode: () => node },
        './routetable': routetableMock,
        './tasktable': tasktableMock,
        './concurrencyMonitor': { decreaseCount() {}, checkCommitLimitReached: () => false },
        './asrProvider': { get: () => provider, downloadsPath: () => null, onCommit() {}, cleanup() {} }
    };
    const proxy = loadModule('../libs/proxy', mocks);
    const cloud = new TapisCloudProvider({ baseUrl, tenantId: 'portals', cacheSeconds: 300, timeoutMs: 400 });
    const servers = await proxy.initialize(cloud);
    const server = servers[0].server;
    await listen(server);
    const port = server.address().port;
    const call = (method, route, options) => request(port, method, route, options);

    // Registry owners.
    record(T_TABLE); record(T_ROUTED); record(T_BOB, { owner: 'bob', ownerUsername: 'bob' });
    record(T_LEGACY, { ownerVerified: undefined, ownerUsername: undefined, state: 'registered' });
    record(T_LEGACY_SUBMITTING, { ownerVerified: undefined, ownerUsername: undefined, state: 'submitting' });
    record(T_NO_OWNER, { ownerVerified: undefined, ownerUsername: undefined, owner: undefined, ownerTenant: undefined });
    record(T_UNVERIFIED, { ownerVerified: false, ownerUsername: undefined, state: 'submitted' });
    record(T_EXACT);
    // upsert merges, so undefined fields above must be removed explicitly.
    for (const id of [T_LEGACY, T_LEGACY_SUBMITTING, T_NO_OWNER]) {
        const stored = registry.get(id);
        delete stored.ownerVerified; delete stored.ownerUsername;
        if (id === T_NO_OWNER) { delete stored.owner; delete stored.ownerTenant; }
    }

    try {
        // ===== every task route: no credential, wrong owner, owner, service header =====
        const rows = [
            { name: 'GET info', method: 'GET', route: id => `/task/${id}/info`, service: true },
            { name: 'GET info with_output', method: 'GET', route: id => `/task/${id}/info?with_output=0`, service: true },
            { name: 'GET output', method: 'GET', route: id => `/task/${id}/output`, service: true },
            { name: 'GET download', method: 'GET', route: id => `/task/${id}/download/all.zip`, service: true },
            { name: 'GET resume', method: 'GET', route: id => `/task/${id}/resume`, service: true },
            { name: 'GET tapis', method: 'GET', route: id => `/task/${id}/tapis`, service: true },
            { name: 'GET other', method: 'GET', route: id => `/task/${id}/other/thing`, service: true },
            { name: 'POST cancel', method: 'POST', route: () => '/task/cancel', body: id => JSON.stringify({ uuid: id }), service: true },
            { name: 'POST remove', method: 'POST', route: () => '/task/remove', body: id => JSON.stringify({ uuid: id }), service: true },
            { name: 'POST restart', method: 'POST', route: () => '/task/restart', body: id => JSON.stringify({ uuid: id }), service: true },
            { name: 'POST resume', method: 'POST', route: () => '/task/resume', body: id => JSON.stringify({ uuid: id }), service: false }
        ];
        const run = (row, id, credentials) => {
            reseed();
            return call(row.method, row.route(id), Object.assign({ body: row.body ? row.body(id) : null }, credentials));
        };
        for (const row of rows) {
            for (const id of [T_TABLE, T_ROUTED]) {
                const label = `${row.name} on ${id === T_TABLE ? 'table' : 'routed'} task`;
                let result = await run(row, id, {});
                assert.deepStrictEqual([result.status, result.body], [401, { error: 'auth_required' }], `${label}: no credential`);
                result = await run(row, id, { token: bob });
                assert.deepStrictEqual([result.status, result.body], [404, { error: 'not_found' }], `${label}: non-owner`);
                const unknown = await run(row, T_UNKNOWN, { token: bob });
                assert.deepStrictEqual(result, unknown, `${label}: the answer for a non-owner matches the answer for an unknown task`);
                result = await run(row, id, { token: alice1 });
                assert.ok(!refusedByGate(result), `${label}: owner is let through (${JSON.stringify(result)})`);
                result = await run(row, id, { token: alice2 });
                assert.ok(!refusedByGate(result), `${label}: owner with a rotated token is let through`);
                result = await run(row, id, { token: unacceptedAlice });
                assert.deepStrictEqual([result.status, result.body], [401, { error: 'token_invalid' }], `${label}: token Tapis refuses`);
                result = await run(row, id, { token: expiredAlice });
                assert.deepStrictEqual([result.status, result.body], [401, { error: 'token_expired' }], `${label}: expired token`);
                result = await run(row, id, { service: SERVICE_CURRENT, token: 'garbage-expired' });
                if (row.service) assert.ok(!refusedByGate(result), `${label}: service header with a garbage token (${JSON.stringify(result)})`);
                else assert.deepStrictEqual([result.status, result.body], [401, { error: 'token_invalid' }], `${label}: header not accepted here`);
                result = await run(row, id, { service: SERVICE_CURRENT });
                if (row.service) assert.ok(!refusedByGate(result), `${label}: service header alone`);
                else assert.deepStrictEqual([result.status, result.body], [401, { error: 'auth_required' }], `${label}: header alone not accepted here`);
                result = await run(row, id, { service: SERVICE_NEXT });
                if (row.service) assert.ok(!refusedByGate(result), `${label}: second rotation value`);
                // A wrong or missing header falls through to user authentication.
                result = await run(row, id, { service: 'wrong-value' });
                assert.deepStrictEqual([result.status, result.body], [401, { error: 'auth_required' }], `${label}: wrong header, no token`);
                result = await run(row, id, { service: 'svc-third-ignored' });
                assert.deepStrictEqual([result.status, result.body], [401, { error: 'auth_required' }], `${label}: only two values are accepted`);
                result = await run(row, id, { service: 'wrong-value', token: alice1 });
                assert.ok(!refusedByGate(result), `${label}: wrong header, owner token falls through to the owner`);
                result = await run(row, id, { service: 'wrong-value', token: bob });
                assert.deepStrictEqual([result.status, result.body], [404, { error: 'not_found' }], `${label}: wrong header, other user's token`);
            }
        }

        // Owner reads reach the data; the header never reaches a worker.
        reseed();
        let result = await call('GET', `/task/${T_TABLE}/info`, { token: alice1 });
        assert.strictEqual(result.status, 200);
        assert.strictEqual(result.body.uuid, T_TABLE);
        result = await call('GET', `/task/${T_TABLE}/output`, { service: SERVICE_CURRENT });
        assert.deepStrictEqual(result.body, ['line']);
        workerRequests.length = 0;
        result = await call('GET', `/task/${T_ROUTED}/info`, { service: SERVICE_CURRENT, token: 'garbage' });
        assert.strictEqual(result.body.from, 'worker');
        assert.strictEqual(workerRequests.length, 1);
        assert.ok(!('x-odx-service' in workerRequests[0].headers), 'the service header is not forwarded to workers');
        assert.ok(workerRequests[0].url.includes('token=worker-token') && !workerRequests[0].url.includes('garbage'));

        // A service request never contacts Tapis for authorization.
        const systemCallsBefore = tapisSystemCalls();
        await call('GET', `/task/${T_TABLE}/info`, { service: SERVICE_CURRENT, token: alice1 });
        await call('GET', `/task/${T_TABLE}/info`, { service: SERVICE_CURRENT });
        assert.strictEqual(tapisSystemCalls(), systemCallsBefore);

        // Tenant pin and token type.
        result = await call('GET', `/task/${T_TABLE}/info`, { token: wrongTenantAlice });
        assert.deepStrictEqual([result.status, result.body], [401, { error: 'token_invalid' }]);
        result = await call('GET', `/task/${T_TABLE}/info`, { token: refreshAlice });
        assert.deepStrictEqual([result.status, result.body], [401, { error: 'token_invalid' }]);

        // ===== routes the header can never use =====
        for (const [method, route, body] of [
            ['POST', '/task/new/init'], ['POST', '/task/new'], ['POST', `/task/new/upload/${T_TABLE}`],
            ['POST', `/task/new/commit/${T_TABLE}`], ['GET', '/task/list'], ['GET', '/cache/clear'], ['GET', '/']
        ]) {
            reseed();
            result = await call(method, route, { service: SERVICE_CURRENT, token: 'garbage', body: body || null });
            assert.strictEqual(result.status, 401, `header refused on ${method} ${route}`);
            result = await call(method, route, { service: SERVICE_CURRENT });
            assert.strictEqual(result.status, 401, `header alone refused on ${method} ${route}`);
        }
        result = await call('POST', '/commit', { service: SERVICE_CURRENT, body: JSON.stringify({ uuid: T_TABLE }) });
        assert.strictEqual(result.status, 404, '/commit is not served for Tapis nodes, header or not');

        // ===== static-looking paths under /task/ are gated; other static files are not =====
        reseed();
        for (const ext of ['js', 'css', 'ico', 'woff', 'ttf']) {
            for (const route of [`/task/${T_TABLE}/download/x.${ext}`, `//task/${T_TABLE}/download/x.${ext}`, `/%74ask/${T_TABLE}/download/x.${ext}`, `/task/${T_ROUTED}/download/x.${ext}`]) {
                workerRequests.length = 0;
                result = await call('GET', route, {});
                assert.strictEqual(result.status, 401, `${route} without credentials`);
                result = await call('GET', route, { token: bob });
                if (route.startsWith('/task/')) assert.strictEqual(result.status, 404, `${route} for another user`);
                assert.strictEqual(workerRequests.length, 0, `${route}: nothing reached a worker`);
            }
        }
        result = await call('GET', `/task/${T_ROUTED}/download/x.js`, { service: SERVICE_CURRENT });
        assert.strictEqual(result.status, 200);
        workerRequests.length = 0;
        result = await call('GET', '/static/app.js', { service: SERVICE_CURRENT });
        assert.strictEqual(workerRequests.length, 1, 'ordinary static files are still served');
        assert.ok(!('x-odx-service' in workerRequests[0].headers), 'the header is removed on static paths too');

        // ===== list, cache, info, options =====
        reseed();
        result = await call('GET', '/task/list', { token: alice1 });
        assert.deepStrictEqual(result.body.map(item => item.uuid).sort(), [T_ROUTED, T_TABLE].sort());
        result = await call('GET', '/task/list', { token: alice2 });
        assert.deepStrictEqual(result.body.map(item => item.uuid).sort(), [T_ROUTED, T_TABLE].sort(), 'a rotated token lists the same tasks');
        result = await call('GET', '/task/list', { token: bob });
        assert.deepStrictEqual(result.body.map(item => item.uuid), [T_BOB]);
        result = await call('GET', '/task/list', {});
        assert.strictEqual(result.status, 401);
        result = await call('GET', '/cache/clear', { token: alice1 });
        assert.deepStrictEqual(result.body, { ok: true });
        result = await call('GET', '/cache/clear', {});
        assert.strictEqual(result.status, 401);

        for (const route of ['/info', '/options']) {
            result = await call('GET', route, {});
            assert.strictEqual(result.status, 200, `${route} stays anonymous`);
            assert.ok(!(result.body && result.body.error === 'auth_required'));
            result = await call('GET', route, { token: expiredAlice });
            assert.strictEqual(result.status, 200, `${route} with an expired token is still answered`);
            result = await call('GET', route, { token: unacceptedAlice });
            assert.strictEqual(result.status, 200);
        }
        result = await call('GET', '/info', {});
        assert.strictEqual(typeof result.body.version, 'string');

        // ===== Tapis unavailable: user tokens get 503, the header keeps working =====
        reseed();
        const fresh = jwt({ username: 'alice', nonce: 'fresh-while-down' });
        accepted.add(fresh);
        tapisDown = true;
        result = await call('GET', `/task/${T_TABLE}/info`, { token: fresh });
        assert.deepStrictEqual([result.status, result.body], [503, { error: 'auth_unavailable' }]);
        result = await call('GET', `/task/${T_TABLE}/info`, { service: SERVICE_CURRENT });
        assert.strictEqual(result.status, 200);
        result = await call('POST', '/task/cancel', { service: SERVICE_CURRENT, body: JSON.stringify({ uuid: T_TABLE }) });
        assert.strictEqual(result.status, 200);
        assert.strictEqual(aborts.length, 1);
        result = await call('GET', '/info', { token: fresh });
        assert.strictEqual(result.status, 200, '/info stays up while Tapis is down');
        tapisDown = false;
        result = await call('GET', `/task/${T_TABLE}/info`, { token: fresh });
        assert.strictEqual(result.status, 200);

        // ===== ownership records =====
        reseed();
        for (const id of [T_LEGACY, T_LEGACY_SUBMITTING, T_NO_OWNER, T_UNVERIFIED, T_EXACT]) seedTable(id, bob);
        result = await call('GET', `/task/${T_LEGACY}/info`, { token: alice1 });
        assert.strictEqual(result.status, 200, 'older post-submit record matches its owner');
        result = await call('GET', `/task/${T_LEGACY}/info`, { token: bob });
        assert.strictEqual(result.status, 404);
        for (const id of [T_LEGACY_SUBMITTING, T_NO_OWNER, T_UNVERIFIED]) {
            result = await call('GET', `/task/${id}/info`, { token: alice1 });
            assert.strictEqual(result.status, 404, `record without a verified owner denies everyone (${id})`);
            result = await call('GET', `/task/${id}/info`, { token: bob });
            assert.strictEqual(result.status, 404);
            result = await call('GET', `/task/${id}/info`, { service: SERVICE_CURRENT });
            assert.strictEqual(result.status, 200, 'the service credential still reaches it');
        }
        // Ownership comes from the recorded owner: the table holds bob's token for alice's task.
        result = await call('GET', `/task/${T_EXACT}/info`, { token: bob });
        assert.strictEqual(result.status, 404, 'the stored token does not decide ownership');
        result = await call('GET', `/task/${T_EXACT}/info`, { token: alice1 });
        assert.strictEqual(result.status, 200);

        // New tasks: the owner is written only once Tapis accepted the submit.
        submitResult = 'reject';
        await assert.rejects(provider.createNode(null, 5, alice1, 'host-rejected', { aborted: false }, [], [], null, T_NEW, null, {}, [], null));
        let stored = registry.get('host-rejected');
        assert.strictEqual(stored.ownerVerified, false);
        assert.strictEqual(stored.ownerUsername, undefined, 'a failed submit leaves no owner');
        submitResult = 'ok';
        await provider.createNode(null, 5, alice1, 'host-accepted', { aborted: false }, [], [], null, T_PENDING, null, {}, [], null);
        stored = registry.get('host-accepted');
        assert.deepStrictEqual([stored.ownerVerified, stored.ownerUsername, stored.ownerTenant], [true, 'alice', 'portals']);
        assert.ok(!JSON.stringify(registry.all()).includes(alice1), 'no token in the registry');

        // ===== uploads and commits of a placeholder, and set-uuid =====
        reseed();
        result = await call('POST', '/task/new/init', { token: alice1, body: '' });
        assert.strictEqual(result.status, 200, 'init is answered for a verified user');
        assert.deepStrictEqual(createdContexts, [T_NEW]);
        for (const [route] of [[`/task/new/upload/${T_NEW}`], [`/task/new/commit/${T_NEW}`]]) {
            result = await call('POST', route, { token: bob });
            assert.deepStrictEqual([result.status, result.body], [404, { error: 'not_found' }], `${route}: non-owner`);
            result = await call('POST', route, {});
            assert.strictEqual(result.status, 401);
            result = await call('POST', route, { token: alice1 });
            assert.ok(!refusedByGate(result), `${route}: the creator is let through`);
            result = await call('POST', route, { token: alice2 });
            assert.ok(!refusedByGate(result), `${route}: the creator with a rotated token`);
        }
        result = await call('POST', '/task/new/init', { token: bob, headers: { 'set-uuid': T_NEW }, body: '' });
        assert.match(result.body.error, /Invalid set-uuid/, 'a task id that belongs to someone else cannot be taken');
        result = await call('POST', '/task/new/init', { token: bob, headers: { 'set-uuid': T_TABLE }, body: '' });
        assert.match(result.body.error, /Invalid set-uuid/);
        assert.deepStrictEqual(createdContexts, [T_NEW]);

        // ===== one-shot use of a request token on a service-header cancel =====
        const sentToTapis = () => tapisCalls.filter(call => call.url.endsWith('/cancel')).map(call => call.token);
        const resetPending = (storedToken) => {
            provider.pendingTasks.clear(); provider.activeJobs.clear();
            const pending = { taskId: T_PENDING, jobId: 'host-accepted', tapisJobId: 'tapis-job-new', token: storedToken,
                tapisJobOwner: 'alice', tapisJobOwnerTenant: 'portals' };
            for (const key of ['host-accepted', 'tapis-job-new', T_PENDING]) provider.pendingTasks.set(key, pending);
            provider.activeJobs.set('tapis-job-new', { tapisJobId: 'tapis-job-new', token: storedToken, tapisJobOwner: 'alice', tapisJobOwnerTenant: 'portals' });
            tasks.set(T_PENDING, { token: storedToken, obj: {
                taskInfo: { uuid: T_PENDING, status: { code: statusCodes.RUNNING } }, output: [],
                abort: options => provider.destroyMachine('host-accepted', options)
            } });
            return pending;
        };
        const settle = async (count) => { for (let i = 0; i < 100 && sentToTapis().length < count; i++) await sleep(20); };
        const cancelCalls = sentToTapis().length;

        let pending = resetPending(alice1);
        await call('POST', '/task/cancel', { service: SERVICE_CURRENT, body: JSON.stringify({ uuid: T_PENDING }) });
        await settle(cancelCalls + 1);
        assert.strictEqual(sentToTapis().pop(), alice1, 'header alone: the stored owner token is used');

        pending = resetPending(alice1);
        await call('POST', '/task/cancel', { service: SERVICE_CURRENT, token: alice2, body: JSON.stringify({ uuid: T_PENDING }) });
        await settle(cancelCalls + 2);
        assert.strictEqual(sentToTapis().pop(), alice2, 'header plus an accepted, owner-matched token: used once');
        assert.strictEqual(pending.token, alice1, 'the one-shot token is never stored');
        assert.strictEqual(provider.activeJobs.size, 0);

        pending = resetPending(alice1);
        await call('POST', '/task/cancel', { service: SERVICE_CURRENT, token: bob, body: JSON.stringify({ uuid: T_PENDING }) });
        await settle(cancelCalls + 3);
        assert.strictEqual(sentToTapis().pop(), alice1, "another user's token is not used");

        pending = resetPending(alice1);
        await call('POST', '/task/cancel', { service: SERVICE_CURRENT, token: unacceptedAlice, body: JSON.stringify({ uuid: T_PENDING }) });
        await settle(cancelCalls + 4);
        assert.strictEqual(sentToTapis().pop(), alice1, 'a token Tapis refuses is not used');

        // ===== a service-header cancel keeps the stored owner token =====
        reseed();
        await call('POST', '/task/cancel', { service: SERVICE_CURRENT, token: 'garbage', body: JSON.stringify({ uuid: T_TABLE }) });
        assert.strictEqual(tasks.get(T_TABLE).token, alice1, 'the stored token is not replaced by the request token');
        assert.strictEqual(tasks.get(T_TABLE).obj.taskInfo.status.code, statusCodes.CANCELED);
        reseed();
        await call('POST', '/task/cancel', { service: SERVICE_CURRENT, token: bob, body: JSON.stringify({ uuid: T_TABLE }) });
        assert.strictEqual(tasks.get(T_TABLE).token, alice1);

        // ===== a cancel is reported done only when Tapis accepted it =====
        const openRecord = () => registry.upsert({ jobName: 'host-accepted', state: 'submitted' });
        const cancel = opts => call('POST', '/task/cancel', Object.assign({ body: JSON.stringify({ uuid: T_PENDING }) }, opts));
        const statusOfPending = () => tasks.get(T_PENDING).obj.taskInfo.status.code;
        openRecord();
        resetPending(null);
        result = await cancel({ service: SERVICE_CURRENT });
        assert.deepStrictEqual(result.body, { success: false, error: 'cancel_not_confirmed' }, 'no usable token: not confirmed');
        assert.strictEqual(statusOfPending(), statusCodes.RUNNING);
        assert.ok(tasks.has(T_PENDING), 'the task is kept');
        result = await cancel({ service: SERVICE_CURRENT, token: alice2 });
        assert.deepStrictEqual(result.body, { success: true, cancel: 'confirmed' }, 'a later cancel with an accepted owner token is confirmed');
        assert.strictEqual(statusOfPending(), statusCodes.CANCELED);

        openRecord();
        resetPending(expiredAlice);
        result = await cancel({ service: SERVICE_CURRENT });
        assert.deepStrictEqual(result.body, { success: false, error: 'cancel_not_confirmed' }, 'expired stored token and no request token');
        assert.strictEqual(statusOfPending(), statusCodes.RUNNING);
        result = await call('POST', '/task/remove', { service: SERVICE_CURRENT, body: JSON.stringify({ uuid: T_PENDING }) });
        assert.deepStrictEqual(result.body, { success: false, error: 'cancel_not_confirmed' });
        assert.ok(tasks.has(T_PENDING), 'remove does not drop a task whose cancel was not confirmed');

        // ===== adoption of a newer owner token =====
        const heldTokens = () => [provider.findPendingTask(T_PENDING).token, provider.activeJobs.get('tapis-job-new').token];
        const reset = (storedToken) => { resetPending(storedToken); tasks.get(T_PENDING).obj.abort = () => {}; };
        const info = opts => call('GET', `/task/${T_PENDING}/info`, opts);

        reset(alice1);
        result = await info({ token: unacceptedAlice });
        assert.strictEqual(result.status, 401);
        assert.deepStrictEqual(heldTokens(), [alice1, alice1], 'only a Tapis-accepted token for the same user replaces the stored token');
        result = await info({ token: bob });
        assert.strictEqual(result.status, 404);
        assert.deepStrictEqual(heldTokens(), [alice1, alice1], "another user's token does not replace the stored token");
        result = await info({ service: SERVICE_CURRENT, token: alice2 });
        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(heldTokens(), [alice1, alice1], 'nothing is adopted on a service-header request');
        result = await info({ service: SERVICE_CURRENT });
        assert.deepStrictEqual(heldTokens(), [alice1, alice1]);
        result = await info({ token: alice2 });
        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(heldTokens(), [alice2, alice2], "the owner's newer accepted token is adopted");
        result = await info({ token: alice1 });
        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(heldTokens(), [alice2, alice2], 'an older token does not replace a newer one');

        // Adoption does not happen for a task the caller does not own, nor on a legacy denial.
        reset(null);
        result = await info({ token: bob });
        assert.deepStrictEqual(heldTokens(), [null, null]);

        // Concurrent adoptions keep the later expiry, whatever the order.
        const early = jwt({ username: 'alice', expiresIn: 2000, nonce: 'early' });
        const late = jwt({ username: 'alice', expiresIn: 4000, nonce: 'late' });
        for (const order of [[early, late], [late, early]]) {
            reset(alice1);
            const outcomes = await Promise.all(order.map(token => provider.refreshOwnerToken(T_PENDING, token, identityOf(token))));
            assert.deepStrictEqual(heldTokens(), [late, late]);
            assert.strictEqual(outcomes.filter(Boolean).length >= 1, true);
        }
        reset(alice1);
        const bobLater = jwt({ username: 'bob', expiresIn: 5000, nonce: 'bob-later' });
        accepted.add(bobLater);
        assert.strictEqual(await provider.refreshOwnerToken(T_PENDING, bobLater, identityOf(bobLater)), false, 'a different user is not adopted');
        assert.strictEqual(await provider.refreshOwnerToken(T_PENDING, late, extractUserFromToken(late)), false, 'an unverified identity is not adopted');
        assert.deepStrictEqual(heldTokens(), [alice1, alice1]);

        // ===== service credential values =====
        assert.strictEqual(serviceCredential.matches(SERVICE_CURRENT, [SERVICE_CURRENT, SERVICE_NEXT]), true);
        assert.strictEqual(serviceCredential.matches(SERVICE_NEXT, [SERVICE_CURRENT, SERVICE_NEXT]), true);
        assert.strictEqual(serviceCredential.matches('x', [SERVICE_CURRENT]), false);
        assert.strictEqual(serviceCredential.matches(SERVICE_CURRENT, []), false);
        assert.strictEqual(serviceCredential.matches('', ['']), false);
        assert.strictEqual(serviceCredential.matches(undefined, [SERVICE_CURRENT]), false);
        assert.deepStrictEqual(serviceCredential.configuredValues({ service_secrets: ['a', 'b', 'c', '', 7] }), ['a', 'b']);
        assert.deepStrictEqual(serviceCredential.configuredValues({ service_secrets: 'a,b' }), []);
        assert.deepStrictEqual(serviceCredential.configuredValues({}), []);
        assert.deepStrictEqual(require('../config-default.json')['service-secrets'], [], 'no secret ships in config-default.json');
        const req = { headers: { 'x-odx-service': SERVICE_CURRENT } };
        assert.strictEqual(serviceCredential.consume(req, [SERVICE_CURRENT]), true);
        assert.ok(!('x-odx-service' in req.headers));

        // ===== startup warning without service secrets =====
        const warnedFor = async secrets => {
            const captured = [];
            const other = loadModule('../libs/proxy', Object.assign({}, mocks, {
                '../config': Object.assign({}, mocks['../config'], { service_secrets: secrets }),
                './logger': { warn: message => captured.push(message), info() {}, error() {}, debug() {} }
            }));
            await other.initialize(cloud);
            return captured.filter(message => /service-secrets/.test(message));
        };
        assert.strictEqual((await warnedFor([])).length, 1);
        assert.strictEqual((await warnedFor(undefined)).length, 1);
        assert.strictEqual((await warnedFor([SERVICE_CURRENT])).length, 0);

        // ===== upload placeholders are capped =====
        const createTaskAuth = require('../libs/taskAuth');
        let clock = Date.now();
        const small = createTaskAuth({ asrProvider: { get: () => null }, maxPlaceholders: 2, now: () => clock });
        const aliceVerified = identityOf(alice1);
        assert.strictEqual(small.recordPlaceholderOwner('p1', aliceVerified), true);
        assert.strictEqual(small.recordPlaceholderOwner('p2', aliceVerified), true);
        assert.strictEqual(small.hasPlaceholderRoom(), false);
        assert.strictEqual(small.recordPlaceholderOwner('p3', aliceVerified), false, 'a full table refuses new entries');
        assert.strictEqual(small.recordPlaceholderOwner('p1', aliceVerified), true, 'an existing entry can be refreshed');
        clock += 49 * 3600 * 1000;
        assert.strictEqual(small.hasPlaceholderRoom(), true, 'expired entries are dropped first');
        assert.strictEqual(small.recordPlaceholderOwner('p3', aliceVerified), true);
        let accepted503 = null;
        let acceptedCount = 0;
        for (let i = 0; i < 1100 && !accepted503; i++) {
            const id = `c0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
            const outcome = await call('POST', '/task/new/init', { token: alice1, headers: { 'set-uuid': id }, body: '' });
            if (outcome.status === 503) accepted503 = outcome; else acceptedCount++;
        }
        assert.ok(accepted503 && accepted503.body.error === 'busy', 'the proxy refuses new tasks when the table is full');
        assert.ok(acceptedCount <= 1000);

        // ===== a client webhook is not passed on for Tapis tasks =====
        const multipart = fields => {
            const boundary = 'webhookboundary';
            const body = Object.entries(fields).map(([name, value]) =>
                `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('') + `--${boundary}--\r\n`;
            const stream = Readable.from([Buffer.from(body)]);
            stream.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
            return stream;
        };
        const parseWith = async (driver) => {
            const taskNew = loadModule('../libs/taskNew', {
                'node-libcurl': { Curl: class { static option = {} } },
                './asrProvider': { get: () => (driver ? { getDriverName: () => driver } : null), cleanup() {} }
            });
            return new Promise(resolve => taskNew.formDataParser(multipart({ name: 'n', webhook: 'https://callback.example/x', options: '[]' }), resolve));
        };
        assert.strictEqual((await parseWith('tapis')).webhook, '', 'Tapis tasks ignore a client webhook');
        assert.strictEqual((await parseWith('aws')).webhook, 'https://callback.example/x', 'other providers keep it');
        assert.strictEqual((await parseWith(null)).webhook, 'https://callback.example/x');

        console.log('TASK AUTHZ TEST PASSED');
    } finally {
        // Keep-alive connections from the proxy and axios would hold close() open.
        [server, worker, tapis].forEach(item => { item.closeAllConnections(); item.close(); });
        fs.rmSync(dir, { recursive: true, force: true });
    }
    process.exit(0);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
