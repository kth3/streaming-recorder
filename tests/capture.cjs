// Loads the real capture.js and bridge.js into one mock page (shared window, MAIN and ISOLATED worlds merged).
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
function page({failChunk,hangChunk,elements=[],maxSplits=200}={}){
  const listeners=new Set(),docListeners={},sent=[];let runtimeListener;
  // The 30 s ack timeout becomes 300 ms (well above mock latency), so a chunk left waiting for an ack shows up within the test.
  const fastTimeout=(fn,ms,...a)=>setTimeout(fn,Math.max(0,(ms||0)/100),...a);
  const window={addEventListener:(t,fn)=>{if(t==='message')listeners.add(fn);},removeEventListener:(t,fn)=>{if(t==='message')listeners.delete(fn);},
    postMessage:data=>{const event={source:window,data:structuredClone(data)};setTimeout(()=>{for(const fn of [...listeners])fn(event);},0);}};
  const document={addEventListener:(t,fn)=>{(docListeners[t]??=[]).push(fn);},querySelectorAll:()=>elements};
  class SourceBuffer{constructor(){this.l={};this.native=0;}addEventListener(t,fn){(this.l[t]??=[]).push(fn);}removeEventListener(t,fn){this.l[t]=(this.l[t]||[]).filter(f=>f!==fn);}
    appendBuffer(){this.native++;setTimeout(()=>{const fns=this.l.updateend||[];this.l.updateend=[];for(const f of fns)f();},1);}}
  class MediaSource extends EventTarget{addSourceBuffer(){return new SourceBuffer();}}
  const urls=new Map();let urlSerial=0;
  const URL={createObjectURL:object=>{const url='blob:page/'+(++urlSerial);urls.set(url,object);return url;},revokeObjectURL:url=>{urls.delete(url);}};
  const chrome={runtime:{id:'test',onMessage:{addListener:fn=>{runtimeListener=fn;}},sendMessage:async m=>{sent.push(m);if(m.kind==='chunk'&&hangChunk?.(m))return new Promise(()=>{});await new Promise(r=>setTimeout(r,2));if(m.kind==='chunk'&&failChunk?.(m))return {error:'녹화 세션 불일치.'};return {result:{}};}}};
  const context=vm.createContext({window,document,chrome,MediaSource,SourceBuffer,URL,Blob,EventTarget,Event,crypto,btoa,DataView,Uint8Array,ArrayBuffer,String,Promise,Date,console:{warn(){},error(){},log(){}},setTimeout:fastTimeout,clearTimeout});
  context.window.MediaSource=MediaSource;context.window.SourceBuffer=SourceBuffer;
  const source=fs.readFileSync('capture.js','utf8');assert(source.includes('maxSplits=200'));
  vm.runInContext(source.replace('maxSplits=200','maxSplits='+maxSplits),context);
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
  // 9. A changed timestampOffset starts a new file with its own init; jitter does not, and constant changes stop splitting.
  {const p=page({maxSplits:3});await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('video/mp4');sb.timestampOffset=0;sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;
    p.start('o1',group);await wait(5);const feed=async(offset,bytes=new Uint8Array(500))=>{sb.timestampOffset=offset;sb.appendBuffer(bytes);await wait(8);};
    const files=()=>{const found=new Map();for(const m of p.sent)if(m.kind==='chunk'&&m.session==='o1')found.set(m.track.split('-')[1],[...(found.get(m.track.split('-')[1])||[]),m.offset]);return [...found];};
    await feed(10);await feed(10.02);await feed(40);await wait(400);
    assert.deepEqual(files(),[['0',[10,10,10]],['1',[40,40]]],'init plus data per file, each with one offset');
    // An init segment appended before the offset is set belongs to the data that follows it.
    await feed(40,init);await feed(70);await wait(300);assert.deepEqual(files().at(-1),['2',[0,70]]);assert.equal(files().length,3);
    for(let i=0;i<6;i++)await feed(100+i*2);await wait(600);
    // The init already made one new file, so 1 earlier split and 2 more reach the cap of 3; everything after stays in the last file.
    assert.deepEqual(files().slice(3),[['3',[100,100]],['4',[102,102,102,102,102,102]]],'splitting is capped and nothing is lost');assert(!p.sent.some(m=>m.kind==='capture-error'));}
  // 10. Audio cached before the recording keeps the offset each part was played with.
  {const p=page();await wait(5);const ms=new p.MediaSource(),sb=ms.addSourceBuffer('audio/mp4');sb.appendBuffer(init);await wait(10);const group=p.lastInventory()[0].id;
    for(const offset of [5,5,30]){sb.timestampOffset=offset;sb.appendBuffer(new Uint8Array(300));await wait(10);}
    p.start('c1',group);await wait(400);assert.deepEqual(p.sent.filter(m=>m.kind==='chunk').map(m=>[m.track.split('-')[1],m.offset]),[['0',5],['0',5],['0',5],['1',30],['1',30]]);}
  console.log('PASS: a stale session gives way to a new recording; timestampOffset changes split files, with jitter, late offsets, a cap and cached audio covered');
  console.log('PASS: page-side failure ends only its session, stale transport errors spare the next session, closed/revoked groups are dropped, inventory capped at 64, blob path without async iteration, playing revoked Blobs kept, Blob cap, drain failures reported with the rest delivered, other players cannot end a recording');
})().catch(error=>{console.error(error);process.exitCode=1;});
