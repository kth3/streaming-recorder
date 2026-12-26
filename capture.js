(() => {
  'use strict';
  const channel='local-media-recorder', groups=new Map(), buffers=new WeakMap(), sources=new WeakMap(), blobUrls=new Map(), aborted=new Set();
  const listen=EventTarget.prototype.addEventListener;
  let serial=0, session=null, player=null, queue=Promise.resolve(), pending=0, draining=0;
  const send=m=>window.postMessage({channel,direction:'capture',...m},'*');
  // Most recently fed groups first; the bridge accepts at most 64.
  const inventory=()=>send({kind:'inventory',groups:[...groups.values()].sort((a,b)=>(b.lastReceived||0)-(a.lastReceived||0)).slice(0,64).map(g=>({id:g.id,lastReceived:g.lastReceived||0,tracks:g.tracks.map(t=>({id:t.id,mime:t.mime}))}))});
  const encrypted=()=>[...document.querySelectorAll('video,audio')].some(v=>v.mediaKeys);
  // A failure ends only the session it belongs to; queued chunks of an ended session are skipped, not left to time out.
  // A session that already stopped (still draining) keeps its message so the stop is reported as a failure, not a success.
  // While stopping, a failed part is noted but the rest of the queue is still delivered, so as much as possible reaches disk.
  const drainFailures=new Map();let stopping=null;
  function fail(message,owner=session) {
    if(owner&&owner.id===stopping){if(!drainFailures.has(owner.id))drainFailures.set(owner.id,message);return;}
    if(owner)aborted.add(owner.id);
    if(session&&(!owner||owner.id===session.id)){send({kind:'error',session,message});session=null;prune();}
  }
  document.addEventListener('encrypted',()=>fail('암호화 영상은 녹화할 수 없음.'),true);
  // Groups of closed MediaSources and revoked video Blobs are dropped so the list and the audio caches do not grow forever.
  function forget(g) {
    if(session?.group===g.id){g.closed=true;return;}
    groups.delete(g.id);g.blob=null;g.closed=false;for(const t of g.tracks){t.cached=[];t.cachedBytes=0;}inventory();
  }
  function prune(){for(const g of [...groups.values()])if(g.closed)forget(g);}
  function group(source) {
    let g=sources.get(source);
    // Closing a MediaSource empties it. If the page opens the same one again that is a new playback: it gets its own group, so
    // it is saved after whatever played in between, and a recording of the old group goes on with it.
    if(!g||g.ended){
      const old=g,closed=()=>{g.ended=true;g.tracks=[];forget(g);};
      g={id:String(++serial),tracks:[],url:old?.url};sources.set(source,g);groups.set(g.id,g);
      if(window.MediaSource&&source instanceof MediaSource)listen.call(source,'sourceclose',closed,{once:true});
      if(old&&session?.group===old.id){session={...session,group:g.id};prune();}
    }
    if(!groups.has(g.id))groups.set(g.id,g);
    return g;
  }
  function init(bytes,mime) {
    if(mime.includes('webm')) {
      if(bytes.length<4 || bytes[0]!==0x1a || bytes[1]!==0x45 || bytes[2]!==0xdf || bytes[3]!==0xa3) return null;
      for(let i=4;i+4<=bytes.length;i++) if(bytes[i]===0x1f && bytes[i+1]===0x43 && bytes[i+2]===0xb6 && bytes[i+3]===0x75) return bytes.slice(0,i);
      return bytes.slice();
    }
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let offset=0;
    while(offset+8<=bytes.length) {
      const size=view.getUint32(offset),type=String.fromCharCode(...bytes.subarray(offset+4,offset+8));
      if(size<8 || offset+size>bytes.length) return null;
      if(type==='moov') return bytes.slice(0,offset+size);
      if(!['ftyp','free'].includes(type)) return null;offset+=size;
    }
    return null;
  }
  // Pages may append in pieces that end anywhere, so box boundaries are followed across appends.
  const join=(a,b)=>{const both=new Uint8Array(a.length+b.length);both.set(a);both.set(b,a.length);return both;};
  // The MP4 box or WebM element at a position: name, header length, content size (Infinity when open or unreadable), or null
  // when its header is cut off. A WebM Segment, or a Cluster without a size, is entered instead of skipped.
  function headerAt(bytes,at,webm) {
    if(!webm){
      if(at+8>bytes.length)return null;
      const view=new DataView(bytes.buffer,bytes.byteOffset+at,bytes.length-at),name=String.fromCharCode(...bytes.subarray(at+4,at+8));let length=8,size=view.getUint32(0);
      if(size===1){if(at+16>bytes.length)return null;length=16;size=view.getUint32(8)*2**32+view.getUint32(12);}
      return {name,length,size:size<length?Infinity:size-length};
    }
    const number=(from,id)=>{
      const first=bytes[from];if(first===undefined)return null;
      const length=Math.clz32(first)-23;if(length>8)return {length:1,value:Infinity};if(from+length>bytes.length)return null;
      let value=id?first:first&(0xff>>length),open=value===0xff>>length;for(let i=1;i<length;i++){value=value*256+bytes[from+i];open&&=bytes[from+i]===0xff;}
      return {length,value:open&&!id?Infinity:value};
    };
    const id=number(at,true),size=id&&number(at+id.length,false);if(!size)return null;
    const name={0x1a45dfa3:'ebml',0x18538067:'segment',0x1654ae6b:'tracks',0x1f43b675:'cluster'}[id.value]||'';
    return {name,length:id.length+size.length,size:name==='segment'||name==='cluster'&&size.value===Infinity?0:size.value};
  }
  // An init segment whose end has not been appended yet.
  function unfinished(bytes,webm) {
    for(let at=0;;){
      const box=headerAt(bytes,at,webm);if(!box)return at>0;
      if(webm?!at&&box.name!=='ebml'||box.name==='cluster':!(at?['ftyp','free','moov']:['ftyp','moov']).includes(box.name))return false;
      at+=box.length+box.size;if(at===Infinity)return false;if(at>bytes.length)return true;
      if(box.name==='moov'||box.name==='tracks')return false;
    }
  }
  // Where the stream stands after an append: bytes left in the current box, a cut-off header, the last box. start is the first
  // place in the append where a file could begin.
  const aligned={left:0,head:new Uint8Array(0),last:''};
  function follow({left,head,last},view,webm) {
    let at=0,start=-1;
    while(at<view.length){
      if(left){const skipped=Math.min(left,view.length-at);left-=skipped;at+=skipped;continue;}
      const box=head.length?headerAt(join(head,view.subarray(at,at+16)),0,webm):headerAt(view,at,webm);
      if(!box){head=join(head,view.subarray(at));break;}
      if(start<0&&!head.length&&(webm?box.name==='cluster':box.name!=='mdat'))start=at;
      at+=box.length-head.length;head=aligned.head;left=box.size;last=box.name;
    }
    return {position:{left,head,last},start};
  }
  const broken=({left,head,last})=>left!==Infinity&&(left>0||head.length>0||last==='moof');
  // Encryption boxes are matched as real MP4 boxes (size + type), not as any text inside the init segment.
  function hasBox(bytes,types) {
    for(let i=4;i+4<=bytes.length;i++){
      if(!types.includes(String.fromCharCode(bytes[i],bytes[i+1],bytes[i+2],bytes[i+3])))continue;
      const size=((bytes[i-4]<<24)|(bytes[i-3]<<16)|(bytes[i-2]<<8)|bytes[i-1])>>>0;
      if(size>=8&&i-4+size<=bytes.length)return true;
    }
    return false;
  }
  // A version is one init segment plus the media appended after it, stored as one file with its init written once per session.
  const newVersion=(number,mime,header)=>({number,mime,init:header,session:null});
  function deliver(t,version,bytes,header,offset,owner,start=0) {
    if(version.session!==owner.id){
      if(!header&&!version.init){fail('초기화 데이터가 없음. 영상 탭을 새로고침한 뒤 다시 시작해줘.',owner);return;}
      // A file cannot begin inside a segment that was already under way.
      if(!header){if(start<0)return;bytes=bytes.subarray(start);}
      version.session=owner.id;if(!header)emit(t,version,version.init,owner,offset);
    }
    emit(t,version,bytes,owner,offset);
  }
  // offset is SourceBuffer.timestampOffset: the player adds it to every timestamp, which the stored bytes do not show.
  function emit(track,version,bytes,owner,offset) {
    const identity=track.id+'-'+version.number,mime=version.mime,source=track.group;
    if(aborted.has(owner.id))return;
    // The backlog limit protects a live recording; a stopped session drains what the player already appended.
    if(session?.id===owner.id&&pending+bytes.length>64*1048576) {fail('디스크 전달 지연으로 녹화를 중단함.',owner);return;}
    pending+=bytes.length;
    queue=queue.then(async()=>{
      for(let start=0;start<bytes.length;start+=196608) {
        if(aborted.has(owner.id))return;
        const part=bytes.subarray(start,start+196608);let text='';
        for(let i=0;i<part.length;i+=8192) text+=String.fromCharCode(...part.subarray(i,i+8192));
        const id=crypto.randomUUID();
        // While stopping, one lost part is noted and the remaining parts still go out.
        try{await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>{window.removeEventListener('message',ack);reject(new Error('로컬 저장 응답 시간 초과.'));},30000);
          function ack(event) {
            if(event.source!==window || event.data?.channel!==channel || event.data.direction!=='bridge' || event.data.kind!=='ack' || event.data.id!==id) return;
            clearTimeout(timer);window.removeEventListener('message',ack);
            event.data.error?reject(new Error(event.data.error)):resolve();
          }
          window.addEventListener('message',ack);
          send({kind:'chunk',session:owner,id,track:identity,group:source,mime,offset,data:btoa(text)});
        });}catch(error){if(owner.id!==stopping)throw error;fail(error.message,owner);}
      }
    }).catch(error=>fail(error.message,owner)).finally(()=>{pending-=bytes.length;});
  }
  // The end of one append, in the order the page made them: only an accepted init starts a new version, and a changeType made
  // while the append was still being reported applies after it.
  function settle(t,{bytes,header,mime,offset,owner,rejected,retype,start,fresh,before}) {
    let receiver=null;
    try{
      if(!rejected){
        if(header)t.version=newVersion(t.version.number+1,mime,header);
        else if(fresh&&t.version.init)t.version=newVersion(t.version.number+1,mime,t.version.init);
        // Data of a session that was given up meanwhile goes to the one now recording this group.
        receiver=owner&&!aborted.has(owner.id)?owner:session&&session.group===t.group?session:null;
        if(bytes&&receiver)deliver(t,t.version,bytes,header,offset,receiver,start);
        else if(bytes&&/^audio\//i.test(mime)){
          if(header){t.cached=[];t.cachedBytes=0;}
          const payload=header?bytes.slice(header.length):bytes;
          if(payload.length){t.cached.push({version:t.version,payload,offset,start:header?0:start});t.cachedBytes+=payload.length;while(t.cachedBytes>16*1048576)t.cachedBytes-=t.cached.shift().payload.length;}
        }
      }else if(rejected==='error')interrupt(t,before);
    }catch(error){if(receiver)fail('수신 데이터 처리 실패: '+error.message,receiver);}
    finally{if(bytes)draining--;if(retype)changed(t,retype);}
  }
  // The player forgot an unfinished segment. What follows it goes to a new file with the same init, because the rest of the old
  // one could not be read past the gap.
  function interrupt(t,position){t.fresh||=broken(position);t.position=aligned;t.partial=null;}
  function changed(t,mime){t.version=newVersion(t.version.number+1,mime,null);t.cached=[];t.cachedBytes=0;}
  // Events do not name their append, and the page may start the next one (after abort(), or at 'update') before the last events
  // of the previous one arrive. Each append begins with updatestart and ends with updateend, so they are matched in order;
  // the same events of remove() find no append started and are ignored.
  function watch(buffer,t) {
    const running=()=>t.appends[0]?.started?t.appends[0]:null,reject=event=>{const append=running();if(append)append.rejected=event;};
    // Capture listeners run before the page's own, which often append the next segment right away.
    const on=(type,listener)=>buffer.addEventListener(type,listener,true);
    on('updatestart',()=>{if(t.appends[0])t.appends[0].started=true;});on('error',()=>reject('error'));on('abort',()=>reject('abort'));
    // In 'sequence' mode the browser sets the offset from the data: it is read here, before the page can prepare the next append.
    on('update',()=>{const append=running();if(append?.sequence)append.offset=offsetOf(buffer);});
    on('updateend',()=>{if(running())settle(t,t.appends.shift());});
  }
  const offsetOf=buffer=>Number.isFinite(buffer.timestampOffset)?buffer.timestampOffset:0;
  if(window.MediaSource && window.SourceBuffer) {
    const add=MediaSource.prototype.addSourceBuffer,append=SourceBuffer.prototype.appendBuffer;
    MediaSource.prototype.addSourceBuffer=function(mime) {
      const buffer=add.call(this,mime);
      if(/^(video|audio)\/(mp4|webm)\b/i.test(mime)) {
        const g=group(this),t={buffer,id:String(++serial),mime,group:g.id,version:newVersion(0,mime,null),appends:[],cached:[],cachedBytes:0,position:aligned,partial:null,fresh:false};
        // A buffer added in place of a removed one continues its track, as later versions.
        const present=this.sourceBuffers&&Array.from(this.sourceBuffers),kind=value=>value.slice(0,5).toLowerCase(),old=present&&g.tracks.find(o=>o.buffer&&!present.includes(o.buffer)&&kind(o.mime)===kind(mime));
        if(old){g.tracks.splice(g.tracks.indexOf(old),1);t.id=old.id;t.cached=old.cached;t.cachedBytes=old.cachedBytes;t.version=newVersion(old.version.number+1+2*old.appends.length,mime,null);}
        buffers.set(buffer,t);watch(buffer,t);g.tracks.push(t);inventory();
      }
      return buffer;
    };
    SourceBuffer.prototype.appendBuffer=function(data) {
      const t=buffers.get(this),g=t&&groups.get(t.group);if(!g) return append.call(this,data);
      const now=Date.now();g.lastReceived=now;if(!g.reported||now-g.reported>1000){g.reported=now;inventory();}
      if(session&&player&&g.url&&(player.currentSrc===g.url||player.src===g.url)&&session.group!==g.id)session={...session,group:g.id};
      // Problems in another player's data (a preview, an ad) must not end the recording of this group.
      const mine=session&&session.group===t.group?session:null;
      let bytes=null,header=null,protectedData=false,start=0;const {position:before,partial,fresh}=t,webm=t.mime.includes('webm');
      try {
        let view=ArrayBuffer.isView(data)?new Uint8Array(data.buffer,data.byteOffset,data.byteLength):new Uint8Array(data);
        ({position:t.position,start}=follow(before,view,webm));t.fresh=false;t.partial=null;if(before.left===Infinity)start=0;
        // An init that comes in pieces is kept back until it is whole.
        // Keep a split box header for the next append, not at the tail of the cached init.
        if(!partial&&before.head.length)view=join(before.head,view);
        const whole=partial?join(partial,view):view,boundary=partial||before.left===Infinity||!before.left;
        const waiting=boundary&&whole.length&&whole.length<16*1048576&&(!headerAt(whole,0,webm)||unfinished(whole,webm));
        if(waiting)t.partial=whole.slice();
        else if(boundary){
          header=init(whole,t.mime);
          if(partial||before.head.length){view=whole;start=follow(aligned,whole,webm).start;}
        }
        if(!waiting&&t.position.head.length){
          view=view.subarray(0,view.length-t.position.head.length);
          if(header?.length>view.length)header=header.slice(0,view.length);
        }
        if(header) {
          let text='';if(t.mime.includes('webm'))for(let i=0;i<header.length;i+=8192)text+=String.fromCharCode(...header.subarray(i,i+8192));
          protectedData=t.mime.includes('webm')?/pssh|tenc|encv|enca/.test(text):hasBox(header,['pssh','tenc','encv','enca']);
        }
        if(mine&&(protectedData||encrypted()))fail(protectedData?'암호화 데이터는 녹화할 수 없음.':'암호화 영상은 녹화할 수 없음.',mine);
        if(!protectedData&&!waiting&&(session&&session.group===t.group||/^audio\//i.test(t.mime)))bytes=view.slice();
      } catch(error) {if(mine)fail('수신 데이터 처리 실패: '+error.message,mine);}
      const owner=session&&session.group===t.group?session:null,offset=offsetOf(this),sequence=this.mode==='sequence';
      let result;
      try{result=append.call(this,data);}catch(error){Object.assign(t,{position:before,partial,fresh});if(owner&&!['InvalidStateError','QuotaExceededError'].includes(error.name))fail('플레이어 데이터 입력 실패.',owner);throw error;}
      t.appends.push({bytes,header:protectedData?null:header,mime:t.mime,offset,sequence,owner,start,before,fresh:t.partial?false:fresh});if(t.partial)t.fresh=fresh;if(bytes)draining++;
      return result;
    };
    const abort=SourceBuffer.prototype.abort;
    if(abort)SourceBuffer.prototype.abort=function() {
      const running=this.updating,result=abort.call(this),t=buffers.get(this),last=t?.appends.at(-1);
      if(t){if(running&&last){t.fresh=t.fresh||last.fresh;interrupt(t,last.before);}else interrupt(t,t.position);}
      return result;
    };
    if(SourceBuffer.prototype.changeType) {
      const change=SourceBuffer.prototype.changeType;
      SourceBuffer.prototype.changeType=function(mime) {const result=change.call(this,mime),t=buffers.get(this);if(t){const last=t.appends.at(-1);t.mime=mime;t.position=aligned;t.partial=null;t.fresh=false;if(last)last.retype=mime;else changed(t,mime);inventory();}return result;};
    }
  }
  const create=URL.createObjectURL,revoke=URL.revokeObjectURL;
  URL.createObjectURL=function(object) {
    const url=create.call(this,object);
    if(window.MediaSource&&object instanceof MediaSource)group(object).url=url;
    if(object instanceof Blob && /^(video|audio)\/(mp4|webm)/i.test(object.type)){const g=group(object);g.blob=object;blobUrls.set(url,g);if(!g.tracks.length)g.tracks.push({id:String(++serial),mime:object.type});limitBlobs(g);inventory();}
    return url;
  };
  // Pages revoke a Blob URL right after the element loads it (MDN cleanup advice); the Blob itself stays readable, so a revoke
  // only ends the group when no element plays that URL. Blob references are capped so dropped videos are not kept alive.
  function limitBlobs(keep) {
    const held=[...groups.values()].filter(g=>g.blob&&g!==keep&&session?.group!==g.id).sort((a,b)=>Number(a.id)-Number(b.id));
    while(held.length>=4)forget(held.shift());
  }
  URL.revokeObjectURL=function(url) {
    const g=blobUrls.get(url);
    if(g){blobUrls.delete(url);const playing=[...document.querySelectorAll('video,audio')].some(v=>v.src===url||v.currentSrc===url);if(!playing&&![...blobUrls.values()].includes(g))forget(g);}
    return revoke.call(this,url);
  };
  window.addEventListener('message',async event=>{
    const m=event.data;if(event.source!==window || m?.channel!==channel || m.direction!=='bridge') return;
    if(m.kind==='disconnect'){fail('확장 연결이 끊어짐: '+m.message);return;}
    if(m.kind==='inventory') inventory();
    if(m.kind==='start') {
      if(session){
        if(session.id===m.session.id)return;
        // A page restored by back/forward still holds the session that ended while it was away; that must not block this one.
        aborted.add(session.id);session=null;prune();
      }
      if(!groups.has(m.group) || encrypted()){send({kind:'error',session:m.session,message:'선택한 재생 데이터를 수집할 수 없음.'});return;}
      session={id:m.session.id,group:m.group};const g=groups.get(m.group);player=[...document.querySelectorAll('video,audio')].find(v=>g.url&&(v.currentSrc===g.url||v.src===g.url))||null;
      const starting=session;
      for(const t of g.tracks)if(t.cached?.length){for(const {version,payload,offset,start} of t.cached)if(version.init)deliver(t,version,payload,null,offset,starting,start);t.cached=[];t.cachedBytes=0;}
      // A reader loop instead of for-await keeps Chrome 119-123 working (ReadableStream async iteration arrived in 124).
      if(g.blob){const owner=session,track={...g.tracks[0],group:g.id},version=newVersion(0,track.mime,null),reader=g.blob.stream().getReader();
        try{while(true){const {done,value}=await reader.read();if(done)break;if(session?.id!==owner.id){reader.cancel().catch(()=>{});break;}emit(track,version,value,owner,0);await queue;}}catch(error){fail(error.message,owner);}}
    }
    if(m.kind==='stop'){
      const owner=session;session=null;stopping=owner?.id??null;
      while(draining)await new Promise(resolve=>setTimeout(resolve,20));await queue;stopping=null;prune();
      // A drain that lost chunks is a failure: report it so the recording is not finished as a clean stop.
      if(owner&&drainFailures.has(owner.id))send({kind:'error',session:owner,message:drainFailures.get(owner.id)});
      else send({kind:'stopped',session:owner});
      if(owner)drainFailures.delete(owner.id);
    }
  });
})();
