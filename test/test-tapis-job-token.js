'use strict';

// Per-job Tapis token (docs/design/2026-12-06-tapis-job-token-keeper.md, Phase 1): minted at
// submit, held in memory, used for ClusterODX's own calls on the job after the owner's token
// has expired, revoked when the job ends. The Tapis HTTP client is faked; nothing leaves the machine.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../libs/logger');
const TapisProvider = require('../libs/asr-providers/tapis');
const TapisJobRegistry = require('../libs/tapisJobRegistry');
const statusCodes = require('../libs/statusCodes');
const http = require('http');
const asrProvider = require('../libs/asrProvider');
const adminweb = require('../adminweb');
const { listTasks } = require('../libs/adminTasks');
const { extractUserFromToken, markVerified } = require('../libs/tapisIdentity');

const { STATES } = TapisJobRegistry;
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
let counter = 0;
const makeJwt = (username, ttlSeconds = 3600, tenant = 'portals') => {
    const payload = Buffer.from(JSON.stringify({
        'tapis/username': username, 'tapis/tenant_id': tenant, nonce: String(++counter),
        exp: Math.floor(Date.now() / 1000) + ttlSeconds
    })).toString('base64url');
    return `header.${payload}.signature`;
};
const httpError = (status, message) => {
    const error = new Error(message || `Request failed with status code ${status}`);
    error.response = { status, data: {} };
    return error;
};
const mintAnswer = token => ({ status: 200, data: { result: { access_token: { access_token: token, expires_in: 100 } } } });
const JWT_SHAPE = new RegExp(TapisJobRegistry.SENSITIVE_VALUE_PATTERN.source, 'i');

const makeProvider = async (keeper, dir) => {
    const provider = new TapisProvider({
        tapis: {
            baseUrl: 'https://example.tapis.io', tenantId: 'portals', registryPath: path.join(dir, 'registry.json'),
            vacuumIntervalSeconds: 0, jobTokenKeeper: keeper
        },
        app: { appId: 'nodeodx-ls6', appVersion: '1.0.18' },
        system: { executionSystemId: 'ls6', archiveSystemId: 'ls6' },
        maxUploadTime: 3600,
        imageSizeMapping: [{ maxImages: 100, nodeCount: 1, logicalQueue: 'vm-small' }]
    });
    await provider.initialize();
    return provider;
};

