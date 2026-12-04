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
const Busboy = require('busboy');
const utils = require('./utils');
const netutils = require('./netutils');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const Curl = require('node-libcurl').Curl;
const tasktable = require('./tasktable');
const taskCancel = require('./taskCancel');
const routetable = require('./routetable');
const nodes = require('./nodes');
const odmOptions = require('./odmOptions');
const statusCodes = require('./statusCodes');
const asrProvider = require('./asrProvider');
const { describeTokenUser, extractUserFromToken } = require('./tapisIdentity');
const logger = require('./logger');
const events = require('events');
const sharedSubmodel = require('./sharedSubmodel');
const { translateImportPathForNode } = require('./tapisRegistration');

const assureUniqueFilename = (dstPath, filename) => {
    return new Promise((resolve, _) => {
        const dstFile = path.join(dstPath, filename);
        fs.exists(dstFile, async exists => {
            if (!exists) resolve(filename);
            else{
                const parts = filename.split(".");
                if (parts.length > 1){
                    resolve(await assureUniqueFilename(dstPath, 
                        `${parts.slice(0, parts.length - 1).join(".")}_.${parts[parts.length - 1]}`));
                }else{
                    // Filename without extension? Strange..
                    resolve(await assureUniqueFilename(dstPath, filename + "_"));
                }
            }
        });
    });
};

// Tapis workers are never told a client-supplied callback URL.
const isTapisTask = () => {
    const provider = asrProvider.get();
    return !!provider && typeof provider.getDriverName === 'function' && provider.getDriverName() === 'tapis';
};

const getUuid = async (req) => {
    if (req.headers['set-uuid']){
        const userUuid = req.headers['set-uuid'];
        
        // Valid UUID and no other task with same UUID?
        console.log(userUuid);
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userUuid)){
            if (await tasktable.lookup(userUuid)){
                throw new Error(`Invalid set-uuid: ${userUuid}`);
            }else if (await routetable.lookup(userUuid)){
                throw new Error(`Invalid set-uuid: ${userUuid}`);
            }else{
                return userUuid;
            }
        }else{
            throw new Error(`Invalid set-uuid: ${userUuid}`);
        }
    }

    return utils.uuidv4();
};

