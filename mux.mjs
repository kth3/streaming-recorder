import {Input,BlobSource,ALL_FORMATS,EncodedPacketSink,EncodedVideoPacketSource,EncodedAudioPacketSource,Output,Mp4OutputFormat,MkvOutputFormat,StreamTarget} from './vendor/mediabunny.mjs';
import {compatibleAacConfig} from './aac-config.mjs';

async function repairOverlappingGops(track) {
  // Shift whole decode-order GOPs: B-frame PTS values can precede their key packet.
  const gops=[];let gop;const coverage=[];
  for await(const packet of track.sink.packets(track.first)) {
    if(packet.type==='key') {
      if(gop)gops.push(gop);
      gop={at:packet.timestamp,sequenceNumber:packet.sequenceNumber,min:Infinity,max:-Infinity};
    }
    if(gop){gop.min=Math.min(gop.min,packet.timestamp);gop.max=Math.max(gop.max,packet.timestamp);}
    // Time spans that really hold packets (a seek leaves gaps inside one version); used to pick audio versions.
    const span=coverage.at(-1),end=packet.timestamp+(packet.duration||0);
    if(span&&packet.timestamp<=span[1]+0.25)span[1]=Math.max(span[1],end);else coverage.push([packet.timestamp,end]);
  }
  if(gop)gops.push(gop);
  track.coverage=coverage;
  const changes=[];let offset=0,previousMax=-Infinity;
  for(const [index,current] of gops.entries()) {
    const nextOffset=index&&current.min<previousMax?previousMax-current.min+0.000001:0;
    if(nextOffset!==offset){changes.push({at:current.at,sequenceNumber:current.sequenceNumber,shift:nextOffset-offset,totalShift:nextOffset});offset=nextOffset;}
    previousMax=Math.max(previousMax,current.max+offset);
  }
  return changes;
}

function repairedTimestamp(reader,packet) {
  while(reader.repairIndex<reader.entry.timestampRepairs.length&&reader.entry.timestampRepairs[reader.repairIndex].sequenceNumber<=packet.sequenceNumber)reader.repairOffset=reader.entry.timestampRepairs[reader.repairIndex++].totalShift;
  return packet.timestamp+reader.repairOffset;
}

const bytesReplacer=(key,value)=>value instanceof ArrayBuffer?Array.from(new Uint8Array(value)):ArrayBuffer.isView(value)?Array.from(new Uint8Array(value.buffer,value.byteOffset,value.byteLength)):value;
const configKey=entry=>JSON.stringify({codec:entry.track.codec,config:entry.config},bytesReplacer);

// Players re-initialise audio (seek, ABR, re-append of the same init), which gives a track several versions.
// Versions sharing one decoder config play as one continuous track; cutting between them would drop the video
// from the audio switch to the next keyframe. Which version plays when is decided by schedule().
function audioRuns(audio) {
  const runs=[];
  for(const entry of audio){
    const last=runs.at(-1);
    if(last&&configKey(last)===configKey(entry)){last.entries.push(entry);last.end=Math.max(last.end,entry.end);}
    else runs.push({track:entry.track,config:entry.config,first:entry.first,end:entry.end,entries:[entry]});
  }
  return runs;
}

async function keyAtOrAfter(video,time) {
  if(time<=video.first.timestamp)return video.first;
  const previous=await video.sink.getKeyPacket(time,{verifyKeyPackets:true});
  const key=previous?.timestamp>=time?previous:previous?await video.sink.getNextKeyPacket(previous,{verifyKeyPackets:true}):await video.sink.getFirstKeyPacket({verifyKeyPackets:true});
  return key&&key.timestamp>=time&&key.timestamp<video.end?key:null;
}

