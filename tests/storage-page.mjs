import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
function element(tag='p'){return {tag,children:[],textContent:'',style:{},disabled:false,onclick:null,append(...items){this.children.push(...items);},replaceChildren(){this.children=[];},querySelectorAll(tag){return this.children.flatMap(child=>[...(child.tag===tag?[child]:[]),...child.querySelectorAll(tag)]);}};}
const elements=new Map(),get=id=>{if(!elements.has(id))elements.set(id,element());return elements.get(id);};
const base={title:'Ready',createdAt:'2026-11-02',bytes:10,outputs:[{name:'saved.mp4',size:4}]};
let active=false,merging=false,current={id:'current',status:'saved'},permission=true,permissionAsks=0,prompts=[],canceled=true,messages=[];
let sessions=[{...base,id:'current',status:'ready',createdAt:'2026-11-05'},{...base,id:'ready',status:'ready',createdAt:'2026-11-04'},{...base,id:'cut',status:'recording',createdAt:'2026-11-03'},{...base,id:'failed',status:'terminal_failure'},{...base,id:'unknown',status:'unknown',createdAt:'2026-11-01'}];
const chrome={runtime:{sendMessage:async m=>{
  messages.push(m);
  if(m.kind==='storage-list')return {result:{sessions:merging?[]:[...sessions],active:active||merging,merging,current}};
  if(m.kind==='storage-delete'){sessions=sessions.filter(item=>item.id!==m.id);return {result:{id:m.id,bytes:10}};}
  if(m.kind==='storage-resave')return {result:{}};
  if(m.kind==='popup-error')return {result:{}};
  throw new Error(m.kind);
}}};
const context=vm.createContext({document:{getElementById:get,createElement:element},chrome,confirm:text=>{prompts.push(text);return !canceled;},console,
  preference:async()=>({name:'folder'}),ensureFolderPermission:async()=>{permissionAsks++;return permission;}});
const source=fs.readFileSync(new URL('../storage.js',import.meta.url),'utf8').replace(/^import .*\r?\n/gm,'');
const api=await vm.runInContext('(async()=>{'+source+';return {refresh};})()',context);
const section=id=>get('sessions').children.find(child=>child.children[1].textContent.includes('ID: '+id));
const button=(id,text)=>section(id).children.find(child=>child.tag==='button'&&child.textContent===text);
const label=id=>section(id).children[1].textContent;
// Labels: the extension's state wins for the current recording; stored states outside it are shown for what they are.
assert.match(label('current'),/저장 완료/);assert(button('current','다시 저장'),'a saved recording offers to save again');
assert.match(label('ready'),/병합됨 · 외부 저장 미확인/);assert(button('ready','저장'));
assert.match(label('cut'),/중단됨 · 다시 저장 가능/,'a stored recording state outside the current session was cut off');
assert.match(label('failed'),/실패 · 다시 저장 가능/);
assert(button('unknown','저장').disabled,'an unreadable recording cannot be saved');assert(!button('ready','저장').disabled);
// Deletion: cancel is inert; the warning depends on whether an external copy is known.
await button('ready','내부 영구 삭제').onclick();assert.equal(messages.filter(m=>m.kind==='storage-delete').length,0);
assert.match(prompts.at(-1),/외부 저장이 확인되지 않은 녹화/);
await button('current','내부 영구 삭제').onclick();assert.match(prompts.at(-1),/외부 영상 파일은 삭제하지 않음/);assert.doesNotMatch(prompts.at(-1),/확인되지 않은/);
canceled=false;await button('failed','내부 영구 삭제').onclick();assert.deepEqual(messages.filter(m=>m.kind==='storage-delete').map(m=>({id:m.id,confirmed:m.confirmed})),[{id:'failed',confirmed:true}]);assert(!section('failed'));
// Saving again asks for folder access in the click, then starts the re-save.
await button('ready','저장').onclick();assert.equal(permissionAsks,1);assert.deepEqual(messages.filter(m=>m.kind==='storage-resave').map(m=>m.id),['ready']);assert.match(get('status').textContent,/다시 병합·저장을 시작함/);
permission=false;await button('cut','저장').onclick();assert.equal(messages.filter(m=>m.kind==='storage-resave').length,1,'no re-save without folder access');assert.match(get('status').textContent,/저장 폴더 접근/);
// Busy states.
active=true;await api.refresh();assert(get('sessions').querySelectorAll('button').every(b=>b.disabled),'nothing can be saved or deleted while busy');
active=false;merging=true;await api.refresh();assert.equal(get('sessions').children.length,0);assert.match(get('summary').textContent,/병합 중에는 목록을 불러오지 않음/);
console.log('PASS: storage page labels (current, unsaved, cut-off, failed, unknown), unsaved-delete warning, cancel inert, per-recording save with folder access, busy and merging states');
