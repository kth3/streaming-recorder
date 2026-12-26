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
  // Offset changes are stored with their file position as soon as they are known and handed to the merge.
  {const offsetRoot=new Directory();let given;const w2=multi(offsetRoot,async(blobs,open,groups,onProgress,offsets)=>{given=structuredClone(offsets);return [{name:'saved.mp4'}];});
    await w2({kind:'start',session:{id:'shift'}});for(const [bytes,offset] of [[[1,2],0],[[3],0],[[4],12.5],[[5],12.5],[[6],3]])await w2({...chunk('shift',bytes),offset});await w2({...chunk('shift',[7]),track:'w'});
    assert.deepEqual(JSON.parse(offsetRoot.directories.get('shift').files.get('state.json')).tracks.v.offsets,[[0,0],[3,12.5],[5,3]]);
    await w2({kind:'finish',id:'shift'});assert.deepEqual(given,[[[0,0],[3,12.5],[5,3]],[]]);
    // Recordings of 1.0.9 have no offsets, those of the first 1.0.10 build have one per file.
    const legacy=offsetRoot.directories.get('shift'),old=JSON.parse(legacy.files.get('state.json'));delete old.tracks.v.offsets;delete old.tracks.w.offsets;old.tracks.w.offset=4;legacy.files.set('state.json',Buffer.from(JSON.stringify(old)));
    await w2({kind:'start',session:{id:'other'}});assert(!(await w2({kind:'recover',id:'shift'})).error);assert.deepEqual(given,[[],[[0,4]]]);}
  // A track file that could not be created on a full disk must not make the recording unrecoverable, now or from older versions.
  {const fullRoot=new Directory(),w3=worker(fullRoot);await w3({kind:'start',session:{id:'nofile'}});const folder=fullRoot.directories.get('nofile'),original=folder.getFileHandle.bind(folder);let full=true;
    folder.getFileHandle=async(name,options)=>{if(name==='b.media'&&full&&options?.create)throw Object.assign(new Error('quota'),{name:'QuotaExceededError'});if(!folder.files.has(name)&&!options?.create)throw Object.assign(new Error('missing '+name),{name:'NotFoundError'});return original(name,options);};
    await w3(chunk('nofile',[1,2]));assert.match((await w3({...chunk('nofile',[3]),track:'b'})).error,/디스크 공간 부족/);full=false;
    assert(!JSON.parse(folder.files.get('state.json')).tracks.b,'only existing files are listed');const again=await w3({kind:'recover',id:'nofile'});assert(!again.error,again.error);
    const broken=JSON.parse(folder.files.get('state.json'));broken.tracks.b={file:'b.media',mime:'audio/mp4',group:'1',bytes:0};folder.files.set('state.json',Buffer.from(JSON.stringify(broken)));
    await w3({kind:'start',session:{id:'later'}});const older=await w3({kind:'recover',id:'nofile'});assert(!older.error,older.error);assert.equal(older.result.bytes,2);}
  // The disk fills up at any single write of a chunk that changes the offset, and every write after it fails too. What was
  // stored must stay recoverable, with every stored byte under its own offset.
  for(let allowed=0,failures=0;;allowed++){
    const diskRoot=new Directory();let given,blobs,left=Infinity;const w4=multi(diskRoot,async(files,open,groups,onProgress,offsets)=>{blobs=files;given=structuredClone(offsets);return [{name:'saved.mp4'}];});
    await w4({kind:'start',session:{id:'quota'}});await w4({...chunk('quota',[1,2]),offset:0});
    const folder=diskRoot.directories.get('quota'),original=folder.getFileHandle.bind(folder),quota=()=>{if(left--<=0)throw Object.assign(new Error('quota'),{name:'QuotaExceededError'});};
    folder.getFileHandle=async(name,options)=>{const file=await original(name,options);return {...file,createSyncAccessHandle:async()=>{const handle=await file.createSyncAccessHandle();return {...handle,truncate:size=>handle.truncate(size),close:()=>handle.close(),flush:()=>handle.flush?.(),write:(...args)=>{quota();return handle.write(...args);}};}};};
    left=allowed;const failed=await w4({...chunk('quota',[3]),track:'x',offset:12.5});left=Infinity;
    if(!failed.error){assert(failures>=3,'every write was made to fail once');break;}failures++;
    const again=await w4({kind:'recover',id:'quota'});assert(!again.error,`write ${allowed}: ${again.error}`);
    assert.deepEqual([...Buffer.from(await blobs[0].arrayBuffer())],[1,2]);assert.deepEqual(given[0],[[0,0]]);if(blobs.length>1)assert.deepEqual(given[1],[[0,12.5]]);
  }
  // The same for an offset change in a file that already holds data: the change is on disk before the data is.
  {const orderRoot=new Directory(),w5=worker(orderRoot);await w5({kind:'start',session:{id:'order'}});await w5({...chunk('order',[1,2]),offset:0});
    const folder=orderRoot.directories.get('order'),original=folder.getFileHandle.bind(folder);folder.getFileHandle=async(name,options)=>{const file=await original(name,options);return /^state|^failures/.test(name)?{...file,createSyncAccessHandle:async()=>{throw Object.assign(new Error('quota'),{name:'QuotaExceededError'});}}:file;};
    assert((await w5({...chunk('order',[3]),offset:12.5})).error);assert.deepEqual([...folder.files.get('v.media')],[1,2],'no data is stored under an offset that could not be written down');}
  // state.json was cut off, and the disk is still full when the recording is saved again: the spare copy must survive that too.
  {const spareRoot=new Directory(),w7=worker(spareRoot);await w7({kind:'start',session:{id:'spare'}});await w7({...chunk('spare',[1,2]),offset:0});await w7({kind:'start',session:{id:'elsewhere'}});
    const folder=spareRoot.directories.get('spare'),original=folder.getFileHandle.bind(folder);folder.files.set('state.json',Buffer.alloc(0));
    folder.getFileHandle=async(name,options)=>{const file=await original(name,options);return {...file,createSyncAccessHandle:async()=>{const handle=await file.createSyncAccessHandle();return {...handle,truncate:handle.truncate,write(){throw Object.assign(new Error('quota'),{name:'QuotaExceededError'});}};}};};
    assert((await w7({kind:'recover',id:'spare'})).error);folder.getFileHandle=original;const again=await w7({kind:'recover',id:'spare'});assert(!again.error,again.error);assert.equal(again.result.bytes,2);}
  // A file that held data and is gone is an error, not an empty track.
  {const goneRoot=new Directory(),w6=worker(goneRoot);await w6({kind:'start',session:{id:'lost'}});await w6(chunk('lost',[1,2]));await w6({...chunk('lost',[3]),track:'b'});await w6({kind:'finish',id:'lost'});
    const folder=goneRoot.directories.get('lost'),original=folder.getFileHandle.bind(folder);folder.files.delete('b.media');folder.getFileHandle=async(name,options)=>{if(!folder.files.has(name)&&!options?.create)throw Object.assign(new Error('missing '+name),{name:'NotFoundError'});return original(name,options);};
    assert.match((await w6({kind:'recover',id:'lost'})).error,/missing b\.media/);}
  console.log('PASS: a disk that fills up at any write leaves the stored data recoverable with its offsets, a lost file is reported');
  console.log('PASS: a failed flush leaves recovery and new recordings working; timestamp offsets are stored by position and passed to the merge; a file that was never created blocks nothing');
})().catch(error=>{console.error(error);process.exitCode=1;});
