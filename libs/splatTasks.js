'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const {SplatTaskStore,UUID} = require('./splatTaskStore');
const {SplatError,fail,canonical,hash,same,validateRequest,verifyGrant} = require('./splatAuth');
const {workerRequest} = require('./splatNetwork');
const {cancelTapisJob,isTerminalOutcome} = require('./tapisCancel');

const defaults = {
    enabled:false, profileId:'nodesplat-v1', instanceId:'', storeDir:'data/splat-tasks',
    maxConcurrentRuns:1, maxLogBytes:52428800, maxPageLines:500, maxPageBytes:262144,
    maxResultBytes:8*1024*1024*1024, grantMaxAgeSeconds:300, workerLeaseSeconds:86400, retentionDays:7, trackIntervalSeconds:60,
    grantKeys:{}, profile:{}, profileLabel:'Standard GPU node', nodeProfiles:{}
};
// A node profile changes only where and how big the Tapis job is; everything else comes from `profile`.
const NODE_KEYS = ['label','queue','coresPerNode','memoryMB','maxMinutes'];
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
// The base profile (config.profileId) plus every config.nodeProfiles entry, each checked once at startup.
function buildNodeProfiles(config, profile) {
    const node = (id, label, values) => {
        const p = {id, label, queue:values.queue, coresPerNode:values.coresPerNode, memoryMB:values.memoryMB, maxMinutes:values.maxMinutes};
        if(typeof label!=='string' || !label.trim() || label.length>80) throw new Error(`Invalid NodeSplat profile ${id}: label`);
        if(typeof p.queue!=='string' || !/^[A-Za-z0-9._-]{1,64}$/.test(p.queue)) throw new Error(`Invalid NodeSplat profile ${id}: queue`);
        for(const key of ['coresPerNode','memoryMB','maxMinutes']) if(!Number.isInteger(p[key]) || p[key]<1) throw new Error(`Invalid NodeSplat profile ${id}: ${key} must be a positive integer`);
        // The Tapis wall limit must end inside the worker lease, or a worker could outlive its credentials.
        if(p.maxMinutes*60+600>config.workerLeaseSeconds) throw new Error(`Invalid NodeSplat profile ${id}: maxMinutes exceeds the worker lease`);
        return Object.freeze(p);
    };
    const profiles = new Map([[config.profileId, node(config.profileId, config.profileLabel, profile)]]);
    const extra = config.nodeProfiles || {};
    if(typeof extra!=='object' || Array.isArray(extra)) throw new Error('Invalid NodeSplat nodeProfiles: expected an object');
    for(const [id, values] of Object.entries(extra)) {
        if(!PROFILE_ID.test(id) || profiles.has(id)) throw new Error(`Invalid NodeSplat profile id ${id}`);
        if(!values || typeof values!=='object' || Object.keys(values).some(key=>!NODE_KEYS.includes(key))) throw new Error(`Invalid NodeSplat profile ${id}: only ${NODE_KEYS.join(', ')} may be set`);
        profiles.set(id, node(id, values.label, Object.assign({}, profile, values)));
    }
    return profiles;
}
// Failures that mean the worker ran out of memory. Matched only on a run that already failed without a model.
const OUT_OF_MEMORY = [
    {pattern:/CUDA out of memory|CUDA error: out of memory|cudaErrorMemoryAllocation/i, where:'GPU memory'},
    {pattern:/Insufficient memory|OutOfMemoryError|std::bad_alloc|oom[-_ ]kill|OUT_OF_MEMORY|Out of memory: Killed process/, where:'host memory (RAM)'}
];
// Operator-facing log lines. Never pass tokens, secrets or request bodies here.
const log = (level, message) => { try { require('./logger')[level]('[NODESPLAT] ' + message); } catch (_) { /* logging must never break a request */ } };
// Short, single-line, token-free text for logs and user-facing phases.
const scrub = text => String(text || '').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]').replace(/\s+/g, ' ').trim().slice(0, 300);
// Tapis explains a rejected request in response.data.message; keep a short, token-free version of it.
const tapisDetail = error => {
    const data = error && error.response && error.response.data;
    return scrub(data && typeof data.message === 'string' ? data.message : '');
};
// Why a request to the worker or Tapis failed, without the request itself.
const failureReason = error => error && (error.code || (error.response && `HTTP ${error.response.status}`) || scrub(error.message)) || 'unknown error';
// A BLOCKED Tapis job never reached the scheduler: Tapis is holding it (quota, recovery...). WebODM shows at most
// 64 characters of a phase, so keep it short and put the full reason in the log.
const blockedPhase = detail => /QUOTA/i.test(detail) ? 'Held by Tapis: job quota exceeded' : 'Held by Tapis (BLOCKED)';
const TERMINAL = new Set(['ready','failed','canceled']);
const random = () => crypto.randomBytes(32).toString('base64url');
const uuid = () => require('uuid/v4')();
const reply = (res,status,body) => { res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}); res.end(JSON.stringify(body)); };
async function readBody(req) {
    const chunks=[]; let bytes=0;
    for await(const chunk of req) {
        bytes+=chunk.length;
        if(bytes>32768) fail(413,'body_limit','Training request is too large.');
        chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch(_) { fail(400,'invalid_json','Expected a JSON request.'); }
}
function regularFile(root,runId,name,maximum) {
    const absoluteRoot=fs.realpathSync(root);
    const directory=path.join(absoluteRoot,runId);
    if(fs.lstatSync(directory).isSymbolicLink() || !fs.lstatSync(directory).isDirectory()) fail(409,'artifact_invalid','Training artifact is invalid.');
    const file=path.join(directory,name);
    let stat;
    // A file that is not there is an ordinary outcome (a worker that failed before publishing), never a 500.
    try { stat=fs.lstatSync(file); } catch(error) { if(error.code==='ENOENT') fail(409,'artifact_missing','Training artifact is missing.'); throw error; }
    if(!stat.isFile() || stat.isSymbolicLink() || stat.size>maximum || fs.realpathSync(file)!==file) fail(409,'artifact_invalid','Training artifact is invalid.');
    return {file,stat};
}
const shaFile = file => new Promise((resolve,reject) => {
    const digest=crypto.createHash('sha256'); const stream=fs.createReadStream(file);
    stream.on('data',chunk=>digest.update(chunk)); stream.on('error',reject); stream.on('end',()=>resolve(digest.digest('hex')));
});

// Shared-storage roots default to the media tree ClusterODX already maps for NodeODX
// (node_shared_path_mappings["*"]: this host's view -> the node's view). Explicit profile values win.
function resolveRoots(profile, mappings) {
    const [source,target]=Object.entries((mappings && mappings['*']) || {})[0] || [];
    const toNode=value => {
        if(!value || !source || !target) return value;
        const prefix=source.endsWith('/')?source:source+'/';
        if(value!==source && !value.startsWith(prefix)) return value;
        return path.posix.normalize(target+value.slice(source.length));
    };
    const inputRoot=profile.inputRoot || (source && path.posix.join(source,'splats','staging'));
    const outputRoot=profile.outputRoot || (source && path.posix.join(source,'splats','output'));
    return {inputRoot,outputRoot,
        workerInputRoot:profile.workerInputRoot || toNode(inputRoot),
        workerOutputRoot:profile.workerOutputRoot || toNode(outputRoot)};
}

class SplatTasks {
    constructor(options={}, dependencies={}) {
        this.config=Object.assign({},defaults,options);
        this.profile=this.config.profile;
        this.api=dependencies.api || ((token) => axios.create({baseURL:this.profile.baseUrl,timeout:60000,maxRedirects:0,headers:{'X-Tapis-Token':token}}));
        this.requestWorker=dependencies.workerRequest || workerRequest;
        this.sessions=new Map();
        this.operations=new Map();
        this.unreachable=new Set(); // task UUIDs whose worker failed its last poll (logged once per outage)
        if(this.config.enabled) {
            this.profile=Object.assign({},this.profile,resolveRoots(this.profile,dependencies.sharedPathMappings));
            const required=['baseUrl','tenantId','appId','appVersion','executionSystemId','archiveSystemId','queue','allocation','coresPerNode','memoryMB','maxMinutes','inputRoot','outputRoot','callbackUrl','workerBindHost','workerPort'];
            if(!this.config.instanceId || required.some(key=>!this.profile[key])) throw new Error('Incomplete NodeSplat fixed profile');
            this.nodeProfiles=buildNodeProfiles(this.config,this.profile);
            if(this.profile.nodeBin!==undefined && !/^\/[^\s\0]+$/.test(String(this.profile.nodeBin))) throw new Error('Invalid NodeSplat nodeBin: use an absolute path without spaces');
            const pr=this.profile;
            if(pr.image!==undefined && !/^docker:\/\/[A-Za-z0-9._\/@:+-]{1,255}$/.test(String(pr.image))) throw new Error('Invalid NodeSplat image: use a docker:// reference');
            if(pr.sifCacheDir!==undefined && !/^\/[^\s\0]+$/.test(String(pr.sifCacheDir))) throw new Error('Invalid NodeSplat sifCacheDir: use an absolute path without spaces');
            if(pr.runMode!==undefined && !['container','host'].includes(pr.runMode)) throw new Error('Invalid NodeSplat runMode: container or host');
            const base=new URL(this.profile.baseUrl);
            if(base.protocol!=='https:' || base.username || base.password || base.search || base.hash) throw new Error('Unsafe NodeSplat Tapis base URL');
            this.store=dependencies.store || new SplatTaskStore(this.config.storeDir);
        }
    }
    close() { this.stopTracking(); if(this.store) this.store.close(); }
    // Worker-only tracking: poll each registered worker with its own per-job credential, so phase and progress stay
    // current and a verified result is acknowledged (the worker exits, releasing the GPU) even while the owner is
    // signed out. No Tapis call and no Tapis token: the Tapis outcome is still decided by an owner sync (reconcile).
    // Records that may still hold (or be about to hold) a GPU, for maxConcurrentRuns. Not counted: terminal records,
    // a result that is verified and acknowledged (the worker exits; only the Tapis confirmation is outstanding, and
    // that waits for an owner sync, which may never come when WebODM imported the model on its own), and records
    // whose worker lease ran out (the Tapis wall limit ends inside the lease, so nothing can still be running).
    occupiesCapacity(r,now=Date.now()) {
        if(TERMINAL.has(r.state) || !(r.lease_expires_at>now)) return false;
        return !(r.state==='result_ready' && !r.ack_pending);
    }
    activeRuns(now=Date.now()) { return this.store.all().filter(r=>this.occupiesCapacity(r,now)).length; }
    trackable(r,now=Date.now()) {
        if(TERMINAL.has(r.state) || r.revoked || !r.worker_url || !this.sessions.has(r.uuid) || this.operations.has(r.uuid)) return false;
        // Past the lease no worker can be running; stop polling (and retrying an ack to) one that is gone.
        if(!(r.lease_expires_at>now)) return false;
        // Nothing more to learn from a worker whose result or failure is already acknowledged.
        return r.ack_pending || !(r.state==='result_ready' || r.worker_terminal);
    }
    async track() {
        if(!this.store) return 0;
        let polled=0;
        for(const r of this.store.all()) {
            if(!this.trackable(r)) continue;
            try {
                // Re-checked inside the queue: an owner sync may have finished the record while this one waited.
                await this.serialize(r.uuid,async()=>{ if(!TERMINAL.has(r.state) && !r.revoked) await this.pollWorker(r); });
                polled++;
            } catch(error) { log('warn',`task ${r.uuid}: tracking poll failed: ${failureReason(error)}`); }
        }
        return polled;
    }
    startTracking() {
        const seconds=Number(this.config.trackIntervalSeconds);
        if(!this.store || !Number.isFinite(seconds) || seconds<=0 || this.trackTimer) return null;
        this.trackTimer=setInterval(()=>{
            // One pass at a time: artifact verification hashes the model and can outlast an interval.
            if(this.tracking) return;
            this.tracking=this.track().catch(()=>{}).then(()=>{ this.tracking=null; });
        },seconds*1000);
        if(this.trackTimer.unref) this.trackTimer.unref();
        return this.trackTimer;
    }
    stopTracking() { if(this.trackTimer) clearInterval(this.trackTimer); this.trackTimer=null; }
    async owner(token) {
        if(!token) fail(401,'signin_required','Please sign in again.');
        let claims;
        try { claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8')); } catch(_) { fail(401,'signin_required','Please sign in again.'); }
        const username=claims['tapis/username'],tenant=claims['tapis/tenant_id'];
        if(typeof username!=='string' || !/^[\x21-\x7e]+$/.test(username) || tenant!==this.profile.tenantId || !Number.isFinite(claims.exp) || claims.exp<=Date.now()/1000) fail(401,'signin_required','Please sign in again.');
        try { await this.api(token).get('/v3/systems'); }
        catch(error) {
            const status=error.response && error.response.status;
            if(status===401) fail(401,'signin_required','Tapis rejected your session. Please sign in again.');
            if(status===403) fail(403,'tapis_forbidden','Tapis does not permit this operation.');
            fail(503,'auth_unavailable','Cannot validate your Tapis session.');
        }
        return {username,tenant};
    }
    owned(id,owner) {
        if(!UUID.test(id || '')) fail(404,'not_found','Training attempt was not found.');
        const record=this.store.get(id);
        if(!record) fail(404,'not_found','Training attempt was not found.');
        if(record.owner.username!==owner.username || record.owner.tenant!==owner.tenant) fail(403,'not_owner','This training attempt belongs to another user.');
        return record;
    }
    view(r) {
        return {uuid:r.uuid,run_id:r.run_id,state:r.state,phase:r.phase,worker_status:r.worker_status||null,progress:r.progress||null,cancel_pending:!!r.cancel_pending,tapis_job_uuid:r.tapis_job_uuid||null,tapis_status:r.tapis_status||null,error:r.error||null,updated_at:r.updated_at};
    }
    save(r) { return this.store.save(r); }
    // Node sizes a user may choose, for WebODM's Train dialog. No secrets: the shared profile stays private.
    profileList() {
        return [...this.nodeProfiles.values()].map(p=>({id:p.id,label:p.label,queue:p.queue,cores_per_node:p.coresPerNode,memory_mb:p.memoryMB,max_minutes:p.maxMinutes,default:p.id===this.config.profileId}));
    }
    // The node a record was submitted with. Records keep a snapshot, so a later config edit never changes a
    // job already in flight; older records without one fall back to their configured profile.
    nodeFor(r) {
        if(r.node) return r.node;
        const p=this.nodeProfiles.get(r.profile_id);
        if(!p) fail(409,'invalid_profile',`Training profile ${r.profile_id} is no longer configured.`);
        return p;
    }
    hasConsole(r) {
        try { regularFile(this.profile.outputRoot,r.run_id,'console.txt',this.config.maxLogBytes+4096); return true; } catch(_) { return false; }
    }
    // Why a failed run's worker died, when its console shows it ran out of memory; null otherwise.
    memoryFailure(r) {
        let text='';
        try {
            const {file,stat}=regularFile(this.profile.outputRoot,r.run_id,'console.txt',this.config.maxLogBytes+4096);
            const length=Math.min(stat.size,65536);
            const buffer=Buffer.alloc(length);
            const fd=fs.openSync(file,'r');
            try { fs.readSync(fd,buffer,0,length,stat.size-length); } finally { fs.closeSync(fd); }
            text=buffer.toString('utf8');
        } catch(_) { return null; }
        const match=OUT_OF_MEMORY.find(m=>m.pattern.test(text));
        if(!match) return null;
        const node=this.nodeProfiles.get(r.profile_id);
        return {code:'out_of_memory',message:`The GPU training worker ran out of ${match.where}${node?` on the ${node.label}`:''}. Try a smaller maximum image size${this.nodeProfiles.size>1?' or a larger node size':''}.`};
    }
    async serialize(id,operation) {
        const previous=this.operations.get(id)||Promise.resolve();
        const current=previous.catch(()=>{}).then(operation);
        this.operations.set(id,current);
        try { return await current; } finally { if(this.operations.get(id)===current) this.operations.delete(id); }
    }
    buildJob(r,api) {
        const p=this.profile;
        const n=this.nodeFor(r);
        const env={NODESPLAT_ENABLED:'YES',NODESPLAT_LEASE_DEADLINE:String(Math.floor(r.lease_expires_at/1000)),NODESPLAT_RUN_ID:r.run_id,NODESPLAT_CLUSTER_TASK_ID:r.uuid,NODESPLAT_PROFILE_ID:r.profile_id,NODESPLAT_INPUT_ROOT:p.workerInputRoot||p.inputRoot,NODESPLAT_OUTPUT_ROOT:p.workerOutputRoot||p.outputRoot,NODESPLAT_CALLBACK_URL:p.callbackUrl,NODESPLAT_API_CAPABILITY:api,NODESPLAT_BIND_HOST:p.workerBindHost,NODESPLAT_PORT:String(p.workerPort),NODESPLAT_APP_ID:p.appId,NODESPLAT_APP_VERSION:p.appVersion};
        // Optional absolute path to a Node.js >= 22 binary on the shared filesystem (LS6 has none on PATH).
        if(p.nodeBin) env.NODESPLAT_NODE_BIN=p.nodeBin;
        // Optional runtime selection for the worker entry script (see opensplat-ls6 nodesplat_entry.sh).
        if(p.image) env.NODESPLAT_IMAGE=p.image;
        if(p.sifCacheDir) env.NODESPLAT_SIF_CACHE_DIR=p.sifCacheDir;
        if(p.runMode) env.NODESPLAT_RUN_MODE=p.runMode;
        return {name:r.job_name,appId:p.appId,appVersion:p.appVersion,execSystemId:p.executionSystemId,execSystemLogicalQueue:n.queue,archiveSystemId:p.archiveSystemId,nodeCount:1,coresPerNode:n.coresPerNode,memoryMB:n.memoryMB,maxMinutes:n.maxMinutes,archiveOnAppError:true,parameterSet:{appArgs:p.appArgs||[],envVariables:Object.keys(env).map(key=>({key,value:env[key]})),schedulerOptions:[{name:'TACC Allocation',arg:`-A ${p.allocation}`}]}};
    }
    async create(body,owner,token) {
        const requestHash=validateRequest(body,this.config,id=>this.nodeProfiles.has(id));
        const existing=this.store.all().find(r=>r.run_id===body.run_id);
        if(existing) {
            this.owned(existing.uuid,owner);
            if(existing.request_hash!==requestHash) fail(409,'replay_conflict','Training attempt already has different inputs.');
            verifyGrant(body.grant,body,owner,this.config,true);
            return {status:200,record:existing};
        }
        const grantHash=verifyGrant(body.grant,body,owner,this.config);
        if(this.activeRuns()>=this.config.maxConcurrentRuns) fail(429,'capacity','The GPU training profile is busy.');
        // Authenticate before opening inputs; a valid grant is bound to this manifest.
        const input=regularFile(this.profile.inputRoot,body.run_id,'input/webodm-input.json',64*1024*1024);
        if(await shaFile(input.file)!==body.manifest_sha256) fail(409,'input_changed','Training inputs changed.');
        // Recheck after async hashing so concurrent create requests cannot exceed capacity.
        if(this.store.all().some(r=>r.run_id===body.run_id)) return this.create(body,owner,token);
        if(this.activeRuns()>=this.config.maxConcurrentRuns) fail(429,'capacity','The GPU training profile is busy.');
        const api=random();
        const {id:_id,label:_label,...node}=this.nodeProfiles.get(body.profile_id);
        const r={version:1,uuid:uuid(),owner,run_id:body.run_id,source_task_id:body.source_task_id,manifest_sha256:body.manifest_sha256,profile_id:body.profile_id,node,settings:body.settings,request_hash:requestHash,grant_hash:grantHash,state:'submitting',phase:'Submitting GPU worker',tapis_job_uuid:null,cancel_pending:false,api_hash:hash(api),lease_expires_at:Date.now()+this.config.workerLeaseSeconds*1000};
        r.job_name=`nodesplat-${r.uuid}`;
        this.save(r);
        try {
            const response=await this.api(token).post('/v3/jobs/submit',this.buildJob(r,api));
            const result=response.data && response.data.result;
            if(!result || !result.uuid) throw new Error('Uncertain Tapis response');
            r.tapis_job_uuid=result.uuid;
            r.state=r.cancel_pending?'cancel_pending':'queued';
            r.phase=r.cancel_pending?'Stopping GPU worker':'Waiting for GPU worker';
            log('info',`task ${r.uuid} run ${r.run_id}: Tapis accepted job ${r.tapis_job_uuid}`);
        } catch(error) {
            const status=error.response && error.response.status;
            if(status && status<500) {
                const detail=tapisDetail(error);
                r.state='failed'; r.phase='Submission rejected';
                r.error={code:status===401?'signin_required':status===403?'tapis_forbidden':'submission_rejected',message:status===401?'Tapis rejected your session. Please sign in again.':`${status===403?'Tapis denied access to the GPU app or system':`Tapis rejected the job (HTTP ${status})`}${detail?`: ${detail}`:''}${detail&&/[.!?]$/.test(detail)?'':'.'}`};
                r.revoked=true;
                log('warn',`task ${r.uuid} run ${r.run_id}: Tapis rejected the job (HTTP ${status})${detail?`: ${detail}`:''}`);
            } else { r.state=r.cancel_pending?'cancel_pending':'submission_unknown'; r.phase='Checking whether Tapis accepted the worker';
                log('warn',`task ${r.uuid} run ${r.run_id}: Tapis submission outcome unknown (${status||'no response'})`); }
        }
        this.save(r);
        return {status:202,record:r};
    }
    // NodeODX-style webhook registration (adminweb /webhook/register-node, role "nodesplat").
    // Authenticated by the per-job worker token (only its hash is stored) and bound to one exact pending task/job;
    // no cluster-wide secret is placed in the job environment.
    // It is an idempotent keepalive: a ClusterODX restart drops the in-memory worker token and
    // the next registration restores it. Never touches the generic node registry.
    async registerWorker(reg) {
        if(!this.config.enabled) fail(404,'disabled','NodeSplat training is disabled.');
        const token=typeof reg.nodeToken==='string'?reg.nodeToken:'';
        const who=`task ${UUID.test(reg.registrationUuid||'')?reg.registrationUuid:'?'} from ${reg.hostname||'?'}:${reg.port||'?'}`;
        // The worker only ever sees a 403; the reason (never the token) goes to the operator log.
        const denied=reason=>{ log('warn',`registration denied for ${who}: ${reason}`); fail(403,'invalid_registration','Worker registration is not authorized.'); };
        const refused=(status,code,message,reason)=>{ log('warn',`registration refused for ${who}: ${reason||message}`); fail(status,code,message); };
        if(!UUID.test(reg.registrationUuid||'')) denied('malformed task id');
        return this.serialize(reg.registrationUuid,async()=>{
            const r=this.store.get(reg.registrationUuid);
            if(!r) denied('no such task');
            if(!r.tapis_job_uuid) { log('info',`registration deferred for ${who}: Tapis job not recorded yet`); fail(409,'job_not_bound','The GPU job is not recorded yet; retry registration.'); }
            if(typeof reg.tapisJobUuid!=='string' || reg.tapisJobUuid!==r.tapis_job_uuid) denied(`Tapis job mismatch (expected ${r.tapis_job_uuid})`);
            if(r.revoked) denied('task revoked');
            if(r.lease_expires_at<Date.now()) denied('worker lease expired');
            if(TERMINAL.has(r.state)) denied(`task already ${r.state}`);
            if(!token || !same(hash(token),r.api_hash)) denied('worker token mismatch');
            if(!/^[A-Za-z0-9.-]{1,253}$/.test(reg.hostname||'') || !Number.isInteger(reg.port) || reg.port<1 || reg.port>65535) refused(400,'invalid_registration','Invalid worker address.');
            const url=`http://${reg.hostname}:${reg.port}/`;
            if(r.worker_url && r.worker_url!==url) refused(409,'worker_conflict','Worker identity cannot change.',`already bound to ${r.worker_url}`);
            this.sessions.set(r.uuid,token);
            if(r.worker_started) return {success:true,uuid:r.uuid};
            let info;
            try { info=await this.requestWorker(url,'/info',token); }
            catch(error) { log('warn',`registration for ${who}: cannot reach the worker at ${url}: ${failureReason(error)}`); throw error; }
            if(info.engine!=='nodesplat' || !Array.isArray(info.capabilities) || !info.capabilities.includes('opensplat-webodm-v1')) refused(409,'worker_capability','Worker does not support this training profile.');
            r.worker_url=url; r.last_heartbeat=Date.now(); this.save(r);
            const result=await this.requestWorker(url,'/task/new',token,'POST',{run_id:r.run_id,source_task_id:r.source_task_id,manifest_sha256:r.manifest_sha256,settings:r.settings,'set-uuid':r.uuid});
            if(result.uuid!==r.uuid) refused(409,'worker_identity','Worker task identity does not match.');
            r.worker_started=true;
            log('info',`task ${r.uuid}: worker registered at ${url} and started`);
            if(!TERMINAL.has(r.state) && r.state!=='cancel_pending' && r.state!=='result_ready') { r.state='running'; r.phase='Preparing training inputs'; }
            this.save(r);
            return {success:true,uuid:r.uuid};
        });
    }
    // A record is finished with once it is terminal, or its worker lease ran out (the Tapis job's wall limit is
    // inside the lease, so nothing can still be running or reporting). Anything else must be cancelled first.
    removable(r,now=Date.now()) { return TERMINAL.has(r.state) || !(r.lease_expires_at>now); }
    async removeRecord(uuid) {
        const r=this.store.get(uuid);
        if(!r) fail(404,'not_found','Training attempt was not found.');
        return this.serialize(uuid,async()=>{
            if(!this.removable(r)) fail(409,'not_removable','Training attempt is still active; cancel it first.');
            this.sessions.delete(uuid);
            this.store.delete(uuid);
            log('info',`removed record ${uuid} run=${r.run_id} owner=${r.owner&&r.owner.username} state=${r.state}`);
            return {success:true,uuid};
        });
    }
    // Drop removable records that have been idle for retentionDays. Artifacts under outputRoot are left alone.
    vacuum(now=Date.now()) {
        if(!this.store) return 0;
        const cutoff=now-(Number(this.config.retentionDays)||7)*86400000;
        let removed=0;
        for(const r of this.store.all()) {
            const touched=Date.parse(r.updated_at)||0;
            if(!this.removable(r,now) || touched>cutoff || this.operations.has(r.uuid)) continue;
            this.sessions.delete(r.uuid);
            try { this.store.delete(r.uuid); removed++; log('info',`vacuum removed record ${r.uuid} run=${r.run_id} state=${r.state}`); }
            catch(error) { log('warn',`vacuum could not remove ${r.uuid}: ${error.message}`); }
        }
        return removed;
    }
    // Read-only admin view of NodeSplat workers. Never returns the worker token, grant or API hashes, or settings.
    adminList() {
        const registered=r=>Boolean(r.worker_url) && this.sessions.has(r.uuid);
        return this.store.all().map(r=>({
            uuid:r.uuid,
            runId:r.run_id,
            owner:r.owner && r.owner.username || null,
            state:r.state,
            phase:r.phase||null,
            tapisJobUuid:r.tapis_job_uuid||null,
            worker:r.worker_url?r.worker_url.replace(/^http:\/\//,'').replace(/\/$/,''):null,
            registered:registered(r),
            lastHeartbeat:r.last_heartbeat||null,
            removable:this.removable(r),
            updatedAt:r.updated_at||null
        })).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
    }
    // The worker keeps its own record next to its console (worker-state.json). It is the only account of a
    // failure ClusterODX never polled, e.g. when the owner was signed out for the whole run.
    workerRecord(r) {
        try {
            const value=regularFile(this.profile.outputRoot,r.run_id,'worker-state.json',1024*1024);
            const w=JSON.parse(fs.readFileSync(value.file,'utf8'));
            return w && w.run_id===r.run_id && w.uuid===r.uuid && w.status && Number.isInteger(w.status.code) ? w : null;
        } catch(_) { return null; }
    }
    // Tapis says FINISHED but no verified model exists: decide from the worker's record, never from a crash.
    finishWithoutArtifacts(r,error,detail) {
        const why=error instanceof SplatError?error.code:failureReason(error);
        const worker=this.workerRecord(r);
        if(worker && worker.status.code===50) { r.state='canceled'; r.phase='Canceled'; log('info',`task ${r.uuid}: job finished after the worker was stopped`); return; }
        const memory=this.memoryFailure(r);
        if(memory) { r.state='failed'; r.phase='Ran out of memory'; r.error=memory; log('warn',`task ${r.uuid}: Tapis job ${r.tapis_job_uuid} FINISHED; worker ran out of memory (${r.profile_id})`); return; }
        const reason=worker && worker.status.code===30?scrub(worker.error):'';
        r.state='failed'; r.phase=reason?'GPU worker failed':'Finished without a verified model';
        r.error={code:'training_failed',message:reason?`The GPU training worker failed: ${reason}`:`The GPU job finished but left no verified model (${why}). Inspect its console output.${detail?` Tapis: ${detail}`:''}`};
        log('warn',`task ${r.uuid}: Tapis job ${r.tapis_job_uuid} FINISHED without verified artifacts (${why})${reason?`; worker: ${reason}`:''}`);
    }
    async verifyArtifacts(r) {
        const manifest=regularFile(this.profile.outputRoot,r.run_id,'manifest.json',1024*1024);
        const ply=regularFile(this.profile.outputRoot,r.run_id,'model.ply',this.config.maxResultBytes);
        const m=JSON.parse(fs.readFileSync(manifest.file,'utf8'));
        if(m.run_id!==r.run_id || m.source_task_id!==r.source_task_id || m.cluster_task_uuid!==r.uuid || m.tapis_job_uuid!==r.tapis_job_uuid || m.profile_id!==r.profile_id || !m.app || m.app.id!==this.profile.appId || m.app.version!==this.profile.appVersion || canonical(m.settings)!==canonical(r.settings) || !m.output || m.output.bytes!==ply.stat.size || ply.stat.size===0 || m.output.sha256!==await shaFile(ply.file)) fail(409,'artifact_invalid','Training artifacts failed verification.');
        return m;
    }
    // Owner-synced polling replaces worker heartbeats. A failed poll is only a stale signal.
    async pollWorker(r) {
        const token=this.sessions.get(r.uuid);
        if(!r.worker_url || !token || r.revoked) return;
        let info=null;
        try {
            info=await this.requestWorker(r.worker_url,`/task/${r.uuid}/info`,token);
            if(this.unreachable.delete(r.uuid)) log('info',`task ${r.uuid}: worker ${r.worker_url} is reachable again`);
        } catch(error) {
            // The worker may still be starting or already gone; say so once per outage, not on every sync.
            if(!this.unreachable.has(r.uuid)) { this.unreachable.add(r.uuid); log('warn',`task ${r.uuid}: cannot reach worker ${r.worker_url}: ${failureReason(error)}`); }
        }
        if(info && typeof info==='object') {
            r.last_heartbeat=Date.now();
            const code=info.status && info.status.code;
            if(Number.isInteger(code)) r.worker_status=code;
            if(typeof info.phase==='string' && r.state!=='result_ready') r.phase=info.phase.replace(/[\r\n]/g,' ').slice(0,120);
            const p=info.progress;
            if(p && Number.isInteger(p.iteration) && Number.isInteger(p.total) && p.iteration>=0 && p.total===r.settings.num_iterations && p.iteration<=p.total) r.progress={iteration:p.iteration,total:p.total};
            if(info.result_ready===true && !r.cancel_pending && r.state!=='result_ready') {
                try {
                    await this.verifyArtifacts(r);
                    r.state='result_ready'; r.phase='Training complete; releasing GPU worker'; r.ack_pending=true;
                    log('info',`task ${r.uuid}: result_ready, artifacts verified`);
                } catch(_) { r.phase='Training artifacts failed verification'; }
            } else if(code===30 || code===50) {
                r.worker_terminal=code===30?'failed':'canceled';
                r.phase=code===30?'Worker failed; checking allocation':'Worker stopped; checking allocation';
                r.ack_pending=true;
            }
            this.save(r);
        }
        if(r.ack_pending) {
            // Best effort, retried by later syncs while the worker session exists.
            try { await this.requestWorker(r.worker_url,'/task/remove',token,'POST',{uuid:r.uuid}); r.ack_pending=false; this.save(r); } catch(_) { /* retry on next sync */ }
        }
    }
    async reconcile(r,token) {
        if(TERMINAL.has(r.state)) return r;
        await this.pollWorker(r);
        let job;
        try {
            if(!r.tapis_job_uuid) {
                const response=await this.api(token).get('/v3/jobs/search',{params:{search:`name.eq.${r.job_name}`}});
                const jobs=(response.data.result||[]).filter(j=>j.name===r.job_name && j.appId===this.profile.appId && j.appVersion===this.profile.appVersion && (!j.owner || j.owner===r.owner.username));
                if(jobs.length!==1) { r.phase=jobs.length?'Multiple GPU jobs found; administrator review required':'No accepted GPU job found; administrator review required'; this.save(r); return r; }
                job=jobs[0]; r.tapis_job_uuid=job.uuid; this.save(r);
            } else { const response=await this.api(token).get(`/v3/jobs/${encodeURIComponent(r.tapis_job_uuid)}`); job=response.data.result; }
        } catch(error) {
            const status=error.response && error.response.status;
            if(status!==401) log('warn',`task ${r.uuid}: cannot read Tapis job ${r.tapis_job_uuid||r.job_name}: ${failureReason(error)}`);
            fail(status===401?401:status===403?403:503,status===401?'signin_required':'reconcile_unavailable',status===401?'Please sign in again.':'Cannot reconcile the GPU allocation.');
        }
        if(!job || job.name!==r.job_name || job.appId!==this.profile.appId || job.appVersion!==this.profile.appVersion || (job.owner && job.owner!==r.owner.username)) fail(409,'job_identity','GPU job identity does not match this attempt.');
        const state=job.status;
        // Tapis's lastMessage says why a job is BLOCKED or FAILED (quota, recovery timeout, SLURM outcome...).
        const detail=scrub(job.lastMessage);
        if(r.tapis_status!==state) {
            log(state==='BLOCKED'||state==='FAILED'?'warn':'info',`task ${r.uuid}: Tapis job ${r.tapis_job_uuid} ${r.tapis_status||'submitted'} -> ${state}${detail?` (${detail})`:''}`);
            r.tapis_status=state;
        }
        if(['FINISHED','FAILED','CANCELLED','CANCELED'].includes(state)) {
            if(r.cancel_pending || state==='CANCELLED' || state==='CANCELED') { r.state='canceled'; r.phase='Canceled'; }
            else if(state==='FINISHED' && r.worker_terminal!=='failed') {
                try { await this.verifyArtifacts(r); r.state='ready'; r.phase='Training artifacts ready'; }
                catch(error) { this.finishWithoutArtifacts(r,error,detail); }
            }
            else {
                // A job without a remote (SLURM) id was aborted by Tapis itself and has no console to inspect.
                // One with a SLURM id but neither a registered worker nor a console ended on LS6 before the worker
                // started (for example a scheduler cancel), so there is nothing to inspect either.
                const ran=Boolean(job.remoteJobId);
                const started=ran && (Boolean(r.worker_url) || this.hasConsole(r));
                const memory=ran?this.memoryFailure(r):null;
                r.state='failed';
                r.phase=memory?'Ran out of memory':started?'GPU worker failed':ran?'Ended on LS6 before the worker started':'Aborted by Tapis before it ran';
                const why=started?'The GPU training worker failed. Inspect its console output.':ran?'LS6 ended the GPU job before the training worker started, so there is no training output. You can start the run again.':'Tapis aborted the GPU job before it ran.';
                r.error=memory || {code:'training_failed',message:`${why}${detail?` Tapis: ${detail}`:''}`};
            }
            r.cancel_pending=false; r.revoked=true; this.sessions.delete(r.uuid); this.unreachable.delete(r.uuid);
        } else if(r.cancel_pending) { await this.stop(r,token); }
        else if(r.state!=='result_ready') { r.state=state==='RUNNING'?'running':'queued'; r.phase=r.worker_url?r.phase:state==='BLOCKED'?blockedPhase(detail):'Waiting for GPU worker'; }
        this.save(r); return r;
    }
    async stop(r,token) {
        const api=this.sessions.get(r.uuid);
        if(r.worker_url && api) {
            try { await this.requestWorker(r.worker_url,'/task/cancel',api,'POST',{uuid:r.uuid}); } catch(_) { /* Scheduler stop remains authoritative. */ }
        }
        if(r.tapis_job_uuid) {
            const cancelled=await cancelTapisJob(this.api(token),r.tapis_job_uuid);
            if(cancelled.outcome==='unauthorized' && cancelled.status===401) fail(401,'signin_required','Cancellation is pending; please sign in again.');
            // Lazy: config.js requires this module for defaults, and the logger requires config.
            if(!isTerminalOutcome(cancelled)) require('./logger').warn(`[NODESPLAT] Tapis job cancel ${cancelled.outcome} for ${r.tapis_job_uuid}: ${cancelled.message||cancelled.status||''}`);
        }
    }
    async cancel(r,token) {
        if(TERMINAL.has(r.state)) return r;
        r.cancel_pending=true; r.state='cancel_pending'; r.phase='Stopping GPU worker'; this.save(r);
        await this.stop(r,token); return r;
    }
    output(r,line) {
        if(!/^\d+$/.test(String(line)) || !Number.isSafeInteger(Number(line))) fail(400,'invalid_cursor','Invalid console line offset.');
        line=Number(line);
        let text='';
        try { const value=regularFile(this.profile.outputRoot,r.run_id,'console.txt',this.config.maxLogBytes+4096); text=fs.readFileSync(value.file,'utf8'); }
        catch(error) { if(error.code!=='ENOENT' && error.code!=='artifact_missing') throw error; }
        const all=text.split('\n'); if(all[all.length-1]==='') all.pop();
        const lines=[]; let bytes=0;
        for(const value of all.slice(line,line+this.config.maxPageLines)) { const size=Buffer.byteLength(value)+1; if(bytes+size>this.config.maxPageBytes) break; lines.push(value); bytes+=size; }
        return {uuid:r.uuid,lines,from_line:line,next_line:line+lines.length,truncated:Buffer.byteLength(text)>=this.config.maxLogBytes,eof:TERMINAL.has(r.state)&&line+lines.length>=all.length};
    }
    async handle(req,res) {
        const url=new URL(req.url,'http://cluster.invalid');
        if(!url.pathname.startsWith('/splat/')) return false;
        try {
            if(!this.config.enabled) fail(503,'disabled','NodeSplat training is disabled.');
            const match=/^Bearer ([^\s]+)$/.exec(req.headers.authorization||'');
            const token=match&&match[1];
            const owner=await this.owner(token);
            if(req.method==='GET' && url.pathname==='/splat/profiles') { reply(res,200,{profiles:this.profileList()}); return true; }
            if(req.method==='POST' && url.pathname==='/splat/task/new') {
                const result=await this.create(await readBody(req),owner,token);
                reply(res,result.status,this.view(result.record)); return true;
            }
            if(req.method==='POST' && url.pathname==='/splat/task/cancel') {
                const body=await readBody(req); const r=this.owned(body.uuid,owner);
                const result=await this.serialize(r.uuid,()=>this.cancel(r,token));
                reply(res,result.cancel_pending?202:200,this.view(result)); return true;
            }
            // Look a run up by its WebODM run id (owner only). WebODM uses this to recover or cancel a run whose
            // submission outcome it never learned, without re-submitting it.
            const byRun=/^\/splat\/run\/([^/]+)$/.exec(url.pathname);
            if(byRun && req.method==='GET') {
                const found=UUID.test(byRun[1]) ? this.store.all().find(x=>x.run_id===byRun[1]) : null;
                if(!found) fail(404,'not_found','Training attempt was not found.');
                reply(res,200,this.view(this.owned(found.uuid,owner))); return true;
            }
            const route=/^\/splat\/task\/([^/]+)\/(info|sync|output|download\/(model\.ply|manifest\.json|console\.txt))$/.exec(url.pathname);
            if(!route) fail(404,'not_found','Training endpoint was not found.');
            const r=this.owned(route[1],owner);
            if(route[2]==='sync' && req.method==='POST') { const value=await this.serialize(r.uuid,()=>this.reconcile(r,token)); reply(res,200,this.view(value)); }
            else if(route[2]==='info' && req.method==='GET') reply(res,200,this.view(r));
            else if(route[2]==='output' && req.method==='GET') reply(res,200,this.output(r,url.searchParams.get('line')||'0'));
            else if(route[3] && req.method==='GET') {
                if(route[3]!=='console.txt' && r.state!=='ready') fail(409,'not_ready','Training artifacts are not ready.');
                const item=regularFile(this.profile.outputRoot,r.run_id,route[3],route[3]==='console.txt'?this.config.maxLogBytes+4096:this.config.maxResultBytes);
                res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':item.stat.size,'Cache-Control':'no-store','Content-Disposition':`attachment; filename="${route[3]}"`});
                fs.createReadStream(item.file).on('error',()=>res.destroy()).pipe(res);
            } else fail(405,'method_not_allowed','Unsupported request method.');
        } catch(error) {
            const safe=error instanceof SplatError?error:new SplatError(503,'unavailable','Training service is temporarily unavailable.');
            // Callers get a bounded reply; the operator log gets the reason. Lookups of unknown runs (404) are routine.
            if(!(error instanceof SplatError)) log('error',`${req.method} ${url.pathname}: unexpected ${failureReason(error)}`);
            else if(safe.status!==404) log(safe.status>=500?'warn':'info',`${req.method} ${url.pathname} -> ${safe.status} ${safe.code}`);
            reply(res,safe.status,{error:{code:safe.code,message:safe.message},uuid:null});
        }
        return true;
    }
}
module.exports={SplatTasks,defaults,regularFile,resolveRoots};