module.exports = {
    // @return {object} Context object with methods and variables to use during task/new operations 
    createContext: async function(req, res){
        let uuid = await getUuid(req);

        const tmpPath = path.join('tmp', uuid);

        if (!fs.existsSync(tmpPath)) fs.mkdirSync(tmpPath);

        return {
            uuid, 
            tmpPath,
            die: (err) => {
                utils.rmdir(tmpPath);
                utils.json(res, {error: err});
                asrProvider.cleanup(uuid);
            }
        };
    },

    formDataParser: function(req, onFinish, options = {}){
        if (options.saveFilesToDir === undefined) options.saveFilesToDir = false;
        if (options.parseFields === undefined) options.parseFields = true;
        if (options.limits === undefined) options.limits = {};
        
        const busboy = new Busboy({ headers: req.headers });

        const params = {
            options: null,
            taskName: "",
            skipPostProcessing: false,
            outputs: null,
            dateCreated: null,
            error: null,
            webhook: "",
            pathImport: null,
            fileNames: [],
            imagesCount: 0
        };

        if (options.parseFields){
            busboy.on('field', function(fieldname, val, fieldnameTruncated, valTruncated) {
                // Save options
                if (sharedSubmodel.fields.includes(fieldname)){
                    params[fieldname] = val;
                }
                else if (fieldname === 'options'){
                    params.options = val;
                }
    
                else if (fieldname === 'zipurl' && val){
                    params.error = "File upload via URL is not available. Sorry :(";
                }
    
                else if (fieldname === 'name' && val){
                    params.taskName = val;
                }
    
                else if (fieldname === 'skipPostProcessing' && val === 'true'){
                    params.skipPostProcessing = val;
                }

                else if (fieldname === 'outputs' && val){
                    params.outputs = val;
                }

                else if (fieldname === 'dateCreated' && !isNaN(parseInt(val))){
                    params.dateCreated = parseInt(val);
                }

                else if (fieldname === 'webhook' && val){
                    if (!isTapisTask()) params.webhook = val;
                }

                else if (fieldname === 'import_path' && val){
                    params.pathImport = val;
                }
            });
        }
        if (options.saveFilesToDir){
            busboy.on('file', async function(fieldname, file, filename, encoding, mimetype) {
                if (fieldname === 'images'){
                    if (options.limits.maxImages && params.imagesCount > options.limits.maxImages){
                        params.error = "Max images count exceeded.";
                        file.resume();
                        return;
                    }
                    
                    filename = utils.sanitize(filename);
                    
                    // Special case
                    if (filename === 'body.json') filename = '_body.json';

                    filename = await assureUniqueFilename(options.saveFilesToDir, filename);

                    const name = path.basename(filename);
                    params.fileNames.push(name);
        
                    const saveTo = path.join(options.saveFilesToDir, name);
                    let saveStream = null;

                    // Detect if a connection is aborted/interrupted
                    // and cleanup any open streams to avoid fd leaks
                    const handleClose = () => {
                        if (saveStream){
                            saveStream.close();
                            saveStream = null;
                        }
                        fs.exists(saveTo, exists => {
                            if (exists){
                                fs.unlink(saveTo, err => {
                                    if (err) logger.error(err);
                                });
                            }
                        });
                    };
                    req.on('close', handleClose);
                    req.on('abort', handleClose);

                    file.on('end', () => {
                        req.removeListener('close', handleClose);
                        req.removeListener('abort', handleClose);
                        saveStream = null;
                        params.imagesCount++;
                        if (options.limits.maxImages && params.imagesCount > options.limits.maxImages){
                            params.error = "Max images count exceeded.";
                        }
                    });

                    saveStream = fs.createWriteStream(saveTo)
                    file.pipe(saveStream);
                }
            });
        }
        busboy.on('finish', function(){
            onFinish(params);
        });
        req.pipe(busboy);
    },

    getTaskIdFromPath: function(pathname){
        const matches = pathname.match(/\/([\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+\-[\w\d]+)$/);

        if (matches && matches[1]){
            return matches[1];        
        }else return null;
    },

    augmentTaskOptions: function(req, taskOptions, limits, token){
        if (typeof taskOptions === "string") taskOptions = JSON.parse(taskOptions);
        if (!Array.isArray(taskOptions)) taskOptions = [];
        let odmOptions = [];

        if (config.splitmerge){
            // We automatically set the "sm-cluster" parameter
            // to match the address that was used to reach ClusterODX.
            // if "--split" is set.
            const clusterUrl = netutils.publicAddressPath('/', req, token);

            let foundSplit = false, foundSMCluster = false;
            taskOptions.forEach(to => {
                if (to.name === 'split'){
                    foundSplit = true;
                    odmOptions.push({name: to.name, value: to.value});
                }else if (to.name === 'sm-cluster'){
                    foundSMCluster = true;
                    odmOptions.push({name: to.name, value: clusterUrl});
                }else{
                    odmOptions.push({name: to.name, value: to.value});
                }
            });

            if (foundSplit && !foundSMCluster){
                odmOptions.push({name: 'sm-cluster', value: clusterUrl });
            }
        }else{
            // Make sure the "sm-cluster" parameter is removed
            odmOptions = utils.clone(taskOptions.filter(to => to.name !== 'sm-cluster'));
        }

        // Check limits
        if (limits.options){
            const limitOptions = limits.options;
            const assureOptions = {};

            for (let name in limitOptions){
                let lo = limitOptions[name];
                if (lo.assure && lo.value !== undefined) assureOptions[name] = {name, value: lo.value};
            }

            for (let i in odmOptions){
                let odmOption = odmOptions[i];

                if (limitOptions[odmOption.name] !== undefined){
                    let lo = limitOptions[odmOption.name];

                    if (assureOptions[odmOption.name]) delete(assureOptions[odmOption.name]);
        
                    // Modify value if between range rules command so
                    if (lo.between !== undefined){
                        if (lo.between.max_if_equal_to !== undefined && lo.between.max !== undefined &&
                            odmOption.value == lo.between.max_if_equal_to){
                            odmOption.value = lo.between.max;
                        }
                        if (lo.between.max !== undefined && lo.between.min !== undefined){
                            odmOption.value = Math.max(lo.between.min, Math.min(lo.between.max, odmOption.value));
                        }
                    }

                    // Handle booleans
                    if (lo.value === 'true'){
                        odmOption.value = true;
                    }
                }
            }

            for (let i in assureOptions){
                odmOptions.push(assureOptions[i]);
            }
        }

        return odmOptions;
    },

    process: async function(req, res, cloudProvider, uuid, params, token, limits, getLimitedOptions){
        const tmpPath = path.join("tmp", uuid);
        const { options, taskName, skipPostProcessing, outputs, dateCreated, fileNames, imagesCount, webhook, pathImport } = params;

        if (fileNames.length < 1 && !pathImport){
            throw new Error(`Not enough images (${fileNames.length} files uploaded)`);
        }

        // When --no-splitmerge is set, do not allow seed.zip
        if (!config.splitmerge){
            if (fileNames.indexOf("seed.zip") !== -1) throw new Error("Cannot use this node as a split-merge cluster.");
        }

        // Check with provider if we're allowed to process these many images
        // at this resolution
        const { approved, error } = await cloudProvider.approveNewTask(token, imagesCount);
        if (!approved) throw new Error(error);

        const sharedSource = await sharedSubmodel.authorize(params, token, uuid);
        if (sharedSource && !config.splitmerge) throw new Error('Cannot use this node as a split-merge cluster.');
        const provider = asrProvider.get();
        const tapisAutoscale = provider && provider.getDriverName && provider.getDriverName() === 'tapis';
        // With Tapis, a user only runs on nodes launched by their own jobs. An
        // unreadable token matches no node, so the task starts a job instead.
        const nodeOwner = tapisAutoscale ? extractUserFromToken(token) : undefined;
        let node = sharedSource ? await sharedSubmodel.select(sharedSource) : await nodes.findBestAvailableNode(imagesCount, true, nodeOwner);
        if (sharedSource && !node) throw new Error('No capable workers available in the parent allocation');
        
        // Do we need to / can we create a new node via autoscaling?
        const autoscale = !sharedSource && (!node || node.availableSlots() === 0) &&
                            asrProvider.isAllowedToCreateNewNodes() &&
                            asrProvider.canHandle(fileNames.length || imagesCount);

        if (autoscale) node = nodes.referenceNode(); // Use the reference node for task options purposes

        if (node || (autoscale && tapisAutoscale)){
            // Validate options
            // Will throw an exception on failure
            let taskOptions = odmOptions.filterOptions(this.augmentTaskOptions(req, options, limits, token), 
                                                        await getLimitedOptions(token, limits, node));

            const dateC = dateCreated !== null ? new Date(dateCreated) : new Date();
            const name = taskName || "Task of " + (dateC).toISOString();

            const taskInfo = {
                uuid,
                name,
                dateCreated: dateC.getTime(),
                // processingTime: <auto update>,
                status: {code: statusCodes.RUNNING},
                options: taskOptions,
                imagesCount: imagesCount
            };

            const PARALLEL_UPLOADS = 20;

            const eventEmitter = new events.EventEmitter();
            eventEmitter.setMaxListeners(2 * (2 + PARALLEL_UPLOADS + 1));

            const curlInstance = (done, onError, url, body, validate) => {
                // We use CURL, because NodeJS libraries are buggy
                const curl = new Curl(),
                      close = curl.close.bind(curl);
                
                const tryClose = () => {
                    try{
                        close();
                    }catch(e){
                        logger.warn(`Cannot close cURL: ${e.message}`);
                    }
                    eventEmitter.removeListener('abort', tryClose);
                    eventEmitter.removeListener('close', tryClose);
                };

                eventEmitter.on('abort', tryClose);
                eventEmitter.on('close', tryClose);

                curl.on('end', async (statusCode, body, headers) => {
                    try{
                        if (statusCode === 200){
                            body = JSON.parse(body);
                            if (body.error) throw new Error(body.error);
                            if (validate !== undefined) validate(body);

                            done();
                        }else{
                            throw new Error(`POST ${url} statusCode is ${statusCode}, expected 200`);
                        }
                    }catch(e){
                        onError(e);
                    }
                });

                curl.on('error', onError);

                // logger.info(`Curl URL: ${url}`);
                // logger.info(`Curl Body: ${JSON.stringify(body)}`);

                curl.setOpt(Curl.option.URL, url);
                curl.setOpt(Curl.option.HTTPPOST, body || []);
                if (config.upload_max_speed) curl.setOpt(Curl.option.MAX_SEND_SPEED_LARGE, config.upload_max_speed);
                // abort if slower than 30 bytes/sec during 1600 seconds */
                curl.setOpt(Curl.option.LOW_SPEED_TIME, 1600);
                curl.setOpt(Curl.option.LOW_SPEED_LIMIT, 30);
                curl.setOpt(Curl.option.HTTPHEADER, [
                    'Content-Type: multipart/form-data'
                ]);

                return curl;
            };

            const taskNewInit = async () => {
                return new Promise((resolve, reject) => {
                    const body = [];
                    for (const [name, contents] of Object.entries(sharedSubmodel.forwarded(params, node))) body.push({name, contents});
                    body.push({
                        name: 'name',
                        contents: name
                    });
                    body.push({
                        name: 'options',
                        contents: JSON.stringify(taskOptions)
                    });
                    body.push({
                        name: 'dateCreated',
                        contents: dateC.getTime().toString()
                    });
                    if (skipPostProcessing){
                        body.push({
                            name: 'skipPostProcessing',
                            contents: "true"
                        });
                    }
                    if (webhook && !isTapisTask()){
                        body.push({
                            name: 'webhook',
                            contents: webhook
                        });
                    }
                    if (outputs){
                        body.push({
                            name: 'outputs',
                            contents: outputs
                        });
                    }
                    if (pathImport){
                        body.push({
                            name: 'import_path',
                            contents: translateImportPathForNode(pathImport, node.hostname())
                        });
                    }

                    const curl = curlInstance(resolve, reject, 
                        `${node.proxyTargetUrl()}/task/new/init?token=${node.getToken()}`,
                        body,
                        (res) => {
                            if (res.uuid !== uuid) throw new Error(`set-uuid did not match, ${res.uuid} !== ${uuid}`);
                        });
                    
                    curl.setOpt(Curl.option.HTTPHEADER, [
                        'Content-Type: multipart/form-data',
                        `set-uuid: ${uuid}`
                    ]);
                    curl.perform();
                });
            };

            const taskNewUpload = async () => {
                if (fileNames.length === 0) return;
                return new Promise((resolve, reject) => {
                    const MAX_RETRIES = 5;

                    const chunks = utils.chunkArray(fileNames, Math.ceil(fileNames.length / PARALLEL_UPLOADS));
                    let completed = 0;
                    const done = () => {
                        if (++completed >= chunks.length) resolve();
                    };
                    
                    chunks.forEach(fileNames => {
                        let retries = 0;
                        const body = fileNames.map(f => { return { name: 'images', file: path.join(tmpPath, f) } });
                        
                        const curl = curlInstance(done, async (err) => {
                                if (status.aborted) return reject(new Error("status.aborted")); // Ignore if this was aborted by other code

                                if (retries < MAX_RETRIES){
                                    retries++;
                                    logger.warn(`File upload to ${node} failed, retrying... (${retries})`);
                                    await utils.sleep(2000);
                                    curl.perform();
                                }else{
                                    reject(new Error(`${err.message}: maximum upload retries (${MAX_RETRIES}) exceeded`));
                                }
                            },
                            `${node.proxyTargetUrl()}/task/new/upload/${uuid}?token=${node.getToken()}`,
                            body,
                            (res) => {
                                if (!res.success) throw new Error(`no success flag in task upload response`);
                            });

                        curl.perform();
                    });
                });
            };

            const taskNewCommit = async () => {
                return new Promise((resolve, reject) => {
                    const curl = curlInstance(resolve, reject, `${node.proxyTargetUrl()}/task/new/commit/${uuid}?token=${node.getToken()}`);
                    curl.perform();
                });
            };

            let retries = 0;
            let status = {
                aborted: false
            };
            let dmHostname = null;
            eventEmitter.on('abort', () => {
                status.aborted = true;
            });

            // `options.token` is a request token Tapis has accepted for the task's
            // owner; it is used for this one cancel only.
            const abortTask = (options = {}) => {
                eventEmitter.emit('abort');
                if (sharedSource && node) {
                    Promise.resolve(node.taskCancel(uuid)).catch(error => logger.warn(`Shared task cancellation failed: ${error.message}`));
                }
                if (dmHostname && autoscale){
                    const asr = asrProvider.get();
                    // destroyMachine is asynchronous; a failed cancellation must be a
                    // warning here, never an unhandled rejection.
                    // The result ({ confirmed }) tells the caller whether the cancel took effect.
                    return Promise.resolve()
                        .then(() => asr.destroyMachine(dmHostname, options))
                        .catch(e => {
                            logger.warn(`Could not destroy machine ${dmHostname} (user ${describeTokenUser(token)}): ${e.message || e}`);
                            return { confirmed: false };
                        });
                }
            };

            const handleError = async (err) => {
                const taskTableEntry = await tasktable.lookup(uuid);
                if (taskTableEntry){
                    const taskInfo = taskTableEntry.taskInfo;
                    if (taskInfo){
                        // A task whose cancel was confirmed meanwhile stays canceled.
                        if (taskInfo.status.code === statusCodes.CANCELED) {
                            utils.rmdir(tmpPath);
                            eventEmitter.emit('close');
                            return;
                        }
                        taskInfo.status.code = statusCodes.FAILED;
                        const failedEntry = { taskInfo, output: [err.message] };
                        await tasktable.add(uuid, failedEntry, token);
                        // A cancel waiting on this task stays with the task's entry.
                        taskCancel.rebind(uuid, failedEntry);
                        logger.warn(`Cannot forward task ${uuid} (user ${describeTokenUser(token)}) to processing node ${node}: ${err.message}`);
                    }
                }
                utils.rmdir(tmpPath);
                eventEmitter.emit('close');
            };

            const doUpload = async () => {
                const MAX_UPLOAD_RETRIES = 5;
                eventEmitter.emit('close');

                try{
                    if (sharedSource){
                        node = await sharedSubmodel.select(sharedSource, { reserve: true });
                        if (!node) throw new Error('No capable workers available in the parent allocation');
                    }else if (!autoscale) node.incTransients();
                    await taskNewInit();
                    await taskNewUpload();
                    await taskNewCommit();
                    if (!autoscale && node) node.decTransients();
                }catch(e){
                    if (!autoscale && node) node.decTransients();
                    if (e.message === "status.aborted") return;
                    if (sharedSource) {
                        // A commit acknowledgment can be lost after publication. Reconcile the
                        // same UUID on the same worker; never create another attempt elsewhere.
                        const info = await node.taskInfo(uuid);
                        if (info && !info.error && info.uuid === uuid) return;
                        await node.taskCancel(uuid);
                        throw e;
                    }

                    // Attempt to retry
                    if (retries < MAX_UPLOAD_RETRIES){
                        retries++;
                        logger.warn(`Attempted to forward task ${uuid} to processing node ${node} but failed with: ${e.message}, attempting again (retry: ${retries})`);
                        await utils.sleep(1000 * 5 * retries);

                        // If autoscale is enabled, simply retry on same node
                        // otherwise switch to another node
                        if (!autoscale){
                            const newNode = sharedSource ? await sharedSubmodel.select(sharedSource) : await nodes.findBestAvailableNode(imagesCount, true, nodeOwner);
                            if (sharedSource && !newNode) throw new Error('No capable workers available in the parent allocation');
                            if (newNode){
                                node = newNode;
                                logger.warn(`Switched ${uuid} to ${node}`);
                            }else{
                                // No nodes available
                                logger.warn(`No other nodes available to process ${uuid}, we'll retry the same one.`);
                            }
                        }

                        await doUpload();
                    }else{
                        throw new Error(`Failed to forward task to processing node after ${retries} attempts. Try again later.`);
                    }
                }
            };

            // Add item to task table
            await tasktable.add(uuid, { taskInfo, abort: abortTask, output: ["Launching... please wait! This can take a few minutes."] }, token);

            // Send back response to user right away
            utils.json(res, { uuid });

            if (autoscale){
                const asr = asrProvider.get();
                try{
                    dmHostname = asr.generateHostname(imagesCount);
                    node = await asr.createNode(req, imagesCount, token, dmHostname, status,
                                                taskOptions, fileNames, tmpPath, uuid, pathImport, params);
                    // Tapis workers register asynchronously. The registration webhook will
                    // upload/submit the pending task and add the route when the worker is ready.
                    if (status.aborted) return;
                    if (node) nodes.add(node);
                    if (!node && tapisAutoscale) return;
                }catch(e){
                    // The job was cancelled because the task was cancelled; the cancel
                    // owns the task's final status.
                    if (status.aborted && e.message === 'Aborted') return;
                    const err = new Error("No nodes available (attempted to autoscale but failed). Try again later.");
                    logger.warn(`Cannot create node via autoscaling: ${e.message}`);
                    handleError(err);
                    return;
                }
            }

            try{
                await doUpload();
                eventEmitter.emit('close');

                // An admin or the user may have removed the task mid-upload; do not leave a ghost route.
                if (status.aborted) return;

                await routetable.add(uuid, node, token);
                await tasktable.delete(uuid);

                utils.rmdir(tmpPath);
            }catch(e){
                await handleError(e);
            }
        }else{
            throw new Error("No nodes available");
        }
    }
};
