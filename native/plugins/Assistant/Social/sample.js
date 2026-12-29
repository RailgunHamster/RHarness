// Only sample the video in the task's temporary, validated tab. Never request microphone or screen access.
async (expected, audio, seekSeconds, reviewAt) => {
  const v=document.querySelector('video')
  const frames=[]
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const canonical=url=>url.origin+url.pathname.replace(/\/+$/,'')
  const samePage=()=>canonical(location)===canonical(new URL(expected))
  const valid=()=>samePage() && v?.isConnected && !v.mediaKeys && v.readyState>=2 && Number.isFinite(v.duration) && v.duration>0
  if(!valid())return {frames}
  v.muted=true
  let speech
  const inRange=s=>Number.isInteger(s)&&s>=0&&s<v.duration
  // A manual second pass gets two neighbors and three different parts of the
  // video, deliberately offset from the first pass at 10%, 50% and 85%.
  const targets=[]
  if(reviewAt!=null){
    const {second,previous}=reviewAt
    if(!Number.isInteger(second)||second<0||!Array.isArray(previous))return {frames}
    const seen=new Set([second,...previous])
    // On a repeat, seek nearby but skip the last batch and its original shot.
    // Shifting each section also gives a different angle within the same scene.
    for(const anchor of [second-2,second+2,...[.05,.35,.65,.95,.25,.75].map(r=>Math.floor(v.duration*r))]){
      if(!inRange(anchor))continue
      const s=[0,2,-2,4,-4,1,-1].map(d=>anchor+d).find(x=>inRange(x)&&!seen.has(x))
      if(s!==undefined){targets.push(s);seen.add(s)}
      if(targets.length===5)break
    }
  }else if(seekSeconds==null)targets.push(...[.1,.5,.85].map(r=>Math.max(0,Math.min(v.duration-.2,v.duration*r))))
  else targets.push(...[...new Set(seekSeconds)].filter(inRange).slice(0,2))
  for(const [index,target] of targets.entries()){
    if(!v.isConnected||!samePage()||v.mediaKeys)break
    try {
      const deadline=performance.now()+(reviewAt==null?3200:4800)
      v.pause()
      v.currentTime=target
      while((v.seeking||v.readyState<2||Math.abs(v.currentTime-target)>.25)&&v.isConnected&&samePage()&&!v.mediaKeys&&performance.now()<deadline){
        await wait(100)
        if(valid()&&!v.seeking&&Math.abs(v.currentTime-target)>.25){v.pause();v.currentTime=target}
      }
      if(v.seeking||!valid()||!v.videoWidth||!v.videoHeight||Math.abs(v.currentTime-target)>.25)continue
      const c=document.createElement('canvas')
      const scale=Math.min(1,560/v.videoWidth,640/v.videoHeight)
      c.width=Math.max(1,Math.round(v.videoWidth*scale))
      c.height=Math.max(1,Math.round(v.videoHeight*scale))
      c.getContext('2d').drawImage(v,0,0,c.width,c.height)
      const image=c.toDataURL('image/jpeg',.68).split(',')[1]
      if(image?.length<160000)frames.push({image,second:Math.floor(target)})
    } catch { /* Some origins disallow canvas reads. */ }
    if(audio && reviewAt==null && seekSeconds==null && index===1 && valid() && !v.seeking && v.captureStream && typeof MediaRecorder==='function'){
      let stream
      try {
        stream=v.captureStream()
        const tracks=stream.getAudioTracks()
        if(tracks.length!==1)continue
        const recorder=new MediaRecorder(new MediaStream(tracks),{mimeType:'audio/webm;codecs=opus',audioBitsPerSecond:32000})
        const second=Math.floor(v.currentTime)
        const blob=new Promise(r=>recorder.ondataavailable=e=>r(e.data))
        // A tab that has never been visible may leave play() pending. Optional
        // audio must not exhaust the page timeout and discard valid frames.
        if(!await Promise.race([v.play().then(()=>true),wait(2000).then(()=>false)]))continue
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
      finally {v.pause();stream?.getTracks().forEach(t=>t.stop())}
    }
  }
  return {frames,speech}
}
