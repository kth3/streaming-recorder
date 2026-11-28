import {preference} from './db.js';
import {ensureFolderPermission} from './permission.mjs';
const $=id=>document.getElementById(id),size=bytes=>(bytes/1073741824).toFixed(2)+' GiB';let busy=false;
async function call(message){const response=await chrome.runtime.sendMessage({target:'background',...message});if(response?.error)throw new Error(response.error);return response.result;}
// The extension's own state wins for the current recording; for the others the stored state is all there is, and a
// stored 'recording' or 'finalizing' outside the current session means it was cut off (browser closed, crash).
const currentLabels={recording:'녹화 중',stopping:'중지 중',finalizing:'병합 중',saving:'저장 중',saved:'저장 완료',awaiting_permission:'폴더 권한 필요',terminal_failure:'실패 · 다시 저장 가능'};
const storedLabels={saved:'저장 완료',ready:'병합됨 · 외부 저장 미확인',terminal_failure:'실패 · 다시 저장 가능',recording:'중단됨 · 다시 저장 가능',finalizing:'중단됨 · 다시 저장 가능',unknown:'상태 불명'};
const statusOf=(item,current)=>current?.id===item.id?current.status:item.status;
const labelOf=(item,current)=>current?.id===item.id?currentLabels[current.status]||current.status:storedLabels[item.status]||item.status;
function lock(){busy=true;$('refresh').disabled=true;for(const button of $('sessions').querySelectorAll('button'))button.disabled=true;}
async function unlock(){busy=false;$('refresh').disabled=false;await refresh().catch(error=>{$('status').textContent+=' / 목록 확인 실패: '+error.message;});}
async function report(prefix,error){$('status').textContent=prefix+' · '+error.message;await call({kind:'popup-error',message:error.message}).catch(logError=>{$('status').textContent+=' / 로그 저장 실패: '+logError.message;});}
async function refresh(){
  const {sessions,active,merging,current}=await call({kind:'storage-list'});$('sessions').replaceChildren();
  if(merging){$('summary').textContent='병합 중에는 목록을 불러오지 않음. 병합이 끝난 뒤 새로고침.';return;}
  $('summary').textContent='내부 녹화 '+sessions.length+'개 · '+size(sessions.reduce((total,item)=>total+item.bytes,0))+(active?' · 녹화·병합·저장·삭제 중에는 다시 저장·삭제할 수 없음':'');
  for(const item of sessions.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))){
    const section=document.createElement('section'),title=document.createElement('h2'),detail=document.createElement('p'),resave=document.createElement('button'),remove=document.createElement('button');
    const saved=statusOf(item,current)==='saved';
    title.textContent=item.title||item.id;detail.textContent=(item.createdAt?new Date(item.createdAt).toLocaleString()+' · ':'')+size(item.bytes)+' · '+labelOf(item,current)+'\nID: '+item.id+'\n'+item.outputs.map(output=>output.name).join('\n');detail.style.whiteSpace='pre-wrap';
    resave.textContent=saved?'다시 저장':'저장';resave.disabled=active||busy||item.status==='unknown';resave.onclick=()=>save(item);
    remove.textContent='내부 영구 삭제';remove.disabled=active||busy;remove.onclick=()=>clean(item,saved);
    section.append(title,detail,resave,remove);$('sessions').append(section);
  }
}
async function save(item){
  if(busy)return;lock();
  try{
    // Folder access must be asked for inside the click; the extension cannot prompt later.
    if(!await ensureFolderPermission(await preference()))throw new Error('저장 폴더 접근을 허용해야 함.');
    await call({kind:'storage-resave',id:item.id});
    $('status').textContent='다시 병합·저장을 시작함. 진행 상황은 팝업에 표시됨.';
  }catch(error){await report('저장 시작 실패',error);}
  finally{await unlock();}
}
async function clean(item,saved){
  if(busy)return;
  const warning=saved?'외부 영상 파일은 삭제하지 않음.':'외부 저장이 확인되지 않은 녹화임. 삭제하면 이 영상이 어디에도 남지 않을 수 있음. 먼저 \'저장\'을 권장.';
  if(!confirm((item.title||item.id)+'\nID: '+item.id+'\n'+size(item.bytes)+'\n내부 원본·병합본을 영구 삭제할까? 휴지통 없이 삭제하며 복구·재저장할 수 없음. '+warning))return;
  lock();
  try{
    $('status').textContent='내부 녹화 삭제 중.';
    const result=await call({kind:'storage-delete',id:item.id,confirmed:true});
    $('status').textContent='내부 삭제 완료 · '+size(result.bytes)+' 비움.'+(saved?' 외부 영상은 유지됨.':'');
  }catch(error){await report('삭제 실패',error);}
  finally{await unlock();}
}
$('refresh').onclick=()=>{if(!busy)refresh().catch(error=>{$('status').textContent=error.message;});};
await refresh().catch(error=>{$('status').textContent=error.message;});
