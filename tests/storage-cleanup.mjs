import assert from 'node:assert/strict';
import { cleanupSaved, inventory } from '../storage-cleanup.mjs';

const missing = () => Object.assign(new Error('missing'), { name: 'NotFoundError' });
class FileHandle {
  constructor(name, data = '') { this.kind = 'file'; this.name = name; this.data = Buffer.from(data); }
  async getFile() { const data = Buffer.from(this.data); return { size: data.length, text: async () => data.toString(), arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) }; }
  async createWritable({ keepExistingData = false } = {}) { const handle=this;let data=keepExistingData?Buffer.from(this.data):Buffer.alloc(0);return {async seek(position){this.position=position;},async write(value){const bytes=Buffer.from(value),position=this.position??data.length,next=Buffer.alloc(Math.max(data.length,position+bytes.length));data.copy(next);bytes.copy(next,position);data=next;this.position=position+bytes.length;},async close(){handle.data=data;},async abort(){}}; }
}
class Directory {
  constructor(name = '', root = null) { this.kind = 'directory'; this.name = name; this.directories = new Map(); this.files = new Map(); this.root = root || this; }
  async getDirectoryHandle(name, { create = false } = {}) { if (!this.directories.has(name)) { if (!create) throw missing(); this.directories.set(name, new Directory(name, this.root)); } return this.directories.get(name); }
  async getFileHandle(name, { create = false } = {}) { if (!this.files.has(name)) { if (!create) throw missing(); this.files.set(name, new FileHandle(name)); } return this.files.get(name); }
  async *entries() { for (const pair of this.directories) yield pair; for (const pair of this.files) yield pair; }
  async removeEntry(name, { recursive = false } = {}) { const target=this.directories.get(name); if(!target)throw missing(); if(!recursive&&(target.files.size||target.directories.size))throw new Error('not empty'); if(this.root.partialRemoval){this.root.partialRemoval=false;target.files.delete('nested.bin');throw new Error('partial removal');} this.directories.delete(name);this.root.removeCalls++; }
}
const root=new Directory();root.removeCalls=0;
const makeRecording=async(id,status='ready')=>{const folder=await root.getDirectoryHandle(id,{create:true});const state={id,title:`title ${id}`,createdAt:'2026-11-02T00:00:00Z',status,outputs:[{name:'internal.mp4',size:3}]};(await folder.getFileHandle('state.json',{create:true})).data=Buffer.from(JSON.stringify(state));(await folder.getFileHandle('internal.mp4',{create:true})).data=Buffer.from([1,2,3]);const nested=await folder.getDirectoryHandle('nested',{create:true});(await nested.getFileHandle('nested.bin',{create:true})).data=Buffer.from([4,5]);return folder;};
const id='123e4567-e89b-42d3-a456-426614174000',partialId='123e4567-e89b-42d3-a456-426614174001',malformedId='123e4567-e89b-42d3-a456-426614174002',failedId='123e4567-e89b-42d3-a456-426614174003';
await makeRecording(id);await makeRecording(partialId);await makeRecording(failedId,'terminal_failure');
const sibling=await root.getDirectoryHandle('not-a-session',{create:true});(await sibling.getFileHandle('keep',{create:true})).data=Buffer.from('keep');
await assert.rejects(cleanupSaved(root,failedId),/manual/i);
assert.equal((await cleanupSaved(root,failedId,{manual:true})).alreadyRemoved,false);
const malformed=await root.getDirectoryHandle(malformedId,{create:true});(await malformed.getFileHandle('state.json',{create:true})).data=Buffer.from('{bad');
assert.equal((await cleanupSaved(root,malformedId,{manual:true})).alreadyRemoved,false);
await assert.rejects(cleanupSaved(root,id,{activeId:id,manual:true}),/active recording/i);
assert.equal((await root.getDirectoryHandle(id)).files.has('internal.mp4'),true);
const item=(await inventory(root)).find(entry=>entry.id===id);assert.equal(item.outputs[0].name,'internal.mp4');assert.equal(item.verified,undefined);
const spareId='123e4567-e89b-42d3-a456-426614174004',spare=await makeRecording(spareId);spare.files.set('state.next.json',spare.files.get('state.json'));spare.files.delete('state.json');(await spare.getFileHandle('state.json',{create:true})).data=Buffer.from('{cut');
assert.equal((await inventory(root)).find(entry=>entry.id===spareId).title,'title '+spareId,'a state file cut off by a full disk is replaced by its spare copy');
root.partialRemoval=true;await assert.rejects(cleanupSaved(root,partialId,{manual:true}),/partial removal/);assert(await root.getDirectoryHandle(partialId));
const phases=await(await(await root.getFileHandle('cleanup-history.jsonl')).getFile()).text();assert.deepEqual(phases.trim().split('\n').map(line=>JSON.parse(line).phase),['pending','complete','pending','complete','pending','terminal_failure']);
const removed=await cleanupSaved(root,id,{manual:true});assert.equal(removed.alreadyRemoved,false);assert.equal(removed.bytes,item.bytes);await assert.rejects(root.getDirectoryHandle(id),error=>error.name==='NotFoundError');
const count=root.removeCalls;assert.deepEqual(await cleanupSaved(root,id,{manual:true}),{id,alreadyRemoved:true,bytes:0});assert.equal(root.removeCalls,count);assert(await root.getDirectoryHandle('not-a-session'));
console.log('PASS: manual-only deletion without external proof, malformed and failed sessions, active guard, partial-failure journal, scoped removal, idempotency');
