// Runs in a disposable about:blank target. The page that displayed the card
// may have loaded it without CORS, so its pixels cannot be read from canvas.
async items => {
  if (location.href !== 'about:blank') return []
  const signal = AbortSignal.timeout(4500)
  const load = async ({index,thumbnail,cover}) => {
    let bitmap
    try {
      let blob
      if (thumbnail) {
        const u = new URL(thumbnail)
        if (u.protocol !== 'https:' || u.port || u.username || u.password || u.search || u.hash || u.href.length > 512 ||
            !(/^i[012]\.hdslb\.com$/.test(u.hostname) && u.pathname.startsWith('/bfs/') && !u.pathname.includes('/face/') ||
              u.hostname.endsWith('.xhscdn.com'))) return
        const response = await fetch(u, {mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal})
        const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
        if (!response.ok || !/^image\/(jpeg|png|webp|avif|gif)$/.test(type)) {
          await response.body?.cancel()
          return
        }
        const reader = response.body.getReader(), chunks = []
        let size = 0
        for (;;) {
          const {value,done} = await reader.read()
          if (done) break
          if ((size += value.byteLength) > 1048576) { await reader.cancel(); return }
          chunks.push(value)
        }
        blob = new Blob(chunks,{type})
      } else if (cover?.startsWith('/9j/') && cover.length < 60000) {
        blob = new Blob([Uint8Array.from(atob(cover),c=>c.charCodeAt(0))],{type:'image/jpeg'})
      } else return
      bitmap = await createImageBitmap(blob)
      if (bitmap.width < 48 || bitmap.height < 32) return
      const tile = document.createElement('canvas')
      const ratio = Math.min(320 / bitmap.width, 320 / bitmap.height)
      tile.width = Math.max(1, Math.round(bitmap.width * ratio))
      tile.height = Math.max(1, Math.round(bitmap.height * ratio))
      tile.getContext('2d').drawImage(bitmap,0,0,tile.width,tile.height)
      return {index,tile}
    } catch { /* Missing CORS, decode errors and timeouts affect only this card. */ }
    finally { bitmap?.close() }
  }
  const tiles = []
  for (let i=0; i<items.length && !signal.aborted; i+=6) {
    const batch = await Promise.all(items.slice(i,i+6).map(load))
    tiles.push(...batch.filter(Boolean))
  }
  // Both model adapters accept at most five JPEGs. Keep the original card
  // numbers even if an intervening cover was missing or could not be decoded.
  const sheets = [], perSheet = Math.ceil(tiles.length / 5)
  for (let i=0; i<tiles.length; i+=perSheet) {
    const group = tiles.slice(i,i+perSheet)
    const cols = Math.min(3,group.length), height = Math.max(...group.map(x=>x.tile.height)) + 30
    const canvas = document.createElement('canvas')
    canvas.width = 324 * cols
    canvas.height = height * Math.ceil(group.length / cols)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'
    ctx.fillRect(0,0,canvas.width,canvas.height)
    ctx.fillStyle = 'black'
    ctx.font = 'bold 21px sans-serif'
    group.forEach(({index,tile},n)=>{
      const x = n % cols * 324, y = Math.floor(n / cols) * height
      ctx.fillText('#'+index,x+5,y+22)
      ctx.drawImage(tile,x+(324-tile.width)/2,y+27)
    })
    for (const quality of [.8,.6,.4]) {
      const image = canvas.toDataURL('image/jpeg',quality).split(',')[1]
      if (image?.startsWith('/9j/') && image.length <= 150000) {
        sheets.push({image,indices:group.map(x=>x.index)})
        break
      }
    }
  }
  return sheets
}
