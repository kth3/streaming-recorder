import {preference} from './db.js';
import {exportName,fallbackName} from './filename.mjs';
const worker=new Worker('disk-worker.mjs',{type:'module'}),waiting=new Map(),urls=new Map(),progress=new Map();
worker.onmessage=({data})=>{const entry=waiting.get(data.id);if(entry){waiting.delete(data.id);data.error?entry.reject(new Error(data.error)):entry.resolve(data.result);}};
worker.onerror=event=>{for(const entry of waiting.values())entry.reject(new Error(event.message));waiting.clear();};
function disk(m){return new Promise((resolve,reject)=>{const request=crypto.randomUUID();waiting.set(request,{resolve,reject});worker.postMessage({...m,request},m.bytes?[m.bytes]:[]);});}
// Chrome refuses some names with "Invalid filename" (downloads) or a TypeError (folders); those get one retry under a plain name.
const nameRefused=error=>error?.name==='TypeError'||/invalid filename|not allowed/i.test(String(error?.message||error));
async function sameFile(destination,name,size){try{return (await (await destination.getFileHandle(name)).getFile()).size===size;}catch{return false;}}
// A fresh empty file left by a failed copy is removed; nothing with data is ever deleted.
async function copyToFolder(destination,file,wanted,report) {
  let name=wanted,index=1;
  while(true){try{await destination.getFileHandle(name);name=wanted.replace(/\.(mp4|mkv)$/i,'-'+index+++'.$1');}catch(error){if(error.name==='NotFoundError')break;throw error;}}
  let saved;
  try{
    saved=await destination.getFileHandle(name,{create:true});const writable=await saved.createWritable();let done=0;
    await file.stream().pipeThrough(new TransformStream({transform(chunk,controller){done+=chunk.byteLength;report(done);controller.enqueue(chunk);}})).pipeTo(writable);
    if((await saved.getFile()).size!==file.size)throw new Error('저장 파일 크기 확인 실패.');
    return name;
  }catch(error){
    if(saved)try{if((await saved.getFile()).size===0)await destination.removeEntry(name);}catch{}
    throw error;
  }
}
async function download(file,name) {
  const url=URL.createObjectURL(file),response=await chrome.runtime.sendMessage({target:'background',kind:'download',url,name});
  if(response?.error){URL.revokeObjectURL(url);throw new Error(response.error);}
  urls.set(response.result.id,url);return response.result.id;
}
// A retry reuses parts an earlier attempt already saved intact in the chosen folder (same source, same size) instead of
// duplicating them. Downloads are never reused: chrome.downloads 'exists' is refreshed lazily, so a deleted file can still
// look present, and a fresh download is cheap next to the merge before it.
async function exportRecord(record,job) {
  const root=await navigator.storage.getDirectory(),folder=await root.getDirectoryHandle(record.id),destination=await preference(),exports=[];
  const permitted=destination&&await destination.queryPermission({mode:'readwrite'})==='granted';
  if(destination&&!permitted){const error=new Error('지정 폴더 권한 필요.');error.code='FOLDER_PERMISSION_REQUIRED';throw error;}
  const files=[];for(const output of record.outputs)files.push(await (await folder.getFileHandle(output.name)).getFile());
  const total=files.reduce((sum,file)=>sum+file.size,0)||1;let base=0;
  const report=done=>{if(job)progress.set(job,{phase:'export',ratio:Math.min(1,(base+done)/total)});};
  try{
    for(const [index,output] of record.outputs.entries()) {
      const file=files[index],wanted=exportName(output.name);
      if(permitted) {
        const prior=record.priorExports?.find(e=>e.custom&&(e.source??e.name)===output.name);
        if(prior&&await sameFile(destination,prior.name,file.size))exports.push({...prior,source:output.name});
        else{let name;try{name=await copyToFolder(destination,file,wanted,report);}catch(error){if(!nameRefused(error))throw error;name=await copyToFolder(destination,file,fallbackName(output.name),report);}
          exports.push({name,custom:true,size:file.size,source:output.name});}
      } else {
        let name=wanted,id;try{id=await download(file,name);}catch(error){if(!nameRefused(error))throw error;name=fallbackName(output.name);id=await download(file,name);}
        exports.push({name,id,size:file.size,source:output.name});
      }
      base+=file.size;report(0);
    }
  }catch(error){error.exports=exports;throw error;}
  return {...record,exports};
}
// atob gives one char per byte; a plain loop is far faster than Uint8Array.from with a mapping callback on 192 KiB chunks.
function decode(text){const binary=atob(text),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);return bytes;}
// Long jobs are answered immediately and reported later, so the service worker never waits on one request for a whole merge.
// Messages from this document also keep the service worker's idle timer reset while a job runs.
// A job stays listed until its result is delivered (or delivery gives up), so the service worker can tell a lost job from a running one.
const activeJobs=new Set();let heartbeat=null;
async function deliver(message){
  for(let attempt=0;;attempt++){
    try{const response=await chrome.runtime.sendMessage({target:'background',...message});if(response?.error)throw new Error(response.error);return;}
    catch(error){if(attempt>=4){console.error('저장 작업 결과 전달 실패: '+error.message);return;}await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));}
  }
}
function startJob(m){
  activeJobs.add(m.job);heartbeat??=setInterval(()=>{chrome.runtime.sendMessage({target:'background',kind:'disk-heartbeat'}).catch(()=>{});},20000);
  (async()=>m.kind==='export'?exportRecord(m.record,m.job):disk(m))()
    .then(result=>({result}),error=>({error:error.message,code:error.code,...(error.exports?.length?{exports:error.exports}:{})}))
    .then(outcome=>{progress.delete(m.job);return deliver({kind:'disk-result',job:m.job,op:m.kind,id:m.kind==='export'?m.record?.id:m.id,...outcome});})
    .finally(()=>{activeJobs.delete(m.job);if(!activeJobs.size){clearInterval(heartbeat);heartbeat=null;}});
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if(m.target!=='offscreen')return;
  if(m.job&&['finish','recover','export'].includes(m.kind)){startJob(m);reply({result:{accepted:true}});return;}
  if(m.kind==='jobs'){reply({result:{jobs:[...activeJobs],progress:Object.fromEntries(progress)}});return;}
  (async()=>{
    if(m.kind==='chunk')return disk({...m,bytes:decode(m.data).buffer});
    if(m.kind==='export')return exportRecord(m.record);
    if(m.kind==='release'){const url=urls.get(m.id);if(url){URL.revokeObjectURL(url);urls.delete(m.id);}return {};}
    return disk(m);
  })().then(result=>reply({result})).catch(error=>reply({error:error.message,code:error.code}));return true;
});
