const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),{pathToFileURL}=require('node:url'),assert=require('node:assert/strict');
(async()=>{
  const {exportName,fallbackName}=await import(pathToFileURL(path.resolve('filename.mjs')).href);
  const sent=[],intervals=new Map(),chunks=[];let listener,serial=0,failNextDelivery=0,release,gate=null,destination=null,downloads=[],downloadRefuse=null,downloadStatus={};
  class Worker{
    postMessage(m){
      if(m.kind==='chunk')chunks.push([...new Uint8Array(m.bytes)]);
      const answer=()=>this.onmessage({data:m.kind==='recover'&&m.id==='bad'?{id:m.request,error:'GOP failure'}:{id:m.request,result:{id:m.id,status:m.kind==='current'?'recording':'ready'}}});
      if(m.kind==='finish'&&m.id==='slow')release=answer;else setTimeout(answer,0);
    }
  }
  // Internal OPFS: one folder per recording with its merged outputs.
  const opfs=new Map([['rec',new Map([['가족 👨‍👩‍👧-2026-11-28T10-11-12-345Z.mp4',new Uint8Array(500)],['part-2026-11-28T10-11-12-345Z-part-2.mp4',new Uint8Array(300)]])]]);
  const navigator={storage:{getDirectory:async()=>({getDirectoryHandle:async id=>({getFileHandle:async name=>({getFile:async()=>new File([opfs.get(id).get(name)],name)})})})}};
  // Chosen folder: refuses names Chrome would refuse (TypeError), and can be told to fail a copy or refuse a name.
  const legal=name=>!/[\p{Cc}\p{Cf}"*/:<>?\\|]/u.test(name)&&!/^[\s.~]|[\s.~]$/u.test(name);
  function folder({refuse=()=>false,failCopy=false}={}){const failing=typeof failCopy==='function'?failCopy:()=>failCopy;
    const files=new Map(),removed=[];
    return {files,removed,queryPermission:async()=>'granted',removeEntry:async name=>{removed.push(name);files.delete(name);},
      getFileHandle:async(name,{create=false}={})=>{
        if(!legal(name)||refuse(name))throw new TypeError('Name is not allowed.');
        if(!files.has(name)){if(!create)throw Object.assign(new Error('missing'),{name:'NotFoundError'});files.set(name,new Uint8Array(0));}
        return {getFile:async()=>new File([files.get(name)],name),createWritable:async()=>{const parts=[];return new WritableStream({write(chunk){if(failing(name))throw new Error('disk full');parts.push(...chunk);},close(){files.set(name,Uint8Array.from(parts));}});}};
      }};
  }
  const chrome={runtime:{onMessage:{addListener:fn=>{listener=fn;}},sendMessage:async m=>{
    if(m.kind==='download'){if(downloadRefuse?.(m.name))return {error:'Invalid filename'};downloads.push(m.name);return {result:{id:100+downloads.length}};}
    if(m.kind==='download-status')return {result:downloadStatus[m.id]||null};
    if(m.kind==='disk-result'&&gate)await gate;if(m.kind==='disk-result'&&failNextDelivery){failNextDelivery--;throw new Error('Could not establish connection');}sent.push(m);return {result:{}};}}};
  const context=vm.createContext({chrome,Worker,navigator,File,WritableStream,TransformStream,crypto:require('node:crypto').webcrypto,console:{error(){}},preference:async()=>destination,exportName,fallbackName,
    URL:{createObjectURL:()=>'blob:chrome-extension://test/x',revokeObjectURL(){}},atob,Uint8Array,
    setTimeout:fn=>setTimeout(fn,0),setInterval:fn=>{const id=++serial;intervals.set(id,fn);return id;},clearInterval:id=>intervals.delete(id)});
  vm.runInContext(fs.readFileSync('offscreen.js','utf8').replace(/^import .*\r?\n/gm,''),context);
  const settle=async()=>{for(let i=0;i<40;i++)await new Promise(resolve=>setTimeout(resolve,0));};
  const send=m=>{let answer,sync=true;const keep=listener({target:'offscreen',...m},{},value=>{answer={value,sync};});sync=false;return {get answer(){return answer;},keep};};
  const finish=send({kind:'finish',id:'x',job:'j1'});
  assert.deepEqual(JSON.parse(JSON.stringify(finish.answer)),{value:{result:{accepted:true}},sync:true},'long jobs are accepted synchronously');
  await settle();const result=sent.find(m=>m.kind==='disk-result'&&m.job==='j1');
  assert.deepEqual({op:result.op,id:result.id,status:result.result.status},{op:'finish',id:'x',status:'ready'});
  send({kind:'recover',id:'bad',job:'j2'});await settle();assert.equal(sent.find(m=>m.job==='j2').error,'GOP failure');
  failNextDelivery=2;send({kind:'recover',id:'y',job:'j3'});await settle();assert.equal(sent.filter(m=>m.job==='j3').length,1,'a failed delivery is retried once delivered');
  send({kind:'finish',id:'slow',job:'j4'});await settle();assert.equal(intervals.size,1,'heartbeat runs while a job is pending');
  [...intervals.values()][0]();await settle();assert(sent.some(m=>m.kind==='disk-heartbeat'));
  release();await settle();assert(sent.some(m=>m.job==='j4'));assert.equal(intervals.size,0,'heartbeat stops when no job is running');
  const jobs=()=>JSON.parse(JSON.stringify(send({kind:'jobs'}).answer.value.result));
  let open;gate=new Promise(resolve=>{open=resolve;});send({kind:'finish',id:'z',job:'j5'});await settle();
  assert.deepEqual(jobs().jobs,['j5'],'a finished job stays listed until its result is delivered');open();gate=null;await settle();assert.deepEqual(jobs(),{jobs:[],progress:{}});assert(sent.some(m=>m.job==='j5'));
  const current=send({kind:'current'});assert.equal(current.keep,true);await settle();assert.equal(current.answer.value.result.status,'recording','short requests still reply with the worker result');
  send({kind:'chunk',data:Buffer.from([0,1,127,128,255]).toString('base64')});await settle();assert.deepEqual(chunks.at(-1),[0,1,127,128,255],'chunk bytes decode exactly');
  const outputs=[{name:'가족 👨‍👩‍👧-2026-11-28T10-11-12-345Z.mp4'},{name:'part-2026-11-28T10-11-12-345Z-part-2.mp4'}];
  const exportJob=async(record,job)=>{send({kind:'export',record,job});await settle();const r=JSON.parse(JSON.stringify(sent.filter(m=>m.job===job).at(-1)));return r.error?{error:r.error}:r.result;};
  // Chosen folder: names are cleaned, a still-refused name falls back, a failed copy leaves no empty file.
  destination=folder({refuse:name=>name.startsWith('part-')});
  let exported=await exportJob({id:'rec',outputs},'e1');
  assert.deepEqual(exported.exports.map(e=>e.name),['가족 👨👩👧-2026-11-28T10-11-12-345Z.mp4','recording-2026-11-28T10-11-12-345Z-part-2.mp4']);
  assert(exported.exports.every(e=>e.custom&&e.source),'exports remember their internal source name');
  destination=folder({failCopy:true});exported=await exportJob({id:'rec',outputs},'e2');assert.match(exported.error,/disk full/);assert.equal(destination.files.size,0,'a failed copy leaves no empty file');assert.equal(destination.removed.length,1);
  // A retry reuses a part already saved intact and only writes the missing one.
  destination=folder();destination.files.set('가족 👨👩👧-2026-11-28T10-11-12-345Z.mp4',new Uint8Array(500));
  exported=await exportJob({id:'rec',outputs,priorExports:[{name:'가족 👨👩👧-2026-11-28T10-11-12-345Z.mp4',custom:true,size:500,source:outputs[0].name}]},'e3');
  assert.deepEqual(exported.exports.map(e=>e.name),['가족 👨👩👧-2026-11-28T10-11-12-345Z.mp4','part-2026-11-28T10-11-12-345Z-part-2.mp4']);assert.equal(destination.files.size,2,'no duplicate of the reused part');
  // Downloads: cleaned names, fallback on "Invalid filename", completed earlier downloads reused.
  destination=null;downloadRefuse=name=>name.startsWith('part-');exported=await exportJob({id:'rec',outputs},'e4');
  assert.deepEqual(downloads,['가족 👨👩👧-2026-11-28T10-11-12-345Z.mp4','recording-2026-11-28T10-11-12-345Z-part-2.mp4']);
  downloads=[];downloadRefuse=null;downloadStatus={101:{state:'complete',exists:true,fileSize:500}};
  exported=await exportJob({id:'rec',outputs,priorExports:[{id:101,name:outputs[0].name,source:outputs[0].name}]},'e5');
  assert.equal(downloads.length,2,'downloads are never reused: Chrome reports a deleted file as existing until a later check');
  // A part copied before a failure is reported with the error, so a retry can reuse it.
  destination=folder({failCopy:name=>name.startsWith('part-')});exported=await exportJob({id:'rec',outputs},'e6');
  assert.match(exported.error,/disk full/);assert.deepEqual(JSON.parse(JSON.stringify(sent.filter(m=>m.job==='e6').at(-1).exports.map(e=>e.name))),['가족 👨👩👧-2026-11-28T10-11-12-345Z.mp4']);
  assert.deepEqual(jobs().progress,{},'export progress ends with the job');
  console.log('PASS: offscreen accepts long jobs at once, reports results and errors, retries delivery, lists jobs until delivered, heartbeats only while busy, decodes chunks, exports with clean/fallback names, no empty files, reuses folder parts only, reports parts saved before a failure');
})().catch(error=>{console.error(error);process.exitCode=1;});
