'use strict';
// Node profiles: choosing the LS6 node size per run, binding it to the grant, and naming out-of-memory failures.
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
const token=()=>'header.'+Buffer.from(JSON.stringify({'tapis/username':'operator','tapis/tenant_id':'portals',exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.signature';
// extra: fields merged into the signed payload; omitProfile leaves profile_id out (WebODM before node profiles).
function grant(body,{omitProfile=false,profileId=body.profile_id}={}) {
    const now=Math.floor(Date.now()/1000);
    const payload={issuer:'webodm',audience:'test-cluster',run_id:body.run_id,source_task_id:body.source_task_id,owner:{username:'operator',tenant:'portals'},manifest_sha256:body.manifest_sha256,settings:body.settings,issued_at:now,expires_at:now+300};
    if(!omitProfile) payload.profile_id=profileId;
    const unsigned={version:1,key_id:'test',payload};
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

(async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'cluster-splat-profiles-'));
    const inputRoot=path.join(root,'input'),outputRoot=path.join(root,'output');
    fs.mkdirSync(inputRoot); fs.mkdirSync(outputRoot);
    const profile={baseUrl:'https://example.tapis.invalid',tenantId:'portals',appId:'nodesplat-ls6',appVersion:'0.1.0',executionSystemId:'ls6',archiveSystemId:'cloud.data',queue:'gpu-a100-small',allocation:'TEST',coresPerNode:16,memoryMB:30720,maxMinutes:240,inputRoot,outputRoot,callbackUrl:'https://cluster.invalid',workerBindHost:'0.0.0.0',workerPort:4444};
    const large={label:'Full A100 node (256 GB RAM)',queue:'gpu-a100',coresPerNode:128,memoryMB:245760};
    const base=(extra={})=>Object.assign({enabled:true,instanceId:'test-cluster',storeDir:path.join(root,'store-'+uuid()),grantKeys:{webodm:{test:secret}},profile,nodeProfiles:{'nodesplat-a100-node':large}},extra);

    // Startup validation: every profile is checked, including the worker-lease bound on maxMinutes.
    const bad=nodeProfiles=>assert.throws(()=>new SplatTasks(base({nodeProfiles})),/Invalid NodeSplat/);
    bad({'Bad Id':large});
    bad({'nodesplat-v1':large});                                  // cannot shadow the base profile
    bad({big:Object.assign({},large,{allocation:'OTHER'})});      // only scheduling keys may vary
    bad({big:Object.assign({},large,{memoryMB:'lots'})});
    bad({big:Object.assign({},large,{maxMinutes:24*60})});        // outlives the 24 h worker lease
    bad({big:Object.assign({},large,{label:''})});
    bad({big:Object.assign({},large,{queue:'gpu a100'})});
    bad([large]);
    assert.doesNotThrow(()=>new SplatTasks(base({nodeProfiles:undefined})).close(), 'no nodeProfiles keeps today\'s single profile');

    let submitted=null,jobStatus='RUNNING',job=null;
    const api=()=>({get:async url=>{
        if(url==='/v3/systems') return {data:{result:[]}};
        return {data:{result:Object.assign({},job,{status:jobStatus})}};
    },post:async(_url,spec)=>{
        submitted=spec; job={uuid:'tapis-'+uuid(),name:spec.name,appId:spec.appId,appVersion:spec.appVersion,owner:'operator',remoteJobId:'3700001'};
        return {data:{result:{uuid:job.uuid}}};
    },put:async()=>({data:{}})});
    const service=new SplatTasks(base(),{api,workerRequest:async()=>({})});
    const newBody=(profileId)=>{
        const runId=uuid();
        fs.mkdirSync(path.join(inputRoot,runId,'input'),{recursive:true});
        fs.writeFileSync(path.join(inputRoot,runId,'input/webodm-input.json'),'{}');
        return {run_id:runId,source_task_id:uuid(),manifest_sha256:hash('{}'),profile_id:profileId,settings:{num_iterations:100,image_size:1920}};
    };
    const finish=async id=>{ const r=service.store.get(id); r.state='failed'; service.save(r); };

    // The list WebODM shows: the base profile first and marked default, then the configured extras.
    let result=await call(service,'GET','/splat/profiles');
    assert.strictEqual(result.status,200);
    assert.deepStrictEqual(result.body.profiles.map(p=>[p.id,p.queue,p.memory_mb,p.default]),
        [['nodesplat-v1','gpu-a100-small',30720,true],['nodesplat-a100-node','gpu-a100',245760,false]]);
    assert.strictEqual(result.body.profiles[1].max_minutes,240,'an extra inherits what it does not set');
    assert(!JSON.stringify(result.body).includes('TEST'),'the allocation and other shared settings stay private');

    // A large-node run is submitted to that queue and size, and the record keeps a snapshot of it.
    let body=newBody('nodesplat-a100-node');
    result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body)}));
    assert.strictEqual(result.status,202,JSON.stringify(result.body));
    assert.deepStrictEqual([submitted.execSystemLogicalQueue,submitted.coresPerNode,submitted.memoryMB,submitted.maxMinutes],['gpu-a100',128,245760,240]);
    assert.strictEqual(submitted.parameterSet.envVariables.find(e=>e.key==='NODESPLAT_PROFILE_ID').value,'nodesplat-a100-node');
    const largeRecord=service.store.get(result.body.uuid);
    assert.deepStrictEqual(largeRecord.node,{queue:'gpu-a100',coresPerNode:128,memoryMB:245760,maxMinutes:240});
    await finish(largeRecord.uuid);

    // The default still works, from new and from old WebODM (whose grants carry no profile_id).
    for(const options of [{},{omitProfile:true}]) {
        body=newBody('nodesplat-v1');
        result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body,options)}));
        assert.strictEqual(result.status,202,JSON.stringify(result.body));
        assert.strictEqual(submitted.execSystemLogicalQueue,'gpu-a100-small');
        await finish(result.body.uuid);
    }

    // The grant pins the node size: no moving a signed request to another profile, and an old grant
    // without profile_id authorizes only the base profile.
    body=newBody('nodesplat-a100-node');
    result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body,{profileId:'nodesplat-v1'})}));
    assert.deepStrictEqual([result.status,result.body.error.code],[403,'invalid_grant']);
    result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body,{omitProfile:true})}));
    assert.deepStrictEqual([result.status,result.body.error.code],[403,'invalid_grant']);
    body=newBody('nodesplat-v1');
    result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body,{profileId:'nodesplat-a100-node'})}));
    assert.deepStrictEqual([result.status,result.body.error.code],[403,'invalid_grant']);

    // Unknown profiles are rejected before anything is staged or submitted.
    body=newBody('nodesplat-h100');
    result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body)}));
    assert.deepStrictEqual([result.status,result.body.error.code],[400,'invalid_profile']);

    // A snapshot wins over the config; a record from before snapshots whose profile was removed fails clearly.
    assert.strictEqual(service.nodeFor({profile_id:'gone',node:{queue:'q',coresPerNode:1,memoryMB:1,maxMinutes:1}}).queue,'q');
    assert.strictEqual(service.nodeFor({profile_id:'nodesplat-v1'}).queue,'gpu-a100-small');
    assert.throws(()=>service.nodeFor({profile_id:'gone'}),e=>e.code==='invalid_profile');

    // Out of memory: named from the end of the console, only for a run that already failed.
    const consoleOf=(runId,text)=>{ fs.mkdirSync(path.join(outputRoot,runId),{recursive:true}); fs.writeFileSync(path.join(outputRoot,runId,'console.txt'),text); };
    const opencv="Loading DJI_0045.JPG\nterminate called after throwing an instance of 'cv::Exception'\n  what():  OpenCV(4.5.4) ./modules/core/src/alloc.cpp:73: error: (-4:Insufficient memory) Failed to allocate 36563235 bytes in function 'OutOfMemoryError'\n[opensplat-ls6] OpenSplat failed with exit code 134\n";
    const runFailing=async text=>{
        body=newBody('nodesplat-v1');
        result=await call(service,'POST','/splat/task/new',Object.assign({},body,{grant:grant(body)}));
        assert.strictEqual(result.status,202);
        consoleOf(body.run_id,'x'.repeat(200000)+'\n'+text);     // well past the 64 KB tail that is read
        jobStatus='FAILED';
        result=await call(service,'POST',`/splat/task/${result.body.uuid}/sync`,{});
        jobStatus='RUNNING';
        return result.body;
    };
    let view=await runFailing(opencv);
    assert.strictEqual(view.state,'failed');
    assert.strictEqual(view.error.code,'out_of_memory');
    assert(/host memory \(RAM\) on the Standard GPU node/.test(view.error.message),view.error.message);
    assert(/larger node size/.test(view.error.message));
    view=await runFailing('RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB\n');
    assert.strictEqual(view.error.code,'out_of_memory');
    assert(/GPU memory/.test(view.error.message));
    view=await runFailing('Segmentation fault\n');
    assert.strictEqual(view.error.code,'training_failed','other failures keep the generic message');
    // A memory complaint early in a long log is not where the run died.
    view=await runFailing('');
    assert.strictEqual(view.error.code,'training_failed');
    const early=newBody('nodesplat-v1');
    consoleOf(early.run_id,opencv+'x'.repeat(200000)+'\n');
    assert.strictEqual(service.memoryFailure({run_id:early.run_id,profile_id:'nodesplat-v1'}),null);
    // With a single profile the advice does not offer a node size that does not exist.
    const single=new SplatTasks(base({nodeProfiles:{}}),{api,workerRequest:async()=>({})});
    consoleOf(early.run_id,opencv);
    assert(!/larger node/.test(single.memoryFailure({run_id:early.run_id,profile_id:'nodesplat-v1'}).message));
    single.close();

    service.close();
    console.log('NodeSplat node profile tests passed');
})().catch(error=>{ console.error(error); process.exit(1); });
