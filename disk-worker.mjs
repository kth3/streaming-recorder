import {remux} from './mux.mjs';
import {recordingName} from './filename.mjs';
import {inventory,cleanupSaved} from './storage-cleanup.mjs';
let root,folder,record,progress=null,handles=new Map(),lastJournalAt=0,lastJournalBytes=0;
// Rewriting a file empties it first, and on a full disk the new text may not fit. The copy that is not needed is written first:
// the spare one, or state.json itself when an earlier write left it cut off. So one of the two is always complete.
async function writeState(targetFolder,targetRecord) {
  const text=JSON.stringify(targetRecord),names=['state.next.json','state.json'];
  try{JSON.parse(await (await (await targetFolder.getFileHandle('state.json')).getFile()).text());}catch{names.reverse();}
  for(const name of names)await rewrite(targetFolder,name,text);
}
async function readState(target) {
  const read=async name=>(await (await target.getFileHandle(name)).getFile()).text();
  for(const name of ['state.json','state.next.json'])try{return JSON.parse(await read(name));}catch{}
  return JSON.parse((await read('failures.jsonl')).trim().split('\n').at(-1));
}
async function rewrite(targetFolder,name,text) {
  const file=await targetFolder.getFileHandle(name,{create:true}),h=await file.createSyncAccessHandle(),bytes=new TextEncoder().encode(text);
  try{h.truncate(0);let offset=0;while(offset<bytes.length){const count=h.write(bytes.subarray(offset),{at:offset});if(!count)throw new Error('상태 쓰기 중단.');offset+=count;}h.flush();}finally{h.close();}
  if(await (await file.getFile()).text()!==text)throw new Error('녹화 상태 저장 확인 실패.');
}
async function journal() {
  if(record.status==='terminal_failure'){
    const failure=await folder.getFileHandle('failures.jsonl',{create:true}),previous=await (await failure.getFile()).text(),line=JSON.stringify(record)+'\n',handle=await failure.createSyncAccessHandle(),bytes=new TextEncoder().encode(line),position=new TextEncoder().encode(previous).length;
    try{let offset=0;while(offset<bytes.length){const count=handle.write(bytes.subarray(offset),{at:position+offset});if(!count)throw new Error('실패 기록 쓰기 중단.');offset+=count;}handle.flush();}finally{handle.close();}
    if(await (await failure.getFile()).text()!==previous+line)throw new Error('실패 기록 저장 확인 실패.');
  }
  await writeState(folder,record);lastJournalAt=Date.now();lastJournalBytes=record.bytes;
}
// Every handle leaves the list even when flushing or closing it fails: a closed handle left behind would fail every later
// recovery, recording and deletion until the extension restarts.
async function closeHandles(){
  let failure;
  for(const [name,h] of [...handles]){handles.delete(name);try{h.flush();}catch(error){failure??=error;}try{h.close();}catch(error){failure??=error;}}
  if(failure)throw failure;
}
// A failed record is still journaled when one of its files cannot be closed cleanly.
async function closeFailed(){try{await closeHandles();}catch(error){record.error+=' / 파일 닫기 실패: '+error.message;}}
async function refreshByteCounts() {
  // Up to 1.0.9 a track was listed even when its file could not be created (full disk); such an entry holds nothing and must not
  // block saving the others. Any other missing file is lost data and is reported.
  const size=async track=>{try{return (await (await folder.getFileHandle(track.file)).getFile()).size;}catch(error){if(error?.name==='NotFoundError'&&!track.offsets&&!track.bytes)return 0;throw error;}};
  let bytes=0;for(const track of Object.values(record.tracks)){track.bytes=await size(track);bytes+=track.bytes;}record.bytes=bytes;
}
// Before switching sessions, journal a still-recording record as failed so its files are unlocked and recoverable.
async function retire(nextId) {
  if(record&&record.id!==nextId&&record.status==='recording'){record.status='terminal_failure';record.error='다른 세션 처리로 녹화가 중단됨.';await closeFailed();await journal();}
  else await closeHandles();
}
async function load(id) {
  await retire(id);
  const target=await root.getDirectoryHandle(id),loaded=await readState(target);
  if(loaded?.id!==id)throw new Error('복구 대상 세션 불일치.');
  folder=target;record=loaded;
}
const messageTarget=m=>m.kind==='chunk'?m.session:m.kind==='start'?m.session?.id:m.id;
async function operate(m) {
  root??=await navigator.storage.getDirectory();
  if(m.kind==='storage-list')return inventory(root);
  if(m.kind==='cleanup'){
    if(handles.size)throw new Error('녹화 데이터를 기록하는 중에는 정리할 수 없음.');
    const result=await cleanupSaved(root,m.id,{activeId:m.activeId,manual:m.manual===true});
    if(record?.id===m.id){record=null;folder=null;}
    return result;
  }
  if(m.kind==='start') {
    await retire(m.session.id);
    folder=await root.getDirectoryHandle(m.session.id,{create:true});record={id:m.session.id,title:m.session.title||'',status:'recording',createdAt:m.session.createdAt||new Date().toISOString(),lastChunkAt:Date.now(),bytes:0,tracks:{},outputs:[]};await journal();return record;
  }
  if(m.kind==='mark-saved') {
    const targetFolder=await root.getDirectoryHandle(m.id),saved=await readState(targetFolder);
    if(saved.id!==m.id)throw new Error('저장 상태의 세션 ID가 일치하지 않음.');
    if(['recording','stopping','finalizing','merging','saving'].includes(saved.status)||record?.id===m.id&&['recording','stopping','finalizing','merging','saving'].includes(record.status))throw new Error('진행 중인 녹화는 저장 완료 처리할 수 없음.');
    const next={...saved,status:'saved',savedAt:new Date().toISOString()};await writeState(targetFolder,next);
    if(record?.id===m.id)Object.assign(record,next);
    return next;
  }
  if(m.kind==='chunk') {
    // A chunk queued behind finish (stop timeout, tab events) arrives too late to include; it must not fail the merged record.
    if(record?.id===m.session&&['finalizing','ready','saved'].includes(record.status))return {bytes:record.bytes,ignored:true};
    if(record?.id!==m.session||record.status!=='recording')throw new Error('녹화 세션이 활성 상태가 아님.');
    let track=record.tracks[m.track],newTrack=false;
    if(!track){newTrack=true;const added={file:m.track+'.media',mime:m.mime,group:m.group,offsets:[],bytes:0},f=await folder.getFileHandle(added.file,{create:true});handles.set(m.track,await f.createSyncAccessHandle());track=record.tracks[m.track]=added;}
    // SourceBuffer.timestampOffset as [file position, seconds], one entry per change; the merge adds it to the timestamps.
    const moved=Number.isFinite(m.offset)&&m.offset!==track.offsets.at(-1)?.[1];if(moved)track.offsets.push([track.bytes,m.offset]);
    // Written down before the data: when the disk is full, no data is left whose track or offset is unknown.
    if(newTrack||moved)await journal();
    const bytes=new Uint8Array(m.bytes),h=handles.get(m.track);let written=0;
    while(written<bytes.length){const count=h.write(bytes.subarray(written),{at:track.bytes+written});if(!count)throw new Error('디스크 쓰기가 진행되지 않음.');written+=count;}
    h.flush();track.bytes+=written;record.bytes+=written;record.lastChunkAt=Date.now();
    if(Date.now()-lastJournalAt>=2000||record.bytes-lastJournalBytes>=16*1024*1024)await journal();return {bytes:record.bytes};
  }
  if(m.kind==='fail'){if(record?.id!==m.id)await load(m.id);record.status='terminal_failure';record.error=m.message;await closeFailed();await journal();return record;}
  // finish falls back to the on-disk state when this worker lost the session (e.g. offscreen document recreated).
  if(m.kind==='recover'||(m.kind==='finish'&&record?.id!==m.id))await load(m.id);
  if(m.kind==='finish'||m.kind==='recover') {
    await closeHandles();await refreshByteCounts();record.status='finalizing';delete record.error;await journal();
    const blobs=[],groups=[],offsets=[];for(const t of Object.values(record.tracks))if(t.bytes){blobs.push(await (await folder.getFileHandle(t.file)).getFile());groups.push(t.group);offsets.push(t.offsets||(t.offset?[[0,t.offset]]:[]));}
    const merging=record.id;progress={id:merging,phase:'scan',ratio:0};
    try{record.outputs=await remux(blobs,async(index,format)=>{
      const name=recordingName(record.title,record.createdAt,index,format);
      const f=await folder.getFileHandle(name,{create:true}),h=await f.createSyncAccessHandle();h.truncate(0);handles.set('output:'+name,h);
      return {name,stream:new WritableStream({write(chunk){let offset=0;while(offset<chunk.data.length){const count=h.write(chunk.data.subarray(offset),{at:chunk.position+offset});if(!count)throw new Error('디스크 쓰기 중단.');offset+=count;}h.flush();},close(){h.flush();h.close();handles.delete('output:'+name);},abort(){h.close();handles.delete('output:'+name);}})};
    },groups,ratio=>{progress={id:merging,phase:'merge',ratio};},offsets);}
    finally{progress=null;}
    record.status='ready';await journal();return record;
  }
  if(m.kind==='current')return current();
  throw new Error('알 수 없는 저장 명령.');
}
// Progress lives only in memory; it is never journaled.
function current(){return record?{...record,...(progress?.id===record.id?{progress:{phase:progress.phase,ratio:progress.ratio}}:{})}:null;}
let queue=Promise.resolve();
onmessage=event=>{
  const m=event.data;
  // Status reads must not wait behind a merge that can take minutes.
  if(m.kind==='current'){postMessage({id:m.request,result:current()});return;}
  queue=queue.then(async()=>{
    try{postMessage({id:m.request,result:await operate(m)});}
    catch(error){
      // A full disk surfaces as QuotaExceededError; say so plainly, since free space cannot be read in advance.
      const message=(error?.name==='QuotaExceededError'?'디스크 공간 부족. 공간을 비운 뒤 재저장 가능: ':'')+error.message;
      let journalError;try{if(record&&record.id===messageTarget(m)&&['recording','finalizing'].includes(record.status)&&!['storage-list','cleanup','mark-saved','current'].includes(m.kind)){record.status='terminal_failure';record.error=message;await closeFailed();await journal();}}catch(e){journalError=e.message;}
      postMessage({id:m.request,error:message+(journalError?' / 상태 저장 실패: '+journalError:'')});}
  });
};