// At every moment the newest version (append order) holding packets there wins, as MSE overwrites older media with newer
// appends. A seek back makes the newer version start earlier than an older one, so start times alone cannot decide.
function schedule(entries,order) {
  if(entries.length===1)return [{entry:entries[0],start:-Infinity,end:Infinity}];
  const spans=entries.flatMap(entry=>(entry.coverage?.length?entry.coverage:[[entry.first.timestamp,entry.end]]).map(([start,end])=>({entry,start,end})));
  const cuts=[...new Set(spans.flatMap(span=>[span.start,span.end]))].sort((a,b)=>a-b),pieces=[];
  for(let i=0;i+1<cuts.length;i++){
    const start=cuts[i],end=cuts[i+1];let owner=null;
    for(const span of spans)if(span.start<=start&&span.end>=end&&(!owner||order(span.entry)>order(owner)))owner=span.entry;
    if(!owner)continue;
    const last=pieces.at(-1);if(last?.entry===owner&&last.end===start)last.end=end;else pieces.push({entry:owner,start,end});
  }
  if(pieces.length){pieces[0].start=-Infinity;pieces.at(-1).end=Infinity;}
  return pieces;
}
async function packetAt(entry,time) {
  if(!(time>entry.first.timestamp))return entry.first;
  const at=await entry.sink.getPacket(time);
  if(!at)return entry.first;
  return at.timestamp>=time?at:await entry.sink.getNextPacket(at);
}
// A reader walks one track, or the schedule of a run of audio versions, one piece after another.
async function openPiece(reader,index,from=-Infinity) {
  const piece=reader.pieces[index];reader.piece=index;reader.entry=piece.entry;reader.repairIndex=0;reader.repairOffset=0;
  const start=await packetAt(piece.entry,Math.max(piece.start,from));
  reader.iterator=start?piece.entry.sink.packets(start)[Symbol.asyncIterator]():null;
  reader.next=reader.iterator?await reader.iterator.next():{done:true};await handOver(reader);
}
async function handOver(reader) {
  const piece=reader.pieces[reader.piece];
  if(reader.piece+1<reader.pieces.length&&(reader.next.done||reader.next.value.timestamp>=piece.end)){await reader.iterator?.return?.();await openPiece(reader,reader.piece+1);}
}
async function advance(reader){reader.next=await reader.iterator.next();await handOver(reader);}

// Shows a track on the player's timeline: MSE adds SourceBuffer.timestampOffset to every stored timestamp.
// Moved packets are copies, so the originals are kept for the sink's own lookups.
function playerTimeline(sink,offset) {
  if(!offset)return sink;
  const originals=new WeakMap(),move=packet=>{if(!packet)return packet;const moved=packet.clone({timestamp:packet.timestamp+offset});originals.set(moved,packet);return moved;};
  return {
    getFirstPacket:async options=>move(await sink.getFirstPacket(options)),
    getFirstKeyPacket:async options=>move(await sink.getFirstKeyPacket(options)),
    getPacket:async(time,options)=>move(await sink.getPacket(time-offset,options)),
    getKeyPacket:async(time,options)=>move(await sink.getKeyPacket(time-offset,options)),
    getNextPacket:async(packet,options)=>move(await sink.getNextPacket(originals.get(packet),options)),
    getNextKeyPacket:async(packet,options)=>move(await sink.getNextKeyPacket(originals.get(packet),options)),
    async *packets(start){for await(const packet of sink.packets(originals.get(start)))yield move(packet);}
  };
}

