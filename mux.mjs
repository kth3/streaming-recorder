import {Input,BlobSource,ALL_FORMATS,EncodedPacketSink,EncodedVideoPacketSource,EncodedAudioPacketSource,Output,Mp4OutputFormat,MkvOutputFormat,StreamTarget} from './vendor/mediabunny.mjs';
import {compatibleAacConfig} from './aac-config.mjs';

// Adding an offset leaves rounding noise, so times closer than this are the same moment. Every comparison between tracks goes
// through before(): a packet at a boundary then belongs to exactly one side.
const tick=1e-6,before=(a,b)=>a<b-tick;
// Media that steps back by more than this replaces what was there; a smaller step is an overlap to repair.
const overlap=0.1;

async function repairOverlappingGops(track,shifts) {
  let shift=0;
  // Shift whole decode-order GOPs: B-frame PTS values can precede their key packet.
  const gops=[];let gop;const coverage=[],video=track.track.type==='video';track.restarts=[];
  for await(const packet of track.sink.packets(track.first)) {
    if(packet.type==='key') {
      while(shifts[shift+1]?.[0]<=packet.sequenceNumber)shift++;
      // An explicit offset change distinguishes even a short rewind from ordinary timestamp jitter.
      if(gop&&(video&&packet.timestamp<=gop.at||packet.timestamp<gop.max-overlap||shift!==gop.shift&&before(packet.timestamp,gop.end)))track.restarts.push(packet.sequenceNumber);
      if(gop)gops.push(gop);
      gop={shift,end:-Infinity,at:packet.timestamp,sequenceNumber:packet.sequenceNumber,min:Infinity,max:-Infinity};
    }
    if(gop){gop.end=Math.max(gop.end,packet.timestamp+(packet.duration||0));gop.min=Math.min(gop.min,packet.timestamp);gop.max=Math.max(gop.max,packet.timestamp);}
    // Audio can switch at each packet. Video can only resume at a keyframe, so a hole inside
    // a GOP still belongs to it if later frames depend on the key before the hole.
    const start=video?gop.at:packet.timestamp,end=packet.timestamp+(packet.duration||0),last=coverage.at(-1);
    if(last&&!before(last[1],start)){last[0]=Math.min(last[0],start);last[1]=Math.max(last[1],end);}
    else coverage.push([start,end]);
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
// Stretches sharing one decoder config play as one continuous track; cutting between them would drop the video
// from the audio switch to the next keyframe. Which version plays when is decided by schedule(), so a config that is
// replaced for a while and then comes back gives three runs.
async function audioRuns(audio,order,videoEnd) {
  const runs=[];
  for(const piece of schedule(audio,order)){
    // A gap between newer packets need not contain any packet from the older track.
    if(before(piece.entry.first.timestamp,piece.start)){
      const first=await packetAt(piece.entry,piece.start);
      // A restored packet beyond this video cut belongs to the next output, not a silent repeat of this GOP.
      if(!first||!before(first.timestamp,Math.min(piece.end,videoEnd)))continue;
    }
    const last=runs.at(-1),same=last&&configKey(last)===configKey(piece.entry);
    if(same)last.pieces.push(piece);else runs.push({track:piece.entry.track,config:piece.entry.config,pieces:[piece]});
  }
  for(const run of runs)run.entries=[...new Set(run.pieces.map(piece=>piece.entry))];
  if(runs.length){runs[0].pieces[0].start=-Infinity;runs.at(-1).pieces.at(-1).end=Infinity;}
  return runs;
}

async function keyAtOrAfter(video,time) {
  if(time<=video.first.timestamp)return video.first;
  const previous=await video.sink.getKeyPacket(time,{verifyKeyPackets:true});
  const key=previous&&!before(previous.timestamp,time)?previous:previous?await video.sink.getNextKeyPacket(previous,{verifyKeyPackets:true}):await video.sink.getFirstKeyPacket({verifyKeyPackets:true});
  return key&&!before(key.timestamp,time)&&before(key.timestamp,video.end)?key:null;
}

// At every moment the newest version (append order) holding packets there wins, as MSE overwrites older media with newer
// appends. A seek back makes the newer version start earlier than an older one, so start times alone cannot decide.
function schedule(entries,order) {
  if(entries.length===1)return [{entry:entries[0],start:entries[0].first.timestamp,end:entries[0].end}];
  const spans=entries.flatMap(entry=>(entry.coverage?.length?entry.coverage:[[entry.first.timestamp,entry.end]]).map(([start,end])=>({entry,start,end})));
  const cuts=[],pieces=[];for(const time of spans.flatMap(span=>[span.start,span.end]).sort((a,b)=>a-b))if(!cuts.length||before(cuts.at(-1),time))cuts.push(time);
  for(let i=0;i+1<cuts.length;i++){
    const start=cuts[i],end=cuts[i+1];let owner=null;
    for(const span of spans)if(!before(start,span.start)&&!before(span.end,end)&&(!owner||order(span.entry)>order(owner)))owner=span.entry;
    if(!owner)continue;
    const last=pieces.at(-1);if(last?.entry===owner&&last.end===start)last.end=end;else pieces.push({entry:owner,start,end});
  }
  return pieces;
}
async function packetAt(entry,time) {
  if(!(time>entry.first.timestamp))return entry.first;
  const at=await entry.sink.getPacket(time);
  if(!at)return entry.first;
  return before(at.timestamp,time)?await entry.sink.getNextPacket(at):at;
}
// A reader walks one track, or the schedule of a run of audio versions, one piece after another.
async function openPiece(reader,index,from=-Infinity) {
  const piece=reader.pieces[index];reader.piece=index;reader.entry=piece.entry;reader.repairIndex=0;reader.repairOffset=0;
  const start=await packetAt(piece.entry,Math.max(piece.start,from));
  reader.iterator=start?piece.entry.sink.packets(start)[Symbol.asyncIterator]():null;
  reader.next=reader.iterator?await reader.iterator.next():{done:true};await handOver(reader);
}
async function handOver(reader) {
  const piece=reader.pieces[reader.piece],next=reader.pieces[reader.piece+1];
  // A replacement starting inside the first half of an audio packet leaves too little of it to play.
  const packet=reader.next.value,trim=next&&next.start===piece.end&&next.start===next.entry.first.timestamp;
  if(!reader.next.done&&before(packet.timestamp+(trim?packet.duration/2:0),piece.end))return;
  await reader.iterator?.return?.();
  if(reader.piece+1<reader.pieces.length)await openPiece(reader,reader.piece+1);else reader.next={done:true};
}
async function advance(reader){reader.next=await reader.iterator.next();await handOver(reader);}

// Lists a track's packets in file order at the times the player gave them. offsets holds [file position, seconds] for each
// change of SourceBuffer.timestampOffset; a packet's sequenceNumber is the position of its fragment or cluster plus its index
// there. One packet out of 64 is kept to start reading from, since stored times may repeat and cannot be searched.
const metadata={metadataOnly:true};
async function listPackets(sink,offsets) {
  const list={sink,at:[],position:[],key:[],anchors:[]};let change=0,last;
  for await(const packet of sink.packets(undefined,undefined,metadata)) {
    while(offsets[change+1]?.[0]<=packet.sequenceNumber)change++;
    if(list.at.length%64===0)list.anchors.push(last);
    list.at.push(packet.timestamp+(offsets[change]?.[1]||0));list.position.push(packet.sequenceNumber);list.key.push(packet.type==='key');last=packet;
  }
  return list;
}
// Packets low to high of a list, with the methods of the sink they come from. Moved packets are copies; the stored ones are
// kept for the sink's own lookups.
function playerTimeline(list,low=0,high=list.at.length) {
  const {sink,at,position,key,anchors}=list,places=new WeakMap();
  const move=(packet,index)=>{if(!packet||index<low||index>=high)return null;const moved=packet.clone({timestamp:at[index]});places.set(moved,[packet,index]);return moved;};
  const following=(packet,options)=>packet?sink.getNextPacket(packet,options):sink.getFirstPacket(options);
  async function read(index,options) {
    if(index<low||index>=high)return null;
    let packet=anchors[index>>6];for(let i=index&~63;i<index;i++)packet=await following(packet,metadata);
    return move(await following(packet,options),index);
  }
  async function search(time,options,keys) {
    while(true){
      let best=-1;for(let i=low;i<high;i++)if(at[i]<=time&&(!keys||key[i])&&(best<0||at[i]>=at[best]))best=i;
      const packet=await read(best,options);if(!packet||!keys||packet.type==='key')return packet;
      key[best]=false;
    }
  }
  const timeline={
    getFirstPacket:options=>read(low,options),
    getFirstKeyPacket:async options=>{const first=await read(low,options);return !first||first.type==='key'?first:timeline.getNextKeyPacket(first,options);},
    getPacket:(time,options)=>search(time,options,false),
    getKeyPacket:(time,options)=>search(time,options,true),
    getNextPacket:async(packet,options)=>{const [stored,index]=places.get(packet);return move(await sink.getNextPacket(stored,options),index+1);},
    getNextKeyPacket:async(packet,options)=>{const [stored,index]=places.get(packet),next=await sink.getNextKeyPacket(stored,options);return next&&move(next,position.indexOf(next.sequenceNumber,index+1));},
    async *packets(start){let [stored,index]=places.get(start);for await(const packet of sink.packets(stored)){if(index>=high)return;yield move(packet,index++);}}
  };
  return timeline;
}

export async function remux(blobs, openTarget, groups=[], onProgress, offsets=[]) {
  const inputs=blobs.map(blob=>new Input({source:new BlobSource(blob),formats:ALL_FORMATS}));
  const tracks=[];
  try {
    for(const [index,input] of inputs.entries()) {let audioTracks=0;for(const track of await input.getTracks()) {
      if(track.type!=='video'&&track.type!=='audio')continue;
      // Counted before empty tracks are dropped, so a track keeps its place in every version.
      const lane=track.type==='audio'?audioTracks++:0,shifts=offsets[index]||[],stored=new EncodedPacketSink(track);
      const open=async(sink,listed)=>{
        const first=track.type==='video'?await sink.getFirstKeyPacket({verifyKeyPackets:true}):await sink.getFirstPacket();if(!first)return null;
        const config=await track.getDecoderConfig(),entry={track,lane,sink,first,placed:shifts.length>0,config:track.type==='audio'?await compatibleAacConfig(config,first):config};
        entry.timestampRepairs=await repairOverlappingGops(entry,shifts);
        entry.end=entry.trackEnd=listed?entry.coverage.reduce((latest,span)=>Math.max(latest,span[1]),-Infinity):await track.computeDuration();return entry;
      };
      let list=shifts.some(([,offset])=>offset)?await listPackets(stored,shifts):null;
      const whole=await open(list?playerTimeline(list):stored,list);if(!whole)continue;
      // Where playback went back (a seek without a new init), the rest is a newer stretch that replaces what it overlaps, just
      // as a newer version does. Recordings without an offset table do not tell where their data was played: left as stored.
      if(!shifts.length||!whole.restarts.length){tracks.push(whole);continue;}
      list??=await listPackets(stored,shifts);
      const starts=[0,...whole.restarts.map(position=>list.position.indexOf(position))];
      for(const [i,start] of starts.entries()){const part=await open(playerTimeline(list,start,starts[i+1]),list);if(part)tracks.push(part);}
    }}
    const videos=tracks.filter(t=>t.track.type==='video'),audios=tracks.filter(t=>t.track.type==='audio');
    // Inputs arrive in append order (record.tracks insertion order), so a higher index is a newer version.
    const order=entry=>tracks.indexOf(entry),source=entry=>blobs[inputs.indexOf(entry.track.input)].name?.split('-')[0]||entry.track.input;
    if(!videos.length)throw new Error('독립 재생 가능한 영상 키프레임이 없어 파일을 저장할 수 없음.');
    const videoGroups=new Map();
    for(const video of videos){const group=groups[inputs.indexOf(video.track.input)];if(!videoGroups.has(group))videoGroups.set(group,[]);videoGroups.get(group).push(video);}
    const segments=[],ownership=new Map();
    const unresolved=()=>new Error('영상 버전의 시간 구간을 확정할 수 없음. 원본 데이터를 보존함.');
    for(const group of videoGroups.values()){
      if(group.length===1){segments.push(...group);continue;}
      // With offset tables it is known what replaced what: the newest append wins, as in the player. Without them (recordings up
      // to 1.0.9) the version that starts later wins, and equal starts stay undecided.
      const keys=[],placed=group.every(video=>video.placed);
      for(const video of group){
        let previous=-Infinity;
        for(let key=video.first;key;key=await video.sink.getNextKeyPacket(key,{verifyKeyPackets:true})){
          if(!Number.isFinite(key.timestamp)||key.timestamp<=previous)throw unresolved();
          keys.push({video,key});previous=key.timestamp;
        }
        ownership.set(video,{windows:[],expected:0,emitted:new Set()});
      }
      keys.sort((a,b)=>a.key.timestamp-b.key.timestamp);
      const runs=[];
      for(let i=0;i<keys.length;){
        let end=i+1;
        while(end<keys.length&&!before(keys[i].key.timestamp,keys[end].key.timestamp))end++;
        const same=(a,b)=>!before(a.video.first.timestamp,b.video.first.timestamp)&&!before(b.video.first.timestamp,a.video.first.timestamp);
        const tied=keys.slice(i,end).sort((a,b)=>placed?order(b.video)-order(a.video):b.video.first.timestamp-a.video.first.timestamp);
        if(tied.length>1&&same(tied[0],tied[1])&&(!placed||source(tied[0].video)!==source(tied[1].video)))throw unresolved();
        i=end;
        const winner=tied[0],current=runs.at(-1)?.video;
        // An older keyframe does not interrupt a newer version: the player dropped it, and the frames that need it.
        if(placed&&current&&order(current)>order(winner.video)&&current.coverage.some(([start,stop])=>!before(winner.key.timestamp,start)&&before(winner.key.timestamp,stop)))continue;
        if(current!==winner.video)runs.push(winner);
      }
      for(const [index,{video,key}] of runs.entries()){
        const end=runs[index+1]?.key.timestamp??video.end;
        if(!Number.isFinite(end)||end<=key.timestamp)throw unresolved();
        ownership.get(video).windows.push({key,end});
        segments.push({...video,first:key,end,partitioned:true,audioPreroll:index===0?0.05:0,owner:video});
      }
      for(const video of group){
        const counts=ownership.get(video);
        // Counted the way they are written: B-frames stored after the first frame past the end need that frame and go with it.
        for(const {key,end} of counts.windows)for await(const packet of video.sink.packets(key)){if(!before(packet.timestamp,end))break;if(!before(packet.timestamp,key.timestamp))counts.expected++;}
      }
    }
    const jobs=[],groupOf=entry=>groups[inputs.indexOf(entry.track.input)];
    const relatedAudio=video=>groupOf(video)===undefined?audios:audios.filter(a=>groupOf(a)===groupOf(video));
    const audioDuring=video=>{const related=relatedAudio(video),own=related.filter(a=>a.track.input===video.track.input);return own.length?own:related.filter(a=>before(video.first.timestamp,a.end)&&before(a.first.timestamp,video.end));};
    for(const video of segments) {
      const related=relatedAudio(video);let audio=audioDuring(video).sort((a,b)=>a.first.timestamp-b.first.timestamp);
      // A short stretch between two seeks may hold no audio; it stays in the file, silent, as long as others have theirs.
      if(!audio.length&&segments.some(other=>groupOf(other)===groupOf(video)&&audioDuring(other).length))audio=related.slice(0,1);
      // SourceBuffers that follow each other continue one track; which of two that play at once was heard is not known.
      const together=(a,b)=>a.lane===b.lane&&source(a)!==source(b)&&a.coverage.some(([start,end])=>b.coverage.some(([from,to])=>before(Math.max(start,from)+overlap,Math.min(end,to))));
      if(audio.some(a=>audio.some(b=>together(a,b))))throw new Error('겹치는 음성 트랙을 자동 선택할 수 없음. 원본 데이터를 보존함.');
      if(related.length&&!audio.length)throw new Error('영상에 대응하는 음성 구간이 없음. 원본 데이터를 보존함.');
      // Several audio tracks inside one file (languages) play side by side, so each position becomes its own output track;
      // only the same position of another version replaces it.
      const lanes=[];
      for(const entry of audio)(lanes[entry.lane]??=[]).push(entry);
      if(!audio.length)jobs.push({video,audio:[]});
      // Only a decoder-config change needs a new output, which has to start at a keyframe. A key up to 0.1 s before the switch
      // ends the previous video, but its audio continues to the actual switch. Otherwise the previous part runs up to the switch
      // and the new one repeats the video from the last keyframe before it, so neither side loses anything.
      const plans=[];
      for(const entries of lanes.filter(Boolean)){
        const plan=[];
        for(const run of await audioRuns(entries,order,video.end)){
          const at=run.pieces[0].start;
          if(!plan.length||!before(video.first.timestamp,at)){plan.splice(0,Infinity,{run,at:video.first.timestamp,key:video.first});continue;}
          if(!before(at,video.end))break;
          const near=await keyAtOrAfter(video,Math.max(video.first.timestamp,at-0.1));
          if(near&&before(plan.at(-1).at,near.timestamp)&&!before(at,near.timestamp))plan.push({run,at:near.timestamp,key:near,switchAt:at});
          else plan.push({run,at,key:await video.sink.getKeyPacket(at,{verifyKeyPackets:true})});
        }
        if(plan.length)plans.push(plan);
      }
      const cuts=[...new Map(plans.flat().map(cut=>[cut.at,cut])).values()].sort((a,b)=>a.at-b.at);
      for(const [i,{at,key}] of cuts.entries()){
        const end=cuts[i+1]?.at??video.end;
        if(at<end)jobs.push({video:{...video,first:key,end},audio:plans.map(plan=>{const run=plan.findLast(cut=>cut.at<=at).run;return {...run,audioEnd:plan.find(cut=>cut.at===end)?.switchAt??end};})});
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
        const reader={end:entry.audioEnd??video.end,pieces:entry.pieces||[{entry,start:-Infinity,end:Infinity}],source:packetSources[trackIndex],initial:true};
        if(entry.track.type==='audio'){
          const from=video.first.timestamp-(video.partitioned?video.audioPreroll:0.05);
          let index=0;while(index+1<reader.pieces.length&&!before(from,reader.pieces[index+1].start))index++;
          await openPiece(reader,index,from);
          while(!reader.next.done&&before(reader.next.value.timestamp,from))await advance(reader);
        } else await openPiece(reader,0);
        readers.push(reader);
      }
      const base=video.partitioned&&!video.audioPreroll?video.first.timestamp:Math.min(...readers.filter(r=>!r.next.done).map(r=>r.next.value.timestamp));
      let end=offset;
      while(readers.some(r=>!r.next.done)) {
        const ready=readers.filter(r=>!r.next.done).sort((a,b)=>a.next.value.timestamp-b.next.value.timestamp),r=ready[0],p=r.next.value;
        if((video.partitioned||video.end<video.trackEnd)&&!before(p.timestamp,r.end)){r.next={done:true};continue;}
        const timestamp=repairedTimestamp(r,p)-base+offset;
        await r.source.add(p.clone({timestamp}),r.initial?{decoderConfig:r.entry.config}:undefined);
        if(r.entry.owner)ownership.get(r.entry.owner).emitted.add(p.sequenceNumber);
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
    for(const counts of ownership.values())if(counts.emitted.size!==counts.expected)throw unresolved();
    return outputs;
  } finally {for(const input of inputs)input.dispose();}
}
