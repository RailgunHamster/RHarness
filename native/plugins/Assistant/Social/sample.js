// Only sample the video in the task's temporary, validated tab. Never request microphone or screen access.
async (expected, audio, seekSeconds) => {
  const v=document.querySelector('video')
  const frames=[]
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const canonical=url=>url.origin+url.pathname.replace(/\/+$/,'')
  const samePage=()=>canonical(location)===canonical(new URL(expected))
  const valid=()=>samePage() && v?.isConnected && !v.mediaKeys && v.readyState>=2 && Number.isFinite(v.duration) && v.duration>0
  if(!valid())return {frames}
  v.muted=true
  let speech
  const targets=seekSeconds==null?[.1,.5,.85].map(r=>Math.max(0,Math.min(v.duration-.2,v.duration*r))):
    [...new Set(seekSeconds)].filter(s=>Number.isInteger(s)&&s>=0&&s<v.duration).slice(0,2)
  for(const [index,target] of targets.entries()){
    if(!valid())break
    try {
      v.pause()
      v.currentTime=target
      const deadline=performance.now()+3200
      while((v.seeking||v.readyState<2) && samePage() && performance.now()<deadline)await wait(100)
      if(v.seeking||!valid()||!v.videoWidth||!v.videoHeight||Math.abs(v.currentTime-target)>.25)continue
      const c=document.createElement('canvas')
      const scale=Math.min(1,560/v.videoWidth,640/v.videoHeight)
      c.width=Math.max(1,Math.round(v.videoWidth*scale))
      c.height=Math.max(1,Math.round(v.videoHeight*scale))
      c.getContext('2d').drawImage(v,0,0,c.width,c.height)
      const image=c.toDataURL('image/jpeg',.68).split(',')[1]
      if(image?.length<160000)frames.push({image,second:Math.floor(v.currentTime)})
    } catch { /* Some origins disallow canvas reads. */ }
    if(audio && seekSeconds==null && index===1 && valid() && !v.seeking && v.captureStream && typeof MediaRecorder==='function'){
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
