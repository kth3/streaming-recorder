import {preference} from './db.js';
import {currentSource} from './selection.mjs';
import {ensureFolderPermission} from './permission.mjs';
const $=id=>document.getElementById(id);let state,tab,busy=false,selectedFolder;
async function call(m){const response=await chrome.runtime.sendMessage({target:'background',...m});if(response.error)throw new Error(response.error);return response.result;}
async function showError(error){$('status').textContent=error.message;try{await call({kind:'popup-error',message:error.message});}catch(logError){try{const {popupDiagnostics=[]}=await chrome.storage.local.get('popupDiagnostics');await chrome.storage.local.set({popupDiagnostics:[...popupDiagnostics,{at:new Date().toISOString(),status:'error',operation:'popup_connection',error:String(error.name||'Error'),logError:String(logError.name||'Error')}].slice(-100)});const stored=await chrome.storage.local.get('popupDiagnostics');if(!stored.popupDiagnostics?.length)throw new Error('로그 저장 확인 실패');}catch(storageError){$('status').textContent+=' / 로그 기록 실패: '+storageError.message;}}}
const labels={recording:'녹화 중',stopping:'중지 중',finalizing:'병합 중',ready:'저장 대기',saving:'저장 중',saved:'저장 완료',awaiting_permission:'폴더 권한 필요',terminal_failure:'저장 실패'};
const phases={scan:'구간 확인',merge:'병합',export:'복사',download:'다운로드'};
const progressText=p=>p&&Number.isFinite(p.ratio)?' · '+(phases[p.phase]||'진행')+' '+Math.floor(p.ratio*100)+'%':'';
// Free disk space cannot be read reliably (navigator.storage.estimate reports a quota), so show what saving will need instead.
const spaceText=r=>['recording','stopping','finalizing'].includes(r?.status)&&r.bytes>=268435456?'\n저장 시 추가 공간 약 '+(r.bytes*2/1073741824).toFixed(1)+' GiB 필요(병합본·내보낸 파일)':'';
const folderLocked=recording=>['recording','stopping','finalizing','saving'].includes(recording?.status);
function assertFolderEditable(){if(!state||folderLocked(state.recording))throw new Error('녹화와 저장 중에는 저장 위치를 변경할 수 없음.');}
async function refresh(){
  state=await call({kind:'state'});const source=currentSource(state.sources,tab?.id);
  const r=state.recording,active=['recording','stopping','finalizing','saving'].includes(r?.status);$('start').disabled=active||r?.status==='awaiting_permission'||!source;$('stop').disabled=!['recording','awaiting_permission'].includes(r?.status);$('stop').textContent=r?.status==='awaiting_permission'?'저장':'■ 녹화 중지';$('badge').textContent=labels[r?.status]||'대기';
  $('idle-minutes').disabled=$('automation-save').disabled=folderLocked(r);$('retry').disabled=active||r?.status==='awaiting_permission'||r?.cleanupStatus==='complete'||!(r?.status==='terminal_failure'||state.recoverable);
  $('choose').disabled=$('default').disabled=folderLocked(r);
  $('status').textContent=r?(r.error||(active&&r.tabId!==tab?.id?'다른 탭 녹화 중. ':'')+(labels[r.status]||r.status))+progressText(r.progress)+' · '+((r.bytes||0)/1048576).toFixed(1)+' MiB'+(r.createdAt?'\n시작: '+new Date(r.createdAt).toLocaleString():'')+spaceText(r):source?'대기':'영상 없음';
  if(r?.cleanupStatus&&r.cleanupStatus!=='pending')$('status').textContent+='\n내부 정리: '+(r.cleanupError||({complete:'삭제 완료',terminal_failure:'실패'}[r.cleanupStatus]||r.cleanupStatus));
  const repairs=r?.outputs?.flatMap(output=>output.timestampRepairs||[]).filter(repair=>repair.shift>0)||[];
  if(repairs.length)$('status').textContent+='\n타임스탬프 겹침 보정 '+repairs.length+'회 · 최대 '+Math.round(repairs.reduce((max,repair)=>Math.max(max,repair.totalShift),0)*1000)+'ms';
}
async function saveAutomation(){if(!$('idle-minutes').checkValidity())throw new Error('자동 저장 시간은 0~1440분 정수여야 함.');const value=await call({kind:'automation',value:{idleMinutes:Number($('idle-minutes').value)}});$('automation-status').textContent=value.idleMinutes?value.idleMinutes+'분간 용량 증가가 없으면 저장':'자동 저장 꺼짐';}
const automation=(await chrome.storage.local.get('automation')).automation||{idleMinutes:0};$('idle-minutes').value=automation.idleMinutes;
$('automation-save').onclick=()=>run(saveAutomation);
$('retry').onclick=()=>run(async()=>{if(!await ensureFolderPermission(selectedFolder))throw new Error('저장 폴더 접근을 허용해야 함.');await call({kind:'retry-save'});});
async function run(action){if(busy)return;busy=true;try{await action();await refresh();}catch(error){await showError(error);}finally{busy=false;}}
$('start').onclick=()=>run(async()=>{if(!await ensureFolderPermission(selectedFolder))throw new Error('저장 폴더 접근을 허용해줘.');await saveAutomation();const latest=await call({kind:'state'}),source=currentSource(latest.sources,tab?.id);if(!source)throw new Error('현재 탭에서 수집 가능한 영상이 없음.');await call({kind:'start',tabId:source.tabId,frameId:source.frameId,group:source.group});});
$('stop').onclick=()=>run(async()=>{const saving=state.recording?.status==='awaiting_permission',granted=await ensureFolderPermission(selectedFolder);if(saving&&!granted)throw new Error('지정 폴더 접근을 허용해줘.');await call({kind:saving?'save-current':'stop'});});
$('choose').onclick=()=>run(async()=>{assertFolderEditable();let folder;try{folder=await showDirectoryPicker({mode:'readwrite',startIn:'downloads'});}catch(error){if(error.name==='AbortError')return;throw error;}await refresh();assertFolderEditable();await preference(folder);selectedFolder=folder;$('folder').textContent=folder.name;});
$('default').onclick=()=>run(async()=>{await refresh();assertFolderEditable();await preference(null);selectedFolder=null;$('folder').textContent='기본 다운로드 폴더';});
$('log-address').value=chrome.runtime.getURL('diagnostics.html');
$('logs').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('diagnostics.html')});
$('storage').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('storage.html')});
$('clear-logs').onclick=async()=>{try{await call({kind:'clear-diagnostics'});$('log-status').textContent='로그 비움';}catch(error){$('log-status').textContent=error.message;}};
[tab]=await chrome.tabs.query({active:true,currentWindow:true});$('tab-title').textContent=tab?.title||'현재 탭';
const folder=await preference();selectedFolder=folder;$('folder').textContent=folder?.name||'기본 다운로드 폴더';
// The poll starts first and never overlaps itself, so one slow answer cannot stop or pile up refreshes.
let refreshing=false;
const poll=async()=>{if(busy||refreshing)return;refreshing=true;try{await refresh();}catch(error){await showError(error);}finally{refreshing=false;}};
setInterval(poll,2000);await poll();
