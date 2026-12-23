import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {Input,BlobSource,ALL_FORMATS,EncodedPacketSink} from '../vendor/mediabunny.mjs';
import {remux} from '../mux.mjs';

const ffmpeg=process.env.IMAGEIO_FFMPEG_EXE||path.resolve('work/tools/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'recorder-gop-'));
globalThis.EncodedAudioChunk=class{constructor(value){Object.assign(this,value);}};
globalThis.AudioDecoder=class{
  constructor(callbacks){this.callbacks=callbacks;}
  configure(){}
  decode(){this.callbacks.output({sampleRate:48000,numberOfChannels:1,close(){}});}
  async flush(){}
  close(){}
};
async function inspect(file){
  const input=new Input({source:new BlobSource(await fs.openAsBlob(file)),formats:ALL_FORMATS});
  try{
    const result=[];
    for(const track of await input.getTracks()){
      const sink=new EncodedPacketSink(track),packets=[];
      for await(const packet of sink.packets())packets.push({hash:crypto.createHash('sha256').update(packet.data).digest('hex'),timestamp:packet.timestamp,duration:packet.duration,sequenceNumber:packet.sequenceNumber});
      result.push({type:track.type,packets});
    }
    return result;
  }finally{input.dispose();}
}
function patchAudioOverlap(file){
  const data=fs.readFileSync(file),readBoxes=(start,end)=>{const boxes=[];for(let pos=start;pos+8<=end;){let size=data.readUInt32BE(pos),header=8;if(size===1){size=Number(data.readBigUInt64BE(pos+8));header=16;}if(!size||pos+size>end)break;boxes.push({type:data.toString('ascii',pos+4,pos+8),start:pos,content:pos+header,end:pos+size});pos+=size;}return boxes;};
  const epoch=16344n*48000n;
  let patched=false;
  for(const moof of readBoxes(0,data.length).filter(box=>box.type==='moof'))for(const traf of readBoxes(moof.content,moof.end).filter(box=>box.type==='traf')){
    const boxes=readBoxes(traf.content,traf.end),tfhd=boxes.find(box=>box.type==='tfhd'),tfdt=boxes.find(box=>box.type==='tfdt');
    if(!tfhd||!tfdt||data.readUInt32BE(tfhd.content+4)!==2)continue;
    const version=data[tfdt.content],offset=tfdt.content+4,value=version?data.readBigUInt64BE(offset):BigInt(data.readUInt32BE(offset));
    let changed=value+epoch;
    if(data.readUInt32BE(tfhd.content+4)===2&&value>=96000n&&value<=192000n){changed-=3328n;patched=true;}
    if(version)data.writeBigUInt64BE(changed,offset);else data.writeUInt32BE(Number(changed),offset);
  }
  assert(patched,'audio tfdt fragment not found');fs.writeFileSync(file,data);
}
async function run(name,filter,duration=8,fragmented=false){
  const source=path.join(dir,`${name}.mp4`),output=path.join(dir,`${name}-remux.mp4`);
  const args=['-y','-f','lavfi','-i','testsrc=size=320x180:rate=25','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t',String(duration)];
  if(filter)args.push('-vf',filter,'-fps_mode','passthrough');
  args.push('-c:v','libx264','-bf','3','-g','50','-keyint_min','50','-sc_threshold','0','-c:a','aac','-b:a','96k','-shortest');
  if(fragmented)args.push('-video_track_timescale','48000','-movflags','+frag_keyframe+empty_moov+default_base_moof','-frag_duration','2000000');
  args.push(source);
  execFileSync(ffmpeg,args,{stdio:'ignore'});
  if(fragmented)patchAudioOverlap(source);
  const before=await inspect(source);
  const result=await remux([await fs.openAsBlob(source)],async()=>{
    const fd=fs.openSync(output,'w');
    return{name:output,stream:new WritableStream({write(chunk){let n=0;while(n<chunk.data.length)n+=fs.writeSync(fd,chunk.data,n,chunk.data.length-n,chunk.position+n);},close(){fs.closeSync(fd);},abort(){fs.closeSync(fd);}})};
  });
  return{source:before,output:await inspect(output),result};
}
async function runCachedAudio(){
  const source=path.join(dir,'cached-audio.mp4'),output=path.join(dir,'cached-audio-remux.mp4');
  execFileSync(ffmpeg,['-y','-f','lavfi','-i','testsrc=size=320x180:rate=25','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','70','-vf','setpts=PTS+60/TB','-fps_mode','passthrough','-c:v','libx264','-g','50','-keyint_min','50','-sc_threshold','0','-c:a','aac','-b:a','96k',source],{stdio:'ignore'});
  const before=await inspect(source),result=await remux([await fs.openAsBlob(source)],async()=>{
    const fd=fs.openSync(output,'w');return{name:output,stream:new WritableStream({write(chunk){let n=0;while(n<chunk.data.length)n+=fs.writeSync(fd,chunk.data,n,chunk.data.length-n,chunk.position+n);},close(){fs.closeSync(fd);},abort(){fs.closeSync(fd);}})};
  });
  return{before,after:await inspect(output),result};
}
const normal=await run('normal-bframes');
  assert.equal(normal.result[0].timestampRepairs.length,0);
  const broken=await run('overlap-bframes','setpts=if(gte(N\\,48100)\\,PTS-0.048/TB\\,PTS)',1925);
  const repairs=broken.result[0].timestampRepairs;
  assert.equal(repairs.length,1);
  assert(Math.abs(repairs[0].shift-0.04)<0.002,`unexpected repair ${JSON.stringify(repairs[0])}`);
  for(const test of [normal,broken]){
    assert.deepEqual(test.output.map(track=>track.type),test.source.map(track=>track.type));
    for(let i=0;i<test.source.length;i++){
      const before=test.source[i],after=test.output[i];
      assert.equal(after.packets.length,before.packets.length,`${before.type} packet count`);
      assert.deepEqual(after.packets.map(packet=>packet.hash),before.packets.map(packet=>packet.hash),`${before.type} decode order/data`);
      if(before.type==='video'){
        const repair=test.result[0].timestampRepairs[0];
        const base=after.packets[0].timestamp-before.packets[0].timestamp;
        for(let n=0;n<before.packets.length;n++){
          const expected=base+(repair&&before.packets[n].sequenceNumber>=repair.sequenceNumber?repair.totalShift:0);
          const delta=after.packets[n].timestamp-before.packets[n].timestamp;
          assert(Math.abs(delta-expected)<0.0001,`video packet ${n} timestamp delta ${delta}, expected ${expected}`);
        }
      }else{
        const delta=after.packets[0].timestamp-before.packets[0].timestamp;
        for(let n=1;n<before.packets.length;n++)assert(Math.abs(after.packets[n].timestamp-before.packets[n].timestamp-delta)<0.0001,'audio timeline drift');
      }
    }
  }
  const audio=await run('audio-fragments',null,8,true);
  const inputAudio=audio.source.find(track=>track.type==='audio'),outputAudio=audio.output.find(track=>track.type==='audio');
  const audioRepairs=audio.result[0].timestampRepairs.filter(repair=>repair.type==='audio');
  assert(audioRepairs.some(repair=>repair.at>3600));
  assert(Math.abs(audioRepairs[0].shift-0.048)<0.002,`unexpected audio overlap repair ${JSON.stringify(audioRepairs[0])}`);
  let previousMax=-Infinity,rawOverlap=0;
  for(const packet of inputAudio.packets){if(packet.timestamp<previousMax)rawOverlap=Math.max(rawOverlap,previousMax-packet.timestamp);previousMax=Math.max(previousMax,packet.timestamp);}
  assert(Math.abs(rawOverlap-0.048)<0.002,`fixture did not reproduce 48ms audio overlap: ${rawOverlap}`);
  assert.equal(outputAudio.packets.length,inputAudio.packets.length);
  assert.deepEqual(outputAudio.packets.map(packet=>packet.hash),inputAudio.packets.map(packet=>packet.hash));
  for(let i=1;i<outputAudio.packets.length;i++)assert(outputAudio.packets[i].timestamp>=outputAudio.packets[i-1].timestamp,'audio output timestamp order');
const cached=await runCachedAudio(),cachedVideo=cached.before.find(track=>track.type==='video'),cachedInputAudio=cached.before.find(track=>track.type==='audio'),cachedOutputVideo=cached.after.find(track=>track.type==='video'),cachedOutputAudio=cached.after.find(track=>track.type==='audio');
assert(cachedVideo.packets[0].timestamp>59);
assert(cachedInputAudio.packets.at(-1).timestamp>cachedVideo.packets[0].timestamp);
assert(cachedOutputVideo.packets[0].timestamp<0.1,'cached audio must not create a long blank lead');
assert(cachedOutputAudio.packets[0].timestamp<0.05,'audio should start near video');
assert(cachedOutputAudio.packets.length<cachedInputAudio.packets.length,'pre-start cached packets should be trimmed');
function shiftVideo(file,seconds,from=0){
  const data=fs.readFileSync(file);
  function boxes(start,end){const result=[];for(let pos=start;pos+8<=end;){const size=data.readUInt32BE(pos);assert(size>=8&&pos+size<=end);result.push({type:data.toString('ascii',pos+4,pos+8),start:pos+8,end:pos+size});pos+=size;}return result;}
  let count=0;
  for(const moof of boxes(0,data.length).filter(box=>box.type==='moof'))for(const traf of boxes(moof.start,moof.end).filter(box=>box.type==='traf'))for(const tfdt of boxes(traf.start,traf.end).filter(box=>box.type==='tfdt')){
    const at=tfdt.start+4,shift=BigInt(seconds)*48000n;
    const value=data[tfdt.start]?data.readBigUInt64BE(at):BigInt(data.readUInt32BE(at));
    if(value>=BigInt(from)*48000n){if(data[tfdt.start])data.writeBigUInt64BE(value+shift,at);else data.writeUInt32BE(Number(value+shift),at);}
    count++;
  }
  assert(count>0,'video tfdt fragments not found');fs.writeFileSync(file,data);
}
async function runSwitch(name,starts,sizes,segmentDuration=4,seekBack=false){
  const duration=starts.at(-1)+segmentDuration,files=[],outputs=[];
  const fragmented=['-movflags','+frag_keyframe+empty_moov+default_base_moof','-frag_duration','1000000'];
  for(const [index,start] of starts.entries()){
    if(seekBack&&index===2)break;
    const file=path.join(dir,`${name}-v${index}.mp4`);
    execFileSync(ffmpeg,['-y','-f','lavfi','-i',`testsrc=size=${sizes[index]}:rate=25`,'-t',String(seekBack?(index===0?6:4):segmentDuration),'-c:v','libx264','-g','25','-bf','0','-video_track_timescale','48000',...fragmented,file],{stdio:'ignore'});
    shiftVideo(file,start);files.push(file);
    if(seekBack&&index===0)shiftVideo(file,4,4);
  }
  const audioFile=path.join(dir,`${name}-audio.mp4`);
  execFileSync(ffmpeg,['-y','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t',String(duration),'-c:a','aac',...fragmented,audioFile],{stdio:'ignore'});
  const sourceAudio=(await inspect(audioFile))[0].packets;
  const sourceVideos=await Promise.all(files.map(async file=>(await inspect(file))[0].packets));
  if(seekBack)sourceVideos.push(sourceVideos[0]);
  // Input order must not decide which init version owns an overlapping interval.
  const blobs=await Promise.all([...files.slice().reverse(),audioFile].map(file=>fs.openAsBlob(file)));
  const result=await remux(blobs,async(part,format)=>{
    const file=path.join(dir,`${name}-out${part}.${format}`),fd=fs.openSync(file,'w');outputs.push(file);
    return{name:file,stream:new WritableStream({write(chunk){let n=0;while(n<chunk.data.length)n+=fs.writeSync(fd,chunk.data,n,chunk.data.length-n,chunk.position+n);},close(){fs.closeSync(fd);},abort(){fs.closeSync(fd);}})};
  },blobs.map(()=>'switch-group'));
  if(!seekBack)assert.equal(result.length,new Set(sizes).size,`${name}: output count`);
  else assert.equal(result.length,sizes[0]===sizes[1]?1:3,`${name}: output count`);
  assert(result.every(output=>output.timestampRepairs.length===0),`${name}: unexpected repairs`);
  const allAudio=[],allVideo=[],audioSequenceNumbers=[];
  let segmentIndex=0;
  for(const file of outputs){
    const tracks=await inspect(file),video=tracks.find(track=>track.type==='video').packets,audio=tracks.find(track=>track.type==='audio').packets;
    const start=starts[segmentIndex],base=video[0].timestamp-start;
    let end=segmentIndex+1;while(end<starts.length&&sizes[end]===sizes[segmentIndex])end++;
    const boundary=starts[end]??duration;
    const expectedVideo=sourceVideos.slice(segmentIndex,end).flatMap((packets,index)=>packets.filter(packet=>(!seekBack||packet.timestamp>=starts[segmentIndex+index])&&packet.timestamp<(starts[segmentIndex+index+1]??duration)));
    assert.deepEqual(video.map(packet=>packet.hash),expectedVideo.map(packet=>packet.hash),`${name}: video overlap/data`);
    for(let i=1;i<video.length;i++)assert(video[i].timestamp>video[i-1].timestamp&&video[i].timestamp-video[i-1].timestamp<0.041,`${name}: video gap/order at ${i}`);
    const expectedAudio=sourceAudio.filter(packet=>packet.timestamp>=start-(segmentIndex===0?0.05:0)&&packet.timestamp<boundary);
    assert.deepEqual(audio.map(packet=>packet.hash),expectedAudio.map(packet=>packet.hash),`${name}: audio partition/data`);
    audioSequenceNumbers.push(...expectedAudio.map(packet=>packet.sequenceNumber));
    for(let i=0;i<audio.length;i++)assert(Math.abs(audio[i].timestamp-expectedAudio[i].timestamp-base)<0.0001,`${name}: growing A/V offset at ${i}`);
    const videoEnd=video.at(-1).timestamp+video.at(-1).duration,audioEnd=audio.at(-1).timestamp+audio.at(-1).duration;
    assert(Math.abs(videoEnd-audioEnd)<0.1,`${name}: audio/video duration mismatch`);
    assert(Math.abs(videoEnd-video[0].timestamp-(boundary-start))<0.05,`${name}: output duration`);
    allAudio.push(...audio);allVideo.push(...video);segmentIndex=end;
  }
  assert(allAudio.length<=sourceAudio.length&&allAudio.length>=sourceAudio.length-2,`${name}: total audio packet count`);
  assert.equal(allVideo.length,duration*25,`${name}: total video duration`);
  assert.equal(new Set(audioSequenceNumbers).size,allAudio.length,`${name}: audio packet emitted twice`);
}
// Moves every tfdt by a tick count, so a split-off fragment keeps its absolute time like a re-initialised MSE track.
function shiftTicks(file,ticks){
  const data=fs.readFileSync(file);
  function boxes(start,end){const result=[];for(let pos=start;pos+8<=end;){const size=data.readUInt32BE(pos);if(size<8||pos+size>end)break;result.push({type:data.toString('ascii',pos+4,pos+8),start:pos+8,end:pos+size});pos+=size;}return result;}
  let count=0;
  for(const moof of boxes(0,data.length).filter(box=>box.type==='moof'))for(const traf of boxes(moof.start,moof.end).filter(box=>box.type==='traf'))for(const tfdt of boxes(traf.start,traf.end).filter(box=>box.type==='tfdt')){
    const at=tfdt.start+4;if(data[tfdt.start])data.writeBigUInt64BE(data.readBigUInt64BE(at)+BigInt(ticks),at);else data.writeUInt32BE(data.readUInt32BE(at)+ticks,at);count++;
  }
  assert(count>0,'tfdt fragments not found');fs.writeFileSync(file,data);
}
// Audio re-initialised mid-recording (same or changed decoder config, a seek back), optionally while the video also switches
// version. Noise audio gives every packet distinct data, so each output packet can be traced to its source by hash.
async function runAudioVersions(name,{audioSplit,videoSplit,rate1=48000,seekBack=false}){
  const fragmented=['-movflags','+frag_keyframe+empty_moov+default_base_moof'],file=suffix=>path.join(dir,`${name}-${suffix}.mp4`),outputs=[];
  const encodeVideo=(target,seconds)=>execFileSync(ffmpeg,['-y','-f','lavfi','-i','testsrc=size=320x180:rate=25','-t',String(seconds),'-c:v','libx264','-bf','0','-g','50','-keyint_min','50','-sc_threshold','0','-video_track_timescale','48000',...fragmented,target],{stdio:'ignore'});
  const noise=(target,seconds,rate,seed)=>execFileSync(ffmpeg,['-y','-f','lavfi','-i',`anoisesrc=d=${seconds}:c=pink:r=${rate}:a=0.3:seed=${seed}`,'-c:a','aac','-ac','2','-b:a','96k',...fragmented,'-frag_duration','500000',target],{stdio:'ignore'});
  const videoFiles=[];
  if(videoSplit){encodeVideo(file('whole'),8);
    execFileSync(ffmpeg,['-y','-i',file('whole'),'-t',String(videoSplit),'-c','copy',...fragmented,file('v0')],{stdio:'ignore'});
    execFileSync(ffmpeg,['-y','-ss',String(videoSplit),'-i',file('whole'),'-c','copy',...fragmented,file('v1')],{stdio:'ignore'});shiftTicks(file('v1'),videoSplit*48000);videoFiles.push(file('v0'),file('v1'));}
  else{encodeVideo(file('v'),8);videoFiles.push(file('v'));}
  if(seekBack){
    // Older version: 2 s from mid-video, appended first. Newer version: the whole timeline after seeking back to 0.
    noise(file('a0'),2,48000,2);shiftTicks(file('a0'),Math.round(audioSplit*48000));noise(file('a1'),8,48000,1);
  }else{
    noise(file('a'),8,48000,1);
    execFileSync(ffmpeg,['-y','-i',file('a'),'-t',String(audioSplit),'-c','copy',...fragmented,file('a0')],{stdio:'ignore'});
    const head=(await inspect(file('a0')))[0].packets,headEnd=head.at(-1).timestamp+head.at(-1).duration;
    // A copy cut repeats the boundary packet; place the newer part where that packet is, so the two overlap by one packet
    // the way a re-appended segment does.
    if(rate1===48000){execFileSync(ffmpeg,['-y','-ss',String(audioSplit),'-i',file('a'),'-c','copy',...fragmented,file('a1')],{stdio:'ignore'});
      const firstHash=(await inspect(file('a1')))[0].packets[0].hash,match=head.find(packet=>packet.hash===firstHash);shiftTicks(file('a1'),Math.round((match?match.timestamp:headEnd)*48000));}
    else{noise(file('a1'),8-audioSplit,rate1,3);shiftTicks(file('a1'),Math.round(headEnd*rate1));}
  }
  const sourceVideo=(await Promise.all(videoFiles.map(async f=>(await inspect(f))[0].packets))).flat(),a1=(await inspect(file('a1')))[0].packets;
  // Older-version packets overwritten by the newer one are not expected in the output.
  const a0=(await inspect(file('a0')))[0].packets.filter(packet=>seekBack||packet.timestamp<a1[0].timestamp-1e-6);
  assert.equal(new Set([...a0,...a1].map(p=>p.hash)).size,a0.length+a1.length,`${name}: fixture audio packets must be distinct`);
  const names=[...videoFiles.map((f,i)=>`1-${i}.media`),'2-0.media','2-1.media'];
  const blobs=await Promise.all([...videoFiles,file('a0'),file('a1')].map(async(f,i)=>new File([await fs.promises.readFile(f)],names[i])));
  const result=await remux(blobs,async(part,format)=>{
    const out=path.join(dir,`${name}-out${part}.${format}`),fd=fs.openSync(out,'w');outputs.push(out);
    return{name:out,stream:new WritableStream({write(chunk){let n=0;while(n<chunk.data.length)n+=fs.writeSync(fd,chunk.data,n,chunk.data.length-n,chunk.position+n);},close(){fs.closeSync(fd);},abort(){fs.closeSync(fd);}})};
  },blobs.map(()=>'audio-versions'));
  const parts=await Promise.all(outputs.map(inspect)),video=parts.flatMap(tracks=>tracks.find(t=>t.type==='video').packets),audio=parts.flatMap(tracks=>tracks.find(t=>t.type==='audio').packets);
  assert.deepEqual(video.map(p=>p.hash),sourceVideo.map(p=>p.hash),`${name}: every video frame kept once, in order`);
  assert.equal(new Set(audio.map(p=>p.hash)).size,audio.length,`${name}: no audio packet emitted twice`);
  for(const tracks of parts){const packets=tracks.find(t=>t.type==='audio').packets;for(let i=1;i<packets.length;i++)assert(packets[i].timestamp>=packets[i-1].timestamp,`${name}: audio order`);}
  const emitted=new Set(audio.map(p=>p.hash)),missing=packets=>packets.filter(p=>!emitted.has(p.hash));
  return{result,parts,a0,a1,audio,missing};
}
{
  const same=await runAudioVersions('audio-version-same-config',{audioSplit:4.02});
  assert.equal(same.result.length,1,'same-config audio versions stay in one file');
  assert.deepEqual(same.audio.map(p=>p.hash),[...same.a0,...same.a1].map(p=>p.hash),'audio versions joined without a gap');
  const changed=await runAudioVersions('audio-version-config-change',{audioSplit:4.02,rate1:44100});
  assert.equal(changed.result.length,2,'a decoder-config change starts a new file');
  const firstVideo=changed.parts[0].find(t=>t.type==='video').packets;
  assert(Math.abs(firstVideo.at(-1).timestamp+firstVideo.at(-1).duration-firstVideo[0].timestamp-4)<0.05,'the split uses the keyframe just before the audio switch, not the next GOP');
  assert.deepEqual(changed.missing(changed.a1),[],'all audio of the new config is kept');
  assert.deepEqual(changed.missing(changed.a0.filter(p=>p.timestamp<3.95)),[],'old-config audio before the split is kept');
  for(const audioSplit of [4.03,6.037]){
    const both=await runAudioVersions(`audio-version-video-switch-${audioSplit}`,{audioSplit,videoSplit:4});
    assert.deepEqual(both.missing([...both.a0,...both.a1].filter(p=>p.timestamp<7.95)),[],`audio around a video switch is kept (${audioSplit})`);
  }
  // A seek back makes the newer version start earlier than the older one; the newer version must win everywhere it plays.
  const back=await runAudioVersions('audio-version-seek-back',{audioSplit:3.0,seekBack:true});
  assert.deepEqual(back.audio.map(p=>p.hash),back.a1.map(p=>p.hash),'after a seek back the newest audio version plays throughout');
}
// SourceBuffer.timestampOffset: the raw timeline restarts at 0 (an ad, a DASH period) while playback goes on.
async function runOffset(name,oldStart){
  const fragmented=['-movflags','+frag_keyframe+empty_moov+default_base_moof'],file=suffix=>path.join(dir,`${name}-${suffix}.mp4`);
  const video=(target,source,seconds)=>execFileSync(ffmpeg,['-y','-f','lavfi','-i',`${source}=size=320x180:rate=25`,'-t',String(seconds),'-pix_fmt','yuv420p','-c:v','libx264','-bf','2','-g','50','-video_track_timescale','48000',...fragmented,target],{stdio:'ignore'});
  const audio=(target,seconds,seed)=>execFileSync(ffmpeg,['-y','-f','lavfi','-i',`anoisesrc=d=${seconds}:c=pink:r=48000:a=0.3:seed=${seed}`,'-c:a','aac','-b:a','96k',...fragmented,'-frag_duration','500000',target],{stdio:'ignore'});
  video(file('v0'),'testsrc',4);video(file('v1'),'testsrc2',8);audio(file('a0'),4,1);audio(file('a1'),8,2);
  if(oldStart)for(const suffix of ['v0','a0'])shiftTicks(file(suffix),oldStart*48000);
  const names=['v0','v1','a0','a1'],[v0,v1,a0,a1]=await Promise.all(names.map(async suffix=>(await inspect(file(suffix)))[0].packets));
  const blobs=await Promise.all(names.map(async(suffix,i)=>new File([await fs.promises.readFile(file(suffix))],['1-0.media','1-1.media','2-0.media','2-1.media'][i])));
  const {result,parts}=await remuxToFiles(name,blobs,[0,oldStart+4,0,oldStart+4].map(offset=>[[0,offset]]));
  assert.equal(result.length,1,`${name}: one file`);const out=type=>parts[0].find(t=>t.type===type).packets;
  assert.deepEqual(out('video').map(p=>p.hash),[...v0,...v1].map(p=>p.hash),`${name}: old video, then all of the new one`);
  const heard=new Set(out('audio').map(p=>p.hash));assert(a1.every(p=>heard.has(p.hash)),`${name}: all new audio`);assert(a0.filter(p=>p.timestamp>=v0[0].timestamp&&p.timestamp<oldStart+4-0.03).every(p=>heard.has(p.hash)),`${name}: old audio up to the switch`);
  const at=(packets,hash)=>packets.find(p=>p.hash===hash).timestamp;
  assert(Math.abs(at(out('video'),v1[0].hash)-v1[0].timestamp-at(out('audio'),a1[0].hash)+a1[0].timestamp)<0.03,`${name}: audio and video stay in sync after the switch`);
}
async function remuxToFiles(name,blobs,offsets){
  const outputs=[],result=await remux(blobs,async(part,format)=>{
    const out=path.join(dir,`${name}-out${part}.${format}`),fd=fs.openSync(out,'w');outputs.push(out);
    return{name:out,stream:new WritableStream({write(chunk){let n=0;while(n<chunk.data.length)n+=fs.writeSync(fd,chunk.data,n,chunk.data.length-n,chunk.position+n);},close(){fs.closeSync(fd);},abort(){fs.closeSync(fd);}})};
  },blobs.map(()=>'g'),undefined,offsets);
  return{result,parts:await Promise.all(outputs.map(inspect))};
}
await runOffset('offset-same-start',0);
await runOffset('offset-raw-overlap',4);
// Two audio tracks in one file (languages) are both kept.
{
  const source=path.join(dir,'two-audio.mp4');
  execFileSync(ffmpeg,['-y','-f','lavfi','-i','testsrc=size=320x180:rate=25','-f','lavfi','-i','anoisesrc=c=pink:r=48000:a=0.3:seed=1','-f','lavfi','-i','anoisesrc=c=pink:r=48000:a=0.3:seed=2','-map','0:v','-map','1:a','-map','2:a','-t','4','-c:v','libx264','-c:a','aac','-b:a','96k',source],{stdio:'ignore'});
  const {result,parts}=await remuxToFiles('two-audio',[new File([await fs.promises.readFile(source)],'1-0.media')]),sources=await inspect(source);
  assert.equal(result.length,1);assert.deepEqual(parts[0].map(t=>[t.type,t.packets.map(p=>p.hash)]),sources.map(t=>[t.type,t.packets.map(p=>p.hash)]),'every track of the file is kept in order');
}
// One stored file whose offset changes on the way: every packet is kept, in order, at the time it was played.
{
  const hash=packets=>packets.map(p=>p.hash),video=(target,args)=>execFileSync(ffmpeg,['-y','-f','lavfi','-i','testsrc2=size=320x180:rate=25','-pix_fmt','yuv420p',...args,target],{stdio:'ignore'});
  const split=(data,start)=>{const parts=[];let pos=0,from=0;while(pos+8<=data.length){if(start(data,pos)&&pos){parts.push(data.subarray(from,pos));from=pos;}pos+=data.readUInt32BE(pos);}parts.push(data.subarray(from));return parts;};
  const single=async(name,parts,offsets,more=[],moreOffsets=[])=>{const table=[];let at=0;parts.forEach((part,i)=>{if(table.at(-1)?.[1]!==offsets[i])table.push([at,offsets[i]]);at+=part.length;});
    const {result,parts:out}=await remuxToFiles(name,[new File([Buffer.concat(parts)],'1-0.media'),...more],[table,...moreOffsets]);assert.equal(result.length,1,name+': one file');return out[0][0].packets;};
  // A 0.06 s step between two keyframes must not cost the rest of the GOP.
  const gop=path.join(dir,'jitter.mp4');video(gop,['-t','4','-c:v','libx264','-bf','0','-g','25','-keyint_min','25','-sc_threshold','0','-movflags','+empty_moov+default_base_moof','-frag_duration','200000']);
  const moofs=split(fs.readFileSync(gop),(data,pos)=>data.toString('latin1',pos+4,pos+8)==='moof'),before=(await inspect(gop))[0].packets,jitter=await single('jitter',moofs,moofs.map((_,i)=>i<=7?0:0.06));
  assert.deepEqual(hash(jitter),hash(before),'jitter: every frame');assert(Math.abs(jitter.at(-1).timestamp-jitter[0].timestamp-3.96-0.06)<0.002,'jitter: played length');
  // The stored timeline restarts with every segment, more than 200 times, then the player switches version. MP4 and WebM.
  for(const type of ['mp4','webm']){
    const one=path.join(dir,'restart.'+type);let head,body;
    if(type==='mp4'){video(one,['-t','1','-c:v','libx264','-bf','0','-g','25','-movflags','+frag_keyframe+empty_moov+default_base_moof']);[head,...body]=split(fs.readFileSync(one),(data,pos)=>data.toString('latin1',pos+4,pos+8)==='moof');body=Buffer.concat(body);const end=body.lastIndexOf('mfra');if(end>0)body=body.subarray(0,end-4);}
    else{const data=execFileSync(ffmpeg,['-f','lavfi','-i','testsrc2=size=320x180:rate=25','-pix_fmt','yuv420p','-t','1','-c:v','libvpx','-g','25','-f','webm','pipe:1'],{stdio:['ignore','pipe','ignore'],maxBuffer:1e8}),cluster=data.indexOf(Buffer.from('1f43b675','hex')),cues=data.indexOf(Buffer.from('1c53bb6b','hex'),cluster);head=data.subarray(0,cluster);body=data.subarray(cluster,cues<0?undefined:cues);}
    const source=(await inspect(await (async()=>{const file=path.join(dir,'restart-one.'+type);fs.writeFileSync(file,Buffer.concat([head,body]));return file;})()))[0].packets;assert.equal(source.length,25);
    const count=210,next=new File([Buffer.concat([head,body])],'1-1.media'),out=await single('restart-'+type,[head,...Array(count).fill(body)],[0,...Array.from({length:count},(_,i)=>i)],[next],[[[0,count]]]);
    assert.deepEqual(hash(out),Array(count+1).fill(hash(source)).flat(),type+' restarts: every frame in order');
    for(let i=1;i<out.length;i++)assert(Math.abs(out[i].timestamp-out[i-1].timestamp-0.04)<0.002,type+' restarts: steady frame times at '+i);
  }
  // Two versions at the same moment, apart only by rounding noise: the later append replaced the earlier one.
  const older=fs.readFileSync(gop),newer=Buffer.from(older);for(const part of split(newer,()=>true))if(part.toString('latin1',4,8)==='mdat')part[part.length-1]^=255;
  const newerFile=path.join(dir,'newer.mp4');fs.writeFileSync(newerFile,newer);const versions=[new File([older],'1-0.media'),new File([newer],'1-1.media')];
  const tie=await remuxToFiles('tie',versions,[[[0,0.1+0.2]],[[0,0.3]]]);assert.deepEqual(hash(tie.parts[0][0].packets),hash((await inspect(newerFile))[0].packets),'the newest version wins, without a doubled frame');
  await assert.rejects(remuxToFiles('tie-unknown',[new File([older],'1-0.media'),new File([newer],'3-0.media')]),/확정할 수 없음/,'different SourceBuffers are never chosen between');
}
// The first of two audio tracks is empty in the later version: the second must not move into its place.
{
  const fragmented=['-movflags','+frag_keyframe+empty_moov+default_base_moof'],make=(name,args)=>{const file=path.join(dir,name);execFileSync(ffmpeg,['-y',...args,...fragmented,file],{stdio:'ignore'});return file;};
  const noise=seed=>['-f','lavfi','-i',`anoisesrc=c=pink:r=48000:a=0.3:seed=${seed}`],pair=(name,a,b)=>make(name,[...noise(a),...noise(b),'-map','0:a','-map','1:a','-t','4','-c:a','aac','-b:a','96k','-frag_duration','500000']);
  const video=make('lanes-v.mp4',['-f','lavfi','-i','testsrc=size=320x180:rate=25','-t','8','-c:v','libx264','-bf','0','-g','25']),first=pair('lanes-0.mp4',1,2),second=pair('lanes-1.mp4',3,4);
  const data=fs.readFileSync(second);let at=0;while((at=data.indexOf('traf',at+1))>0)if(data.indexOf('tfhd',at)===at+8&&data.readUInt32BE(at+16)===1)data.write('free',at,'latin1');fs.writeFileSync(second,data);
  const [a,b]=await inspect(first),empty=(await inspect(second)).map(t=>t.packets);assert.deepEqual(empty.map(p=>p.length>0),[false,true]);
  const {result,parts}=await remuxToFiles('lanes',await Promise.all([[video,'1-0'],[first,'2-0'],[second,'2-1']].map(async([file,name])=>new File([await fs.promises.readFile(file)],name+'.media'))),[[],[],[[0,4]]]);
  assert.equal(result.length,1);const [one,two]=parts[0].filter(t=>t.type==='audio').map(t=>new Set(t.packets.map(p=>p.hash)));
  assert(a.packets.every(p=>one.has(p.hash))&&one.size===a.packets.length,'the first audio track holds only its own data');assert(empty[1].every(p=>two.has(p.hash))&&b.packets.slice(0,-3).every(p=>two.has(p.hash)),'the second continues in its place');
}
await runSwitch('contiguous-switch',[0,4],['320x180','320x180']);
await runSwitch('resolution-switch',[0,4],['320x180','640x360']);
await runSwitch('overlapping-switch',[0,3],['320x180','320x180']);
await runSwitch('many-switches',[0,2,4,6,8],Array(5).fill('320x180'),2);
await runSwitch('same-config-seek-back',[0,4,8],['320x180','320x180','320x180'],2,true);
await runSwitch('resolution-seek-back',[0,4,8],['320x180','640x360','320x180'],2,true);
console.log(`PASS: long and normal B-frame regressions, 48ms audio overlap, cached-audio lead, contiguous/resolution/overlapping switches, 4-switch A/V continuity, and same-config/resolution seek-back (250 video packets, no duplicate audio), audio re-init with same or changed config and with a video switch, restarted timelines and changing timestampOffset in MP4 and WebM, equal start times, and several audio tracks pass; fixtures retained at ${dir}`);