// A fake Tapis: every call is recorded with the token that made it.
const fakeTapis = provider => {
    const state = { calls: [], jobs: new Map(), mint: null, failCancel: false, minted: [] };
    provider.createApiClient = token => {
        const record = (method, url, body) => state.calls.push({ method, url, body, token });
        return {
            get: async url => {
                record('GET', url);
                const uuid = decodeURIComponent(url.split('/').pop());
                if (!state.jobs.has(uuid)) throw httpError(404);
                return { data: { result: state.jobs.get(uuid) } };
            },
            post: async (url, body) => {
                record('POST', url, body);
                if (url === '/v3/tokens') {
                    if (state.mint) return state.mint(body, token);
                    const minted = makeJwt(body.token_username, body.access_token_ttl);
                    state.minted.push(minted);
                    return mintAnswer(minted);
                }
                if (url === '/v3/tokens/revoke') return { status: 200 };
                if (url === '/v3/jobs/submit') return { status: 200, data: { result: { uuid: `job-${state.calls.length}` } } };
                if (state.failCancel) throw httpError(500);
                return { status: 200 };
            }
        };
    };
    state.of = predicate => state.calls.filter(predicate);
    return state;
};

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-jobtoken-'));
    const lines = [];
    const original = { info: logger.info, warn: logger.warn, error: logger.error };
    logger.info = m => lines.push(String(m));
    logger.warn = m => lines.push(String(m));
    logger.error = m => lines.push(String(m));
    const owner = makeJwt('alice');
    const keeper = { enabled: true, targetSitePrefix: 'odx-test' };
    const sub = n => path.join(dir, n);

    try {
        // ---- Mint at submit -------------------------------------------------------
        {
            fs.mkdirSync(sub('mint'));
            const provider = await makeProvider(keeper, sub('mint'));
            const tapis = fakeTapis(provider);
            await provider.submitJobWithoutData(owner, 'clusterodx-0-mint', 50, []);
            const [mint, submit] = tapis.calls;
            assert.strictEqual(mint.url, '/v3/tokens');
            assert.strictEqual(mint.token, owner, 'the mint is authorised by the owner token');
            assert.strictEqual(mint.body.token_tenant_id, 'portals');
            assert.strictEqual(mint.body.account_type, 'user');
            assert.strictEqual(mint.body.token_username, 'alice');
            assert.match(mint.body.target_site_id, /^odx-test-[0-9a-f]{16}$/);
            // vm-small waits up to 240 min, the job runs up to 60 min, plus 60 min grace.
            assert.strictEqual(mint.body.access_token_ttl, (240 + 60 + 60) * 60);
            assert.strictEqual(submit.url, '/v3/jobs/submit');
            assert.strictEqual(submit.token, owner, 'the job itself is submitted with the owner token');
            const env = submit.body.parameterSet.envVariables.find(v => v.key === 'TAPIS_ACCESS_TOKEN');
            assert.strictEqual(env.value, owner, 'the worker env value is unchanged');
            assert.ok(!JSON.stringify(submit.body).includes(tapis.minted[0]), 'the job token never reaches the job request');
            const held = provider.activeJobs.get([...provider.activeJobs.keys()][0]);
            assert.strictEqual(held.jobToken, tapis.minted[0]);
            assert.strictEqual(held.token, owner);
            assert.strictEqual(held.jobTokenExpiresAt, extractUserFromToken(tapis.minted[0]).expiresAt);
            await provider.registry.flush();
            assert.ok(!fs.readFileSync(sub('mint/registry.json'), 'utf8').includes(tapis.minted[0]), 'the registry file holds no job token');
            assert.strictEqual(provider.getJobTokenFallbackCount(), 0);

            // Longest run on the slowest queue is capped at 48 h.
            await provider.submitJobWithoutData(owner, 'clusterodx-0-long', 50, [
                { name: 'tapis-queue', value: 'normal' }, { name: 'tapis-max-run-time', value: '2880' }
            ]);
            const longMint = tapis.of(c => c.url === '/v3/tokens').pop();
            assert.strictEqual(longMint.body.access_token_ttl, 172800);
            // A queue with its own wait bound and a custom grace.
            const graceProvider = await makeProvider({ ...keeper, graceMinutes: 10 }, sub('mint'));
            const graceTapis = fakeTapis(graceProvider);
            await graceProvider.submitJobWithoutData(owner, 'clusterodx-0-grace', 50, []);
            assert.strictEqual(graceTapis.calls[0].body.access_token_ttl, (240 + 60 + 10) * 60);
        }

        // ---- Flag off, missing prefix ---------------------------------------------
        {
            fs.mkdirSync(sub('off'));
            const provider = await makeProvider(undefined, sub('off'));
            const tapis = fakeTapis(provider);
            await provider.submitJobWithoutData(owner, 'clusterodx-0-off', 50, []);
            assert.deepStrictEqual(tapis.calls.map(c => c.url), ['/v3/jobs/submit'], 'flag off: no mint');
            assert.ok(!provider.activeJobs.get([...provider.activeJobs.keys()][0]).jobToken);
            assert.strictEqual(provider.getJobTokenFallbackCount(), 0, 'flag off is not a fallback');

            fs.mkdirSync(sub('noprefix'));
            const before = lines.length;
            const noPrefix = await makeProvider({ enabled: true }, sub('noprefix'));
            const noPrefixTapis = fakeTapis(noPrefix);
            await noPrefix.submitJobWithoutData(owner, 'clusterodx-0-nopfx', 50, []);
            assert.deepStrictEqual(noPrefixTapis.calls.map(c => c.url), ['/v3/jobs/submit'], 'enabled without a prefix stays off');
            assert.ok(lines.slice(before).some(l => l.includes('targetSitePrefix is missing')), 'the configuration error is logged');
        }

        // ---- Mint failure falls back, visibly -------------------------------------
        {
            fs.mkdirSync(sub('fail'));
            const provider = await makeProvider(keeper, sub('fail'));
            const tapis = fakeTapis(provider);
            const before = lines.length;
            tapis.mint = () => { throw httpError(403, 'Request failed with status code 403'); };
            await provider.submitJobWithoutData(owner, 'clusterodx-0-denied', 50, []);
            tapis.mint = () => { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; };
            await provider.submitJobWithoutData(owner, 'clusterodx-0-refused', 50, []);
            tapis.mint = () => ({ status: 200, data: { result: {} } });
            await provider.submitJobWithoutData(owner, 'clusterodx-0-empty', 50, []);
            tapis.mint = () => mintAnswer('header.' + Buffer.from(JSON.stringify({ 'tapis/username': 'alice', 'tapis/tenant_id': 'portals' })).toString('base64url') + '.sig');
            await provider.submitJobWithoutData(owner, 'clusterodx-0-noexp', 50, []);
            tapis.mint = () => mintAnswer(makeJwt('mallory'));
            await provider.submitJobWithoutData(owner, 'clusterodx-0-other', 50, []);
            tapis.mint = () => mintAnswer(makeJwt('alice', 3600, 'other-tenant'));
            await provider.submitJobWithoutData(owner, 'clusterodx-0-tenant', 50, []);
            // A lifetime that is not a number (or below the floor) is not minted.
            const badTtl = tapis.of(c => c.url === '/v3/tokens').length;
            provider.maxQueueWaitMs = () => NaN;
            await provider.submitJobWithoutData(owner, 'clusterodx-0-nan', 50, []);
            provider.maxQueueWaitMs = () => 0;
            provider.jobTokenSettings = () => ({ enabled: true, prefix: 'odx-test', graceMs: 0 });
            await provider.submitJobWithoutData(owner, 'clusterodx-0-short', 50, [{ name: 'tapis-max-run-time', value: '1' }]);
            assert.strictEqual(tapis.of(c => c.url === '/v3/tokens').length, badTtl, 'no mint request for an invalid lifetime');
            assert.strictEqual(provider.getJobTokenFallbackCount(), 8, 'each fallback is counted');
            for (const entry of provider.activeJobs.values()) {
                assert.ok(!entry.jobToken, 'no job token after a failed mint');
                assert.strictEqual(entry.token, owner, 'the owner token is used');
            }
            assert.strictEqual(tapis.of(c => c.url === '/v3/jobs/submit').length, 8, 'every job still submitted');
            const warns = lines.slice(before).filter(l => l.includes('job token not minted'));
            assert.strictEqual(warns.length, 8);
            for (const [i, name] of ['denied', 'refused', 'empty', 'noexp', 'other', 'tenant', 'nan', 'short'].entries()) {
                assert.ok(warns[i].includes(`clusterodx-0-${name}`) && warns[i].includes('"user":"alice@portals"'), 'warn names the job and the user');
            }
            assert.ok(warns[0].includes('"status":403') && warns[1].includes('ECONNREFUSED'));
            assert.ok(warns.every(l => !JWT_SHAPE.test(l)), 'no token text in the warn lines');
            // The admin page figure.
            assert.strictEqual(typeof provider.getJobTokenFallbackCount(), 'number');
        }

        // ---- Submit that does not create a job drops the token --------------------
        {
            fs.mkdirSync(sub('rejected'));
            const provider = await makeProvider(keeper, sub('rejected'));
            const tapis = fakeTapis(provider);
            const post = provider.createApiClient;
            provider.createApiClient = token => {
                const client = post(token);
                return { get: client.get, post: async (url, body, opts) => { if (url === '/v3/jobs/submit') { tapis.calls.push({ method: 'POST', url, body, token }); throw httpError(400); } return client.post(url, body, opts); } };
            };
            await assert.rejects(provider.submitJobWithoutData(owner, 'clusterodx-0-rej', 50, []), /400/);
            await provider.flushRevokes();
            const revoke = tapis.of(c => c.url === '/v3/tokens/revoke');
            assert.strictEqual(revoke.length, 1, 'a token minted for a job that was never created is revoked');
            assert.strictEqual(revoke[0].body.token, tapis.minted[0]);
        }

        // ---- Job token outlives the owner token -----------------------------------
        const seed = async (name, { jobToken, ownerExpired = true, state = STATES.SUBMITTED, submittedAt = Date.now(), taskId } = {}) => {
            fs.mkdirSync(sub(name));
            const provider = await makeProvider(keeper, sub(name));
            const tapis = fakeTapis(provider);
            const expiredOwner = makeJwt('alice', -600);
            const ownerToken = ownerExpired ? expiredOwner : owner;
            const uuid = `u-${name}`;
            provider.registry.upsert({
                jobName: `clusterodx-0-${name}`, tapisJobId: uuid, taskId: taskId || `task-${name}`, state, owner: 'alice', ownerTenant: 'portals',
                queue: 'vm-small', submittedAt, bearerExpiresAt: extractUserFromToken(ownerToken).expiresAt
            });
            const entry = { jobId: `clusterodx-0-${name}`, tapisJobId: uuid, token: ownerToken, status: 'RUNNING', tapisJobOwner: 'alice', tapisJobOwnerTenant: 'portals' };
            if (jobToken) Object.assign(entry, { jobToken, jobTokenExpiresAt: extractUserFromToken(jobToken).expiresAt });
            provider.activeJobs.set(uuid, entry);
            return { provider, tapis, uuid, ownerToken, jobName: `clusterodx-0-${name}`, taskId: taskId || `task-${name}` };
        };
        const makeDeps = (nodeList = []) => {
            const table = new Map();
            return {
                table,
                deps: {
                    nodes: { find: fn => nodeList.find(fn), filter: fn => nodeList.filter(fn), remove: n => { nodeList.splice(nodeList.indexOf(n), 1); } },
                    routetable: { findByNode: async () => ({}), removeByNode: async () => {} },
                    tasktable: { lookup: async id => (table.get(id) || {}).obj || null, add: async (id, obj, token) => { table.set(id, { obj, token }); } },
                    removeAndCleanupNode: async () => true
                }
            };
        };

        // Control: with no job token, an expired owner token leaves the job unread.
        {
            const ctl = await seed('control', {});
            ctl.tapis.jobs.set(ctl.uuid, { status: 'FAILED', remoteOutcome: 'TIMEOUT', lastMessage: 'Job exceeded its time limit' });
            const { deps } = makeDeps();
            await ctl.provider.vacuum(deps);
            assert.strictEqual(ctl.tapis.of(c => c.method === 'GET').length, 0, 'no status read without a usable token');
            assert.strictEqual(ctl.provider.registry.get(ctl.jobName).state, STATES.UNREACHABLE);
        }

        // Terminal path: Tapis's own reason reaches the task.
        {
            const jobToken = makeJwt('alice', 6 * 3600);
            const run = await seed('timeout', { jobToken });
            run.tapis.jobs.set(run.uuid, { status: 'FAILED', remoteOutcome: 'TIMEOUT', lastMessage: 'Job exceeded its time limit' });
            run.provider.pendingTasks.set(run.taskId, { taskId: run.taskId, jobId: run.jobName, tapisJobId: run.uuid, token: run.ownerToken, jobToken, jobTokenExpiresAt: extractUserFromToken(jobToken).expiresAt });
            run.provider.pendingTasks.set(run.uuid, run.provider.pendingTasks.get(run.taskId));
            const { deps, table } = makeDeps();
            await run.provider.vacuum(deps);
            await run.provider.flushRevokes();
            const reads = run.tapis.of(c => c.method === 'GET');
            assert.strictEqual(reads.length, 1);
            assert.strictEqual(reads[0].token, jobToken, 'the status read uses the job token');
            assert.strictEqual(run.provider.registry.get(run.jobName).state, STATES.DONE);
            const failed = table.get(run.taskId);
            assert.strictEqual(failed.obj.taskInfo.status.code, statusCodes.FAILED);
            assert.strictEqual(failed.obj.taskInfo.status.errorMessage, 'TIMEOUT: Job exceeded its time limit', "Tapis's reason, not a guess");
            assert.strictEqual(failed.token, run.ownerToken, 'the task table keeps the owner token');
            assert.notStrictEqual(failed.token, jobToken);
            assert.strictEqual(failed.obj.taskInfo.imagesCount, 0);
            assert.deepStrictEqual(failed.obj.taskInfo.options, []);
            assert.ok(!JSON.stringify(failed).includes(jobToken), 'the task table holds no job token');
            const revokes = run.tapis.of(c => c.url === '/v3/tokens/revoke');
            assert.strictEqual(revokes.length, 1, 'revoked when the job ends');
            assert.strictEqual(revokes[0].body.token, jobToken);
            assert.ok(!run.provider.activeJobs.has(run.uuid));
            assert.ok(!run.provider.findPendingTask(run.uuid));
        }

        // Revoke failure is logged and does not block the state change.
        {
            const jobToken = makeJwt('alice', 6 * 3600);
            const run = await seed('revokefail', { jobToken });
            run.tapis.jobs.set(run.uuid, { status: 'FINISHED' });
            const base = run.provider.createApiClient;
            run.provider.createApiClient = token => {
                const client = base(token);
                return { get: client.get, post: async (url, body, opts) => { if (url === '/v3/tokens/revoke') throw httpError(500); return client.post(url, body, opts); } };
            };
            const before = lines.length;
            await run.provider.vacuum(makeDeps().deps);
            await run.provider.flushRevokes();
            assert.strictEqual(run.provider.registry.get(run.jobName).state, STATES.DONE);
            const warn = lines.slice(before).find(l => l.includes('job token revoke failed'));
            assert.ok(warn && warn.includes('"status":500') && warn.includes('"user":"alice@portals"') && !JWT_SHAPE.test(warn));
        }

        // Queued too long: the vacuum cancels with the job token after the owner token expired.
        {
            const jobToken = makeJwt('alice', 6 * 3600);
            const run = await seed('queued', { jobToken, submittedAt: Date.now() - 10 * HOUR });
            run.tapis.jobs.set(run.uuid, { status: 'QUEUED' });
            await run.provider.vacuum(makeDeps().deps);
            await run.provider.flushRevokes();
            const cancel = run.tapis.of(c => c.url === `/v3/jobs/${run.uuid}/cancel`);
            assert.strictEqual(cancel.length, 1);
            assert.strictEqual(cancel[0].token, jobToken, 'cancel uses the job token');
            assert.strictEqual(run.provider.registry.get(run.jobName).state, STATES.DONE);
            assert.strictEqual(run.tapis.of(c => c.url === '/v3/tokens/revoke').length, 1, 'revoked after the cancel is confirmed');
        }

        // An expired job token is not used; the owner token's own expiry then decides.
        {
            const jobToken = makeJwt('alice', -60);
            const run = await seed('jobexpired', { jobToken, ownerExpired: false });
            run.tapis.jobs.set(run.uuid, { status: 'RUNNING' });
            await run.provider.vacuum(makeDeps().deps);
            assert.strictEqual(run.tapis.of(c => c.method === 'GET')[0].token, run.ownerToken);
            const tokenOnly = await seed('bothexpired', { jobToken, ownerExpired: true });
            await tokenOnly.provider.vacuum(makeDeps().deps);
            assert.strictEqual(tokenOnly.provider.registry.get(tokenOnly.jobName).state, STATES.UNREACHABLE, 'nothing usable: the operator is told');
        }

        // cancelPending: the job token first, the request token only without one.
        {
            const jobToken = makeJwt('alice', 6 * 3600);
            const run = await seed('webodm', { jobToken });
            const pending = { taskId: run.taskId, jobId: run.jobName, tapisJobId: run.uuid, token: run.ownerToken, jobToken, jobTokenExpiresAt: extractUserFromToken(jobToken).expiresAt };
            for (const key of [run.taskId, run.uuid, run.jobName]) run.provider.pendingTasks.set(key, pending);
            const requestToken = makeJwt('alice');
            const outcome = await run.provider.cancelPending(run.taskId, 'cancelled', { token: requestToken });
            await run.provider.flushRevokes();
            assert.deepStrictEqual(outcome, { found: true, confirmed: true });
            assert.strictEqual(run.tapis.of(c => c.url.endsWith('/cancel'))[0].token, jobToken);
            assert.strictEqual(run.tapis.of(c => c.url === '/v3/tokens/revoke').length, 1);

            const plain = await seed('webodm-plain', {});
            const plainPending = { taskId: plain.taskId, jobId: plain.jobName, tapisJobId: plain.uuid, token: plain.ownerToken };
            plain.provider.pendingTasks.set(plain.taskId, plainPending);
            plain.provider.pendingTasks.set(plain.uuid, plainPending);
            await plain.provider.cancelPending(plain.taskId, 'cancelled', { token: requestToken });
            assert.strictEqual(plain.tapis.of(c => c.url.endsWith('/cancel'))[0].token, requestToken, 'without a job token the request token is used');
            assert.strictEqual(plain.tapis.of(c => c.url === '/v3/tokens/revoke').length, 0);
        }

        // A cancel that fails keeps the job token for the retry, and never stores it as the owner token.
        {
            const jobToken = makeJwt('alice', 6 * 3600);
            const run = await seed('parked', { jobToken });
            run.tapis.failCancel = true;
            const pending = { taskId: run.taskId, jobId: run.jobName, tapisJobId: run.uuid, token: run.ownerToken, jobToken, jobTokenExpiresAt: extractUserFromToken(jobToken).expiresAt };
            run.provider.pendingTasks.set(run.taskId, pending);
            run.provider.pendingTasks.set(run.uuid, pending);
            const outcome = await run.provider.cancelPending(run.taskId);
            assert.strictEqual(outcome.confirmed, false);
            const parked = run.provider.activeJobs.get(run.uuid);
            assert.strictEqual(parked.token, run.ownerToken, 'the held owner token is unchanged');
            assert.strictEqual(parked.jobToken, jobToken, 'the job token is kept for the retry');
            assert.strictEqual(run.tapis.of(c => c.url === '/v3/tokens/revoke').length, 0, 'not revoked while the job may still run');
            // A second cancel after Tapis recovers uses the job token again and then revokes it.
            run.tapis.failCancel = false;
            const retry = await run.provider.cancelPending(run.taskId);
            await run.provider.flushRevokes();
            assert.deepStrictEqual(retry, { found: false, confirmed: true });
            assert.strictEqual(run.tapis.of(c => c.url.endsWith('/cancel')).pop().token, jobToken);
            assert.strictEqual(run.tapis.of(c => c.url === '/v3/tokens/revoke').length, 1);
        }

        // destroyNode: the owner token has expired, the job token has not.
        {
            const jobToken = makeJwt('alice', 6 * 3600);
            const run = await seed('node', { jobToken, state: STATES.REGISTERED });
            const cancelled = await run.provider.destroyNode({ getTapisJobId: () => run.uuid, toString: () => 'node' });
            await run.provider.flushRevokes();
            assert.strictEqual(cancelled, true);
            assert.strictEqual(run.tapis.of(c => c.url.endsWith('/cancel'))[0].token, jobToken);
            assert.strictEqual(run.tapis.of(c => c.url === '/v3/tokens/revoke').length, 1);
            const none = await seed('node-none', { state: STATES.REGISTERED });
            assert.strictEqual(await none.provider.destroyNode({ getTapisJobId: () => none.uuid, toString: () => 'node' }), false, 'owner token expired and no job token: unchanged');
        }

        // Aborted submit: cancel with the job token, then revoke.
        {
            fs.mkdirSync(sub('aborted'));
            const provider = await makeProvider(keeper, sub('aborted'));
            const tapis = fakeTapis(provider);
            provider.validateToken = async () => true;
            await assert.rejects(provider.createNode({}, 50, owner, 'clusterodx-0-aborted', { aborted: true }, [], [], null, 'task-aborted'), /Aborted/);
            await provider.flushRevokes();
            const cancel = tapis.of(c => c.url.endsWith('/cancel'))[0];
            assert.strictEqual(cancel.token, tapis.minted[0]);
            assert.strictEqual(tapis.of(c => c.url === '/v3/tokens/revoke').length, 1);
        }

        // ---- Isolation ------------------------------------------------------------
        {
            fs.mkdirSync(sub('isolate'));
            const provider = await makeProvider(keeper, sub('isolate'));
            const tapis = fakeTapis(provider);
            provider.validateToken = async () => true;
            await provider.createNode({}, 50, owner, 'clusterodx-0-isolate', { aborted: false }, [], ['a.jpg'], '/tmp/x', 'task-isolate');
            const jobToken = tapis.minted[0];
            const pending = provider.findPendingTask('task-isolate');
            assert.strictEqual(pending.jobToken, jobToken, 'held on the pending entry');
            assert.strictEqual(provider.activeJobs.get(pending.tapisJobId).jobToken, jobToken, 'and on the active entry');
            assert.strictEqual(pending.token, owner, 'the owner token is the ownership token');
            assert.strictEqual(provider.tokenFor(pending.tapisJobId), jobToken, 'tokenFor: the job token first');
            assert.strictEqual(provider.tokenFor(pending.tapisJobId, Date.now() + 7 * HOUR), owner, 'tokenFor: the owner token once the job token has expired');

            // refreshOwnerToken and adoptToken only ever write the owner token.
            const newer = makeJwt('alice', 7200);
            assert.strictEqual(await provider.refreshOwnerToken('task-isolate', newer, markVerified(extractUserFromToken(newer))), true);
            assert.strictEqual(pending.token, newer);
            assert.strictEqual(pending.jobToken, jobToken, 'refresh leaves the job token alone');
            assert.strictEqual(provider.activeJobs.get(pending.tapisJobId).token, newer);
            assert.strictEqual(provider.activeJobs.get(pending.tapisJobId).jobToken, jobToken);
            // A refresh with the job token itself is not adopted either: its expiry is later but it is not a request token of record.
            provider.activeJobs.get(pending.tapisJobId).token = null;
            provider.adoptToken(pending.tapisJobId, newer);
            assert.strictEqual(provider.activeJobs.get(pending.tapisJobId).token, newer);
            assert.strictEqual(provider.activeJobs.get(pending.tapisJobId).jobToken, jobToken);

            // Nothing a task answer, the registry or the admin list carries holds the job token.
            await provider.registry.flush();
            assert.ok(!fs.readFileSync(sub('isolate/registry.json'), 'utf8').includes(jobToken));
            assert.ok(!JSON.stringify([...provider.registry.records.values()]).includes(jobToken));
            assert.ok(!JSON.stringify(provider.taskStatusFields('task-isolate')).includes(jobToken));
            const rows = await listTasks({
                tasktable: { listSummaries: async () => [{ uuid: 'task-isolate', name: 't', statusCode: statusCodes.QUEUED }] },
                routetable: { findByNode: async () => ({}) },
                provider
            });
            assert.ok(rows.length === 1 && !JSON.stringify(rows).includes(jobToken), 'the admin list holds no job token');

            // Every field a /task/<uuid>/tapis answer is built from (record + status fields) is free of it.
            const answerSource = { record: provider.recordForTask('task-isolate'), status: provider.statusFields(provider.recordForTask('task-isolate')) };
            assert.ok(!JSON.stringify(answerSource).includes(jobToken));

            // /r/info (the admin page header) carries the fallback count and no token.
            const originalGet = asrProvider.get;
            asrProvider.get = () => provider;
            const server = await adminweb.create({ port: 0, password: 'pw' });
            try {
                const body = await new Promise((resolve, reject) => {
                    http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/r/info',
                        headers: { authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` } }, res => {
                        let text = '';
                        res.setEncoding('utf8');
                        res.on('data', chunk => { text += chunk; });
                        res.on('end', () => resolve({ status: res.statusCode, text }));
                    }).on('error', reject);
                });
                assert.strictEqual(body.status, 200);
                assert.strictEqual(JSON.parse(body.text).jobTokenFallbacks, 0);
                assert.ok(!body.text.includes(jobToken) && !JWT_SHAPE.test(body.text));
            } finally {
                asrProvider.get = originalGet;
                await new Promise(resolve => server.close(resolve));
            }

            // A route added for this job never holds the job token: scan the routes file.
            const cwd = process.cwd();
            const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-routefile-'));
            fs.mkdirSync(path.join(work, 'data'));
            process.chdir(work);
            try {
                const routetable = require('../libs/routetable');
                await routetable.initialize();
                await routetable.add('task-isolate', { hostname: 'w', port: 1 }, pending.token);
                await routetable.saveToDisk();
                const file = fs.readFileSync(path.join(work, 'data', 'routes.json'), 'utf8');
                assert.ok(!file.includes(jobToken), 'routes.json holds no job token');
                const jwts = file.match(/[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}/g) || [];
                assert.deepStrictEqual(jwts, [pending.token], 'the only JWT-shaped string is the owner token');
            } finally {
                process.chdir(cwd);
            }

            // A restored record has no job token and falls back to the owner token.
            const restored = await makeProvider(keeper, sub('isolate'));
            const restoredPending = restored.findPendingTask('task-isolate');
            assert.ok(restoredPending && !restoredPending.jobToken);
            assert.strictEqual(restored.credentialFor(restoredPending.tapisJobId).isJob, false);
        }

        // ---- Shutdown revoke ------------------------------------------------------
        {
            fs.mkdirSync(sub('shutdown'));
            const provider = await makeProvider(keeper, sub('shutdown'));
            const tapis = fakeTapis(provider);
            provider.validateToken = async () => true;
            await provider.createNode({}, 50, owner, 'clusterodx-0-shut', { aborted: false }, [], [], null, 'task-shut');
            await provider.revokeAllJobTokens({ timeoutMs: 1000 });
            const revokes = tapis.of(c => c.url === '/v3/tokens/revoke');
            assert.strictEqual(revokes.length, 1);
            assert.strictEqual(revokes[0].body.token, tapis.minted[0]);
            assert.ok([...provider.activeJobs.values()].every(entry => !entry.jobToken));
        }

        // ---- Part B ---------------------------------------------------------------
        {
            fs.mkdirSync(sub('partb'));
            const provider = await makeProvider(keeper, sub('partb'));
            const table = new Map();
            table.set('task-has', { obj: { taskInfo: { uuid: 'task-has', imagesCount: 7, options: [{ name: 'dsm', value: true }], status: { code: statusCodes.RUNNING } } }, token: owner });
            const tasktable = { lookup: async id => (table.get(id) || {}).obj || null, add: async (id, obj, token) => { table.set(id, { obj, token }); } };
            await provider.failTasks([{ taskId: 'task-has', token: owner }, { taskId: 'task-bare', token: owner }], 'lost', tasktable);
            assert.strictEqual(table.get('task-has').obj.taskInfo.imagesCount, 7, 'existing values win');
            assert.deepStrictEqual(table.get('task-has').obj.taskInfo.options, [{ name: 'dsm', value: true }]);
            assert.strictEqual(table.get('task-bare').obj.taskInfo.imagesCount, 0);
            assert.deepStrictEqual(table.get('task-bare').obj.taskInfo.options, []);

            // The offline sweep fails a task without reading Tapis: its answer no longer says RUNNING.
            const sweep = await makeProvider(keeper, sub('partb'));
            const tapis = fakeTapis(sweep);
            sweep.registry.upsert({ jobName: 'clusterodx-0-sweep', tapisJobId: 'u-sweep', taskId: 'task-sweep', state: STATES.REGISTERED, owner: 'alice', ownerTenant: 'portals', queue: 'vm-small', tapisStatus: 'RUNNING', tapisStatusAt: 1000 });
            assert.strictEqual(sweep.taskStatusFields('task-sweep').tapisStatus, 'RUNNING');
            let clock = Date.now();
            const node = { getTapisJobId: () => 'u-sweep', isOnline: () => false, toString: () => 'node-sweep' };
            const list = [node];
            const sweepTable = new Map();
            const deps = {
                now: () => clock,
                nodes: { find: fn => list.find(fn), filter: fn => list.filter(fn), remove: n => { list.splice(list.indexOf(n), 1); } },
                routetable: { findByNode: async () => ({ 'task-sweep': { token: owner } }), removeByNode: async () => {} },
                tasktable: { lookup: async id => (sweepTable.get(id) || {}).obj || null, add: async (id, obj, token) => { sweepTable.set(id, { obj, token }); } },
                removeAndCleanupNode: async n => { list.splice(list.indexOf(n), 1); return true; }
            };
            await sweep.vacuum(deps);
            clock += 30 * MIN; await sweep.vacuum(deps);
            clock += 31 * MIN; await sweep.vacuum(deps);
            assert.strictEqual(sweepTable.get('task-sweep').obj.taskInfo.status.code, statusCodes.FAILED, 'the sweep failed the task');
            const fields = sweep.taskStatusFields('task-sweep');
            assert.strictEqual(fields.tapisStatus, 'UNKNOWN');
            assert.strictEqual(fields.tapisStatusAt, clock, 'stamped with the removal time');
            assert.strictEqual(tapis.of(c => c.method === 'GET').length, 0);
        }

        // ---- routes.json mode -----------------------------------------------------
        {
            const cwd = process.cwd();
            const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-routes-'));
            fs.mkdirSync(path.join(work, 'data'));
            // An existing file written loosely earlier is tightened too.
            fs.writeFileSync(path.join(work, 'data', 'routes.json'), '{}', { mode: 0o644 });
            process.chdir(work);
            try {
                const routetable = require('../libs/routetable');
                await routetable.saveToDisk();
                assert.strictEqual(fs.statSync(path.join(work, 'data', 'routes.json')).mode & 0o777, 0o600);
                fs.unlinkSync(path.join(work, 'data', 'routes.json'));
                await routetable.saveToDisk();
                assert.strictEqual(fs.statSync(path.join(work, 'data', 'routes.json')).mode & 0o777, 0o600);
            } finally {
                process.chdir(cwd);
            }
        }

        // ---- Logs -----------------------------------------------------------------
        assert.ok(!lines.some(l => JWT_SHAPE.test(l)), 'no JWT-shaped string in any log line');
        const keeperLines = lines.filter(l => /job token (minted|revoked|revoke failed|not minted)/.test(l));
        assert.ok(keeperLines.length > 10);
        assert.ok(keeperLines.every(l => l.includes('"user":"alice@portals"')), 'every keeper line names the user');
    } finally {
        Object.assign(logger, original);
    }

    console.log('TAPIS JOB TOKEN TEST PASSED');
    process.exit(0);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
