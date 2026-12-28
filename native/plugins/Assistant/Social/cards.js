// Executed in a fresh isolated world, never in a user tab. Only return visible public card fields.
(platform, mode, expected, scroll) => {
  const clean = (s, max = 160) => (s || '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\s]+/g, ' ').trim().slice(0, max)
  const page = new URL(expected)
  if (location.href === 'about:blank') return {state:'loading'}
  // Some challenge pages only set a title while the verification widget is loading.
  if (/^(?:验证码|安全验证|访问验证|风控验证|访问受限)(?:$|[_\s·|\-])/.test(document.title.trim())) return {state:'verify'}
  if (document.readyState === 'loading') return {state:'loading'}
  if (location.origin !== page.origin) return {state:/login|passport|account/i.test(location.hostname) ? 'login' : 'redirect'}
  const text = (document.body?.innerText || '').slice(0, 2500)
  if (/安全验证|安全限制|请完成验证|拖动滑块|访问频繁|网络(?:环境)?存在风险|请完成安全校验|请通过验证后继续访问|请完成以下验证/.test(text) ||
      document.querySelector('iframe[src*="captcha"],.geetest_panel,.captcha-modal')) return {state:'verify'}
  if (/扫码登录|登录后查看|登录后可查看|请先登录|登录后浏览|登录探索更多内容|登录后才能|登录后可浏览|登录后[可再]*搜索|登录后看更多|登录后继续/.test(text) ||
      document.querySelector('.login-modal,.login-container .qrcode,.bili-mini-login,.login-modal-container')) return {state:'login'}
  const path = location.pathname.replace(/\/+$/, '')
  const target = page.pathname.replace(/\/+$/, '')
  if (path !== target && !(target && path.startsWith(target + '/'))) return {state:'redirect'}
  if (page.searchParams.has('keyword') && new URL(location.href).searchParams.get('keyword') !== page.searchParams.get('keyword')) return {state:'redirect'}
  if (mode === 'detail' || mode === 'inspect' || mode === 'media') {
    const sections = platform === 'bilibili'
      ? '#v_desc .desc-info-text,.video-desc-container .desc-info,#v_desc .desc-info,.video-chapter__title,.bpx-player-subtitle-panel-text,.opus-module-content'
      : '#detail-desc,.note-content .desc,.note-detail-mask .note-text'
    const parts = [...document.querySelectorAll(sections)].slice(0, 40).map(s => clean(s.innerText, 900)).filter(Boolean)
    const video=document.querySelector('video')
    if(mode==='media' && (!video || video.mediaKeys || video.readyState<2 || !Number.isFinite(video.duration) || video.duration<=0))
      return {state:'waitingForPlayer'}
    if(mode==='inspect' && video)video.pause()
    if (!parts.length && (mode==='detail'||(!video&&!document.querySelector('.video-container,.note-content')))) return {state:'unknown'}
    const cues=[]
    if(mode==='inspect'){
      for(const track of Array.from(video?.textTracks || [])){
        if(!['subtitles','captions'].includes(track.kind))continue
        for(const cue of Array.from(track.cues||[]).slice(0,500)){
          const text=clean(cue.text,200)
          if(text&&Number.isFinite(cue.startTime)) cues.push({text,second:Math.floor(cue.startTime)})
        }
      }
      for(const node of document.querySelectorAll('.bpx-player-subtitle-panel-item,.subtitle-item,[data-subtitle-time]')){
        const stamp=node.querySelector('.bpx-player-subtitle-panel-time,.time')?.innerText||node.dataset.subtitleTime||''
        const text=clean(node.querySelector('.bpx-player-subtitle-panel-text,.text')?.innerText||node.innerText,200)
        if(text&&/^(?:\d{1,2}:)?\d{1,3}:\d{2}$/.test(stamp))cues.push({text,second:stamp.split(':').reduce((s,n)=>60*s+Number(n),0)})
      }
    }
    const stride=Math.max(1,Math.ceil(cues.length/48))
    return {state:'ok',items:[{url:expected,title:'',author:'',excerpt:[...new Set(parts)].join(' ').slice(0,mode==='inspect'?3500:900),
      cues:cues.filter((_,i)=>i%stride===0).slice(0,48)}]}
  }
  const sites = {
    bilibili: {
      link:'a[href*="/video/BV"],a[href*="/opus/"],a[href*="t.bilibili.com/"]',
      container:'.bili-video-card,.bili-dyn-item,.video-card,.bili-cover-card,.small-item,.bili-video-card__wrap,.video-page-card-small,article,li',
      title:'.bili-video-card__info--tit,.bili-dyn-card-video__title,.bili-dyn-content__orig__desc,.bili-cover-card__title,.title,h3',
      author:'.bili-video-card__info--author,.bili-dyn-title__text,.up-name,.author,a[href*="space.bilibili.com/"]',
      detail:'.bili-dyn-rich-text,.bili-video-card__stats__duration,.desc,.duration',
      canonical: url => {
        const video = /^\/video\/(BV[a-zA-Z0-9]{10})(?:\/|$)/.exec(url.pathname)
        if (url.hostname === 'www.bilibili.com' && video) return 'https://www.bilibili.com/video/' + video[1]
        const post = /^(?:\/opus)?\/([0-9]{5,24})\/?$/.exec(url.pathname)
        if (post && (url.hostname === 't.bilibili.com' || (url.hostname === 'www.bilibili.com' && url.pathname.startsWith('/opus/'))))
          return 'https://t.bilibili.com/' + post[1]
      }
    },
    xiaohongshu: {
      link:'a[href*="/explore/"],a[href*="/discovery/item/"],a[href*="/search_result/"]',
      container:'section.note-item,.note-item,.feed-card,.note-card,article,li',
      title:'.footer .title,.note-title,.title,h3',
      author:'.author .name,.author-wrapper .name,.author,.nickname',
      detail:'.desc,.note-desc,.description',
      canonical: url => {
        const note = /^\/(?:explore|discovery\/item|search_result)\/([a-fA-F0-9]{24})\/?$/.exec(url.pathname)
        if (url.hostname === 'www.xiaohongshu.com' && note) return 'https://www.xiaohongshu.com/explore/' + note[1]
      }
    }
  }
  const site = sites[platform]
  const items = new Map()
  for (const a of document.querySelectorAll(site.link)) {
    if (!a.getClientRects().length) continue
    let uri
    try { uri = new URL(a.href) } catch { continue }
    if (uri.protocol !== 'https:' || uri.port || uri.username || uri.password) continue
    const url = site.canonical(uri)
    if (!url || items.has(url)) continue
    const card = a.closest(site.container) || a
    if (card.closest('nav,aside,.ad-report,.ad-floor,.bili-video-card.is-rcmd-ad') || /(^|\n)广告(\n|$)/.test(card.innerText)) continue
    const title = clean(card.querySelector(site.title)?.innerText || a.title || a.innerText || card.querySelector('img')?.alt)
    if (!title) continue
    const author = clean(card.querySelector(site.author)?.innerText, 60)
    const excerpt = clean(card.querySelector(site.detail)?.innerText, 240)
    // Retain only a public CDN image path for the gallery. The optional model
    // thumbnail below is separate and is never written to discovery history.
    let cover,thumbnail
    for(const image of card.querySelectorAll('picture img,.bili-video-card__cover img,.cover img,img')){
      for(const src of [image.currentSrc,image.getAttribute('data-src'),image.getAttribute('src')]){
        if(!src)continue
        try {
          const u=new URL(src,location.href)
          if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.port||u.search||u.hash||u.href.length>512)continue
          if(platform==='bilibili'? !/^i[012]\.hdslb\.com$/.test(u.hostname)||!u.pathname.startsWith('/bfs/')||u.pathname.includes('/face/') :
            !u.hostname.endsWith('.xhscdn.com'))continue
          u.protocol='https:'
          thumbnail=u.href
          break
        } catch { /* Ignore incomplete lazy-load placeholders. */ }
      }
      if(thumbnail)break
    }
    // For CDN images, a DOM <img> can be visible but not origin-clean. Load the
    // approved URL anonymously after filtering instead of exporting a placeholder.
    if(mode==='observe' && !thumbnail && items.size<8){
      const image=card.querySelector('img')
      if(image?.naturalWidth>=48 && image.naturalHeight>=32){
        try {
          const canvas=document.createElement('canvas')
          canvas.width=256;canvas.height=Math.min(360,Math.max(1,Math.round(256*image.naturalHeight/image.naturalWidth)))
          canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height)
          const jpeg=canvas.toDataURL('image/jpeg',.68).split(',')[1]
          if(jpeg?.length<60000)cover=jpeg
        } catch { /* Origin-protected covers stay on the page. */ }
      }
    }
    items.set(url, {url,title,author,excerpt,cover,thumbnail})
    if (items.size >= 30) break
  }
  if (!items.size && /暂无动态|没有找到相关|暂时没有内容|暂无笔记|还没有投稿|暂无相关结果/.test(text)) return {state:'empty'}
  if (!items.size && platform === 'xiaohongshu' && /登录后推荐更懂你的笔记|登录查看更多|登录即可查看/.test(text))
    return {state:'guest'}
  if (!items.size) return {state:'unknown'}
  if (scroll) window.scrollBy(0, Math.min(1800, Math.max(600, innerHeight * 1.6)))
  return {state:'ok',items:[...items.values()]}
}
