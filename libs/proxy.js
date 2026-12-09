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
const HttpProxy = require('http-proxy');
const http = require('http');
const https = require('https');
const path = require('path');
const url = require('url');
const Busboy = require('busboy');
const fs = require('fs');
const nodes = require('./nodes');
const ValueCache = require('./classes/ValueCache');
const config = require('../config');
const utils = require('./utils');
const routetable = require('./routetable');
const tasktable = require('./tasktable');
const logger = require('./logger');
const accessLog = require('./accessLog');
const statusCodes = require('./statusCodes');
const taskNew = require('./taskNew');
const async = require('async');
const odmOptions = require('./odmOptions');
const asrProvider = require('./asrProvider');
const floodMonitor = require('./floodMonitor');
const concurrencyMonitor = require('./concurrencyMonitor');
const serviceCredential = require('./serviceCredential');
const taskCancel = require('./taskCancel');
const createTaskAuth = require('./taskAuth');
const AWS = require('aws-sdk');

module.exports = {
    initialize: async function(cloudProvider){
        utils.cleanupTemporaryDirectory(config.stale_uploads_timeout);
        await routetable.initialize();
        await tasktable.initialize();
        taskCancel.useEntryLookup(taskId => tasktable.lookup(taskId));
        const splatTasks = new (require('./splatTasks').SplatTasks)(config.splat, {sharedPathMappings: config.node_shared_path_mappings});
        module.exports.splatTasks = splatTasks;
        require('./splatInstance').instance = splatTasks;
        if (splatTasks.store) {
            const sweep = () => { try { splatTasks.vacuum(); } catch (e) { logger.warn(`NodeSplat vacuum failed: ${e.message}`); } };
            setInterval(sweep, 1000 * 60 * 10).unref();
            sweep();
            splatTasks.startTracking();
        }

        setInterval(() => {
            utils.cleanupTemporaryDirectory(config.stale_uploads_timeout);
        }, 1000 * 60 * 30);

        // Allow index, .css and .js files to be retrieved from nodes
        // without authentication
        const publicPath = (p) => {
            // Task data is never served by extension: normalise the path first so
            // encoded or doubled separators are read the same as the plain path.
            let normalized = p;
            try{ normalized = decodeURIComponent(p); }catch(_e){ /* use the raw path */ }
            normalized = path.posix.normalize(normalized);
            if (normalized === '/task' || normalized.indexOf('/task/') === 0) return false;
            for (let ext of [".css", ".js", ".woff", ".ttf", ".ico"]){
                if (p.substr(-ext.length) === ext){
                    return true;
                }
            }
            return false;
        };

        // Paths that are forwarded as-is, without additional logic
        // (but require authentication)
        const directPath = (p) => {
            if (p === '/') return true;

            return false;
        };

        // JSON helper for responses
        const json = utils.json;

        // ---- Task authorization (cloud provider `tapis`) ---------------------------
        // When the cloud provider verifies tokens, task routes accept the task owner
        // (a Tapis-accepted token of the user who submitted it) or, on the routes
        // that allow it, the service credential. Other providers keep their own
        // validation and the routes behave as before.
        const taskAuth = createTaskAuth({ asrProvider });
        const TASK_PATH = /^\/task\/([\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+)\/(.+)$/;
        const REASON_STATUS = { auth_required: 401, token_invalid: 401, token_expired: 401, auth_unavailable: 503 };

        const deny = (res, status, error) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error }));
        };

        // Routes that accept the service credential in place of a user token.
        const acceptsServiceCredential = (method, pathname) =>
            (method === 'POST' && ['/task/cancel', '/task/remove', '/task/restart'].indexOf(pathname) !== -1) ||
            ((method === 'GET' || method === 'HEAD') && TASK_PATH.test(pathname));

        const storedOwnerToken = async (taskId) =>
            (await routetable.lookupToken(taskId)) || (await tasktable.lookupToken(taskId)) || null;

        // The Tapis provider's view of a task: whether a submission is unconfirmed and
        // the last Tapis status read for it. Null for other providers.
        const tapisProvider = () => {
            const provider = asrProvider.get();
            return provider && typeof provider.taskStatusFields === 'function' ? provider : null;
        };

        // How often one task's cancel may be sent again, and how long a cancel request
        // waits for Tapis before it is answered as "requested".
        const cancelTiming = () => {
            const provider = asrProvider.get();
            const seconds = (key, fallback) => {
                const value = provider && typeof provider.getConfig === 'function' ? Number(provider.getConfig(key, fallback)) : fallback;
                return (Number.isFinite(value) && value >= 0 ? value : fallback) * 1000;
            };
            return { reissueMs: seconds('tapis.cancelReissueSeconds', taskCancel.DEFAULT_REISSUE_MS / 1000), waitMs: seconds('tapis.cancelWaitSeconds', taskCancel.DEFAULT_WAIT_MS / 1000) };
        };

        const unconfirmedMessage = taskId =>
            `Task ${taskId} has a Tapis submission that is not confirmed yet; it cannot be started again until Tapis confirms or the submission is closed (submission_unconfirmed).`;

        const forwardToReferenceNode = (req, res) => {
            const referenceNode = nodes.referenceNode();
            if (referenceNode){
                proxy.web(req, res, { target: referenceNode.proxyTargetUrl() });
            }else{
                json(res, {error: "No nodes available"});
            }
        };

        const withProviderOptions = async (baseOptions, token) => {
            const provider = asrProvider.get();
            if (!provider || typeof provider.getClusterOptions !== 'function') return baseOptions;

            try {
                const providerOptions = await provider.getClusterOptions(token);
                if (!Array.isArray(providerOptions) || providerOptions.length === 0) return baseOptions;
                const names = new Set(providerOptions.map(option => option.name));
                return baseOptions.filter(option => !names.has(option.name)).concat(providerOptions);
            } catch (error) {
                logger.warn(`Could not append provider task options: ${error.message}`);
                return baseOptions;
            }
        };

        const getLimitedOptions = async (token, limits, node) => {
            const cacheValue = optionsCache.get(token);
            if (cacheValue && node) return cacheValue;

            const provider = asrProvider.get();
            let options;
            if (!node && provider && typeof provider.getNodeOptions === 'function'){
                options = await provider.getNodeOptions(token);
            }else{
                if (!node) throw new Error('No reference node available to provide processing options.');
                options = await node.getOptions();
            }
            const optionsWithProvider = await withProviderOptions(options, token);
            const limitedOptions = odmOptions.optionsWithLimits(optionsWithProvider, limits.options);
            // A workerless fallback must not hide newly registered worker options.
            return node ? optionsCache.set(token, limitedOptions) : limitedOptions;
        };

        const maxConcurrencyLimitReached = async (maxConcurrentTasks, token) => {
            if (maxConcurrentTasks === 0) return true;
            if (!maxConcurrentTasks) return false;

            const userRoutes = await routetable.findByToken(token);
            let runningTasks = 0;
            await new Promise((resolve) => {
                async.each(Object.keys(userRoutes), (taskId, cb) => {
                    (userRoutes[taskId]).node.taskInfo(taskId).then((taskInfo) => {
                        if (taskInfo.status && [statusCodes.QUEUED, statusCodes.RUNNING].indexOf(taskInfo.status.code) !== -1) runningTasks++;
                        cb();
                    });
                }, resolve);
            });
            
            return runningTasks >= maxConcurrentTasks;
        };

        const getReqBody = async (req) => {
            return new Promise((resolve, reject) => {
                let body = [];
                req.on('data', (chunk) => {
                    body.push(chunk);
                }).on('end', () => {
                    resolve(Buffer.concat(body).toString());
                });
            });
        };

        // Replace token 
        const overrideRequest = (req, node, query, pathname) => {
            if (node.getToken()){
                // Override token. When requests come in through
                // the proxy, the token is the user's token
                // but when we redirect them to a node
                // the token is specific to the node.
                query.token = node.getToken();
            }

            req.url = url.format({ query, pathname });
        };

        // ---- Checkpoint resume (docs/tapis.md) -------------------------------------
        const resumeProvider = () => {
            const provider = asrProvider.get();
            return provider && typeof provider.resumeTaskFromCheckpoint === 'function' &&
                provider.isResumeEnabled() ? provider : null;
        };

        // Only the token that owns a task may look up or resume it: the route's token
        // while a worker holds it, else the task-table entry's.
        const ownsTask = async (taskId, token) => {
            if (!token) return false;
            const owner = (await routetable.lookupToken(taskId)) || (await tasktable.lookupToken(taskId));
            return !!owner && owner === token;
        };

        const asBool = value => value === true || value === 'true' || value === '1' || value === 1;

        // Submit the resume job, then replace the task-table entry for the target uuid
        // with QUEUED so WebODM polls a task that exists while the job waits in the
        // queue. Cancelling it meanwhile cancels the pending Tapis job.
        const startResume = async (provider, { uuid, token, fields, newVersion }) => {
            const previous = await tasktable.lookup(uuid);
            const previousInfo = previous && previous.taskInfo || {};
            const result = await provider.resumeTaskFromCheckpoint({
                taskId: uuid,
                token,
                taskOptions: fields.options,
                newVersion,
                resumeClass: fields.resumeClass || fields.resume_class || null,
                imagesCount: fields.imagesCount || null,
                name: previousInfo.name || null
            });
            await tasktable.add(result.uuid, {
                taskInfo: {
                    uuid: result.uuid,
                    name: result.name || `resume_${result.uuid}`,
                    dateCreated: Date.now(),
                    imagesCount: result.imagesCount,
                    options: result.options,
                    progress: 0,
                    status: { code: statusCodes.QUEUED }
                },
                output: ['Restoring checkpoint…'],
                checkpointResume: true,
                abort: () => {
                    Promise.resolve()
                        .then(() => provider.destroyMachine(result.jobName))
                        .catch(e => logger.warn(`Could not cancel resume job ${result.jobName}: ${e.message || e}`));
                }
            }, token);
            return result;
        };

        {
            const asr = asrProvider.get();
            if (asr && typeof asr.getDriverName === 'function' && asr.getDriverName() === 'tapis' && !(cloudProvider && cloudProvider.verifiesTokens)){
                logger.warn("The Tapis ASR provider is active but cloud-provider is not 'tapis': task routes do not verify request tokens. See docs/tapis.md.");
            }
        }

        if (cloudProvider && cloudProvider.verifiesTokens && serviceCredential.configuredValues(config).length === 0){
            logger.warn("cloud-provider is 'tapis' but service-secrets is empty or missing: the service credential is disabled. See docs/tapis.md.");
        }

        const proxy = new HttpProxy();
        const optionsCache = new ValueCache({expires: 60 * 60 * 1000});
        const pathHandlers = {
            '/info': async function(req, res, user){
                const { limits } = user;
                const node = nodes.referenceNode();
                
                json(res, {
                    capabilities: { shared_submodel_v1: !!config.splitmerge && await require('./sharedSubmodel').capability(user.token) },
                    version: "1.5.3", // this is the version we speak
                    taskQueueCount: 0,
                    totalMemory: 99999999999, 
                    availableMemory: 99999999999,
                    cpuCores: 99999999999,
                    maxImages: limits.maxImages || null,
                    maxParallelTasks: limits.maxConcurrentTasks !== undefined ? limits.maxConcurrentTasks : 99999999999,
                    engineVersion: node !== undefined ? node.getInfo().engineVersion : '?',
                    engine: node !== undefined ? node.getInfo().engine : '?'
                });
            },

            '/options': async function(req, res, user){
                const { token, limits } = user;
                const node = nodes.referenceNode();
                const provider = asrProvider.get();
                if (!node && !(provider && typeof provider.getNodeOptions === 'function')) {
                    json(res, {'error': 'Cannot compute /options, no nodes are online.'});
                }else{
                    const options = await getLimitedOptions(token, limits, node);
                    json(res, options);
                }
            },

            '/cache/clear': async function(req, res, user){
                const { token } = user;
                optionsCache.clear(token);
                cloudProvider.clearCache(token);
                json(res, {ok: true});
            },
        }

        // Listen for the `error` event on `proxy`.
        proxy.on('error', function (err, req, res) {
            // If the error is caused by a connection issue,
            // we actually simulate the same behavior by dropping the connection
            // because returning an error could make a NodeODX client assume that something failed
            if (res.socket && (err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED')){
                logger.warn(`Proxy redirect error: ${err.message}`);
                res.socket.destroy();
            }else{
                json(res, {error: `Proxy redirect error: ${err.message}`});
            }
        });

        // Added for CORS support
        var enableCors = function(req, res) {
          if (req.headers['access-control-request-method']) {
              res.setHeader('access-control-allow-methods', req.headers['access-control-request-method']);
          }

          if (req.headers['access-control-request-headers']) {
              res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers']);
          }

          if (req.headers.origin) {
              res.setHeader('access-control-allow-origin', req.headers.origin);
              res.setHeader('access-control-allow-credentials', 'true');
          }
        };

        const requestListener = async function (req, res) {
            enableCors(req, res);

            try{
                const urlParts = url.parse(req.url, true);
                const { query, pathname } = urlParts;
                // The service header is read and removed first, for every path, so it is
                // never forwarded to a worker or seen by a later handler.
                const viaService = serviceCredential.consume(req, serviceCredential.configuredValues(config));
                // Own auth and routes: NodeSplat is never inserted into generic nodes.
                // Keep bearer credentials out of legacy URL/access-log handling.
                if (await splatTasks.handle(req, res)) return;
                
                if (publicPath(pathname)){
                    forwardToReferenceNode(req, res);
                    return;
                }

                accessLog(req.socket.remoteAddress, req.url);

                if (req.method === 'POST' && pathname === '/commit'){
                    // Tapis workers report through the /webhook routes and never call
                    // /commit, so with the Tapis provider the route is not served.
                    const asr = asrProvider.get();
                    if (asr && typeof asr.getDriverName === 'function' && asr.getDriverName() === 'tapis'){
                        res.writeHead(404, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Not found' }));
                        return;
                    }

                    const body = await getReqBody(req);
                    try{
                        const taskInfo = JSON.parse(body);
                        const taskId = taskInfo.uuid;

                        asrProvider.onCommit(taskId, 10 * 1000);
                        
                        // Add reference to S3 path if necessary
                        if (asrProvider.downloadsPath()){
                            taskInfo.s3Path = asrProvider.downloadsPath();
                        }
                        
                        const token = await routetable.lookupToken(taskId);
                        concurrencyMonitor.decreaseCount(token);
                        
                        try{
                            cloudProvider.taskFinished(token, taskInfo);
                        }catch(e){
                            logger.error(`cloudProvider.taskFinished: ${e.message}`);
                        }

                        json(res, {ok: true});
                    }catch(e){
                        logger.warn(`Malformed /commit request: ${body}`);
                        json(res, {error: "Malformed /commit request"});
                    }

                    return;
                }

                if (pathname === '/auth/info'){
                    cloudProvider.handleAuthInfo(req, res);
                    return;
                }

                // Validate the caller. With a verifying cloud provider this yields a
                // principal: the service credential (on routes that accept it) or a
                // user with a verified identity.
                const enforced = cloudProvider.verifiesTokens === true;
                let principal;
                if (!enforced){
                    const { valid, limits } = await cloudProvider.validate(query.token);
                    if (!valid || query._debugUnauthorized){
                        // json(res, {error: "Invalid authentication token"});
                        res.writeHead(401, "unauthorized");
                        res.end();
                        return;
                    }
                    principal = { type: 'legacy', token: query.token, limits };
                }else if (pathname === '/info' || pathname === '/options'){
                    // Node-level answers stay anonymous; a token only adds the user's limits.
                    principal = { type: 'anonymous', token: undefined, limits: {} };
                    if (query.token){
                        const checked = await cloudProvider.validate(query.token);
                        if (checked.valid) principal = { type: 'user', token: query.token, identity: checked.identity, limits: checked.limits || {} };
                    }
                }else if (viaService && acceptsServiceCredential(req.method, pathname)){
                    principal = { type: 'service', limits: {} };
                }else{
                    const checked = await cloudProvider.validate(query.token);
                    if (!checked.valid || query._debugUnauthorized){
                        deny(res, REASON_STATUS[checked.reason] || 401, checked.reason || 'token_invalid');
                        return;
                    }
                    principal = { type: 'user', token: query.token, identity: checked.identity, limits: checked.limits || {} };
                }
                const limits = principal.limits;

                // The gate in front of every task-scoped route. Resolves true when the
                // caller may act on the task; otherwise the response has been sent.
                // A user request that passes also hands the provider its token, which
                // replaces the stored one only if it is for the same user and lasts longer.
                const gate = async (taskId, { service = false } = {}) => {
                    if (principal.type === 'legacy') return true;
                    const decision = taskAuth.authorizeTask(taskId, principal, { service });
                    if (!decision.ok){
                        deny(res, decision.status, decision.error);
                        return false;
                    }
                    if (decision.adopt){
                        const provider = asrProvider.get();
                        if (provider && typeof provider.refreshOwnerToken === 'function'){
                            try{
                                await provider.refreshOwnerToken(taskId, principal.token, principal.identity);
                            }catch(e){
                                logger.warn(`Could not refresh the stored token for task ${taskId}: ${e.message}`);
                            }
                        }
                    }
                    return true;
                };

                // A token Tapis accepted for the task's owner may serve one Tapis call (a
                // cancel); it is used for that call only and never stored.
                const requestTokenForTapis = async (taskId) => {
                    if (principal.type === 'user') return principal.token;
                    if (principal.type === 'service' && query.token){
                        const checked = await cloudProvider.validate(query.token);
                        if (checked.valid && taskAuth.ownedBy(checked.identity)(taskId)) return query.token;
                    }
                    return null;
                };

                // A set-uuid header may not name a task that already belongs to someone else.
                const uuidClaimable = (identity) => {
                    if (enforced && !taskAuth.hasPlaceholderRoom()){
                        deny(res, 503, 'busy');
                        return false;
                    }
                    const requested = req.headers['set-uuid'];
                    if (enforced && requested && taskAuth.isClaimedByOther(requested, identity)){
                        json(res, { error: `Invalid set-uuid: ${requested}` });
                        return false;
                    }
                    return true;
                };

                if (directPath(pathname)){
                    forwardToReferenceNode(req, res);
                    return;
                }

                if (pathHandlers[pathname]){
                    (pathHandlers[pathname])(req, res, { token: principal.token, limits });
                    return;
                }

                if (req.method === 'POST' && pathname === '/task/new/init'){
                    if (!uuidClaimable(principal.identity)) return;
                    let ctx = null;
                    try{
                        ctx = await taskNew.createContext(req, res);
                    }catch(e){
                        json(res, {error: e.message});
                        return;
                    }

                    const { uuid, tmpPath, die } = ctx;
                    taskAuth.recordPlaceholderOwner(uuid, principal.identity);

                    taskNew.formDataParser(req, async function(params){
                        const { options } = params;
                        if (params.error){
                            die(params.error);
                            return;
                        }

                        const referenceNode = nodes.referenceNode();
                        const provider = asrProvider.get();
                        const hasProviderOptions = provider && typeof provider.getNodeOptions === 'function';
                        if (!referenceNode && !hasProviderOptions){
                            die("Cannot create task, no nodes are online.");
                            return;
                        }

                        if (await maxConcurrencyLimitReached(limits.maxConcurrentTasks, query.token)){
                            // TODO: A better solution would be to put the task in a queue
                            // but it's non-trivial to keep such a state, as well as to deal
                            // with scalability of storage requirements.
                            die(`Reached maximum number of concurrent tasks: ${limits.maxConcurrentTasks}. Please wait until other tasks have finished, then restart the task.`);
                            return;
                        }

                        // Validate options
                        try{
                            odmOptions.filterOptions(options, await getLimitedOptions(query.token, limits, referenceNode));
                        }catch(e){
                            die(e.message);
                            return;
                        }

                        floodMonitor.recordTaskInit(query.token);
                        
                        if (floodMonitor.isFlooding(query.token)){
                            die(`Uuh, slow down! It seems like you are sending a lot of tasks. Check that your connection is not dropping, or wait ${floodMonitor.FORGIVE_TIME} minutes and try again.`);
                            return;
                        }

                        // Save
                        fs.writeFile(path.join(tmpPath, "body.json"),
                                    JSON.stringify(params), {encoding: 'utf8'}, err => {
                            if (err) json(res, { error: err });
                            else{
                                // All good
                                json(res, { uuid });
                            }
                        });
                    });
                }else if (req.method === 'POST' && pathname.indexOf('/task/new/upload') === 0){
                    // Destroy sockets after 30s of inactivity
                    req.setTimeout(30000, () => {
                        req.destroy();
                    });

                    const taskId = taskNew.getTaskIdFromPath(pathname);
                    if (taskId && !(await gate(taskId))) return;
                    if (taskId){
                        const saveFilesToDir = path.join('tmp', taskId);
                        async.series([
                            cb => {
                                fs.exists(saveFilesToDir, exists => {
                                    if (!exists) cb(new Error("Invalid taskId: the task no longer exists."));
                                    else cb();
                                });
                            },
                            cb => {
                                if (limits && limits.maxImages){
                                    // Check if we've exceeding image limits
                                    fs.readdir(saveFilesToDir, (err, files) => {
                                        if (err){
                                            logger.warn(`Failed to read files from ${saveFilesToDir}`);
                                            cb();
                                        }else if (files.length - 1 > limits.maxImages){
                                            // -1 accounts for _body.json
                                            cb(new Error("Max images count exceeded."));
                                        }else{
                                            cb();
                                        }
                                    });
                                }else{
                                    // No limits
                                    cb();
                                }
                            },
                            cb => {
                                taskNew.formDataParser(req, function(params){
                                    if (!params.imagesCount) cb(new Error("No files uploaded."));
                                    else if (params.error) cb(new Error(params.error));
                                    else cb();
                                }, { saveFilesToDir, parseFields: false});
                            }
                        ], err => {
                            if (err) json(res, {error: err.message});
                            else json(res, {success: true});
                        });
                    }else json(res, { error: `No uuid found in ${pathname}`});
                }else if (req.method === 'POST' && pathname.indexOf('/task/new/commit') === 0){
                    const taskId = taskNew.getTaskIdFromPath(pathname);
                    if (taskId && !(await gate(taskId))) return;
                    if (taskId){
                        const tmpPath = path.join('tmp', taskId);
                        const bodyFile = path.join(tmpPath, 'body.json');
                        const die = (err) => {
                            utils.rmdir(tmpPath);
                            utils.json(res, {error: err});
                            asrProvider.cleanup(taskId);
                        };

                        if (concurrencyMonitor.checkCommitLimitReached(limits.maxConcurrentTasks, query.token)){
                            die(`Reached maximum number of concurrent tasks, please wait until other tasks have finished, then restart the task.`);
                            return;
                        }

                        if (await maxConcurrencyLimitReached(limits.maxConcurrentTasks, query.token)){
                            die(`Reached maximum number of concurrent tasks. Please wait until other tasks have finished, then restart the task.`);
                            return;
                        }


                        floodMonitor.recordTaskCommit(query.token);
                        utils.markTaskAsCommitted(taskId);

                        async.series([
                            cb => {
                                fs.readFile(bodyFile, 'utf8', (err, data) => {
                                    if (err) cb(err);
                                    else{
                                        try{
                                            const body = JSON.parse(data);
                                            cb(null, body);
                                        }catch(e){
                                            cb(new Error(`Cannot commit task ${e.message}`));
                                        }
                                    }
                                });
                            },

                            cb => {
                                fs.readdir(tmpPath, (err, files) => {
                                    if (err) cb(err);
                                    else cb(null, files.filter(f => f.toLowerCase() !== "body.json"));
                                });
                            }
                        ], async (err, [ body, files ]) => {
                            if (err) json(res, {error: err.message});
                            else{
                                body.fileNames = files;
                                body.imagesCount = files.length;

                                try{
                                    await taskNew.process(req, res, cloudProvider, taskId, body, query.token, limits, getLimitedOptions);
                                }catch(e){
                                    die(e.message);
                                    return;
                                }
                            }
                        });
                    }else json(res, { error: `No uuid found in ${pathname}`});
                }else if (req.method === 'POST' && pathname === '/task/new') {
                    if (!uuidClaimable(principal.identity)) return;
                    let ctx = null;
                    try{
                        ctx = await taskNew.createContext(req, res);
                    }catch(e){
                        json(res, {error: e.message});
                        return;
                    }

                    const { uuid, tmpPath, die } = ctx;
                    taskAuth.recordPlaceholderOwner(uuid, principal.identity);

                    taskNew.formDataParser(req, async function(params) {
                        if (params.error){
                            die(params.error);
                            return;
                        }

                        if (await maxConcurrencyLimitReached(limits.maxConcurrentTasks, query.token)){
                            die(`Reached maximum number of concurrent tasks: ${limits.maxConcurrentTasks}. Please wait until other tasks have finished, then restart the task.`);
                            return;
                        }

                        try{
                            await taskNew.process(req, res, cloudProvider, uuid, params, query.token, limits, getLimitedOptions);
                        }catch(e){
                            die(e.message);
                            return;
                        }
                    }, { saveFilesToDir: tmpPath, limits });
                }else if (req.method === 'POST' && ['/task/restart', '/task/cancel', '/task/remove', '/task/resume'].indexOf(pathname) !== -1){
                    // Lookup task id (and, for resume, the other fields) from body
                    let taskId = null;
                    let fields = {};
                    let body = await getReqBody(req);

                    try {
                        const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
                        if (contentType === 'application/json') {
                            const payload = JSON.parse(body);
                            taskId = payload && payload.uuid;
                            if (payload && typeof payload === 'object') fields = payload;
                        } else {
                            taskId = await new Promise((resolve, reject) => {
                                const busboy = new Busboy({ headers: req.headers });
                                busboy.on('field', (fieldname, value) => {
                                    fields[fieldname] = value;
                                });
                                busboy.on('finish', () => resolve(fields.uuid === undefined ? null : fields.uuid));
                                busboy.on('error', reject);
                                utils.stringToStream(body).on('error', reject).pipe(busboy);
                            });
                        }
                    } catch (_error) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'Invalid task control request body' }));
                        return;
                    }
                    if (typeof taskId === 'string' && taskId && !(await gate(taskId, { service: pathname !== '/task/resume' }))) return;
                    if (typeof taskId === 'string' && taskId && pathname === '/task/resume'){
                        // POST /task/resume {uuid, options, newVersion, resumeClass?}: re-run a
                        // finished task from its checkpoint, in place or as a new version.
                        const provider = resumeProvider();
                        if (!provider){
                            json(res, { error: 'Checkpoint resume is not enabled (disabled)' });
                        }else if (!enforced && !(await ownsTask(taskId, query.token))){
                            json(res, { error: `Invalid route for taskId ${taskId}, no task found for this token (not_owner).` });
                        }else if (await routetable.lookupNode(taskId)){
                            json(res, { error: `Task ${taskId} is still active on a worker; resume it after it has finished (task_active).` });
                        }else if (provider.hasUnconfirmedSubmission && provider.hasUnconfirmedSubmission(taskId)){
                            json(res, { error: unconfirmedMessage(taskId) });
                        }else if (await maxConcurrencyLimitReached(limits.maxConcurrentTasks, query.token)){
                            json(res, { error: 'Reached maximum number of concurrent tasks. Please wait until other tasks have finished (concurrency_limit).' });
                        }else{
                            try{
                                const result = await startResume(provider, { uuid: taskId, token: query.token, fields, newVersion: asBool(fields.newVersion) });
                                json(res, {
                                    uuid: result.uuid,
                                    resumedFromStage: result.stage || null,
                                    resumeMode: 'resume',
                                    checkpointEngineVersion: result.engineVersion === undefined ? null : result.engineVersion,
                                    checkpointUuid: taskId
                                });
                            }catch(e){
                                logger.warn(`Cannot resume task ${taskId}: ${e.message}`);
                                json(res, { error: e.reason ? e.message : `Resume failed: ${e.message}` });
                            }
                        }
                    }else if (typeof taskId === 'string' && taskId){
                        concurrencyMonitor.decreaseCount(principal.type === 'service' ? await storedOwnerToken(taskId) : query.token);

                        let node = await routetable.lookupNode(taskId);
                        if (node){
                            overrideRequest(req, node, query, pathname);
                            proxy.web(req, res, {
                                target: node.proxyTargetUrl(),
                                buffer: utils.stringToStream(body)
                            });
                        }else{
                            const taskTableEntry = await tasktable.lookup(taskId);
                            if (taskTableEntry && taskTableEntry.taskInfo){
                                if (pathname === '/task/cancel' || pathname === '/task/remove'){
                                    const isCancel = pathname === '/task/cancel';
                                    // Only the owner's own token may replace the stored one.
                                    const storeToken = principal.type === 'service' ? await storedOwnerToken(taskId) : query.token;
                                    // Runs once Tapis has confirmed the job is gone (or there was
                                    // nothing to cancel): only then is the task closed and its files removed.
                                    const finish = async () => {
                                        taskTableEntry.abort = null;
                                        utils.rmdir(`tmp/${taskId}`);
                                        if (!isCancel){
                                            await tasktable.delete(taskId);
                                        }else{
                                            taskTableEntry.taskInfo.status.code = statusCodes.CANCELED;
                                            await tasktable.add(taskId, taskTableEntry, storeToken);
                                        }
                                        logger.info(`Task ${taskId} aborted via ${pathname}`);
                                    };

                                    // A task that no longer has an abort function can still own a Tapis
                                    // submission that is not confirmed: the job may exist, so the cancel
                                    // waits (it completes when the vacuum finds and cancels the job).
                                    const provider = tapisProvider();
                                    const waitsOnSubmission = !taskTableEntry.abort && provider && provider.hasUnconfirmedSubmission(taskId);
                                    if (taskTableEntry.abort || waitsOnSubmission){
                                        // Confirmed means Tapis accepted the cancel (or there was nothing to
                                        // cancel). Until then the task is kept: a cancel that Tapis has not
                                        // confirmed is answered "requested", a failed one "failed".
                                        const requestToken = await requestTokenForTapis(taskId);
                                        const view = await taskCancel.request(taskId, taskTableEntry, Object.assign({
                                            run: waitsOnSubmission ? async () => ({ confirmed: false, awaiting: true }) : () => taskTableEntry.abort({ token: requestToken }),
                                            finalize: finish,
                                            token: requestToken
                                        }, cancelTiming()));
                                        if (view.cancel === 'requested'){
                                            json(res, { success: false, cancel: 'requested' });
                                            return;
                                        }
                                        if (view.cancel === 'failed'){
                                            logger.warn(`Task ${taskId}: cancel via ${pathname} not confirmed (${view.reason})`);
                                            // Without a usable token the answer is the plain "not confirmed".
                                            json(res, ['no_token', 'unauthorized'].indexOf(view.reason) !== -1
                                                ? { success: false, error: 'cancel_not_confirmed' }
                                                : { success: false, cancel: 'failed', reason: view.reason });
                                            return;
                                        }
                                    }else{
                                        await finish();
                                    }

                                    json(res, isCancel ? { success: true, cancel: 'confirmed' } : { success: true });
                                }else if (tapisProvider() && tapisProvider().hasUnconfirmedSubmission(taskId)){
                                    // Starting again could create a second Tapis job.
                                    json(res, { error: unconfirmedMessage(taskId) });
                                }else{
                                    // A node-less task with a resumable checkpoint restarts by
                                    // resuming in place; anything else keeps the legacy answer.
                                    const provider = resumeProvider();
                                    let resumed = false;
                                    // Starting a Tapis job needs the user's own token, never the service credential.
                                    if (provider && principal.type !== 'service' && (enforced || await ownsTask(taskId, query.token))){
                                        const answer = await provider.lookupResume(taskId, query.token);
                                        if (answer.resumable){
                                            try{
                                                await startResume(provider, { uuid: taskId, token: query.token, fields, newVersion: false });
                                                resumed = true;
                                                json(res, { success: true, resumed: true });
                                            }catch(e){
                                                logger.warn(`Cannot resume task ${taskId}: ${e.message}`);
                                                json(res, { error: e.reason ? e.message : `Resume failed: ${e.message}` });
                                                resumed = true;
                                            }
                                        }
                                    }
                                    if (!resumed) json(res, { error: `Action not supported. Please create a new task.` });
                                }
                            }else{
                                json(res, { error: `Invalid route for taskId ${taskId}, no nodes in routing table.`});
                            }
                        }
                    }else{
                        json(res, { error: `No uuid found in ${pathname}`});
                    }
                }else if (req.method === 'GET' && pathname === '/task/list') {
                    const taskIds = {};
                    // With verified identities the list is the tasks the user owns, however
                    // many tokens they have used; otherwise it is the tasks stored under the token.
                    const owned = enforced ? taskAuth.ownedBy(principal.identity) : null;
                    const taskTableEntries = enforced ? await tasktable.findWhere(owned) : await tasktable.findByToken(query.token);
                    for (let taskId in taskTableEntries){
                        taskIds[taskId] = true;
                    }

                    const routeTableEntries = enforced ? await routetable.findWhere(owned, true) : await routetable.findByToken(query.token, true);
                    for (let taskId in routeTableEntries){
                        taskIds[taskId] = true;
                    }
                    
                    json(res, Object.keys(taskIds).map(uuid => { return { uuid } }));
                }else{
                    // Lookup task id
                    const matches = pathname.match(/^\/task\/([\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+)\/(.+)$/);
                    if (matches && matches[1]){
                        const taskId = matches[1];
                        const action = matches[2];
                        if (!(await gate(taskId, { service: true }))) return;

                        // GET: /task/<uuid>/resume — can this finished task be re-run from its
                        // checkpoint? Only the token that owns the task may ask.
                        if (req.method === 'GET' && action === 'resume'){
                            if (!enforced && !(await ownsTask(taskId, query.token))){
                                json(res, { error: `Invalid route for taskId ${taskId}:${action}, no task found for this token.` });
                                return;
                            }
                            const provider = asrProvider.get();
                            const resumeToken = principal.type === 'service' ? await storedOwnerToken(taskId) : query.token;
                            json(res, provider && typeof provider.lookupResume === 'function'
                                ? await provider.lookupResume(taskId, resumeToken)
                                : { resumable: false, reason: 'not_tapis', expiresAt: null, engineVersion: null, stagesCompleted: [],
                                    checkpointBytes: null, split: false, resumableClasses: [], schemaVersion: null });
                            return;
                        }
                        // GET: /task/<uuid>/tapis — which Tapis job runs (or ran) this task.
                        // Answered from the live worker while it is routed, else from the
                        // job registry (kept tapis.registryRetentionDays after the job closes).
                        // Only the token that owns the task may ask. Lets WebODM keep the
                        // Tapis job id with its run record for provenance.
                        if (req.method === 'GET' && action === 'tapis'){
                            const taskEntry = await tasktable.lookup(taskId);
                            const ownerToken = (await routetable.lookupToken(taskId)) || (taskEntry && taskEntry.token) || null;
                            if (!enforced && (!ownerToken || ownerToken !== query.token)){
                                json(res, { error: `Invalid route for taskId ${taskId}:${action}, no task found for this token.` });
                                return;
                            }
                            const provider = asrProvider.get();
                            const registry = provider && provider.registry && typeof provider.registry.get === 'function' ? provider.registry : null;
                            // The same record that /info reports from.
                            const record = provider && typeof provider.recordForTask === 'function'
                                ? provider.recordForTask(taskId) : (registry ? registry.get(taskId) : null);
                            const liveNode = await routetable.lookupNode(taskId);
                            const liveJobId = liveNode && typeof liveNode.getTapisJobId === 'function' ? liveNode.getTapisJobId() : null;
                            const statusProvider = tapisProvider();
                            json(res, Object.assign({
                                uuid: taskId,
                                tapisJobId: liveJobId || (record && record.tapisJobId) || null,
                                jobName: (record && record.jobName) || null,
                                state: (record && record.state) || null,
                                queue: (record && record.queue) || null,
                                nodeCount: (record && record.nodeCount) || null,
                                maxMinutes: (record && record.maxMinutes) || null,
                                submittedAt: (record && record.submittedAt) || null
                            }, statusProvider ? statusProvider.statusFields(record) : {}));
                            return;
                        }
                        // Special case for /task/<uuid>/download/<asset> if 
                        // we need to redirect to S3. In that case, we rewrite
                        // the URL to fetch from S3.
                        const downloadsPath = asrProvider.downloadsPath();
                        const node = await routetable.lookupNode(taskId);

                        const isDownloadAction = action.indexOf('download/') === 0;
                        const asrInstance = asrProvider.get();
                        const asrDriver = asrInstance && typeof asrInstance.getDriverName === 'function'
                            ? asrInstance.getDriverName() : null;
                        const nodeCanServeDownload = isDownloadAction && node && node.isOnline() && node.proxyTargetUrl();
                        const downloadsPathEnabled = !config.force_node_downloads && downloadsPath && asrDriver !== 'tapis';

                        if (downloadsPathEnabled && isDownloadAction && !nodeCanServeDownload){
                            const assetsMatch = action.match(/^download\/(.+)$/);
                            if (assetsMatch && assetsMatch[1]){
                                let assetPath = assetsMatch[1];

                                // Special case for orthophoto.tif
                                if (assetPath === 'orthophoto.tif') assetPath = 'odm_orthophoto/odm_orthophoto.tif';

                                const s3Url = url.parse(downloadsPath);
                                s3Url.pathname = path.join(taskId, assetPath);

                                const s3Config = asrInstance ? asrInstance.getConfig("s3") : null;

                                // If URL requires authentication, fetch the object on their behalf and then stream it to them
                                // If our aws library gets updated to v3, then we could return a redirect to a presigned url instead 
                                if (s3Config && s3Config.acl !== undefined && s3Config.acl !== "public-read") {
                                    let key = path.join(taskId, assetPath)

                                    const s3 = new AWS.S3({
                                        endpoint: new AWS.Endpoint(s3Config.endpoint),
                                        signatureVersion: 'v4',
                                        accessKeyId: asrProvider.get().getConfig("accessKey"),
                                        secretAccessKey: asrProvider.get().getConfig("secretKey")
                                    });

                                    s3.getObject({ Bucket: s3Config.bucket, Key: key }, (err, data) => {
                                        if (err) {
                                          logger.error(`Error encountered downloading object ${err}`);
                                          res.statusCode = 500;
                                          res.end('Internal server error');
                                          return;
                                        }

                                        // Set the content-type and content-length headers
                                        res.setHeader('Content-Type', data.ContentType);
                                        res.setHeader('Content-Length', data.ContentLength);

                                        // Write the object data to the response
                                        res.write(data.Body);
                                        res.end();
                                    });
                                    return;

                                } else {
                                    res.writeHead(301, {
                                        'Location': url.format(s3Url)
                                    });
                                    res.end();
                                    return;
                                }
                            }
                        }

                        if (node){
                            overrideRequest(req, node, query, pathname);
                            proxy.web(req, res, { target: node.proxyTargetUrl() });
                        }else{
                            const taskTableEntry = await tasktable.lookup(taskId);
                            if (taskTableEntry){

                                // GET: /task/<uuid>/info
                                if (action === 'info'){
                                    let response = taskTableEntry.taskInfo;

                                    // ?with_output support
                                    if (query.with_output !== undefined){
                                        const line = parseInt(query.with_output) || 0;
                                        const output = taskTableEntry.output || [];
                                        response.output = output.slice(line, output.length);
                                    }

                                    // Populate processingTime if needed
                                    if (response.processingTime === undefined){
                                        response = utils.clone(response);
                                        if (response.dateCreated && response.status && response.status.code === statusCodes.RUNNING){
                                            response.processingTime = (new Date().getTime()) - response.dateCreated;
                                        }else{
                                            response.processingTime = -1;
                                        }
                                    }

                                    // Last Tapis status, and the state of a cancel that is under way.
                                    const statusProvider = tapisProvider();
                                    const cancelView = taskCancel.view(taskId, taskTableEntry);
                                    if (statusProvider || cancelView){
                                        response = Object.assign({}, response, statusProvider ? statusProvider.taskStatusFields(taskId) : {});
                                        if (cancelView){
                                            response.cancel = cancelView.cancel;
                                            if (cancelView.reason) response.cancelReason = cancelView.reason;
                                        }
                                    }

                                    json(res, response);

                                // GET: /task/<uuid>/output
                                }else if (action === 'output'){
                                    const line = query.line || 0;
                                    const output = taskTableEntry.output || [];
                                    json(res, output.slice(line, output.length));
                                }else{
                                    json(res, { error: `Invalid route for taskId ${taskId}:${action}, no valid route possible.`});
                                }
                            }else{
                                json(res, { error: `Invalid route for taskId ${taskId}:${action}, no task table entry.`});
                            }
                        }
                    }else{
                        json(res, { error: `Cannot handle ${pathname}`});
                    }
                }
            }catch(e){
                logger.warn(`Uncaught exception (${req.method} ${url.parse(req.url).pathname}): ${e}`);
                json(res, { error: 'exception'});
                if (config.debug) throw e;
            }
        };

        const servers = [{
            server: http.createServer(requestListener),
            secure: false
        }];

        if (config.use_ssl){
            servers.push({
                server: https.createServer({
                    key: fs.readFileSync(config.ssl_key, 'utf8'),
                    cert: fs.readFileSync(config.ssl_cert, 'utf8')
                }, requestListener),
                secure: true
            });
        }

        return servers;
    }
};
