// Loads the real capture.js and bridge.js into one mock page (shared window, MAIN and ISOLATED worlds merged).
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
function page({failChunk,hangChunk,elements=[]}={}){
  const listeners=new Set(),docListeners={},sent=[];let runtimeListener;
  // The 30 s ack timeout becomes 300 ms (well above mock latency), so a chunk left waiting for an ack shows up within the test.
  const fastTimeout=(fn,ms,...a)=>setTimeout(fn,Math.max(0,(ms||0)/100),...a);
  const window={addEventListener:(t,fn)=>{if(t==='message')listeners.add(fn);},removeEventListener:(t,fn)=>{if(t==='message')listeners.delete(fn);},
    postMessage:data=>{const event={source:window,data:structuredClone(data)};setTimeout(()=>{for(const fn of [...listeners])fn(event);},0);}};
  const document={addEventListener:(t,fn)=>{(docListeners[t]??=[]).push(fn);},querySelectorAll:()=>elements};
  // Like a browser: capture listeners first, then the page's in order; every append is reported by separate queued events,
  // updatestart ... update (or abort), updateend, and may be followed by the next one before they arrive. hold keeps one running.
  class SourceBuffer{constructor(){this.l=[];this.native=0;this.errors=[];this.updating=false;}
    addEventListener(type,fn,options){this.l.push({type,fn,capture:options===true||!!options?.capture,once:!!options?.once});}
    removeEventListener(type,fn,options){const capture=options===true||!!options?.capture,at=this.l.findIndex(e=>e.type===type&&e.fn===fn&&e.capture===capture);if(at>=0)this.l.splice(at,1);}
    fire(type){const hit=this.l.filter(e=>e.type===type);for(const e of [...hit.filter(e=>e.capture),...hit.filter(e=>!e.capture)]){if(!this.l.includes(e))continue;if(e.once)this.l.splice(this.l.indexOf(e),1);try{e.fn.call(this);}catch(error){this.errors.push(error.message);}}}
    queue(...types){for(const type of types)setTimeout(()=>this.fire(type),0);}
    run(work){if(this.updating)throw Object.assign(new Error('updating'),{name:'InvalidStateError'});this.updating=true;this.queue('updatestart');
      const operation=this.operation={},settle=()=>{if(this.operation!==operation||!this.updating)return;work?.();this.updating=false;this.queue('update','updateend');};if(this.hold)this.release=settle;else setTimeout(settle,1);}
    appendBuffer(){this.native++;this.run(()=>this.beforeUpdate?.());}
    remove(){this.run();}
    abort(){if(this.updating){this.updating=false;this.queue('abort','updateend');}}
    changeType(){if(this.updating)throw new Error('updating');}}
  class MediaSource extends EventTarget{addSourceBuffer(){return new SourceBuffer();}}
  const urls=new Map();let urlSerial=0;
  const URL={createObjectURL:object=>{const url='blob:page/'+(++urlSerial);urls.set(url,object);return url;},revokeObjectURL:url=>{urls.delete(url);}};
  const chrome={runtime:{id:'test',onMessage:{addListener:fn=>{runtimeListener=fn;}},sendMessage:async m=>{sent.push(m);if(m.kind==='chunk'&&hangChunk?.(m))return new Promise(()=>{});await new Promise(r=>setTimeout(r,2));if(m.kind==='chunk'&&failChunk?.(m))return {error:'녹화 세션 불일치.'};return {result:{}};}}};
  const context=vm.createContext({window,document,chrome,MediaSource,SourceBuffer,URL,Blob,EventTarget,Event,crypto,btoa,DataView,Uint8Array,ArrayBuffer,String,Promise,Date,console:{warn(){},error(){},log(){}},setTimeout:fastTimeout,clearTimeout});
  context.window.MediaSource=MediaSource;context.window.SourceBuffer=SourceBuffer;
  vm.runInContext(fs.readFileSync('capture.js','utf8'),context);
  vm.runInContext(fs.readFileSync('bridge.js','utf8'),context);
  const start=(id,group)=>runtimeListener({target:'bridge',kind:'start',session:{id},group},{},()=>{});
  const stop=()=>runtimeListener({target:'bridge',kind:'stop'},{},()=>{});
  const lastInventory=()=>sent.filter(m=>m.kind==='inventory').at(-1)?.groups||[];
  return {sent,docListeners,MediaSource,URL,start,stop,lastInventory,context};
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const box=(type,size)=>{const b=new Uint8Array(size);new DataView(b.buffer).setUint32(0,size);b.set([...type].map(c=>c.charCodeAt(0)),4);return b;};
const init=new Uint8Array([...box('ftyp',24),...box('moov',64)]);
(async()=>{
  // 1. A page-side failure of s1 while a multi-part chunk is in flight must not kill s2 started right after it.
  {const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/mp4; codecs="avc1.4d401f"');
    sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;
    p.start('s1',group);await wait(5);sb.appendBuffer(new Uint8Array(4*196608));await wait(3);
    for(const fn of p.docListeners.encrypted)fn();await wait(15);
    p.start('s2',group);await wait(5);sb.appendBuffer(new Uint8Array(1000));await wait(1200);
    const errors=p.sent.filter(m=>m.kind==='capture-error');
    assert.deepEqual(errors.map(m=>m.session),['s1'],'only s1 fails');
    assert(p.sent.some(m=>m.kind==='chunk'&&m.session==='s2'),'s2 chunks reach the extension');}
  // 2. A late extension-side failure of an s1 chunk after s2 started must not disconnect s2.
  {let failS1=true;const p=page({failChunk:m=>m.session==='s1'&&failS1});await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/mp4');
    sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;
    p.start('s1',group);await wait(5);p.stop();sb.appendBuffer(new Uint8Array(1000));
    p.start('s2',group);await wait(5);failS1=false;sb.appendBuffer(new Uint8Array(1000));await wait(1200);
    assert(!p.sent.some(m=>m.kind==='capture-error'&&m.session==='s2'),'s2 is not failed by an s1 transport error');
    assert(p.sent.some(m=>m.kind==='chunk'&&m.session==='s2'),'s2 keeps recording');}
  // 3. Closed MediaSources leave the inventory; more than 64 groups never freezes it.
  {const p=page();await wait(5);const all=[];
    for(let i=0;i<70;i++){const ms=new p.MediaSource();p.URL.createObjectURL(ms);const sb=ms.addSourceBuffer('video/mp4');sb.appendBuffer(init);all.push({ms,sb});await wait(1);}
    await wait(20);assert(p.lastInventory().length<=64&&p.lastInventory().length>0,'inventory is capped, not dropped');
    for(const {ms} of all.slice(0,65))ms.dispatchEvent(new Event('sourceclose'));await wait(20);
    assert.equal(p.lastInventory().length,5,'closed groups are forgotten');
    const closed=all[0].sb,before=closed.native;closed.appendBuffer(new Uint8Array(10));assert.equal(closed.native,before+1,'a buffer of a forgotten group still reaches the real appendBuffer');}
  // 4. A revoked video Blob leaves the inventory; the Blob path works without ReadableStream async iteration.
  {const p=page();await wait(5);const blob=new Blob([new Uint8Array(300000)],{type:'video/mp4'});const stream=blob.stream.bind(blob);
    blob.stream=()=>{const s=stream();s[Symbol.asyncIterator]=undefined;return s;};
    const url=p.URL.createObjectURL(blob);await wait(10);const group=p.lastInventory().find(g=>g.tracks[0]?.mime==='video/mp4').id;
    p.start('b1',group);await wait(200);assert(p.sent.some(m=>m.kind==='chunk'&&m.session==='b1'),'blob bytes are read with a stream reader');
    p.stop();await wait(50);p.URL.revokeObjectURL(url);await wait(10);
    assert(!p.lastInventory().some(g=>g.id===group),'a revoked blob group is dropped');}
  // 5. A Blob URL revoked while an element plays it stays recordable; Blob references are capped.
  {const elements=[];const p=page({elements});await wait(5);const blob=new Blob([new Uint8Array(1000)],{type:'video/mp4'});
    const url=p.URL.createObjectURL(blob);elements.push({src:url,currentSrc:url});await wait(10);const group=p.lastInventory().find(g=>g.tracks[0]?.mime==='video/mp4').id;
    p.URL.revokeObjectURL(url);await wait(10);assert(p.lastInventory().some(g=>g.id===group),'revoking the URL of a playing Blob keeps it');
    p.start('b2',group);await wait(200);assert(p.sent.some(m=>m.kind==='chunk'&&m.session==='b2'),'and it can still be recorded');
    const q=page();await wait(5);for(let i=0;i<6;i++){q.URL.createObjectURL(new Blob([new Uint8Array(10)],{type:'video/mp4'}));await wait(2);}await wait(10);
    assert.equal(q.lastInventory().length,4,'at most four video Blobs are held');}
  // 6. A part that is never acknowledged during the stop drain is reported, and the rest is still delivered.
  {let hung=0;const p=page({hangChunk:m=>m.session==='d1'&&m.data.length>1000&&!hung++});await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/mp4');
    sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;p.start('d1',group);await wait(5);
    sb.appendBuffer(new Uint8Array(3*196608));await wait(3);p.stop();await wait(1500);
    const chunks=p.sent.filter(m=>m.kind==='chunk'&&m.session==='d1');
    assert.equal(chunks.length,4,'init plus all three parts are sent even though one part is never acknowledged');
    assert(p.sent.some(m=>m.kind==='capture-error'&&m.session==='d1'),'the stop is reported as a failure');assert(!p.sent.some(m=>m.kind==='stopped'&&m.session==='d1'),'not as a clean stop');}
  // 7. Another player's init with an encryption box, or just the text "tenc", does not end this recording.
  {const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/mp4');sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;
    p.start('e1',group);await wait(5);const other=new p.MediaSource().addSourceBuffer('video/mp4');
    const text=new TextEncoder().encode('a sentence'),moov=new Uint8Array([...box('moov',8+16+text.length).subarray(0,8),...box('tenc',16),...text]);new DataView(moov.buffer).setUint32(0,moov.length);
    other.appendBuffer(new Uint8Array([...box('ftyp',24),...moov]));await wait(20);sb.appendBuffer(new Uint8Array(500));await wait(100);
    assert(!p.sent.some(m=>m.kind==='capture-error'&&m.session==='e1'),'other players cannot end the recording');assert(p.sent.some(m=>m.kind==='chunk'&&m.session==='e1'&&m.data.length>200));}
  // 8. A page restored by back/forward still holds an ended session; a new recording must take over, not be ignored.
  {const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/mp4');sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;
    p.start('f1',group);await wait(5);sb.appendBuffer(new Uint8Array(500));await wait(50);const before=p.sent.length;
    p.start('f2',group);await wait(5);sb.appendBuffer(new Uint8Array(500));await wait(300);
    const chunks=p.sent.slice(before).filter(m=>m.kind==='chunk');assert.deepEqual(chunks.map(m=>m.session),['f2','f2'],'init and data of the new session only');
    p.start('f2',group);await wait(5);sb.appendBuffer(new Uint8Array(500));await wait(50);assert.equal(p.sent.filter(m=>m.kind==='chunk'&&m.session==='f2').length,3,'a repeated start changes nothing');}
  // One file per init; every part carries the offset it was played with. stored() lists them as file:kind@offset.
  const kind=m=>Buffer.from(m.data,'base64').toString('latin1',4,8)==='ftyp'?'init':'data';
  const stored=(p,id)=>p.sent.filter(m=>m.kind==='chunk'&&m.session===id).map(m=>m.track.split('-')[1]+':'+kind(m)+'@'+m.offset);
  const player=async(type='video/mp4')=>{const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer(type);sb.timestampOffset=0;sb.appendBuffer(init);await wait(30);return {p,ms,sb,group:p.lastInventory()[0].id};};
  const media=()=>new Uint8Array(500);
  // 9. Offset changes, small or large, never split a file.
  {const {p,sb,group}=await player();p.start('o1',group);await wait(20);
    for(const offset of [10,10.06,40]){sb.timestampOffset=offset;sb.appendBuffer(media());await wait(20);}
    await wait(400);assert.deepEqual(stored(p,'o1'),['1:init@10','1:data@10','1:data@10.06','1:data@40']);}
  // 10. Audio cached before the recording keeps the offset each part was played with.
  {const {p,sb,group}=await player('audio/mp4');for(const offset of [5,5,30]){sb.timestampOffset=offset;sb.appendBuffer(media());await wait(20);}
    p.start('c1',group);await wait(400);assert.deepEqual(stored(p,'c1'),['1:init@5','1:data@5','1:data@5','1:data@30']);}
  // 11. The page prepares the next append in its own handlers, registered long before: a new offset at 'update', a new init at
  // 'updateend'. Neither may touch the data just played. In 'sequence' mode the browser sets the offset during the append.
  {const {p,sb,group}=await player();p.start('u1',group);await wait(20);const offsets=[10,20],appends=[init,media()];
    sb.addEventListener('update',()=>{if(offsets.length)sb.timestampOffset=offsets.shift();});
    sb.addEventListener('updateend',()=>{if(appends.length)sb.appendBuffer(appends.shift());});
    sb.appendBuffer(media());await wait(400);
    assert.deepEqual(stored(p,'u1'),['1:init@0','1:data@0','2:init@10','2:data@20']);
    const q=await player();q.sb.mode='sequence';q.p.start('q1',q.group);await wait(20);let browser=7;q.sb.beforeUpdate=()=>{q.sb.timestampOffset=browser;};
    q.sb.addEventListener('update',()=>{q.sb.timestampOffset=99;});q.sb.appendBuffer(media());await wait(300);assert.deepEqual(stored(q.p,'q1'),['1:init@7','1:data@7']);}
  // 12. changeType in the page's own handler neither loses the segment before it nor blocks the stop.
  {const {p,sb,group}=await player();p.start('t1',group);await wait(20);let first=true;sb.addEventListener('updateend',()=>{if(first){first=false;sb.changeType('video/webm');}});
    sb.appendBuffer(media());await wait(200);p.stop();await wait(300);assert.deepEqual(stored(p,'t1'),['1:init@0','1:data@0']);assert.deepEqual(sb.errors,[]);assert(p.sent.some(m=>m.kind==='stopped'&&m.session==='t1'));}
  // 13. An append still running when a new recording takes over belongs to that recording, and its file starts with the init.
  {const {p,sb,group}=await player();p.start('r1',group);await wait(20);sb.appendBuffer(media());await wait(100);sb.hold=true;sb.appendBuffer(media());p.start('r2',group);await wait(20);
    sb.hold=false;sb.release();await wait(50);sb.appendBuffer(media());await wait(400);assert.deepEqual(stored(p,'r2'),['1:init@0','1:data@0','1:data@0']);}
  // 14. The page starts the next append at 'update', before the previous 'updateend' arrives; each keeps its own offset. The
  // same holds after remove(), which reports with the same events.
  {const {p,sb,group}=await player();sb.mode='sequence';p.start('n1',group);await wait(20);const offsets=[4,8];sb.beforeUpdate=()=>{sb.timestampOffset=offsets.shift();};let next=true;
    sb.addEventListener('update',()=>{if(next){next=false;sb.appendBuffer(media());}});sb.appendBuffer(media());await wait(300);assert.deepEqual(stored(p,'n1'),['1:init@4','1:data@4','1:data@8']);
    const q=await player();q.sb.mode='sequence';q.p.start('n2',q.group);await wait(20);q.sb.beforeUpdate=()=>{q.sb.timestampOffset=6;};let once=true;
    q.sb.addEventListener('update',()=>{if(once){once=false;q.sb.appendBuffer(media());}});q.sb.remove();await wait(300);assert.deepEqual(stored(q.p,'n2'),['1:init@6','1:data@6']);assert.deepEqual([...sb.errors,...q.sb.errors],[]);}
  // 15. abort() and a new append right after it, as on a seek: only the aborted data is dropped, and an aborted init is not
  // taken for the one the player still uses.
  {const {p,sb,group}=await player();p.start('a1',group);await wait(20);sb.appendBuffer(media());await wait(50);
    sb.appendBuffer(media());sb.abort();sb.timestampOffset=3;sb.appendBuffer(init);await wait(50);sb.appendBuffer(media());await wait(50);
    sb.appendBuffer(init);sb.abort();sb.timestampOffset=5;sb.appendBuffer(media());await wait(50);p.stop();await wait(300);
    assert.deepEqual(stored(p,'a1'),['1:init@0','1:data@0','2:init@3','2:data@3','2:data@5']);assert(p.sent.some(m=>m.kind==='stopped'&&m.session==='a1'),'nothing is left waiting');}
  // 16. The same MediaSource opened again is a new playback: the running recording follows it, in a group of its own.
  {const {p,ms,sb,group}=await player();p.start('g1',group);await wait(20);sb.appendBuffer(media());await wait(50);ms.dispatchEvent(new Event('sourceclose'));
    const again=ms.addSourceBuffer('video/mp4');again.appendBuffer(init);await wait(20);again.appendBuffer(media());await wait(300);
    const chunks=p.sent.filter(m=>m.kind==='chunk'&&m.session==='g1');assert.deepEqual(chunks.map(kind),['init','data','init','data']);
    assert.equal(new Set(chunks.map(m=>m.group)).size,2,'each playback has its own group');assert.equal(p.lastInventory().length,1,'the closed one is gone');}
  const waitForChunks=async(p,id,n)=>{
    const deadline=Date.now()+2000;
    while(bytesOf(p,id).length<n&&Date.now()<deadline)await wait(10);
  };
  // 18. An init in pieces is stored once, whole, in MP4 and WebM.
  const text=m=>Buffer.from(m.data,'base64').toString('hex'),bytesOf=(p,id)=>p.sent.filter(m=>m.kind==='chunk'&&m.session===id).map(m=>[m.track.split('-')[1],text(m)]),hex=b=>Buffer.from(b).toString('hex');
  const segment=size=>new Uint8Array([...box('moof',16),...box('mdat',size)]);
  const webm=new Uint8Array([0x1a,0x45,0xdf,0xa3,0x84,1,2,3,4,0x18,0x53,0x80,0x67,0xff,0x16,0x54,0xae,0x6b,0x88,1,2,3,4,5,6,7,8]),cluster=new Uint8Array([0x1f,0x43,0xb6,0x75,0x84,9,9,9,9]);
  for(const [type,whole,data] of [['video/mp4',init,segment(40)],['video/webm',webm,cluster]])for(const live of [true,false]){
    const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer(type);sb.appendBuffer(new Uint8Array());await wait(10);const group=p.lastInventory()[0].id;if(live)p.start('p1',group);await wait(5);
    for(const [from,to] of [[0,2],[2,12],[12,20],[20,whole.length]]){sb.appendBuffer(whole.slice(from,to));await wait(10);}if(!live)p.start('p1',group);await wait(5);sb.appendBuffer(data);await waitForChunks(p,'p1',2);
    assert.equal(bytesOf(p,'p1').map(([,b])=>b).join(''),hex(whole)+hex(data),type+(live?' live':' before the recording'));}
  for(const n of [2,3]){
    const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/webm');
    sb.appendBuffer(joinBytes(webm,cluster.slice(0,n)));await wait(30);p.start('split',p.lastInventory()[0].id);await wait(20);
    sb.appendBuffer(joinBytes(cluster.slice(n),cluster));await waitForChunks(p,'split',2);
    assert.equal(bytesOf(p,'split').map(([,b])=>b).join(''),hex(webm)+hex(cluster).repeat(2));
    function joinBytes(a,b){return new Uint8Array([...a,...b]);}
  }
  // 19. A segment given up on a seek ends its file; the next one goes to a new file with the same init. A whole one does not.
  {const {p,sb,group}=await player();p.start('x1',group);await wait(20);const one=segment(100),two=segment(60);const put=async b=>{sb.appendBuffer(b);await wait(10);};
    await put(one);sb.abort();await put(two);await put(one.slice(0,50));sb.appendBuffer(one.slice(50,70));sb.abort();await put(two);await waitForChunks(p,'x1',6);
    assert.deepEqual(bytesOf(p,'x1'),[['1',hex(init)],['1',hex(one)],['1',hex(two)],['1',hex(one.slice(0,50))],['2',hex(init)],['2',hex(two)]]);}
  // 20. A recording that starts inside a segment begins with the next one.
  {const {p,sb,group}=await player(),one=segment(100),two=segment(60);sb.appendBuffer(one.slice(0,50));await wait(10);p.start('y1',group);await wait(10);
    sb.appendBuffer(one.slice(50,90));await wait(10);sb.appendBuffer(new Uint8Array([...one.slice(90),...two]));await waitForChunks(p,'y1',2);assert.deepEqual(bytesOf(p,'y1'),[['1',hex(init)],['1',hex(two)]]);}
  // 21. A SourceBuffer that replaces a removed one continues its track; one added next to it does not.
  {const p=page();await wait(5);const ms=new p.MediaSource();ms.sourceBuffers=[];const add=()=>{const sb=ms.addSourceBuffer('audio/mp4');ms.sourceBuffers.push(sb);return sb;};
    const put=async sb=>{sb.appendBuffer(init);await wait(10);sb.appendBuffer(segment(40));await wait(10);};const a=add();await wait(10);p.start('z1',p.lastInventory()[0].id);await wait(10);await put(a);const b=add();await put(b);
    ms.sourceBuffers.splice(0,1);await put(add());await waitForChunks(p,'z1',6);const names=[...new Set(p.sent.filter(m=>m.kind==='chunk').map(m=>m.track))].map(n=>n.split('-'));
    assert.equal(names.length,3);assert.equal(names[0][0],names[2][0]);assert.notEqual(names[0][1],names[2][1]);assert.notEqual(names[0][0],names[1][0]);}
  // 17. A MediaSource that was closed and opened again during a recording can be recorded again.
  {const {p,ms,sb,group}=await player();p.start('m1',group);await wait(20);sb.appendBuffer(media());await wait(100);ms.dispatchEvent(new Event('sourceclose'));
    const again=ms.addSourceBuffer('video/mp4');again.appendBuffer(init);await wait(50);p.start('m2',p.lastInventory()[0].id);await wait(20);again.appendBuffer(media());await wait(400);
    assert(!p.sent.some(m=>m.kind==='capture-error'&&m.session==='m2'));assert.deepEqual(stored(p,'m2').map(s=>s.split('@')[0]),['1:init','1:data']);}
  console.log('PASS: a stale session gives way to a new recording, running appends included; parts keep their timestampOffset, init and version whatever the page does in its own handlers, when it appends early or aborts; reopened MediaSources record again, as a new group');
  console.log('PASS: page-side failure ends only its session, stale transport errors spare the next session, closed/revoked groups are dropped, inventory capped at 64, blob path without async iteration, playing revoked Blobs kept, Blob cap, drain failures reported with the rest delivered, other players cannot end a recording');
})().catch(error=>{console.error(error);process.exitCode=1;});
