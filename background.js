let opening;const finishing=new Map();let diagnosticQueue=Promise.resolve();
const idleAlarm='recording-idle',stopAlarm='recording-stop',lateChunkLogged=new Set();let sourcesQueue=Promise.resolve();
let savedQueue=Promise.resolve();
const storageBusy=record=>['recording','stopping','finalizing','saving','awaiting_permission'].includes(record?.status);let cleaning=Promise.resolve(),cleanupTasks=0;
function cleanStored(id){cleanupTasks++;const task=cleaning.then(async()=>{
  const {recording}=await chrome.storage.local.get('recording');if(storageBusy(recording))throw new Error('녹화 또는 저장 중에는 정리할 수 없음.');
  if(recording?.id===id&&recording.cleanupStatus==='complete')return {id,alreadyRemoved:true,bytes:0};
  try{
    const latest=(await chrome.storage.local.get('recording')).recording;if(storageBusy(latest))throw new Error('녹화가 시작되어 정리를 중단함.');
    await diagnostic({status:'pending',operation:'storage_cleanup',id});
    const result=await disk({kind:'cleanup',id,manual:true,activeId:storageBusy(latest)?latest.id:undefined});
    const current=(await chrome.storage.local.get('recording')).recording;if(current?.id===id)await status({...current,cleanupStatus:'complete',cleanupBytes:result.bytes,cleanupError:undefined});
    const {lastSaveFailure}=await chrome.storage.local.get('lastSaveFailure');if(lastSaveFailure?.id===id){const deletedAt=new Date().toISOString();await chrome.storage.local.set({lastSaveFailure:{...lastSaveFailure,deletedAt}});if((await chrome.storage.local.get('lastSaveFailure')).lastSaveFailure?.deletedAt!==deletedAt)throw new Error('삭제 상태 저장 확인 실패.');}
    await diagnostic({status:'complete',operation:'storage_cleanup',id,bytes:result.bytes});return result;
  }catch(error){const current=(await chrome.storage.local.get('recording')).recording;if(current?.id===id)await status({...current,cleanupStatus:'terminal_failure',cleanupError:errorText(error)});await diagnostic({status:'terminal_failure',operation:'storage_cleanup',id,error:errorText(error)});throw error;}
}).finally(()=>{cleanupTasks--;});cleaning=task.catch(()=>{});return task;}
// Legacy stored settings may still carry a shutdown flag from 1.0.6-1.0.8; it is ignored.
function options(value={}){const idleMinutes=Number(value.idleMinutes??0);if(!Number.isInteger(idleMinutes)||idleMinutes<0||idleMinutes>1440)throw new Error('자동 저장 시간은 0~1440분 정수여야 함.');return {idleMinutes};}
async function stopRecording(record,reason){
  if(record?.status!=='recording')return;
  await status({...record,status:'stopping',endReason:reason,stoppingAt:Date.now()});
  await chrome.alarms.clear(idleAlarm);
  // The page normally answers with 'stopped'; this alarm is the fallback when it never does.
  await chrome.alarms.create(stopAlarm,{periodInMinutes:1});
  try{const response=await chrome.tabs.sendMessage(record.tabId,{target:'bridge',kind:'stop'},{frameId:record.frameId});if(response?.error)throw new Error(response.error);}catch{await finish(record,reason);}
}
// The page drains queued chunks before confirming the stop; past this grace the chunks already on disk are merged.
const stopGraceMs=2*60000;
function stopTimedOut(recording,now){
  // A missing or invalid timestamp (state from an older version) must not leave the session waiting forever.
  if(!Number.isFinite(recording.stoppingAt))return true;
  return now-recording.stoppingAt>=stopGraceMs;
}
async function checkStop(){
  const {recording}=await chrome.storage.local.get('recording');
  if(recording?.status!=='stopping'){await chrome.alarms.clear(stopAlarm);return;}
  if(!stopTimedOut(recording,Date.now()))return;
  await diagnostic({status:'error',operation:'stop_timeout',id:recording.id,endReason:recording.endReason});
  await finish(recording,recording.endReason||'stop_button');
}
// Marks the active recording failed even when the worker cannot record it, keeping both errors.
async function failActive(recording,reason){
  let message=errorText(reason);
  try{await disk({kind:'fail',id:recording.id,message});}catch(error){message+=' / 내부 실패 기록 실패: '+errorText(error);}
  await chrome.alarms.clear(idleAlarm);
  await status({...recording,status:'terminal_failure',error:message});
}
async function lateChunk(recording){if(lateChunkLogged.has(recording.id))return;lateChunkLogged.add(recording.id);await diagnostic({status:'ignored',operation:'late_chunk',id:recording.id,recordingStatus:recording.status});}
function updateSources(change){const task=sourcesQueue.then(async()=>{const {sources={}}=await chrome.storage.session.get('sources');change(sources);await chrome.storage.session.set({sources});});sourcesQueue=task.catch(()=>{});return task;}
async function checkIdle(){
  const {recording}=await chrome.storage.local.get('recording');
  if(recording?.status!=='recording'||!recording.automation?.idleMinutes){await chrome.alarms.clear(idleAlarm);return;}
  const current=await disk({kind:'current'});
  if(current?.id!==recording.id||!Number.isFinite(current.lastChunkAt))throw new Error('자동 저장 대상 세션 또는 마지막 수신 시각을 확인할 수 없음.');
  if(Date.now()-current.lastChunkAt>=recording.automation.idleMinutes*60000)await stopRecording(recording,'idle_timeout');
}
chrome.alarms.onAlarm.addListener(alarm=>{
  // An unverifiable idle check stops and saves normally instead of leaving the page capturing into a failed session.
  if(alarm.name===idleAlarm)return checkIdle().catch(async error=>{await diagnostic({status:'error',operation:'idle_check',error:errorText(error)}).catch(()=>{});const {recording}=await chrome.storage.local.get('recording');if(recording?.status==='recording')await stopRecording(recording,'idle_check_failed');}).catch(error=>diagnostic({status:'terminal_failure',operation:'idle_check',error:errorText(error)}).catch(()=>{}));
  if(alarm.name===jobAlarm)return checkJobs().catch(error=>diagnostic({status:'terminal_failure',operation:'job_check',error:errorText(error)}).catch(()=>{}));
  if(alarm.name===stopAlarm)return checkStop().catch(error=>diagnostic({status:'terminal_failure',operation:'stop_timeout',error:errorText(error)}).catch(()=>{}));
});
function errorText(error){return String(error?.message||error).replace(/(?:https?:\/\/|blob:|chrome-extension:\/\/)[^\s"'<>]+/gi,'[주소 제외]').replace(/(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|mnt)\/)[^\r\n"'<>]+/gi,'[경로 제외]').replace(/Bearer\s+\S+/gi,'Bearer [제외]').replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/g,'[토큰 제외]').replace(/((?:cookie|token|authorization|session|password|key)\s*[=:]\s*)[^\s,;]+/gi,'$1[제외]').slice(0,500);}
function diagnostic(value){
  const task=diagnosticQueue.then(async()=>{const {diagnostics=[]}=await chrome.storage.local.get('diagnostics'),entries=[...diagnostics,{at:new Date().toISOString(),...value}].slice(-100);await chrome.storage.local.set({diagnostics:entries});const stored=(await chrome.storage.local.get('diagnostics')).diagnostics;if(stored?.at(-1)?.at!==entries.at(-1).at)throw new Error('진단 기록 저장 확인 실패.');});
  diagnosticQueue=task.catch(()=>{});return task;
}
async function storagePage(){if(await chrome.offscreen.hasDocument())return;if(!opening)opening=chrome.offscreen.createDocument({url:'offscreen.html',reasons:['BLOBS','WORKERS'],justification:'수신 영상의 로컬 디스크 기록과 무손실 병합'}).finally(()=>{opening=null;});await opening;}
function diskError(r){const error=new Error(errorText(r.error));error.code=r.code;if(Array.isArray(r.exports))error.exports=r.exports;return error;}
// Only parts copied into the chosen folder can be reused later (offscreen checks name and size); downloads are not.
function folderParts(...lists){const parts=new Map();for(const entry of lists.flat())if(entry?.custom)parts.set(entry.source??entry.name,entry);return [...parts.values()];}
// Merges and exports can outlast one service worker request (5-minute limit). The offscreen document accepts them at once
// and later sends 'disk-result'; if this worker restarted in between, resumeDiskResult continues from the stored state.
const longDisk=new Set(['finish','recover','export']),diskJobs=new Map(),activeFlows=new Map(),jobAlarm='disk-job',jobGraceMs=60000;let jobQueryFailures=0;
// The caller stores the job id in the recording state first, so a result arriving after a restart can be matched to it.
async function disk(m){
  await storagePage();
  if(!longDisk.has(m.kind)){const r=await chrome.runtime.sendMessage({target:'offscreen',...m});if(r?.error)throw diskError(r);return r.result;}
  const job=m.job||crypto.randomUUID(),done=new Promise((resolve,reject)=>diskJobs.set(job,{resolve,reject}));
  try{const r=await chrome.runtime.sendMessage({target:'offscreen',...m,job});if(r?.error)throw diskError(r);if(!r?.result?.accepted)throw new Error('저장 작업 접수 확인 실패.');}
  catch(error){diskJobs.delete(job);throw error;}
  // Persisted alarm: notices a job whose offscreen document died, even after this worker restarted.
  jobQueryFailures=0;await chrome.alarms.create(jobAlarm,{periodInMinutes:1});
  return done;
}
// A merge or export job that the offscreen document no longer runs will never report; fail it so retry-save is possible.
async function checkJobs(){
  const {recording}=await chrome.storage.local.get('recording');
  const since=recording?.status==='finalizing'?recording.finalizingAt:recording?.status==='saving'&&!recording.exports?recording.savingAt:undefined;
  const waiting=recording&&(recording.status==='finalizing'||recording.status==='saving'&&!recording.exports);
  if(!waiting&&!diskJobs.size){await chrome.alarms.clear(jobAlarm);return;}
  // Only jobs known before the query can be judged by its answer; one accepted meanwhile is not in it yet.
  const known=new Set(diskJobs.keys());let running;
  try{running=new Set((await disk({kind:'jobs'})).jobs);jobQueryFailures=0;}
  catch(error){await diagnostic({status:'error',operation:'job_check',error:errorText(error)});if(++jobQueryFailures<3)return;running=new Set();}
  const lost=new Error('저장 작업이 중단됨(확장 내부 문서 종료). 재저장 가능.');let rejected=false;
  for(const job of known){const entry=diskJobs.get(job);if(entry&&!running.has(job)){diskJobs.delete(job);entry.reject(lost);rejected=true;}}
  if(!waiting||rejected||diskJobs.size||finishing.has(recording.id)||activeFlows.has(recording.id))return;
  if(recording.job?running.has(recording.job):running.size)return;
  // No job and no waiting flow in this worker: it restarted after the job was lost. Allow the brief pre-accept window.
  if(Number.isFinite(since)&&Date.now()-since<jobGraceMs)return;
  await diagnostic({status:'terminal_failure',operation:'job_lost',id:recording.id,recordingStatus:recording.status});
  await rememberFailure(recording.id,lost);await status({...recording,status:'terminal_failure',error:lost.message});
}
function diskResult(m){
  jobQueryFailures=0;
  const entry=diskJobs.get(m.job);
  if(entry){diskJobs.delete(m.job);m.error?entry.reject(diskError(m)):entry.resolve(m.result);return;}
  flow(m.id,resumeDiskResult(m),'resume_disk_result');
}
async function resumeDiskResult(m){
  const {recording}=await chrome.storage.local.get('recording'),error=m.error?diskError(m):null;
  // A late result of an earlier attempt (e.g. the merge before a retry) must not continue the current one.
  if(recording?.job&&recording.job!==m.job){await diagnostic({status:'ignored',operation:'stale_disk_result',op:String(m.op).slice(0,20),recordingStatus:recording.status});return;}
  if(recording?.id===m.id&&['finish','recover'].includes(m.op)&&recording.status==='finalizing'){await diagnostic({status:'pending',operation:'resume_after_restart',id:m.id,op:m.op});return afterMerge(m.op==='recover'?{...recording,endReason:'retry_save'}:recording,m.result,error);}
  if(recording?.id===m.id&&m.op==='export'&&recording.status==='saving'){await diagnostic({status:'pending',operation:'resume_after_restart',id:m.id,op:m.op});return error?exportFailed(recording,error):savedState(m.id,m.result.exports);}
  await diagnostic({status:'ignored',operation:'stale_disk_result',op:String(m.op).slice(0,20),recordingStatus:recording?.status||'none'});
}
// Long flows run after the message is answered so no single event stays open for the whole merge.
function detach(task,operation){task.catch(error=>diagnostic({status:'terminal_failure',operation,error:errorText(error)}).catch(()=>{}));}
// Tracks flows running in this worker so checkJobs never mistakes one for a job lost across a restart.
function flow(id,task,operation){activeFlows.set(id,(activeFlows.get(id)||0)+1);detach(task.finally(()=>{const left=activeFlows.get(id)-1;if(left)activeFlows.set(id,left);else activeFlows.delete(id);}),operation);}
async function rememberFailure(id,error){const failure={id,status:'terminal_failure',error:errorText(error),at:new Date().toISOString()};try{await chrome.storage.local.set({lastSaveFailure:failure});const stored=(await chrome.storage.local.get('lastSaveFailure')).lastSaveFailure;if(stored?.id!==id||stored?.at!==failure.at)throw new Error('저장 확인 실패.');}catch(storageError){throw new Error(failure.error+' / 실패 상태 저장 실패: '+errorText(storageError));}}
async function status(value){if(value?.error)value={...value,error:errorText(value.error)};await chrome.storage.local.set({recording:value});const stored=(await chrome.storage.local.get('recording')).recording;if(stored?.id!==value?.id||stored?.status!==value?.status)throw new Error('녹화 상태 저장 확인 실패.');await diagnostic({status:value?.status||'idle',id:value?.id,bytes:value?.bytes,endReason:value?.endReason,...(value?.error?{error:value.error}:{})});await chrome.action.setIcon({path:value?.status==='recording'?'icons/recording.png':'icons/idle.png'});await chrome.action.setBadgeText({text:value?.status==='recording'?'REC':''});}
function savedState(id,exports,reconcile=false){const task=savedQueue.then(()=>updateSavedState(id,exports,reconcile));savedQueue=task.catch(()=>{});return task;}
async function updateSavedState(id,exports,reconcile=false){
  const current=(await chrome.storage.local.get('recording')).recording;
  // Download events of an earlier attempt must not overwrite a recording that is being merged again.
  if(current?.id!==id||['recording','stopping','finalizing'].includes(current.status))return;
  exports??=current.exports;if(!exports?.length)return;
  const downloads=await Promise.all(exports.filter(e=>!e.custom).map(e=>chrome.downloads.search({id:e.id}).then(items=>items[0])));
  const failed=downloads.some(d=>!d||d.state==='interrupted'||(reconcile&&d.state==='in_progress')),complete=downloads.every(d=>d?.state==='complete'),error=downloads.find(d=>d?.state==='interrupted')?.error||(reconcile?'브라우저 종료 또는 확장 재시작으로 저장이 중단됨. 재저장 가능.':'파일 저장 중단. 재저장 가능.');
  if((await chrome.storage.local.get('recording')).recording?.id!==id)return;
  if(failed)await rememberFailure(id,error);
  const next={...current,exports,status:failed?'terminal_failure':complete?'saved':'saving',...(failed?{error}:{})};if(next.cleanupStatus==='pending')delete next.cleanupStatus;await status(next);
  if(complete&&!failed){const {lastSaveFailure}=await chrome.storage.local.get('lastSaveFailure');if(lastSaveFailure?.id===id&&!lastSaveFailure.recoveredAt){const recoveredAt=new Date().toISOString();await chrome.storage.local.set({lastSaveFailure:{...lastSaveFailure,recoveredAt}});if((await chrome.storage.local.get('lastSaveFailure')).lastSaveFailure?.recoveredAt!==recoveredAt)throw new Error('재저장 완료 기록 확인 실패.');}}
  if(complete&&!failed&&current.status!=='saved'){
    try{await disk({kind:'mark-saved',id});}
    catch(error){await status({...next,internalStateError:errorText(error)});await diagnostic({status:'error',operation:'mark_saved',id,error:errorText(error)});}
  }
}
async function save(record,job){
  try{const exported=await disk({kind:'export',record,job});await savedState(record.id,exported.exports);}
  catch(error){await exportFailed(record,error);}
}
// Merges a stored recording again (retry-save, storage page) and saves it; the state was set to finalizing with this job.
function mergeAgain(record,job,operation){
  flow(record.id,(async()=>{let merged,error;try{merged=await disk({kind:'recover',id:record.id,job});}catch(failure){error=failure;}await afterMerge(record,merged,error);})(),operation);
}
// Starts a new attempt for a stored recording: earlier error and export state are dropped, earlier exports are kept for reuse.
async function beginMergeAgain(previous){
  const {error,exports,internalStateError,cleanupStatus,cleanupBytes,cleanupError,progress,...rest}=previous,job=crypto.randomUUID();
  const {priorExports:earlier,...base}=rest,parts=folderParts(earlier,exports);
  const record={...base,status:'finalizing',finalizingAt:Date.now(),job,endReason:'retry_save',...(parts.length?{priorExports:parts}:{})};
  await status(record);return {record,job};
}
async function exportFailed(record,error){
  await rememberFailure(record.id,error);
  const current=(await chrome.storage.local.get('recording')).recording;if(current?.id!==record.id)return;
  const parts=folderParts(record.priorExports,error.exports);
  await status({...record,...(current.job?{job:current.job}:{}),...(parts.length?{priorExports:parts}:{}),status:error.code==='FOLDER_PERMISSION_REQUIRED'?'awaiting_permission':'terminal_failure',error:error.message});
}
// Shared by finish, retry-save and a merge result that arrives after a worker restart.
async function afterMerge(record,merged,error){
  try{
    if(error)throw error;
    const job=crypto.randomUUID(),result={...merged,endReason:record.endReason,automation:record.automation,tabId:record.tabId,frameId:record.frameId,...(record.priorExports?{priorExports:record.priorExports}:{})};
    if((await chrome.storage.local.get('recording')).recording?.id===record.id)await status({...result,status:'saving',savingAt:Date.now(),job});
    await save(result,job);
  }catch(failure){
    await rememberFailure(record.id,failure);
    if((await chrome.storage.local.get('recording')).recording?.id===record.id)await status({...record,status:'terminal_failure',error:failure.message});
  }
}
// Shown by the popup only: merge share from the worker, copy share from offscreen, or bytes received by downloads.
async function saveProgress(recording,current){
  try{
    if(recording?.status==='finalizing'&&current?.id===recording.id)return current.progress;
    if(recording?.status==='saving'&&!recording.exports&&recording.job)return (await disk({kind:'jobs'})).progress?.[recording.job];
    if(recording?.status==='saving'&&recording.exports?.length){
      const items=(await Promise.all(recording.exports.filter(e=>!e.custom&&e.id).map(e=>chrome.downloads.search({id:e.id})))).flat();
      const total=items.reduce((sum,item)=>sum+(item.totalBytes>0?item.totalBytes:0),0),done=items.reduce((sum,item)=>sum+(item.bytesReceived||0),0);
      return total?{phase:'download',ratio:Math.min(1,done/total)}:undefined;
    }
  }catch{}
}
async function finish(record,reason='unspecified'){
  if(finishing.has(record.id))return finishing.get(record.id);
  const task=(async()=>{
    const current=(await chrome.storage.local.get('recording')).recording;
    if(current?.id!==record.id||!['recording','stopping'].includes(current.status))return;
    record={...record,endReason:reason};
    const job=crypto.randomUUID();await status({...record,status:'finalizing',finalizingAt:Date.now(),job});
    let merged,error;
    try{await chrome.alarms.clear(idleAlarm);await chrome.alarms.clear(stopAlarm);merged=await disk({kind:'finish',id:record.id,job});}catch(failure){error=failure;}
    await afterMerge(record,merged,error);
  })();
  finishing.set(record.id,task);try{await task;}finally{finishing.delete(record.id);}
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if(m.target==='offscreen'||m.target==='bridge')return;
  (async()=>{
    // Only extension pages (popup, storage page, offscreen) count as local; tab-less content scripts carry a site URL.
    const local=sender.url?.startsWith(chrome.runtime.getURL(''))===true;
    // Content scripts also run in tab-less frames (e.g. identity auth popups); those can't be recorded.
    if(m.kind==='inventory'&&!sender.tab)return {};
    if(m.kind==='inventory'){
      const {recording}=await chrome.storage.local.get('recording');
      if(recording?.tabId===sender.tab.id&&recording.frameId===sender.frameId&&recording.documentId&&sender.documentId&&recording.documentId!==sender.documentId&&['recording','stopping'].includes(recording.status))detach(finish(recording,'document_replaced'),'finish');
      await updateSources(sources=>{sources[sender.tab.id+':'+sender.frameId]={tabId:sender.tab.id,frameId:sender.frameId,documentId:sender.documentId,groups:m.groups};});return {};
    }
    if(local&&m.kind==='disk-heartbeat'){jobQueryFailures=0;return {};}
    if(local&&m.kind==='disk-result'){diskResult(m);return {};}
    const {recording}=await chrome.storage.local.get('recording');
    const owner=sender.tab?.id===recording?.tabId&&sender.frameId===recording?.frameId;
    if(m.kind==='chunk') {
      if(owner&&m.session===recording?.id&&!['recording','stopping'].includes(recording.status)){await lateChunk(recording);return {ignored:true};}
      if(owner&&typeof m.session==='string'&&m.session!==recording?.id){await lateChunk({id:m.session.slice(0,64),status:'ended'});return {ignored:true};}
      if(!owner||m.session!==recording?.id||!['recording','stopping'].includes(recording.status)){await diagnostic({status:'error',operation:'session_mismatch',recordingStatus:recording?.status||'none',owner,sessionMatches:m.session===recording?.id});throw new Error('녹화 세션 불일치.');}
      const result=await disk(m);if(result?.ignored)await lateChunk(recording);return result;
    }
    if(m.kind==='stopped'&&owner&&m.session===recording.id){detach(finish(recording,recording.endReason||(recording.status==='stopping'?'stop_button':'capture_stopped')),'finish');return {};}
    if(m.kind==='capture-error'&&owner&&m.session===recording.id){if(!['recording','stopping'].includes(recording.status)){await diagnostic({status:'ignored',operation:'late_capture_error',recordingStatus:recording.status,error:errorText(m.message)});return {};}await chrome.alarms.clear(stopAlarm);await failActive(recording,m.message);return {};}
    if(!local)throw new Error('확장 관리 화면에서만 조작 가능.');
    if(m.kind==='storage-list'){
      const current=recording?{id:recording.id,status:recording.status}:null;
      if(recording?.status==='finalizing')return {sessions:[],active:true,merging:true,current};
      return {sessions:await disk({kind:'storage-list'}),active:storageBusy(recording)||cleanupTasks>0||finishing.size>0,current};
    }
    if(m.kind==='storage-resave'){
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(m.id)))throw new Error('잘못된 녹화 ID.');
      if(storageBusy(recording)||cleanupTasks||finishing.size)throw new Error('녹화·병합·저장 중에는 다시 저장할 수 없음.');
      if(recording?.id===m.id&&recording.cleanupStatus==='complete')throw new Error('내부 원본이 삭제된 녹화임.');
      const {record,job}=await beginMergeAgain(recording?.id===m.id?recording:{id:m.id});mergeAgain(record,job,'storage_resave');return {};
    }
    if(m.kind==='storage-delete'){if(m.confirmed!==true)throw new Error('내부 녹화 영구 삭제 확인이 필요함.');return cleanStored(m.id);}
    if(m.kind==='automation'){const value=options(m.value);await chrome.storage.local.set({automation:value});const stored=(await chrome.storage.local.get('automation')).automation;if(JSON.stringify(stored)!==JSON.stringify(value))throw new Error('자동 저장 설정 확인 실패.');return value;}
    if(m.kind==='retry-save'){
      if(recording&&['recording','stopping','finalizing','saving','awaiting_permission'].includes(recording.status))throw new Error('현재 녹화 저장을 먼저 완료해야 함.');
      const failed=recording?.status==='terminal_failure'?recording:(await chrome.storage.local.get('lastSaveFailure')).lastSaveFailure;if(!failed?.id)throw new Error('재저장할 실패 세션이 없음.');
      if(failed.deletedAt||(recording?.id===failed.id&&recording.cleanupStatus==='complete'))throw new Error('내부 원본이 삭제된 녹화임.');
      if(failed.recoveredAt||(recording?.id===failed.id&&recording.status==='saved'))throw new Error('이미 저장이 완료된 녹화임.');
      const {record,job}=await beginMergeAgain(failed);mergeAgain(record,job,'retry_save');return {};
    }
    if(m.kind==='diagnostics'){await diagnosticQueue;const stored=await chrome.storage.local.get(['diagnostics','popupDiagnostics']);return [...stored.diagnostics||[],...stored.popupDiagnostics||[]].sort((a,b)=>a.at.localeCompare(b.at)).slice(-100);}
    if(m.kind==='popup-error'){await diagnostic({status:'error',operation:'popup',error:errorText(m.message)});return {};}
    if(m.kind==='clear-diagnostics'){const task=diagnosticQueue.then(async()=>{await chrome.storage.local.set({diagnostics:[],popupDiagnostics:[]});const stored=await chrome.storage.local.get(['diagnostics','popupDiagnostics']);if(stored.diagnostics?.length!==0||stored.popupDiagnostics?.length!==0)throw new Error('로그 비우기 확인 실패.');});diagnosticQueue=task.catch(()=>{});await task;return {};}
    if(m.kind==='state'){const {sources={}}=await chrome.storage.session.get('sources'),current=await disk({kind:'current'}),{lastSaveFailure}=await chrome.storage.local.get('lastSaveFailure'),progress=await saveProgress(recording,current);return {recording:current&&recording&&current.id===recording.id?{...recording,bytes:current.bytes,createdAt:current.createdAt,progress}:recording&&{...recording,progress},recoverable:!!lastSaveFailure?.id&&!lastSaveFailure.recoveredAt&&!lastSaveFailure.deletedAt&&!(lastSaveFailure.id===recording?.id&&recording.status==='saved'),sources:Object.values(sources)};}
    if(m.kind==='start'){
      if(cleanupTasks)throw new Error('내부 저장소 정리가 끝난 뒤 녹화를 시작해야 함.');
      if(recording&&['recording','stopping','finalizing','saving','awaiting_permission'].includes(recording.status))throw new Error('현재 녹화 저장을 먼저 완료해줘.');
      const {sources={}}=await chrome.storage.session.get('sources'),source=sources[m.tabId+':'+m.frameId];
      if(!source?.groups.some(g=>g.id===m.group))throw new Error('재생 데이터가 없음. 영상 탭을 새로고침해 준비해줘.');
      const automation=options((await chrome.storage.local.get('automation')).automation);
      const record={id:crypto.randomUUID(),tabId:m.tabId,frameId:m.frameId,documentId:source.documentId,group:m.group,status:'recording',createdAt:new Date().toISOString(),bytes:0,automation};
      const tab=await chrome.tabs.get(source.tabId),rawTitle=(tab.title||'').trim(),address=value=>(value||'').trim().replace(/^[\w+.-]+:\/\//,'').replace(/^www\./i,'').replace(/\/+$/,'');
      // Host-shaped titles (including v1.2.3) are dropped; titles with words/spaces stay.
      const title=rawTitle.includes('://')||/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(rawTitle)||[tab.url,tab.pendingUrl].some(url=>url&&address(rawTitle)===address(url))?'':tab.title||'';
      if(cleanupTasks)throw new Error('내부 저장소 정리가 끝난 뒤 녹화를 시작해야 함.');
      await disk({kind:'start',session:{...record,title}});await status(record);if(automation.idleMinutes)await chrome.alarms.create(idleAlarm,{periodInMinutes:1});
      try{const response=await chrome.tabs.sendMessage(record.tabId,{target:'bridge',kind:'start',session:record,group:record.group},{frameId:record.frameId});if(response?.error)throw new Error(response.error);}
      catch(error){await failActive(record,error);throw error;}return record;
    }
    if(m.kind==='stop'){
      await stopRecording(recording,'stop_button');return {};
    }
    if(m.kind==='save-current'){
      if(recording?.status!=='awaiting_permission')throw new Error('권한 승인 대기 중인 파일이 없음.');
      const job=crypto.randomUUID(),record={...recording,status:'saving',savingAt:Date.now(),job};delete record.error;delete record.exports;await status(record);flow(record.id,save(record,job),'save_current');return {};
    }
    if(m.kind==='download'){if(!m.url.startsWith('blob:'+chrome.runtime.getURL(''))||/[\\/]/.test(m.name))throw new Error('로컬 녹화 파일만 저장 가능.');return {id:await chrome.downloads.download({url:m.url,filename:m.name,conflictAction:'uniquify',saveAs:false})};}
    throw new Error('알 수 없는 명령.');
  })().then(result=>reply({result})).catch(async error=>{let message=errorText(error);try{await diagnostic({status:String(m.kind).startsWith('storage-')?'terminal_failure':'error',operation:String(m.kind).slice(0,60),error:message});}catch(logError){message+=' / 로그 기록 실패: '+errorText(logError);}reply({error:message});});return true;
});
chrome.downloads.onChanged.addListener(async delta=>{if(delta.state?.current==='complete'||delta.error){chrome.runtime.sendMessage({target:'offscreen',kind:'release',id:delta.id}).catch(()=>{});const {recording}=await chrome.storage.local.get('recording');if(recording?.exports?.some(e=>e.id===delta.id))await savedState(recording.id);}});
async function resetTab(tabId,reason='tab_loading'){
  const {recording}=await chrome.storage.local.get('recording');
  await updateSources(sources=>{for(const key of Object.keys(sources))if(sources[key].tabId===tabId)delete sources[key];});
  if(recording?.tabId===tabId&&['recording','stopping'].includes(recording.status))await finish(recording,reason);
}
chrome.tabs.onRemoved.addListener(tabId=>resetTab(tabId,'tab_closed'));
chrome.tabs.onUpdated.addListener(async(tabId,change)=>{
  if(!['loading','complete'].includes(change.status))return;
  const {recording}=await chrome.storage.local.get('recording');
  if(recording?.tabId!==tabId||!['recording','stopping'].includes(recording.status)){
    if(change.status==='loading')await resetTab(tabId);
    else chrome.tabs.sendMessage(tabId,{target:'bridge',kind:'inventory'}).catch(()=>{});
    return;
  }
  if(change.status==='loading'){await diagnostic({status:'ignored',operation:'tab_loading',id:recording.id});return;}
  let connected=false;
  try{const response=await chrome.tabs.sendMessage(tabId,{target:'bridge',kind:'probe'},{frameId:recording.frameId});connected=response?.session===recording.id;}catch{}
  if(!connected)await finish(recording,'document_disconnected');
});
async function reconcile(){
  const {recording}=await chrome.storage.local.get('recording');
  if(recording?.status==='saving'&&recording.exports?.length){await savedState(recording.id,undefined,true);return;}
  if(recording&&['recording','stopping','finalizing','saving'].includes(recording.status)){const error='브라우저 종료 또는 확장 재시작으로 저장이 중단됨. 재저장 가능.';await rememberFailure(recording.id,error);await status({...recording,status:'terminal_failure',error});}
}
chrome.runtime.onStartup.addListener(reconcile);
chrome.runtime.onInstalled.addListener(reconcile);
