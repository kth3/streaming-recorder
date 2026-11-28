import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {currentSource} from '../selection.mjs';
import {ensureFolderPermission} from '../permission.mjs';
const elements=new Map(),element=id=>{if(!elements.has(id))elements.set(id,{disabled:false,textContent:'',value:'0',checked:false,checkValidity:()=>true});return elements.get(id);};
let recording=null,picks=0,writes=[];
const chrome={storage:{local:{get:async()=>({})}},runtime:{getURL:p=>'chrome-extension://local/'+p,sendMessage:async m=>{
  if(m.kind==='state')return {result:{recording,sources:[]}};
  if(m.kind==='popup-error')return {result:{}};
  throw new Error(m.kind);
}},tabs:{query:async()=>[{id:1,title:'Current'}]}};
const context=vm.createContext({chrome,document:{getElementById:element},currentSource,ensureFolderPermission,
  preference:async value=>{if(value!==undefined)writes.push(value);return null;},showDirectoryPicker:async()=>{picks++;return {name:'Chosen'};},setInterval(){}});
const source=fs.readFileSync('recorder.js','utf8').replace(/^(?:import .*\r?\n)+/,'');
const api=await vm.runInContext('(async()=>{'+source+';return {refresh};})()',context);
for(const status of ['recording','stopping','finalizing','saving']){
  recording={status};await api.refresh();assert(element('choose').disabled);assert(element('default').disabled);assert(element('automation-save').disabled);assert(element('retry').disabled);assert(element('start').disabled);
  const before=[picks,writes.length];await element('choose').onclick();await element('default').onclick();assert.deepEqual([picks,writes.length],before);
}
recording={status:'terminal_failure'};await api.refresh();assert(!element('retry').disabled);assert(!element('choose').disabled);
recording={status:'finalizing',bytes:2*1073741824,progress:{phase:'merge',ratio:0.426}};await api.refresh();
assert.match(element('status').textContent,/병합 중 · 병합 42%/,'merge progress is shown');assert.match(element('status').textContent,/추가 공간 약 4\.0 GiB/,'space needed for saving is shown');
recording={status:'saving',bytes:10,progress:{phase:'download',ratio:0.5}};await api.refresh();assert.match(element('status').textContent,/다운로드 50%/);assert.doesNotMatch(element('status').textContent,/추가 공간/);
const html=fs.readFileSync('recorder.html','utf8');for(const id of ['start','idle-minutes','automation-save','retry','stop','choose','default'])assert.match(html,new RegExp('id="'+id+'"[^>]*disabled'),id+' starts disabled until the first state arrives');
console.log('PASS: popup locks folder/settings/start during saving and enables failure retry; shows progress and space needed; controls start disabled');
