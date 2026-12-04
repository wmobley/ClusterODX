'use strict';

// POST /commit is the upstream callback for auto-spawned cloud nodes. Tapis workers
// report through the /webhook routes instead, so with the Tapis provider the route
// is not served; other providers keep the upstream behaviour.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const config = require('../config');
const utils = require('../libs/utils');

const UUID = '3b1f4f0e-8d2c-4a43-9a51-2f0c4b8e7d10';
const listen = server => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
});
const close = server => new Promise(resolve => server.close(resolve));

const commit = (port, body) => new Promise((resolve, reject) => {
    const req = http.request({
        hostname: '127.0.0.1', port, path: '/commit', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
            try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }); }
            catch (error) { reject(error); }
        });
    });
    req.setTimeout(2000, () => req.destroy(new Error('Commit request timed out')));
    req.on('error', reject);
    req.end(body);
});

const loadProxy = mocks => {
    const filename = require.resolve('../libs/proxy');
    const loaded = new Module(filename, module);
    const realRequire = Module.createRequire(filename);
    loaded.filename = filename;
    loaded.paths = module.paths;
    loaded.require = name => Object.prototype.hasOwnProperty.call(mocks, name) ? mocks[name] : realRequire(name);
    loaded._compile('const setInterval = () => {};\n' + fs.readFileSync(filename, 'utf8'), filename);
    return loaded.exports;
};

async function run(driverName) {
    const calls = { onCommit: [], decreases: 0, finished: 0 };
    const provider = driverName ? { getDriverName: () => driverName } : null;
    const proxy = loadProxy({
        '../config': { ...config, use_ssl: false, debug: false },
        './taskNew': {},
        './classes/ValueCache': class {},
        './utils': { ...utils, cleanupTemporaryDirectory() {} },
        './accessLog': () => {},
        './logger': { warn() {}, info() {}, error() {}, debug() {} },
        './routetable': { initialize: async () => {}, lookupNode: async () => null, lookupToken: async () => 'owner-token' },
        './tasktable': { initialize: async () => {}, lookup: async () => null },
        './concurrencyMonitor': { decreaseCount() { calls.decreases++; } },
        './asrProvider': {
            get: () => provider,
            onCommit: (uuid, delay) => { calls.onCommit.push([uuid, delay]); },
            downloadsPath: () => null,
            cleanup() {}
        }
    });
    const servers = await proxy.initialize({
        validate: async () => ({ valid: true, limits: {} }),
        taskFinished() { calls.finished++; }
    });
    const server = servers[0].server;
    try {
        await listen(server);
        const result = await commit(server.address().port, JSON.stringify({ uuid: UUID }));
        return { result, calls };
    } finally {
        await close(server);
    }
}

(async () => {
    // Tapis provider: refused before anything runs.
    let { result, calls } = await run('tapis');
    assert.strictEqual(result.status, 404);
    assert.deepStrictEqual(result.body, { error: 'Not found' });
    assert.deepStrictEqual(calls.onCommit, []);
    assert.strictEqual(calls.decreases, 0);
    assert.strictEqual(calls.finished, 0);

    // Another autoscaling provider keeps the upstream behaviour.
    ({ result, calls } = await run('aws'));
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, { ok: true });
    assert.deepStrictEqual(calls.onCommit, [[UUID, 10 * 1000]]);
    assert.strictEqual(calls.decreases, 1);
    assert.strictEqual(calls.finished, 1);

    // No autoscaling provider: unchanged.
    ({ result, calls } = await run(null));
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.body, { ok: true });

    console.log('commit route tests passed');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
