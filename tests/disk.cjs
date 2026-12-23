const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
class Directory{
  constructor(){this.directories=new Map();this.files=new Map();this.stateWrites=0;this.failReadback=false;this.corruptNextReadback=false;}
  async getDirectoryHandle(name,{create=false}={}){if(!this.directories.has(name)){if(!create)throw new Error('missing directory');this.directories.set(name,new Directory());}return this.directories.get(name);}
  async getFileHandle(name,{create=false}={}){
    if(!this.files.has(name)){if(!create)throw new Error('missing file');this.files.set(name,Buffer.alloc(0));}
    return {getFile:async()=>{const corrupt=name==='state.json'&&this.corruptNextReadback;this.corruptNextReadback=false;return new Blob([corrupt?Buffer.from('corrupt'):this.files.get(name)]);},createSyncAccessHandle:async()=>{if(name==='state.json'){this.stateWrites++;if(this.failReadback)this.corruptNextReadback=true;}const handle={closed:false,truncate:size=>this.files.set(name,this.files.get(name).subarray(0,size)),flush(){},close(){handle.closed=true;},write:(bytes,{at=0}={})=>{const old=this.files.get(name),next=Buffer.alloc(Math.max(old.length,at+bytes.length));old.copy(next);Buffer.from(bytes).copy(next,at);this.files.set(name,next);return bytes.length;}};(this.handles??=new Map()).set(name,handle);return handle;}};
  }
}
(async()=>{
  const root=new Directory();let fail=true,calls=0,pending,now=10000,expectedBlobSizes=[3];
  const context=vm.createContext({navigator:{storage:{getDirectory:async()=>root}},TextEncoder,Uint8Array,WritableStream,Date,JSON,
    remux:async blobs=>{calls++;assert.equal(blobs.length,expectedBlobSizes.length);blobs.forEach((blob,index)=>assert.equal(blob.size,expectedBlobSizes[index]));if(fail)throw new Error('GOP failure');return [{name:'saved.mp4'}];},recordingName:()=>'',postMessage:value=>pending(structuredClone(value))});
  context.Date.now=()=>now;
  vm.runInContext(fs.readFileSync('disk-worker.mjs','utf8').replace(/^import .*\r?\n/gm,''),context);
  const call=m=>new Promise(resolve=>{pending=resolve;context.onmessage({data:{...m,request:'test'}});});
  await call({kind:'start',session:{id:'record',createdAt:new Date().toISOString()}});
  const startWrites=root.directories.get('record').stateWrites;
  await call({kind:'chunk',session:'record',track:'video',group:'1',mime:'video/mp4',bytes:Uint8Array.from([1,2,3]).buffer});
  const folder=root.directories.get('record');assert.equal(folder.stateWrites,startWrites+1);assert(JSON.parse(folder.files.get('state.json')).tracks.video);
  const current=(await call({kind:'current'})).result;assert.equal(current.bytes,3);assert(current.lastChunkAt>0);
  assert.match((await call({kind:'finish',id:'record'})).error,/GOP failure/);
  let state=JSON.parse(folder.files.get('state.json'));assert.equal(state.status,'terminal_failure');assert.equal(state.bytes,3);assert.deepEqual([...folder.files.get('video.media')],[1,2,3]);assert.equal(JSON.parse(folder.files.get('failures.jsonl').toString().trim()).status,'terminal_failure');folder.files.set('state.json',Buffer.from('{broken'));
  fail=false;const result=await call({kind:'recover',id:'record'});assert(!result.error);assert.equal(result.result.status,'ready');assert.equal(calls,2);state=JSON.parse(folder.files.get('state.json'));assert.equal(state.outputs[0].name,'saved.mp4');assert.deepEqual([...folder.files.get('video.media')],[1,2,3]);
  const saved=await call({kind:'mark-saved',id:'record'});assert.equal(saved.result.status,'saved');assert.match(saved.result.savedAt,/^\d{4}-\d\d-\d\dT/);assert.equal(saved.result.outputs[0].name,'saved.mp4');assert.equal((await call({kind:'current'})).result.status,'saved');assert.equal(JSON.stringify(JSON.parse(folder.files.get('state.json'))),JSON.stringify(saved.result));
  await call({kind:'start',session:{id:'throttle'}});const throttle=root.directories.get('throttle');await call({kind:'chunk',session:'throttle',track:'video',group:'1',mime:'video/mp4',bytes:Uint8Array.of(1).buffer});const baseline=throttle.stateWrites;assert.equal(baseline,2);now+=100;await call({kind:'chunk',session:'throttle',track:'video',group:'1',mime:'video/mp4',bytes:Uint8Array.of(2).buffer});assert.equal(throttle.stateWrites,baseline);assert.equal((await call({kind:'current'})).result.lastChunkAt,now);assert.notEqual(JSON.parse(throttle.files.get('state.json')).lastChunkAt,now);await call({kind:'chunk',session:'throttle',track:'video',group:'1',mime:'video/mp4',bytes:Uint8Array.of(3).buffer});assert.equal(throttle.stateWrites,baseline);now+=1899;await call({kind:'chunk',session:'throttle',track:'video',group:'1',mime:'video/mp4',bytes:Uint8Array.of(4).buffer});assert.equal(throttle.stateWrites,baseline);now++;await call({kind:'chunk',session:'throttle',track:'video',group:'1',mime:'video/mp4',bytes:Uint8Array.of(5).buffer});assert.equal(throttle.stateWrites,baseline+1);const afterTime=throttle.stateWrites;await call({kind:'chunk',session:'throttle',track:'video',group:'1',mime:'video/mp4',bytes:new Uint8Array(16*1024*1024).buffer});assert.equal(throttle.stateWrites,afterTime+1);
  expectedBlobSizes=[2,4];const stale=root.directories.get('stale')||await root.getDirectoryHandle('stale',{create:true});stale.files.set('one.media',Buffer.from([1,2]));stale.files.set('two.media',Buffer.from([3,4,5,6]));stale.files.set('state.json',Buffer.from(JSON.stringify({id:'stale',title:'stale',status:'terminal_failure',createdAt:new Date().toISOString(),bytes:1,lastChunkAt:1,tracks:{one:{file:'one.media',group:'1',bytes:1},two:{file:'two.media',group:'2',bytes:0}},outputs:[]})));
  const recovered=await call({kind:'recover',id:'stale'});assert(!recovered.error);assert.equal(recovered.result.bytes,6);assert.equal(recovered.result.tracks.one.bytes,2);assert.equal(recovered.result.tracks.two.bytes,4);
  await call({kind:'start',session:{id:'active'}});const activeFolder=root.directories.get('active'),activeBefore=(await call({kind:'current'})).result,activeText=JSON.stringify(activeBefore);activeFolder.files.set('state.json',Buffer.from(JSON.stringify({...activeBefore,id:'wrong'})));assert((await call({kind:'mark-saved',id:'active'})).error);assert.equal(JSON.stringify((await call({kind:'current'})).result),activeText);activeFolder.files.set('state.json',Buffer.from(activeText));assert((await call({kind:'mark-saved',id:'active'})).error);assert.equal(JSON.stringify((await call({kind:'current'})).result),activeText);
  expectedBlobSizes=[];await call({kind:'finish',id:'active'});const activeFolder2=root.directories.get('active'),activeRecord=(await call({kind:'current'})).result,activeRecordText=JSON.stringify(activeRecord);activeFolder2.failReadback=true;assert((await call({kind:'mark-saved',id:'active'})).error);assert.equal(JSON.stringify((await call({kind:'current'})).result),activeRecordText);activeFolder2.failReadback=false;
  console.log('PASS: journal throttling, complete recovery byte counts, verified mark-saved, active state preserved');
  // Separate worker instances share one root, the way a recreated offscreen document sees the same OPFS.
  const source=fs.readFileSync('disk-worker.mjs','utf8').replace(/^import .*\r?\n/gm,'');
  const worker=directory=>{let resolve;const ctx=vm.createContext({navigator:{storage:{getDirectory:async()=>directory}},TextEncoder,Uint8Array,WritableStream,Date,JSON,remux:async()=>[{name:'saved.mp4'}],recordingName:()=>'',postMessage:value=>resolve(structuredClone(value))});vm.runInContext(source,ctx);return m=>new Promise(r=>{resolve=r;ctx.onmessage({data:{...m,request:'test'}});});};
  const chunk=(session,bytes)=>({kind:'chunk',session,track:'v',group:'1',mime:'video/mp4',bytes:Uint8Array.from(bytes).buffer});
  const lateRoot=new Directory(),w=worker(lateRoot);
  await w({kind:'start',session:{id:'late'}});await w(chunk('late',[1,2]));assert.equal((await w({kind:'finish',id:'late'})).result.status,'ready');
  const lateFolder=lateRoot.directories.get('late'),ignored=await w(chunk('late',[3]));
  assert(!ignored.error,ignored.error);assert.equal(ignored.result.ignored,true);assert.equal(JSON.parse(lateFolder.files.get('state.json')).status,'ready');assert(!lateFolder.files.has('failures.jsonl'),'late chunk must not journal a failure');assert.deepEqual([...lateFolder.files.get('v.media')],[1,2]);
  await w({kind:'start',session:{id:'old'}});await w(chunk('old',[9]));const oldFolder=lateRoot.directories.get('old'),oldHandle=oldFolder.handles.get('v.media');assert(!oldHandle.closed);
  await w({kind:'start',session:{id:'new'}});assert(oldHandle.closed,'start must close the previous session handles');assert.equal(JSON.parse(oldFolder.files.get('state.json')).status,'terminal_failure');assert(oldFolder.files.has('failures.jsonl'));
  assert.equal((await w({kind:'finish',id:'new'})).result.status,'ready');assert.equal((await w({kind:'recover',id:'old'})).result.status,'ready');
  const restartRoot=new Directory(),before=worker(restartRoot);await before({kind:'start',session:{id:'crash'}});await before(chunk('crash',[1,2,3]));
  const after=worker(restartRoot),finished=await after({kind:'finish',id:'crash'});assert(!finished.error,finished.error);assert.equal(finished.result.status,'ready');assert.equal(finished.result.bytes,3);
  const failRoot=new Directory(),gone=worker(failRoot);await gone({kind:'start',session:{id:'gone'}});const fresh=worker(failRoot),failed=await fresh({kind:'fail',id:'gone',message:'capture broke'});
  assert(!failed.error,failed.error);const goneState=JSON.parse(failRoot.directories.get('gone').files.get('state.json'));assert.equal(goneState.status,'terminal_failure');assert.equal(goneState.error,'capture broke');assert((await fresh({kind:'fail',id:'missing',message:'x'})).error);
  console.log('PASS: late chunk after finish ignored, start retires and unlocks previous session, finish/fail survive a lost worker record');
  // Several requests in flight at once, answered by request id, with a merge that can be held open.
  const multi=(directory,remuxImpl)=>{const waiters=new Map();let serial=0;const ctx=vm.createContext({navigator:{storage:{getDirectory:async()=>directory}},TextEncoder,Uint8Array,WritableStream,Date,JSON,remux:remuxImpl,recordingName:()=>'',postMessage:value=>{const resolve=waiters.get(value.id);waiters.delete(value.id);resolve(structuredClone(value));}});vm.runInContext(source,ctx);
    return m=>new Promise(resolve=>{const request='r'+(++serial);waiters.set(request,resolve);ctx.onmessage({data:{...m,request}});});};
  {const busyRoot=new Directory();let release;const held=multi(busyRoot,async(blobs,open,groups,onProgress)=>{onProgress(0.25);await new Promise(resolve=>{release=resolve;});return [{name:'saved.mp4'}];});
    await held({kind:'start',session:{id:'busy'}});await held(chunk('busy',[1,2]));
    const merging=held({kind:'finish',id:'busy'});await new Promise(resolve=>setTimeout(resolve,20));
    const status=await Promise.race([held({kind:'current'}),new Promise(resolve=>setTimeout(()=>resolve('blocked'),300))]);
    assert.notEqual(status,'blocked','status reads are answered while a merge runs');assert.equal(status.result.status,'finalizing');assert.deepEqual(status.result.progress,{phase:'merge',ratio:0.25});
    release();assert.equal((await merging).result.status,'ready');assert.equal((await held({kind:'current'})).result.progress,undefined,'progress ends with the merge');
    assert.equal(JSON.parse(busyRoot.directories.get('busy').files.get('state.json')).progress,undefined,'progress is never journaled');}
  {const fullRoot=new Directory(),full=worker(fullRoot);await full({kind:'start',session:{id:'full'}});
    const folder=fullRoot.directories.get('full'),original=folder.getFileHandle.bind(folder);
    folder.getFileHandle=async(name,options)=>{const handle=await original(name,options);if(name!=='v.media')return handle;return {...handle,createSyncAccessHandle:async()=>({truncate(){},flush(){},close(){},write(){throw Object.assign(new Error('The operation failed because quota was exceeded.'),{name:'QuotaExceededError'});}})};};
    const failed=await full(chunk('full',[1]));assert.match(failed.error,/디스크 공간 부족/);assert.match(JSON.parse(folder.files.get('state.json')).error,/디스크 공간 부족/,'the stored failure names the full disk');}
  console.log('PASS: status reads bypass a running merge and carry in-memory merge progress; a full disk is reported as such');
  // A file that cannot be flushed (full disk) must not leave closed handles behind and block everything that follows.
  {const stuckRoot=new Directory(),stuck=worker(stuckRoot);await stuck({kind:'start',session:{id:'stuck'}});
    const folder=stuckRoot.directories.get('stuck'),original=folder.getFileHandle.bind(folder);let broken=false;
    folder.getFileHandle=async(name,options)=>{const file=await original(name,options);if(!name.endsWith('.media'))return file;
      return {...file,createSyncAccessHandle:async()=>{const handle=await file.createSyncAccessHandle();return {...handle,close:()=>handle.close(),flush(){if(handle.closed)throw new Error('handle already closed');if(broken&&name==='a.media')throw new Error('flush failed');}};}};};
    await stuck(chunk('stuck',[1]));await stuck({...chunk('stuck',[2]),track:'a'});broken=true;
    assert.match((await stuck({...chunk('stuck',[3]),track:'a'})).error,/flush failed/);broken=false;
    const state=JSON.parse(folder.files.get('state.json'));assert.equal(state.status,'terminal_failure');assert.match(state.error,/파일 닫기 실패/,'the close failure is journaled too');
    const again=await stuck({kind:'recover',id:'stuck'});assert(!again.error,again.error);assert.equal(again.result.status,'ready');
    assert(!(await stuck({kind:'start',session:{id:'next'}})).error,'a new recording starts');}
  // The offset is stored per file as soon as it is known and handed to the merge; files from older versions have none.
  {const offsetRoot=new Directory();let given;const w2=multi(offsetRoot,async(blobs,open,groups,onProgress,offsets)=>{given=[...offsets];return [{name:'saved.mp4'}];});
    await w2({kind:'start',session:{id:'shift'}});await w2({...chunk('shift',[1]),offset:0});await w2({...chunk('shift',[2]),offset:12.5});await w2({...chunk('shift',[3]),track:'w'});
    assert.equal(JSON.parse(offsetRoot.directories.get('shift').files.get('state.json')).tracks.v.offset,12.5);
    await w2({kind:'finish',id:'shift'});assert.deepEqual(given,[12.5,0]);
    const legacy=offsetRoot.directories.get('shift'),old=JSON.parse(legacy.files.get('state.json'));for(const track of Object.values(old.tracks))delete track.offset;legacy.files.set('state.json',Buffer.from(JSON.stringify(old)));
    await w2({kind:'start',session:{id:'other'}});assert(!(await w2({kind:'recover',id:'shift'})).error);assert.deepEqual(given,[0,0]);}
  console.log('PASS: a failed flush leaves recovery and new recordings working; timestamp offsets are stored and passed to the merge');
})().catch(error=>{console.error(error);process.exitCode=1;});
