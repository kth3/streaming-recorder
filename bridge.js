(() => {
  const channel='local-media-recorder';let active=null;
  const post=m=>window.postMessage({channel,direction:'bridge',...m},'*');
  // After the extension is reloaded or updated, this copy keeps running in already open tabs but can no longer reach it.
  const alive=()=>{try{return Boolean(chrome.runtime?.id);}catch{return false;}};
  const isInvalidated=error=>/Extension context invalidated/i.test(String(error?.message||error));
  async function send(m){if(!alive())throw new Error('Extension context invalidated.');const response=await chrome.runtime.sendMessage(m);if(response?.error)throw new Error(response.error);return response?.result;}
  // Nothing here can be fixed by this orphaned copy, so it stops quietly: console output would pile up on the extension error page for every open frame. The popup shows the tab has no media until it is refreshed.
  let retired=false;
  function retire(){if(retired)return;retired=true;active=null;window.removeEventListener('message',receive);post({kind:'disconnect',message:'Extension context invalidated.'});}
  function transportFailure(error,session=active){
    if(isInvalidated(error)||!alive()){retire();return;}
    const message=String(error.message||error);
    // A late failure of an earlier session must not end the one now recording in this frame.
    if(session&&active&&session!==active){console.warn('이전 녹화 전달 실패: '+message);return;}
    // Keep listening, so the next recording in this frame still reaches the extension.
    active=null;
    post({kind:'disconnect',message});
    if(session)send({kind:'capture-error',session,message}).catch(saveError=>{if(isInvalidated(saveError)||!alive())retire();else console.error(message+' / 중단 상태 전달 실패: '+saveError.message);});
    else console.error(message);
  }
  try{
    chrome.runtime.onMessage.addListener((m,sender,reply)=>{
      if(m.target!=='bridge')return;
      if(m.kind==='probe'){reply({ok:true,session:active});return;}
      if(m.kind==='start')active=m.session.id;
      post(m);reply({ok:true});
    });
  }catch(error){transportFailure(error);return;}
  async function receive(event){
    const m=event.data;if(retired||event.source!==window||m?.channel!==channel||m.direction!=='capture')return;
    if(m.kind==='inventory'&&Array.isArray(m.groups)){const groups=m.groups.slice(0,64).filter(g=>g&&/^\d+$/.test(g.id)&&Array.isArray(g.tracks)&&g.tracks.length<=16).map(g=>({id:g.id,lastReceived:Number.isFinite(g.lastReceived)?g.lastReceived:0,tracks:g.tracks.filter(t=>t&&/^\d+$/.test(t.id)&&typeof t.mime==='string'&&t.mime.length<200&&/^(video|audio)\/(mp4|webm)/i.test(t.mime)).map(t=>({id:t.id,mime:t.mime}))}));send({kind:'inventory',groups}).catch(error=>{if(isInvalidated(error)||!alive())retire();else console.warn('재생 데이터 목록 전달 실패: '+(error.message||error));});return;}
    // Chunks of a session that already ended are refused at once so the page queue does not wait 30 s per part.
    if(m.kind==='chunk'&&typeof m.id==='string'&&m.id.length<=64&&(!active||m.session?.id!==active)){post({kind:'ack',id:m.id,error:'녹화 세션이 이미 끝남.'});return;}
    if(!active||m.session?.id!==active)return;
    if(m.kind==='stopped'){const session=active;active=null;send({kind:'stopped',session}).catch(error=>transportFailure(error,session));return;}
    if(m.kind==='error'){const session=active;active=null;send({kind:'capture-error',session,message:String(m.message).slice(0,500)}).catch(error=>transportFailure(error,session));return;}
    if(m.kind==='chunk'&&typeof m.data==='string'&&m.data.length<=262144&&/^[\w-]+$/.test(m.track)){
      try{await send({kind:'chunk',session:active,track:m.track,group:/^\d+$/.test(m.group)?m.group:undefined,mime:m.mime,offset:Number.isFinite(m.offset)?m.offset:0,data:m.data});post({kind:'ack',id:m.id});}
      catch(error){post({kind:'ack',id:m.id,error:error.message});transportFailure(error,m.session.id);}
    }
  }
  if(!alive())return;
  window.addEventListener('message',receive);
  post({kind:'inventory'});
})();
