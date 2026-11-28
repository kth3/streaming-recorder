export async function compatibleAacConfig(config,packet) {
  if(config.codec!=='mp4a.40.5'||!config.description)return config;
  const data=new Uint8Array(config.description.buffer||config.description,config.description.byteOffset||0,config.description.byteLength);
  if(data.length!==4||data[0]>>3!==5||data[2]&3||data[3]!==0)return config;
  const frequency=(data[0]&7)*2+(data[1]>>7),channels=(data[1]>>3)&15,extension=(data[1]&7)*2+(data[2]>>7);
  if(frequency>=13||frequency!==extension||(data[2]>>2&31)!==2||![1,2].includes(channels))return config;
  if(typeof AudioDecoder==='undefined'||typeof EncodedAudioChunk==='undefined')return config;
  const core={...config,codec:'mp4a.40.2',description:new Uint8Array([16+(frequency>>1),((frequency&1)<<7)|(channels<<3)])};
  // Explicit HE signalling can be a playback workaround; retain real SBR when core decoding changes the output format.
  const matches=await new Promise(resolve=>{
    let decoder,timer,finished=false,outputs=0,matching=true;
    const finish=value=>{if(finished)return;finished=true;clearTimeout(timer);if(decoder&&decoder.state!=='closed')decoder.close();resolve(value);};
    try {
      decoder=new AudioDecoder({output:sample=>{outputs++;matching&&=sample.sampleRate===config.sampleRate&&sample.numberOfChannels===config.numberOfChannels;sample.close();},error:()=>finish(false)});
      timer=setTimeout(()=>finish(false),3000);decoder.configure(core);
      decoder.decode(new EncodedAudioChunk({type:'key',timestamp:0,data:packet.data}));
      decoder.flush().then(()=>finish(outputs>0&&matching)).catch(()=>finish(false));
    }catch{finish(false);}
  });
  return matches?core:config;
}
