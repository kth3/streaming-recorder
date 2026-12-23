// Builds dist/streaming-recorder-<version>.zip from the files the extension really loads, then reads the zip back
// and compares every entry with its source. Usage: node tools/package.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const read=file=>fs.readFileSync(path.join(root,file));
const manifest=JSON.parse(read('manifest.json'));
const version=manifest.version;
if(!/^\d+(\.\d+){0,3}$/.test(version))throw new Error('manifest version is not a Chrome version: '+version);

// Entry points: the manifest, pages opened by URL at runtime, and licence texts that must ship with vendored code.
const entries=new Set(['manifest.json','THIRD_PARTY_NOTICES.md','vendor/LICENSE',manifest.background.service_worker,manifest.action.default_popup,
  ...manifest.content_scripts.flatMap(script=>script.js),...Object.values(manifest.icons||{}),
  ...(typeof manifest.action.default_icon==='string'?[manifest.action.default_icon]:Object.values(manifest.action.default_icon||{}))]);
const references=(file,text)=>{
  const dir=path.posix.dirname(file),found=[];
  const add=ref=>{if(!ref||/^(?:[a-z]+:|\/\/|#)/i.test(ref))return;found.push(path.posix.normalize(ref.startsWith('/')?ref.slice(1):path.posix.join(dir,ref)));};
  if(file.endsWith('.html'))for(const match of text.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g))add(match[1]);
  if(/\.(m?js)$/.test(file)){
    for(const match of text.matchAll(/(?:^|[;\s])import\s*(?:[\w*{}\s,]+from\s*)?['"]([^'"]+)['"]/g))add(match[1]);
    for(const match of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g))add(match[1]);
    for(const match of text.matchAll(/new Worker\(\s*['"]([^'"]+)['"]/g))add(match[1]);
    // Extension pages and icons are referenced by root-relative URL strings.
    for(const match of text.matchAll(/getURL\(\s*['"]([^'"]+\.html)['"]\s*\)|url:\s*['"]([\w-]+\.html)['"]|['"](icons\/[\w-]+\.png)['"]/g))found.push(match[1]||match[2]||match[3]);
  }
  return found;
};
const files=new Set(),queue=[...entries];
while(queue.length){
  const file=queue.shift();if(files.has(file))continue;
  if(!fs.existsSync(path.join(root,file)))throw new Error('referenced file is missing: '+file);
  files.add(file);
  if(/\.(html|m?js)$/.test(file))queue.push(...references(file,read(file).toString('utf8')));
}
const list=[...files].sort();
for(const file of list)if(/^(tests|work|tools|dist)\//.test(file)||file==='CLAUDE.md')throw new Error('development file pulled into the package: '+file);

// Warn about files git does not track: they would be missing from a checkout or archive of the repository.
let untracked=[];
try{const tracked=new Set(execFileSync('git',['ls-files','-z'],{cwd:root}).toString('utf8').split('\0'));untracked=list.filter(file=>!tracked.has(file));}catch{untracked=['(git not available)'];}
// A package must match a commit, so nothing it contains may differ from HEAD.
if(untracked[0]!=='(git not available)'){
  const modified=execFileSync('git',['status','--porcelain','--untracked-files=no','--',...list],{cwd:root}).toString('utf8').trimEnd();
  if(modified)throw new Error('uncommitted changes in packaged files, commit them first:\n'+modified);
}

const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc32=bytes=>{let c=0xffffffff;for(const byte of bytes)c=crcTable[(c^byte)&0xff]^(c>>>8);return (c^0xffffffff)>>>0;};
const dosTime=date=>({time:(date.getHours()<<11)|(date.getMinutes()<<5)|(date.getSeconds()>>1),date:((date.getFullYear()-1980)<<9)|((date.getMonth()+1)<<5)|date.getDate()});
const locals=[],central=[];let offset=0;
for(const file of list){
  const data=read(file),packed=zlib.deflateRawSync(data,{level:9}),name=Buffer.from(file,'utf8'),{time,date}=dosTime(fs.statSync(path.join(root,file)).mtime),crc=crc32(data);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(0x0800,6);local.writeUInt16LE(8,8);local.writeUInt16LE(time,10);local.writeUInt16LE(date,12);
  local.writeUInt32LE(crc,14);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);local.writeUInt16LE(0,28);
  const head=Buffer.alloc(46);head.writeUInt32LE(0x02014b50,0);head.writeUInt16LE(20,4);head.writeUInt16LE(20,6);head.writeUInt16LE(0x0800,8);head.writeUInt16LE(8,10);head.writeUInt16LE(time,12);head.writeUInt16LE(date,14);
  head.writeUInt32LE(crc,16);head.writeUInt32LE(packed.length,20);head.writeUInt32LE(data.length,24);head.writeUInt16LE(name.length,28);head.writeUInt32LE(offset,42);
  locals.push(local,name,packed);central.push(head,name);offset+=local.length+name.length+packed.length;
}
const directory=Buffer.concat(central),end=Buffer.alloc(22);
end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(list.length,8);end.writeUInt16LE(list.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
const zip=Buffer.concat([...locals,directory,end]),out=path.join(root,'dist',`streaming-recorder-${version}.zip`);
function entriesOf(bytes){
  const found=new Map();let position=0;
  while(bytes.readUInt32LE(position)===0x04034b50){
    const size=bytes.readUInt32LE(position+18),nameLength=bytes.readUInt16LE(position+26),extra=bytes.readUInt16LE(position+28),name=bytes.toString('utf8',position+30,position+30+nameLength);
    const start=position+30+nameLength+extra,data=zlib.inflateRawSync(bytes.subarray(start,start+size));
    if(crc32(data)!==bytes.readUInt32LE(position+14))throw new Error('zip entry is damaged: '+name);
    found.set(name,data);position=start+size;
  }
  return found;
}
const differing=found=>[...new Set([...list,...found.keys()])].filter(file=>!list.includes(file)||!found.get(file)?.equals(read(file)));
// One version stands for one content: an existing package is only rebuilt from the same files.
if(fs.existsSync(out)){const changed=differing(entriesOf(fs.readFileSync(out)));if(changed.length)throw new Error(`${path.basename(out)} already exists with other contents (${changed.join(', ')}): raise the manifest version`);}
fs.mkdirSync(path.dirname(out),{recursive:true});
const temporary=out+'.tmp';fs.writeFileSync(temporary,zip);fs.renameSync(temporary,out);

// Read back what was written: every entry must inflate to exactly its source bytes.
const written=entriesOf(fs.readFileSync(out)),wrong=differing(written);
if(wrong.length)throw new Error('zip entry does not match its source: '+wrong.join(', '));
if([...written.keys()].join('\n')!==list.join('\n'))throw new Error('zip entries differ from the package list');
console.log(`streaming-recorder ${version}: ${list.length} files, ${(zip.length/1048576).toFixed(2)} MiB -> ${path.relative(root,out)} (verified)`);
for(const file of list)console.log('  '+file);
if(untracked.length)console.log('WARNING: not tracked by git (missing from a checkout of the repository): '+untracked.join(', '));
