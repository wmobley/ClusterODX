'use strict';
// Worker-only tracking (SplatTasks.track): keeps a run current and releases its worker while the owner is signed
// out, with no Tapis call. Also the failure wording for a job LS6 ended before the worker started.
const assert=require('assert');
const fs=require('fs');
const os=require('os');
const path=require('path');
const crypto=require('crypto');
const {Readable}=require('stream');
const {SplatTasks}=require('../libs/splatTasks');
const {canonical,hash}=require('../libs/splatAuth');
const uuid=require('uuid/v4');

const secret='test-only-32-byte-secret-material-for-signatures';
function token(username='operator') {
    return 'header.'+Buffer.from(JSON.stringify({'tapis/username':username,'tapis/tenant_id':'portals',exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.signature';
}
function grant(body) {
    const now=Math.floor(Date.now()/1000);
    const unsigned={version:1,key_id:'test',payload:{issuer:'webodm',audience:'test-cluster',run_id:body.run_id,source_task_id:body.source_task_id,owner:{username:'operator',tenant:'portals'},manifest_sha256:body.manifest_sha256,settings:body.settings,issued_at:now,expires_at:now+300}};
    return Object.assign({},unsigned,{signature:crypto.createHmac('sha256',secret).update(canonical(unsigned)).digest('base64url')});
}
async function call(service,method,url,body) {
    const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);
    req.method=method; req.url=url; req.headers={authorization:`Bearer ${token()}`};
    let status,result;
    const res={writeHead(code){status=code;},end(data){result=JSON.parse(data);}};
    assert.strictEqual(await service.handle(req,res),true);
    return {status,body:result};
}
const HOST='c301-001.ls6.tacc.utexas.edu';

(async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'cluster-splat-track-'));
    const inputRoot=path.join(root,'input'),outputRoot=path.join(root,'output');
    fs.mkdirSync(inputRoot);fs.mkdirSync(outputRoot);
    const profile={baseUrl:'https://example.tapis.invalid',tenantId:'portals',appId:'nodesplat-ls6',appVersion:'0.1.0',executionSystemId:'ls6',archiveSystemId:'cloud.data',queue:'gpu-test',allocation:'TEST',coresPerNode:1,memoryMB:4096,maxMinutes:10,inputRoot,outputRoot,callbackUrl:'https://cluster.invalid',workerBindHost:'0.0.0.0',workerPort:4444};
    const config={enabled:true,instanceId:'test-cluster',storeDir:path.join(root,'store'),grantKeys:{webodm:{test:secret}},maxConcurrentRuns:10,profile};
    // Every Tapis call is counted: tracking must make none.
    const tapisCalls=[];
    let jobStatus='RUNNING',remoteJobId=null;
    const jobs=new Map(),envs=new Map();
    const api=()=>({get:async url=> {
        tapisCalls.push(['GET',url]);
        if(url==='/v3/systems') return {data:{result:[]}};
        const id=decodeURIComponent(url.split('/').pop());
        return {data:{result:Object.assign({},jobs.get(id),{status:jobStatus,remoteJobId,lastMessage:'JOBS_USER_APP_FAILURE The user application (3649673) ended with remote status "CANCELLED by 0" and returned exit code: 0:0.'})}};
    },post:async (url,spec)=> {
        tapisCalls.push(['POST',url]);
        const job={uuid:'job-'+uuid(),name:spec.name,appId:spec.appId,appVersion:spec.appVersion,owner:'operator'};
        jobs.set(job.uuid,job);
        envs.set(job.uuid,Object.fromEntries(spec.parameterSet.envVariables.map(e=>[e.key,e.value])));
        return {data:{result:{uuid:job.uuid}}};
    },put:async url=>{tapisCalls.push(['PUT',url]);return {data:{}};}});
    const workerInfo=new Map(); // task uuid -> /info answer
    const removes=[];let removeFails=false;
    const requestWorker=async (_url,route,_credential,method,body)=> {
        if(route==='/info') return {engine:'nodesplat',capabilities:['opensplat-webodm-v1']};
        if(route==='/task/new') return {uuid:body['set-uuid']};
        if(route==='/task/remove') { removes.push(body.uuid); if(removeFails) throw new Error('worker unavailable'); return {success:true}; }
        const m=/^\/task\/([^/]+)\/info$/.exec(route);
        if(m) { const info=workerInfo.get(m[1]); if(!info) throw new Error('worker unavailable'); return info; }
        return {success:true};
    };
    const service=new SplatTasks(config,{api,workerRequest:requestWorker});
    const newRun=async()=> {
        const runId=uuid();
        fs.mkdirSync(path.join(inputRoot,runId,'input'),{recursive:true});
        fs.writeFileSync(path.join(inputRoot,runId,'input/webodm-input.json'),'{}');
        const body={run_id:runId,source_task_id:uuid(),manifest_sha256:hash('{}'),profile_id:'nodesplat-v1',settings:{num_iterations:100,image_size:1920}};
        body.grant=grant(body);
        const created=await call(service,'POST','/splat/task/new',body);
        assert.strictEqual(created.status,202);
        return {body,id:created.body.uuid,job:created.body.tapis_job_uuid};
    };
    const register=async run=>service.registerWorker({hostname:HOST,port:4444,nodeToken:envs.get(run.job).NODESPLAT_API_CAPABILITY,registrationUuid:run.id,tapisJobUuid:run.job,role:'nodesplat'});
    const publish=run=> {
        fs.mkdirSync(path.join(outputRoot,run.body.run_id),{recursive:true});
        fs.writeFileSync(path.join(outputRoot,run.body.run_id,'model.ply'),'test-model');
        fs.writeFileSync(path.join(outputRoot,run.body.run_id,'manifest.json'),JSON.stringify({run_id:run.body.run_id,source_task_id:run.body.source_task_id,cluster_task_uuid:run.id,tapis_job_uuid:run.job,profile_id:'nodesplat-v1',app:{id:profile.appId,version:profile.appVersion},settings:run.body.settings,output:{bytes:10,sha256:hash('test-model')}}));
    };
    const record=id=>service.store.get(id);
    try {
        // A registered worker is followed with no owner sync and no Tapis call.
        const a=await newRun();
        await register(a);
        assert.strictEqual(record(a.id).state,'running');
        tapisCalls.length=0;
        workerInfo.set(a.id,{status:{code:20},phase:'training',progress:{iteration:40,total:100}});
        assert.strictEqual(await service.track(),1);
        assert.strictEqual(record(a.id).phase,'training');
        assert.deepStrictEqual(record(a.id).progress,{iteration:40,total:100});
        // Unverifiable artifacts are never acknowledged
        workerInfo.set(a.id,{status:{code:40},phase:'result_ready',result_ready:true});
        await service.track();
        assert.strictEqual(record(a.id).state,'running');assert.strictEqual(removes.length,0);
        // A verified result is recorded and the worker acknowledged (released); a failed ack is retried by the loop
        publish(a);
        removeFails=true;
        await service.track();
        assert.strictEqual(record(a.id).state,'result_ready');assert.strictEqual(record(a.id).ack_pending,true);
        assert.strictEqual(removes.length,1);
        removeFails=false;
        await service.track();
        assert.strictEqual(record(a.id).ack_pending,false);assert.strictEqual(removes.length,2);
        // Acknowledged: nothing more to ask that worker
        workerInfo.delete(a.id);
        assert.strictEqual(await service.track(),0);
        assert.strictEqual(removes.length,2);
        assert.deepStrictEqual(tapisCalls,[],'tracking makes no Tapis call');
        // The owner's next sync still decides the Tapis outcome
        jobStatus='FINISHED';
        assert.strictEqual((await call(service,'POST',`/splat/task/${a.id}/sync`,{})).body.state,'ready');
        jobStatus='RUNNING';
        assert.strictEqual(await service.track(),0,'terminal records are skipped');

        // A worker-reported failure is acknowledged once, then left for the owner sync
        const b=await newRun();
        await register(b);
        workerInfo.set(b.id,{status:{code:30},phase:'failed',error:'boom'});
        removes.length=0;
        await service.track();
        assert.strictEqual(record(b.id).worker_terminal,'failed');assert.deepStrictEqual(removes,[b.id]);
        assert.strictEqual(await service.track(),0);

        // Not registered (no worker yet, or no session after a restart): skipped
        const c=await newRun();
        workerInfo.set(c.id,{status:{code:20},phase:'should not be read'});
        assert.strictEqual(await service.track(),0);
        assert.strictEqual(record(c.id).phase,'Waiting for GPU worker');
        await register(c);
        service.sessions.delete(c.id);
        assert.strictEqual(await service.track(),0);

        // Busy (an owner sync in flight) and revoked records are skipped
        await register(c);
        service.operations.set(c.id,new Promise(()=>{}));
        assert.strictEqual(await service.track(),0);
        service.operations.delete(c.id);
        record(c.id).revoked=true;
        assert.strictEqual(await service.track(),0);
        record(c.id).revoked=false;

        // One failing poll does not stop the others
        const d=await newRun();
        await register(d);
        workerInfo.set(c.id,{status:{code:20},phase:'c training'});
        workerInfo.set(d.id,{status:{code:20},phase:'d training'});
        const original=service.pollWorker.bind(service);
        service.pollWorker=async r=>{ if(r.uuid===c.id) throw new Error('disk full'); return original(r); };
        assert.strictEqual(await service.track(),1);
        assert.strictEqual(record(d.id).phase,'d training');
        service.pollWorker=original;

        // Past the worker lease nothing can run: no more polls (or ack retries) for that record
        record(d.id).lease_expires_at=Date.now()-1000;
        assert.strictEqual(service.trackable(record(d.id)),false);
        record(d.id).lease_expires_at=Date.now()+3600000;

        // Capacity: a verified, acknowledged result no longer holds the GPU slot. WebODM may import it on its own
        // and never sync again, so the slot must not wait for the Tapis confirmation.
        const single=new SplatTasks(Object.assign({},config,{storeDir:path.join(root,'store-single'),maxConcurrentRuns:1}),{api,workerRequest:requestWorker});
        try {
            const create=async()=> {
                const runId=uuid();
                fs.mkdirSync(path.join(inputRoot,runId,'input'),{recursive:true});
                fs.writeFileSync(path.join(inputRoot,runId,'input/webodm-input.json'),'{}');
                const body={run_id:runId,source_task_id:uuid(),manifest_sha256:hash('{}'),profile_id:'nodesplat-v1',settings:{num_iterations:100,image_size:1920}};
                body.grant=grant(body);
                return call(single,'POST','/splat/task/new',body);
            };
            const first=await create();
            assert.strictEqual(first.status,202);
            const held=single.store.get(first.body.uuid);
            assert.strictEqual((await create()).status,429,'a queued run holds the slot');
            held.state='running';
            assert.strictEqual((await create()).status,429,'a running worker holds the slot');
            held.state='result_ready';held.ack_pending=true;
            assert.strictEqual((await create()).status,429,'an unacknowledged result still has a worker');
            held.ack_pending=false;
            const second=await create();
            assert.strictEqual(second.status,202,'an acknowledged result frees the slot');
            const other=single.store.get(second.body.uuid);
            other.lease_expires_at=Date.now()-1000;
            assert.strictEqual((await create()).status,202,'a record past its lease frees the slot');
        } finally {single.close();}

        // The timer: off at 0, on otherwise, cleared by close()
        const quiet=new SplatTasks(Object.assign({},config,{storeDir:path.join(root,'store-quiet'),trackIntervalSeconds:0}),{api,workerRequest:requestWorker});
        assert.strictEqual(quiet.startTracking(),null);quiet.close();
        assert.ok(service.startTracking());
        assert.strictEqual(service.startTracking(),null,'started once');
        service.stopTracking();assert.strictEqual(service.trackTimer,null);

        // LS6 ended the job before the worker started: say so instead of pointing at a console that does not exist
        const e=await newRun();
        jobStatus='FAILED';remoteJobId='3649673';
        let view=(await call(service,'POST',`/splat/task/${e.id}/sync`,{})).body;
        assert.strictEqual(view.state,'failed');
        assert.strictEqual(view.phase,'Ended on LS6 before the worker started');assert(view.phase.length<=64);
        assert.strictEqual(view.error.code,'training_failed');
        assert(view.error.message.startsWith('LS6 ended the GPU job before the training worker started'),view.error.message);
        assert(/CANCELLED by 0/.test(view.error.message));
        assert(!/Inspect its console/.test(view.error.message));
        // A job whose worker registered keeps the worker wording
        jobStatus='RUNNING';remoteJobId=null;
        const f=await newRun();
        await register(f);
        jobStatus='FAILED';remoteJobId='3649674';
        view=(await call(service,'POST',`/splat/task/${f.id}/sync`,{})).body;
        assert.strictEqual(view.phase,'GPU worker failed');assert(/Inspect its console output/.test(view.error.message));
        // So does one that wrote a console before registering
        jobStatus='RUNNING';remoteJobId=null;
        const g=await newRun();
        fs.mkdirSync(path.join(outputRoot,g.body.run_id),{recursive:true});
        fs.writeFileSync(path.join(outputRoot,g.body.run_id,'console.txt'),'pulling image\n');
        jobStatus='FAILED';remoteJobId='3649675';
        view=(await call(service,'POST',`/splat/task/${g.id}/sync`,{})).body;
        assert.strictEqual(view.phase,'GPU worker failed');
    } finally {service.close();}
    console.log('NodeSplat worker tracking and pre-start failure tests passed');
})().catch(error=>{console.error(error);process.exitCode=1;});
