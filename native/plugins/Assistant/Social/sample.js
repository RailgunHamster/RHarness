// Only sample the video in the task's temporary, validated tab. Never request microphone or screen access.
async (expected, audio) => {
  let v
  const frames=[]
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const canonical=url=>url.origin+url.pathname.replace(/\/+$/,'')
  const samePage=()=>canonical(location)===canonical(new URL(expected))
  const valid=()=>samePage() && v?.isConnected && !v.mediaKeys && v.readyState>=2 && Number.isFinite(v.duration) && v.duration>0
  // The detail text may be ready well before the site's player attaches and buffers.
  for(let i=0;i<40 && samePage();i++){
    v=document.querySelector('video')
    if(valid() || v?.mediaKeys)break
    await wait(125)
  }
  if(!valid())return {frames}
  v.muted=true
  let speech
  for(const ratio of [.1,.5,.85]){
    if(!valid())break
    try {
      v.pause()
      v.currentTime=Math.max(0,Math.min(v.duration-.2,v.duration*ratio))
      for(let i=0;i<15 && (v.seeking||v.readyState<2);i++)await wait(100)
      if(v.seeking||!valid())continue
      const c=document.createElement('canvas')
      c.width=Math.min(560,v.videoWidth)
      c.height=Math.min(640,Math.round(c.width*v.videoHeight/v.videoWidth))
      c.getContext('2d').drawImage(v,0,0,c.width,c.height)
      const image=c.toDataURL('image/jpeg',.68).split(',')[1]
      if(image?.length<160000)frames.push({image,second:Math.floor(v.currentTime)})
    } catch { /* Some origins disallow canvas reads. */ }
    if(audio && ratio===.5 && valid() && !v.seeking && v.captureStream && typeof MediaRecorder==='function'){
      let stream
      try {
        stream=v.captureStream()
        const tracks=stream.getAudioTracks()
        if(tracks.length!==1)continue
        const recorder=new MediaRecorder(new MediaStream(tracks),{mimeType:'audio/webm;codecs=opus',audioBitsPerSecond:32000})
        const second=Math.floor(v.currentTime)
        const blob=new Promise(r=>recorder.ondataavailable=e=>r(e.data))
        await v.play()
        recorder.start()
        await wait(4000)
        recorder.stop()
        v.pause()
        const data=await Promise.race([blob,wait(500)])
        if(data?.size>200 && data.size<=100000 && valid()){
          const bytes=new Uint8Array(await data.arrayBuffer())
          let raw=''
          for(const b of bytes)raw+=String.fromCharCode(b)
          speech={second,webm:btoa(raw)}
        }
      } catch { /* No usable audio track. */ }
      finally {stream?.getTracks().forEach(t=>t.stop())}
    }
  }
  return {frames,speech}
}