export async function remux(blobs, openTarget, groups=[], onProgress, offsets=[]) {
  const inputs=blobs.map(blob=>new Input({source:new BlobSource(blob),formats:ALL_FORMATS}));
  const tracks=[];
  try {
    for(const [index,input] of inputs.entries()) for(const track of await input.getTracks()) {
      if(track.type!=='video'&&track.type!=='audio')continue;
      const offset=offsets[index]||0,sink=playerTimeline(new EncodedPacketSink(track),offset),first=track.type==='video'?await sink.getFirstKeyPacket({verifyKeyPackets:true}):await sink.getFirstPacket();
      if(first){const config=await track.getDecoderConfig(),end=await track.computeDuration()+offset,entry={track,sink,first,end,trackEnd:end,config:track.type==='audio'?await compatibleAacConfig(config,first):config};entry.timestampRepairs=await repairOverlappingGops(entry);tracks.push(entry);}
    }
    const videos=tracks.filter(t=>t.track.type==='video'),audios=tracks.filter(t=>t.track.type==='audio');
    // Inputs arrive in append order (record.tracks insertion order), so a higher index is a newer version.
    const order=entry=>tracks.indexOf(entry);
    if(!videos.length)throw new Error('독립 재생 가능한 영상 키프레임이 없어 파일을 저장할 수 없음.');
    const videoGroups=new Map();
    for(const video of videos){const group=groups[inputs.indexOf(video.track.input)];if(!videoGroups.has(group))videoGroups.set(group,[]);videoGroups.get(group).push(video);}
    const segments=[],ownership=new Map();
    const unresolved=()=>new Error('영상 버전의 시간 구간을 확정할 수 없음. 원본 데이터를 보존함.');
    for(const group of videoGroups.values()){
      if(group.length===1){segments.push(...group);continue;}
      const keys=[];
      for(const video of group){
        let previous=-Infinity;
        for(let key=video.first;key;key=await video.sink.getNextKeyPacket(key,{verifyKeyPackets:true})){
          if(!Number.isFinite(key.timestamp)||key.timestamp<=previous)throw unresolved();
          keys.push({video,key});previous=key.timestamp;
        }
        ownership.set(video,{windows:[],expected:0,emitted:0});
      }
      keys.sort((a,b)=>a.key.timestamp-b.key.timestamp);
      const runs=[];
      for(let i=0;i<keys.length;){
        let end=i+1;
        while(end<keys.length&&keys[end].key.timestamp-keys[i].key.timestamp<1e-6)end++;
        const tied=keys.slice(i,end).sort((a,b)=>b.video.first.timestamp-a.video.first.timestamp);
        if(tied.length>1&&tied[0].video!==tied[1].video&&tied[0].video.first.timestamp===tied[1].video.first.timestamp)throw unresolved();
        const winner=tied[0];
        if(runs.at(-1)?.video!==winner.video)runs.push(winner);
        i=end;
      }
      for(const [index,{video,key}] of runs.entries()){
        const end=runs[index+1]?.key.timestamp??video.end;
        if(!Number.isFinite(end)||end<=key.timestamp)throw unresolved();
        ownership.get(video).windows.push({start:key.timestamp,end});
        segments.push({...video,first:key,end,partitioned:true,audioPreroll:index===0?0.05:0,owner:video});
      }
      for(const video of group){
        const counts=ownership.get(video);
        for await(const packet of video.sink.packets(video.first))if(counts.windows.some(window=>packet.timestamp>=window.start&&packet.timestamp<window.end))counts.expected++;
      }
    }
    const jobs=[];
    for(const video of segments) {
      const group=groups[inputs.indexOf(video.track.input)],related=group===undefined?audios:audios.filter(a=>groups[inputs.indexOf(a.track.input)]===group);
      const ownAudio=related.filter(a=>a.track.input===video.track.input);
      const audio=ownAudio.length?ownAudio:related.filter(a=>a.end>video.first.timestamp&&a.first.timestamp<video.end).sort((a,b)=>a.first.timestamp-b.first.timestamp);
      if(audio.length>1){
        const ids=audio.map(a=>blobs[inputs.indexOf(a.track.input)].name?.split('-')[0]);
        if(ids.some(id=>!id)||new Set(ids).size!==1)throw new Error('겹치는 음성 트랙을 자동 선택할 수 없음. 원본 데이터를 보존함.');
      }
      if(related.length&&!audio.length)throw new Error('영상에 대응하는 음성 구간이 없음. 원본 데이터를 보존함.');
      // Several audio tracks inside one file (languages) play side by side, so each position becomes its own output track;
      // only the same position of another version replaces it.
      const lanes=[];
      for(const entry of audio){const lane=audios.filter(a=>a.track.input===entry.track.input).indexOf(entry);(lanes[lane]??=[]).push(entry);}
      if(!audio.length)jobs.push({video,audio:[]});
      // Only a decoder-config change needs a new output; it starts at a keyframe, and the previous part keeps
      // the video up to that keyframe so no frame is dropped at the audio switch.
      const plans=[];
      // AAC frames do not line up with keyframes; a key up to 0.1 s before the switch is used rather than waiting a whole GOP.
      for(const entries of lanes.filter(Boolean)){
        const plan=[];
        for(const [i,run] of audioRuns(entries).entries()){const key=i?await keyAtOrAfter(video,Math.max(video.first.timestamp,run.first.timestamp-0.1)):video.first;if(key)plan.push({run,key});}
        plans.push(plan);
      }
      const cuts=[...new Map(plans.flat().map(({key})=>[key.timestamp,key])).values()].sort((a,b)=>a.timestamp-b.timestamp);
      for(const [i,first] of cuts.entries()){
        const end=cuts[i+1]?.timestamp??video.end;
        if(first.timestamp<end)jobs.push({video:{...video,first,end},audio:plans.map(plan=>plan.findLast(({key})=>key.timestamp<=first.timestamp).run)});
      }
    }
    const signature=job=>JSON.stringify([job.video,...job.audio].map(t=>({codec:t.track.codec,config:t.config})),bytesReplacer);
    if(!jobs.length)throw new Error('저장할 영상 구간이 없음.');
    const batches=[];
    for(const job of jobs){const key=signature(job),last=batches.at(-1);if(last?.key===key)last.jobs.push(job);else batches.push({key,jobs:[job]});}
    const outputs=[];
    // Progress is the share of media time written so far; it only informs the popup.
    const span=job=>Number.isFinite(job.video.end)?Math.max(0,job.video.end-job.video.first.timestamp):0,total=jobs.reduce((sum,job)=>sum+span(job),0);
    let finished=0,reported=0;
    const report=time=>{if(!onProgress||!total)return;const ratio=Math.min(1,(finished+Math.max(0,time))/total);if(ratio-reported>=0.01||ratio===1){reported=ratio;onProgress(ratio);}};
    for(const [part,batch] of batches.entries()){
    const selected=[batch.jobs[0].video,...batch.jobs[0].audio],format=selected.every(t=>['avc','hevc','aac','opus','vp8','vp9','av1','mp3'].includes(t.track.codec))?'mp4':'mkv';
    const target=await openTarget(part,format);
    const output=new Output({format:format==='mp4'?new Mp4OutputFormat({fastStart:false}):new MkvOutputFormat(),target:new StreamTarget(target.stream)});
    const packetSources=selected.map(entry=>{const source=entry.track.type==='video'?new EncodedVideoPacketSource(entry.track.codec):new EncodedAudioPacketSource(entry.track.codec);entry.track.type==='video'?output.addVideoTrack(source):output.addAudioTrack(source);return source;});
    await output.start();let packets=0,offset=0;
    for(const {video,audio} of batch.jobs) {
      const readers=[];
      for(const [trackIndex,entry] of [video,...audio].entries()) {
        const reader={pieces:entry.entries?schedule(entry.entries,order):[{entry,start:-Infinity,end:Infinity}],source:packetSources[trackIndex],initial:true};
        if(entry.track.type==='audio'){
          const from=video.first.timestamp-(video.partitioned?video.audioPreroll:0.05);
          let index=0;while(index+1<reader.pieces.length&&reader.pieces[index+1].start<=from)index++;
          await openPiece(reader,index,from);
          while(!reader.next.done&&reader.next.value.timestamp<from)await advance(reader);
        } else await openPiece(reader,0);
        readers.push(reader);
      }
      const base=video.partitioned&&!video.audioPreroll?video.first.timestamp:Math.min(...readers.filter(r=>!r.next.done).map(r=>r.next.value.timestamp));
      let end=offset;
      while(readers.some(r=>!r.next.done)) {
        const ready=readers.filter(r=>!r.next.done).sort((a,b)=>a.next.value.timestamp-b.next.value.timestamp),r=ready[0],p=r.next.value;
        if((video.partitioned||video.end<video.trackEnd)&&p.timestamp>=video.end){r.next={done:true};continue;}
        const timestamp=repairedTimestamp(r,p)-base+offset;
        await r.source.add(p.clone({timestamp}),r.initial?{decoderConfig:r.entry.config}:undefined);
        if(r.entry.owner)ownership.get(r.entry.owner).emitted++;
        end=Math.max(end,timestamp+p.duration);r.initial=false;packets++;if(r===readers[0])report(Math.min(span({video}),p.timestamp-video.first.timestamp));await advance(r);
      }
      // Audio packets can straddle a switch; their tails must not delay the next video.
      offset=video.partitioned?offset+video.end-base:end;finished+=span({video});report(0);
    }
    for(const source of packetSources)source.close();await output.finalize();
    const repairMap=new Map();
    for(const job of batch.jobs)for(const entry of [job.video,...job.audio.flatMap(run=>run.entries)])for(const repair of entry.timestampRepairs)repairMap.set(`${tracks.findIndex(track=>track.track===entry.track)}:${repair.sequenceNumber}`,{...repair,track:inputs.indexOf(entry.track.input),type:entry.track.type});
    const timestampRepairs=[...repairMap.values()];
    outputs.push({name:target.name,format,packets,trimmedStart:batch.jobs[0].video.first.timestamp,timestampRepairs});
    }
    for(const counts of ownership.values())if(counts.emitted!==counts.expected)throw unresolved();
    return outputs;
  } finally {for(const input of inputs)input.dispose();}
}
