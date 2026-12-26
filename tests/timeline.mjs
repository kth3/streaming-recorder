// Playback that goes back or lands on rounding noise, merged from real MP4 fragments. A track is a list of pieces
// [source, from, to, offset] in seconds, in append order. A later piece replaces what it overlaps, as in the player; everything
// else must be in the output once, at the moment it was played, with audio and video on the same clock.
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {Input,BlobSource,ALL_FORMATS,EncodedPacketSink} from '../vendor/mediabunny.mjs';
const {remux}=await import(process.env.REMUX||'../mux.mjs');

const ffmpeg=process.env.IMAGEIO_FFMPEG_EXE||path.resolve('work/tools/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe');
globalThis.EncodedAudioChunk=class{constructor(value){Object.assign(this,value);}};
globalThis.AudioDecoder=class{constructor(callbacks){this.callbacks=callbacks;}configure(){}decode(){this.callbacks.output({sampleRate:48000,numberOfChannels:1,close(){}});}async flush(){}close(){}};
const make=(...args)=>execFileSync(ffmpeg,[...args,'-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'],{stdio:['ignore','pipe','ignore'],maxBuffer:1e8});
function* boxes(data,start=0,end=data.length){for(let pos=start;pos+8<=end;){const size=data.readUInt32BE(pos);yield {type:data.toString('latin1',pos+4,pos+8),start:pos,end:pos+size};pos+=size;}}
const fragments=(data,each)=>{const parts=[];let from=0;for(const box of boxes(data))if(box.type==='moof'||box.type==='mfra'){if(box.start>from)parts.push(data.subarray(from,box.start));from=box.start;if(box.type==='mfra')break;}if(data.toString('latin1',from+4,from+8)!=='mfra')parts.push(data.subarray(from));return {parts,each};};
const video=(source,gop,bframes=0)=>fragments(make('-f','lavfi','-i',`${source}=size=320x180:rate=25`,'-t','8','-pix_fmt','yuv420p','-c:v','libx264','-bf',String(bframes),'-g',String(gop),'-keyint_min',String(gop),'-sc_threshold','0'),gop/25);
function audio(rate,seed,start=0){
  const data=make('-f','lavfi','-i',`anoisesrc=d=8:c=pink:r=${rate}:a=0.3:seed=${seed}`,'-c:a','aac','-b:a','96k','-frag_duration','500000');
  if(start)for(const moof of boxes(data))if(moof.type==='moof')for(const traf of boxes(data,moof.start+8,moof.end))if(traf.type==='traf')for(const tfdt of boxes(data,traf.start+8,traf.end))if(tfdt.type==='tfdt')data.writeBigUInt64BE(data.readBigUInt64BE(tfdt.start+12)+BigInt(Math.round(start*rate)),tfdt.start+12);
  return fragments(data,0.5);
}
async function inspect(blob){
  const input=new Input({source:new BlobSource(blob),formats:ALL_FORMATS}),result=[];
  try{for(const track of await input.getTracks()){const packets=[];for await(const packet of new EncodedPacketSink(track).packets())packets.push({hash:crypto.createHash('sha256').update(packet.data).digest('hex'),at:packet.timestamp,length:packet.duration});result.push({type:track.type,packets});}return result;}
  finally{input.dispose();}
}
async function store([id,...list]){
  const [head]=list[0][0].parts,parts=[head],offsets=[],pieces=[];let position=head.length;
  for(const [source,from,to,offset] of list){
    const cut=source.parts.slice(1+Math.round(from/source.each),1+Math.round(to/source.each));
    if(offsets.at(-1)?.[1]!==offset)offsets.push([offsets.length?position:0,offset]);
    pieces.push((await inspect(new Blob([head,...cut])))[0].packets.map(packet=>({...packet,at:packet.at+offset})));
    for(const part of cut){parts.push(part);position+=part.length;}
  }
  return {type:id[0]==='1'?'video':'audio',file:new File(parts,id+'.media'),offsets,pieces};
}
async function check(name,tracks,{files=1,until,gone=[0,0],cut=0.001}){
  const stored=await Promise.all(tracks.map(store)),outputs=[];
  await remux(stored.map(track=>track.file),async()=>{let data=Buffer.alloc(0);const output={};outputs.push(output);return {name,stream:new WritableStream({write(chunk){const end=chunk.position+chunk.data.length;if(end>data.length)data=Buffer.concat([data,Buffer.alloc(end-data.length)]);data.set(chunk.data,chunk.position);},close(){output.blob=new Blob([data]);}})};},stored.map(()=>'g'),undefined,stored.map(track=>track.offsets));
  assert.equal(outputs.length,files,name+': files');const parts=await Promise.all(outputs.map(output=>inspect(output.blob)));
  const pieces=type=>stored.filter(track=>track.type===type).flatMap(track=>track.pieces),times=type=>{const map=new Map();for(const packet of pieces(type).flat())map.set(packet.hash,[...(map.get(packet.hash)||[]),packet.at]);return map;};
  const played={video:times('video'),audio:times('audio')},written={video:new Map(),audio:new Map()};
  for(const part of parts){
    const packets=type=>part.find(track=>track.type===type).packets.toSorted((a,b)=>a.at-b.at),first=packets('video')[0];
    // The one clock shift that puts both tracks of this file back on the player's timeline.
    const shift=played.video.get(first.hash).map(at=>first.at-at).find(shift=>packets('video').every(packet=>played.video.get(packet.hash).some(at=>Math.abs(packet.at-at-shift)<0.002)));
    assert.notEqual(shift,undefined,name+': video at the moment it was played');
    for(const type of ['video','audio']){let previous=-Infinity;
      for(const packet of packets(type)){
        assert(played[type].get(packet.hash).some(at=>Math.abs(packet.at-at-shift)<0.002),`${name}: ${type} at the moment it was played`);
        assert(packet.at>previous+0.01,`${name}: ${type} in order, nothing doubled`);previous=packet.at;written[type].set(packet.hash+Math.round((packet.at-shift)*500),true);
      }}
  }
  for(const type of ['video','audio']){
    const list=pieces(type),margin=type==='video'?cut:0.05;
    for(const [index,piece] of list.entries())for(const packet of piece){
      if(packet.at>=until||type==='video'&&index===0&&packet.at>=gone[0]-0.001&&packet.at<gone[1]-0.001||list.slice(index+1).some(later=>packet.at>later[0].at-margin&&packet.at<later.at(-1).at+later.at(-1).length-0.001))continue;
      assert([-1,0,1].some(step=>written[type].has(packet.hash+(Math.round(packet.at*500)+step))),`${name}: ${type} at ${packet.at.toFixed(3)} is kept`);
    }
  }
}
const v1=video('testsrc2',25),v2=video('testsrc',25),slow=video('testsrc2',50),b1=video('testsrc2',25,2),b2=video('testsrc',25,2),a1=audio(48000,1),late=audio(44100,2,2.1);
// A seek back without a new init: the same file goes on with earlier times.
await check('seek back',[['1-0',[v1,4,8,0],[v1,0,4,0]],['2-0',[a1,4,8,0],[a1,0,4,0]]],{until:7.98});
await check('seek back with overlap',[['1-0',[v1,0,6,0],[v1,3,8,0]],['2-0',[a1,0,6,0],[a1,3,8,0]]],{until:7.98});
await check('seek back, then another version',[['1-0',[v1,3,6,0],[v1,0,2,0]],['1-1',[v2,2,8,0]],['2-0',[a1,3,6,0],[a1,0,8,0]]],{until:7.98});
await check('version that ends inside an older one',[['1-0',[v1,0,8,0]],['1-1',[v2,2,4,0]],['2-0',[a1,0,8,0]]],{until:7.98});
// B-frames that need a replaced frame go with it; that must not fail the merge. (Their stored times begin at 0.08 s.)
await check('B-frames cut inside a GOP',[['1-0',[b1,0,4,-0.08]],['1-1',[b2,0,4,2.12]],['2-0',[a1,0,6,0]]],{until:5.9,cut:0.09});
await check('short stop without audio',[['1-0',[v1,6,8,0],[v1,4,5,0],[v1,0,3,0]],['2-0',[a1,6,8,0],[a1,0,3,0]]],{until:7.98});
await check('offset that steps back',[['1-0',[slow,0,4,0],[slow,4,8,-3]],['1-1',[v2,5,8,0]],['2-0',[a1,0,8,0]]],{until:7.98});
// The keyframe at 2 + 0.26 s is looked up as 2.1 + 0.26 - 0.1 s, one rounding step later; missing it costs the new audio. A new
// audio format starts its file at a keyframe up to 0.1 s early, but the old audio plays up to the switch.
await check('audio switch at a keyframe',[['1-0',[slow,0,4,0.26]],['2-0',[a1,0,2,0.26]],['2-1',[late,0,3,0.26]]],{files:2,until:4.2});
// An audio packet at 1.92 s and a version that starts one rounding step after it.
await check('packet on a noisy boundary',[['1-0',[v1,0,4,0]],['1-1',[v2,0,4,1.9200000000000002]],['2-0',[a1,0,6,0]]],{until:5.9});
// Audio and video step back together inside a GOP.
for(const shift of [-1.024,-1,-0.08])await check('step back inside a GOP '+shift,[['1-0',[slow,0,4,0],[slow,4,8,shift]],['2-0',[a1,0,4,0],[a1,4,8,shift]]],{until:7.98+shift});
// A newer version is shown to its end; the player then lacks the frames that needed the replaced ones.
await check('newer version across an older keyframe',[['1-0',[slow,0,8,0]],['1-1',[v2,0,2,1]],['2-0',[a1,0,8,0]]],{until:7.98,gone:[3,4]});
await check('key covered for 80ms',[['1-0',[slow,0,8,0]],['1-1',[v2,0,1,1.08]],['2-0',[a1,0,8,0]]],{until:7.98,gone:[2.08,4]});
await check('audio change 48ms after key',[['1-0',[slow,0,4,0]],['2-0',[a1,0,2,0]],['2-1',[late,0,2,-0.052]]],{files:2,until:3.98});
const brief=fragments(make('-f','lavfi','-i','anoisesrc=d=0.06:r=44100:seed=3','-c:a','aac'),1);
const brief48=fragments(make('-f','lavfi','-i','anoisesrc=d=0.06:r=48000:seed=4','-c:a','aac'),1);
await check('two short audio versions',[['1-0',[slow,0,4,0]],['2-0',[brief48,0,1,0]],['2-1',[brief,0,1,0.09]]],{files:2,until:3.98});
await check('short final audio',[['1-0',[slow,0,4,0]],['2-0',[a1,0,2,0]],['2-1',[brief,0,1,2.048]]],{files:2,until:3.98});
// An audio format that changes away from any keyframe: the next file repeats the video from the last one.
await check('audio switch after the last keyframe',[['1-0',[slow,0,4,0]],['2-0',[a1,0,2,0]],['2-1',[late,0,3,0.1]]],{files:2,until:3.98});
await check('audio format replaced for a while',[['1-0',[slow,0,8,0]],['2-0',[a1,0,8,0]],['2-1',[late,0,2,0.2]]],{files:3,until:7.98});
await check('audio SourceBuffer replaced',[['1-0',[v1,0,8,0]],['2-0',[a1,0,2,0]],['3-0',[a1,2,8,0]]],{until:7.98});
await assert.rejects(check('two audio SourceBuffers at once',[['1-0',[v1,0,8,0]],['2-0',[a1,0,8,0]],['3-0',[a1,2,8,0]]],{until:0}),/자동 선택할 수 없음/);
// Replacements leave a short gap where the old keyframe and audio still play.
const fine=video('testsrc',5);
await check('old key in a short gap',[['1-0',[v1,0,4,0]],['1-1',[fine,0.4,1,0],[fine,1.2,2,0]],['2-0',[a1,0,4,0]]],{until:3.98});
const fineAudio=fragments(make('-f','lavfi','-i','anoisesrc=d=4:r=48000:seed=7','-c:a','aac','-frag_duration','200000'),0.2);
await check('old audio in a short gap',[['1-0',[v1,0,4,0]],['2-0',[a1,0,4,0]],['2-1',[fineAudio,0,1,0],[fineAudio,1.2,2,0]]],{until:3.98});
// A gap within a GOP cannot be filled by switching away from the key its remaining frames depend on.
const splitGop=fragments(make('-f','lavfi','-i','testsrc=size=320x180:rate=25','-t','2','-pix_fmt','yuv420p','-c:v','libx264','-bf','0','-g','50','-frag_duration','1000000'),1);
for(const gap of [1/12800,0.04])await check('gap inside GOP '+gap,[['1-0',[v1,0,4,0]],['1-1',[splitGop,0,1,0],[splitGop,1,2,gap]],['2-0',[a1,0,4,0]]],{until:3.98,gone:[1,3]});
await check('no audio packet in one tick',[['1-0',[v1,0,6,0]],['2-0',[a1,0,6,0]],['2-1',[late,0,1,0],[late,1,2,1/44100]]],{files:3,until:5.98});
// Audio reverts at 1.998 s, but the first restored packet belongs to the next resolution at 2 s.
const smaller=fragments(make('-f','lavfi','-i','testsrc=size=160x90:rate=25','-t','2','-pix_fmt','yuv420p','-c:v','libx264','-bf','0','-g','50'),2);
const replacement=audio(44100,9),tail=(await inspect(new Blob(replacement.parts.slice(0,5))))[0].packets.at(-1);
await check('audio returns across resolution cut',[['1-0',[slow,0,2,0]],['1-1',[smaller,0,2,2]],['2-0',[a1,0,4,0]],['2-1',[replacement,0,2,1.998-tail.at-tail.length]]],{files:2,until:3.98});
// A file that ends inside a segment (the player gave it up on a seek), and the one that goes on after it.
{const cutOff={parts:[...v1.parts.slice(0,4),v1.parts[4].subarray(0,v1.parts[4].length>>1)],each:1};
  await check('segment cut off by a seek',[['1-0',[cutOff,0,4,0]],['1-1',[v1,4,8,0]],['2-0',[a1,0,8,0]]],{until:7.98});}
// Recordings up to 1.0.9 do not tell where their data was played: no guess is made about what replaced what.
{const files=['1-0','1-1'].map((id,i)=>new File([v1,v2][i].parts,id+'.media'));
  await assert.rejects(remux(files,()=>assert.fail('nothing is written'),['g','g'],undefined,[[],[]]),/확정할 수 없음/);}
console.log('PASS: seeks back within a version, newer versions inside older ones, stops without audio, offsets that step back, keyframes and packets on rounding noise: everything not replaced is kept once, in sync');
