const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
(async()=>{
  const listeners=new Set(),posted=[],sent=[];let runtimeListener,chunkFailure=true;
  const window={addEventListener:(type,fn)=>{if(type==='message')listeners.add(fn);},removeEventListener:(type,fn)=>{if(type==='message')listeners.delete(fn);},
    postMessage:data=>{posted.push(data);const event={source:window,data:structuredClone(data)};setTimeout(()=>{for(const fn of [...listeners])fn(event);},0);}};
  const chrome={runtime:{onMessage:{addListener:fn=>{runtimeListener=fn;}},sendMessage:async m=>{sent.push(m);if(m.kind==='chunk'&&chunkFailure){chunkFailure=false;return {error:'disk broke'};}return {result:{}};}}};
  const context=vm.createContext({window,chrome,console:{warn(){},error(){},log(){}},setTimeout});
  vm.runInContext(fs.readFileSync('bridge.js','utf8'),context);
  const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
  const capture=m=>window.postMessage({channel:'local-media-recorder',direction:'capture',...m});
  const start=id=>runtimeListener({target:'bridge',kind:'start',session:{id}},{},()=>{});
  await settle();
  start('s1');capture({kind:'chunk',session:{id:'s1'},id:'a',track:'1-0',group:'1',mime:'video/mp4',data:'AA=='});await settle();
  assert(sent.some(m=>m.kind==='capture-error'&&m.session==='s1'),'failed chunk reports the session failure');
  assert(posted.some(m=>m.kind==='disconnect'),'capture is told to stop the failed session');
  start('s2');capture({kind:'chunk',session:{id:'s2'},id:'b',track:'1-0',group:'1',mime:'video/mp4',data:'AA=='});await settle();
  assert(sent.some(m=>m.kind==='chunk'&&m.session==='s2'),'next session chunks must still reach the extension after a transport failure');
  assert(posted.some(m=>m.kind==='ack'&&m.id==='b'&&!m.error));
  capture({kind:'stopped',session:{id:'s2'}});await settle();assert(sent.some(m=>m.kind==='stopped'&&m.session==='s2'));
  console.log('PASS: bridge keeps forwarding after a transport failure; stopped reaches the extension');
})().catch(error=>{console.error(error);process.exitCode=1;});
