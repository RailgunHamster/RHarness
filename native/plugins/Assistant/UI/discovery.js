// Shared by the standalone workbench and native console.
if (typeof customElements !== 'undefined' && !customElements.get('rh-discovery')) {
  const el = (tag, text) => {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    return node
  }
  async function api(path, body) {
    const response = await fetch('/orchestrator/standalone/' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: {'x-orchestrator-request':'1','content-type':'application/json'},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || String(response.status))
    return result
  }
  // A hidden workspace or collapsed timeline should not fetch every frame.
  customElements.define('rh-match-frame',class extends HTMLElement {
    connectedCallback(){
      if(!this.load)return
      if(!window.IntersectionObserver){this.load();return}
      this.observer=new IntersectionObserver(entries=>{
        if(entries.some(e=>e.isIntersecting)){
          this.observer?.disconnect()
          this.load?.()
        }
      })
      this.observer.observe(this)
    }
    disconnectedCallback(){this.observer?.disconnect()}
  })
  customElements.define('rh-discovery', class extends HTMLElement {
    static get observedAttributes(){return ['hidden']}
    attributeChangedCallback(){if(this.isConnected)this.visibility?.()}
    disconnectedCallback() { this.stopWatching?.() }
    connectedCallback() {
      if (this.childElementCount) {this.visibility?.();return}
      const t = (zh, en) => this.lang.startsWith('en') ? en : zh
      const action = (label, fn) => {
        const b = el('button', label)
        b.type = 'button'
        b.onclick = async () => {
          b.disabled = true
          try { await fn() } catch (err) { feedback.textContent = err.message }
          finally { b.disabled = false }
        }
        return b
      }
      const surface = el('div')
      surface.className = 'discovery-ui discovery-page'
      surface.setAttribute('role','region')
      surface.setAttribute('aria-label',t('主动发现','Discovery'))
      const active=()=>this.isConnected&&!this.hidden
      const feedback = el('p')
      feedback.setAttribute('role','status')
      const heading = el('header'), tabs = el('div'), footer = el('footer')
      const results = el('section'), tasks = el('section'), settings = el('section')
      const historyPage=el('section')
      historyPage.className='disc-history'
      const pages = [results, tasks, settings, historyPage]
      const names = [t('精选','Picks'), t('搜集任务','Tasks'), t('设置','Settings'),t('发现过程','Activity')]
      const keys=['picks','tasks','settings','activity']
      const storageKey='rharness:discovery:section'
      pages.forEach((p,i)=>{p.dataset.section=keys[i];p.setAttribute('aria-label',names[i])})
      const modes = {recommend:t('推荐流','Home'),following:t('关注动态','Following'),search:t('兴趣搜索','Search'),track:t('定向追踪','Track')}
      const sites = {bilibili:t('B 站','Bilibili'),xiaohongshu:t('小红书','RedNote')}
      const statuses = {
        accountSetup:t('尚无 B 站专用资料。请先在执行节点登录。','Set up the dedicated Bilibili profile on the owner first.'),
        accountUnavailable:t('无法启动 B 站专用浏览器。请确认已安装 Chrome，关闭专用登录窗口后重试。','Check that Chrome is installed and close the dedicated sign-in window before retrying.'),
        accountLogin:t('B 站需要重新登录。请在执行节点用专用 Chrome 窗口扫码。','Sign in again with the dedicated Chrome profile on the owner.'),
        guestUnavailable:t('无法启动独立访客浏览器。请在执行节点安装 Chrome 或 Edge，或切换为手动连接。','Could not start the guest browser. Install Chrome or Edge on the owner, or connect manually.'),
        playerUnavailable:t('未加载可读取的播放器','No readable video player loaded'),
        guestLogin:t('平台要求登录。访客模式无法继续，请在执行节点连接已登录的专用浏览器。','Sign-in required. Connect a dedicated signed-in browser on the owner.'),
        noMatch:t('未满足观察条件','No match'),noEvidence:t('正文或视听证据不足','Insufficient evidence'),
        needsDetails:t('请先允许该平台打开详情','Enable details for this platform'),
        needsQuery:t('未生成安全的检索词，可手动指定','No safe search phrase. Supply one below.'),
        unverified:t('模型证据未通过核对','Unverified evidence'),
        invalidResponse:t('模型回复格式错误，本次未采纳，请重试','Invalid model response format. No picks saved. Try again.'),
        modelFailed:t('模型请求失败，请检查主动发现模型、账号和额度','Model request failed. Check the discovery model, account and quota.'),
        ok:t('已读取','Read'),empty:t('暂无更新','No updates'),verify:t('请在执行节点的浏览器中手动完成平台验证','Complete verification in the owner’s browser'),
        login:t('请先在执行节点的浏览器中登录','Sign in on the owner'),offline:t('无法连接执行节点的浏览器，请打开 Chrome 并检查调试端口','Open Chrome on the owner and check the debugging port.'),
        guest:t('访客页面未显示内容，可在执行节点登录后重试','No guest results. Try signing in on the owner.'),
        unknown:t('没有识别到内容卡片','Unrecognized cards'),redirect:t('页面跳转，请检查登录或页面地址','Unexpected redirect'),
        network:t('页面加载失败','Network error'),browser:t('浏览器操作失败','Browser error'),timeout:t('读取超时','Timed out'),
        paused:t('浏览器已暂停或插件已关闭','Browser paused or disabled'),queued:t('等待下一轮','Queued'),
        noTopics:t('请填写兴趣词或连接评估模型','Add interests or connect a model'),noTasks:t('暂无待执行任务','No pending tasks'),
        needsModel:t('筛选要求需要可用的主动发现模型','A model is needed to apply instructions')
      }
      let page = 0, latest, listing = 'all', editable = false, generation, ownerName
      try {page=Math.max(0,keys.indexOf(sessionStorage.getItem(storageKey)))} catch {}
      let epoch=0, timer, sequence=0, snapshotInfo, previewPanel, refreshTasks, syncSwitches
      const announce=()=>this.dispatchEvent(new CustomEvent('rh-discovery-updated',{bubbles:true}))
      const selectPage = i => {
        if(page!==i)feedback.textContent=''
        page=i
        try {sessionStorage.setItem(storageKey,keys[i])} catch {}
        pages.forEach((p,n)=>{p.hidden=n!==i; tabButtons[n].setAttribute('aria-pressed',String(i===n))})
        footer.hidden=!editable || i===0 || i===3
        if(i===3&&latest){if(!lastSnapshot)historyPage.replaceChildren(el('p',t('正在读取…','Loading…')));loadHistory()}
        else if(i!==3)stopPlayer()
      }
      tabs.className='disc-tabs'
      tabs.setAttribute('role','group')
      tabs.setAttribute('aria-label',t('主动发现栏目','Discovery sections'))
      const tabButtons=names.map((label,i)=>action(label,()=>selectPage(i)))
      tabs.append(tabButtons[0],tabButtons[3],tabButtons[1],tabButtons[2])
      const title=el('strong',t('主动发现','Discovery'))
      title.setAttribute('role','heading')
      title.setAttribute('aria-level','2')
      heading.append(title,tabs)
      const visible=()=>{if(!document.hidden && active()) follow(0)}
      this.stopWatching=()=>{
        ++epoch; clearTimeout(timer);stopPlayer()
        document.removeEventListener('visibilitychange',visible)
      }
      const placement=el('details')
      placement.className='disc-owner'
      placement.hidden=true
      surface.append(heading,feedback,...pages,footer)
      this.append(surface)
      const line = (...items) => {
        const row=el('div');row.className='disc-line';row.append(...items);return row
      }
      const format = at => new Date(at).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
      const proofLabel=c=>{
        const label=({caption:t('字幕','Caption'),body:t('正文或简介','Page text'),summary:t('卡片摘要','Card summary'),
          frame:t('采样画面解读','Frame analysis'),speech:t('语音转写','Transcript')})[c.proof]
        if(!label)return ''
        return label+(Number.isInteger(c.second)?' · '+Math.floor(c.second/60)+':'+String(c.second%60).padStart(2,'0'):'')
      }
      const stages={plan:t('生成检索词','Planning'),collect:t('读取列表','Fetching results'),read:t('读取详情','Reading details'),
        screen:t('模型初筛','Screening'),media:t('采样视听','Sampling media'),judge:t('核对证据','Checking evidence'),verifyFrame:t('独立复核','Independent review')}
      const timedStage=r=>r.stage||r.steps?.findLast(s=>stages[s.key])?.key
      const timeoutLabel=r=>{
        const key=timedStage(r)
        if(key==='verifyFrame')return t('画面复核超时','Frame verification timed out')
        return stages[key]?stages[key]+t('超时',' timed out'):t('任务超时','Task timed out')
      }
      const runTimeout=r=>{
        const key=timedStage(r), step=r.steps?.findLast(s=>s.key===key)
        const seconds=step?.until>step?.at?Math.round((step.until-step.at)/1000):0
        const frames=r.sampledFrames??r.items?.reduce((n,x)=>n+(x.seconds?.length||0),0)
        return [timeoutLabel(r),seconds>0&&t('该阶段用时 '+seconds+' 秒',seconds+'s in this stage'),
          key==='verifyFrame'&&frames>0&&t('已取 '+frames+' 帧',frames+' frames sampled'),
          key==='verifyFrame'&&r.stored===0&&t('本轮未存入精选','No picks saved this run'),
          key==='verifyFrame'&&r.stored>0&&t('已保留 '+r.stored+' 条确认结果',r.stored+' verified picks saved')].filter(Boolean).join(' · ')
      }
      const strengthLabel={clear:t('明确可见','Clearly visible'),possible:t('疑似符合','Possible match'),unconfirmed:t('无法确认','Unconfirmed')}
      const rejections={reference:t('引用编号无效','Invalid reference'),list:t('返回的列表格式或数量不符','Invalid list or item count'),
        observation:t('画面描述缺失或不符合要求','Missing or invalid frame description'),
        quote:t('文字引文无效或与原文不符','Invalid or unmatched quotation'),
        reason:t('推荐理由缺失或不符合要求','Missing or invalid reason'),duplicate:t('同一内容重复入选','Duplicate pick')}
      const formatRetry=r=>r.formatRetry&&t('格式重试 · ','Format retry · ')+stages[r.formatRetry]
      const reportText=r=>[
        r.feed&&t('首页推荐','Home feed'),r.accountBrowser&&t('B 站专用浏览器','Dedicated Bilibili browser'),r.status!=='timeout'&&stages[r.stage],r.modelUsed,
        r.status==='timeout'?timeoutLabel(r):r.status==='offline'&&r.browserPort?
          t(`${ownerName} 在线，但无法连接它的 Chrome。请在该节点打开专用浏览器，检查调试端口 ${r.browserPort} 后重试。`,
            `${ownerName} is online, but Chrome is unreachable. Open the dedicated browser on that device and check port ${r.browserPort}.`):
          r.status==='login'&&r.accountBrowser?statuses.accountLogin:r.status==='login'&&r.guest?statuses.guestLogin:statuses[r.status]||r.status,r.query&&t('本次检索 ','Searched ')+r.query,
        r.rejection&&rejections[r.rejection],formatRetry(r),
        r.queries?.length>1&&t('其他检索词 ','Alternatives ')+r.queries.filter(q=>q!==r.query).join(' / '),
        t('候选 ','Candidates ')+r.count,t('已读 ','Reviewed ')+r.reviewed,
        r.withText!=null&&t('有正文或摘要 ','With text ')+r.withText,
        r.captions!=null&&t('字幕 ','Captions ')+r.captions,r.covers!=null&&t('带图初筛 ','Screened with covers ')+r.covers,
        r.plausible!=null&&t('通过初筛 ','Shortlisted ')+r.plausible,
        r.contextTopics>0&&t('背景主题 ','Background topics ')+r.contextTopics,
        r.sampledFrames!=null&&t('取得画面 ','Sampled frames ')+r.sampledFrames,
        r.mediaError&&t('视听读取 ','Media ')+(statuses[r.mediaError]||r.mediaError),
        r.detail&&t('详情 ','Details ')+(statuses[r.detail]||r.detail),
        r.frames!=null&&t('模型判断画面 ','Reviewed frames ')+r.frames,
        r.frameChecks&&t('独立复核 ','Frame checks ')+r.frameChecks,r.extraFrames&&t('补帧 ','Additional frames ')+r.extraFrames,
        ...Object.keys(strengthLabel).map(k=>r[k]&&strengthLabel[k]+' '+r[k]),r.speech!=null&&t('转写 ','Transcripts ')+r.speech,
        r.visionUnavailable&&t('模型无法读取图片','Vision unavailable'),r.audioUnavailable&&t('转写不可用','ASR unavailable'),
        r.accepted!=null&&t('符合 ','Matches ')+r.accepted,
        r.checkedAt&&format(r.checkedAt),r.completed?t('已完成','Completed'):r.nextAt&&t('下次 ','Next ')+format(r.nextAt)
      ].filter(Boolean).join(' · ')
      const trial = () => {
        const panel=el('details');panel.className='disc-trial'
        panel.open=false
        const select=el('select'), query=el('input'), output=el('div')
        select.setAttribute('aria-label',t('试搜平台','Preview platform'))
        for(const [id,name] of Object.entries(sites)){
          const option=el('option',name);option.value=id;select.append(option)
        }
        query.type='search';query.maxLength=100
        query.placeholder=t('例如，掌机续航实测','e.g. handheld battery life')
        query.setAttribute('aria-label',t('试搜关键词','Preview keyword'))
        output.setAttribute('aria-live','polite')
        const go=action(t('试搜一次','Try search'),async()=>{
          const platform=select.value, keyword=query.value.trim()
          if(!keyword){output.textContent=t('请输入公开关键词。','Enter a public keyword.');query.focus();return}
          const prefix=ownerName+' · '+sites[platform]+' · '
          output.textContent=prefix+t('正在读取…','Reading…')
          select.disabled=query.disabled=true
          try {
            const data=await api('discovery/preview',{generation,platform,keyword})
            const cards=data.cards||[]
            output.textContent=prefix+(data.status==='ok'? t('预览 '+cards.length+' 条',cards.length+' results') : statuses[data.status]||data.status)
            for(const card of cards){
              if(!/^https:\/\//.test(card.url))continue
              const link=el('a',card.title+(card.author?' · '+card.author:''))
              link.href=card.url;link.target='_blank';link.rel='noreferrer noopener'
              output.append(link)
            }
            if(data.status==='offline')output.append(el('small',t('在「设置 → 浏览器与账号」查看配置的端口，默认为 9222。','See Preferences → Browser session. The default port is 9222.')))
          } catch(err) {output.textContent=prefix+err.message}
          finally {select.disabled=query.disabled=false}
        })
        query.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)go.click()}
        query.oninput=select.onchange=()=>output.replaceChildren()
        panel.append(el('summary',t('试搜一次','Try search')),line(select,query,go),
          el('small',t('仅向所选平台发送关键词，使用执行节点已保存的浏览器设置。不会开启定时任务或写入精选。','Uses the owner’s saved browser settings. Sends only your keyword to this site. No scheduling or saved picks.')),output)
        return panel
      }
      const clock=at=>new Date(at).toLocaleTimeString(undefined,{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'})
      const offset=s=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0')
      const frames=new Map()
      const frameData=id=>{
        if(frames.has(id))return frames.get(id)
        if(frames.size>=16)frames.delete(frames.keys().next().value)
        const request=api('discovery/frame',{id,generation}).then(data=>{
          if(data.id!==id||!validImage(data.image))throw Error(t('截图无效','Invalid frame'))
          return 'data:image/jpeg;base64,'+data.image
        }).catch(err=>{if(frames.get(id)===request)frames.delete(id);throw err})
        frames.set(id,request)
        return request
      }
      const validImage=value=>typeof value==='string'&&value.startsWith('/9j/')&&value.length<=160000
      const showFrame=(src,label)=>{
        const viewer=el('dialog'),pic=el('img'),close=el('button',t('关闭','Close'))
        viewer.className='disc-zoom'
        viewer.setAttribute('aria-label',label)
        pic.alt=label;pic.src=src
        close.type='button';close.onclick=()=>viewer.close()
        viewer.onclick=e=>{if(e.target===viewer)viewer.close()}
        viewer.onclose=()=>viewer.remove()
        viewer.append(line(el('strong',label),close),pic)
        surface.append(viewer)
        viewer.showModal()
      }
      const frameView=(x,tile=false)=>{
        const host=el('rh-match-frame')
        const label=(x.frameKind==='recovered'?t('按时间补取','Recaptured'):t('命中画面','Matched frame'))+' · '+offset(x.second)
        host.className=tile?'disc-frame-tile':'disc-frame'
        const load=async()=>{
          host.load=null
          host.textContent=tile?'':t('正在加载截图…','Loading frame…')
          try{
            const src=await frameData(x.frameId)
            const pic=el('img')
            pic.alt=label;pic.src=src
            await pic.decode()
            if(tile){host.replaceChildren(pic,el('span',offset(x.second)));return}
            const enlarge=el('button')
            enlarge.type='button'
            enlarge.setAttribute('aria-label',t('放大','Enlarge ')+label)
            enlarge.onclick=()=>showFrame(src,label)
            enlarge.append(pic)
            host.replaceChildren(enlarge,el('small',label))
          }catch{
            frames.delete(x.frameId)
            host.replaceChildren(...(tile?[]:[action(t('截图未加载，重试','Retry loading frame'),load)]))
          }
        }
        host.load=load
        return host
      }
      const recoverButton=(x,review=false,video=false)=>{
        const path=review?'discovery/recheck':'discovery/recapture'
        const label=video?t('补帧复核','Check more frames'):(review?t('复核截图','Recheck frame'):t('补取截图','Retrieve frame'))+' · '+offset(x.second)
        const button=action(label,async()=>{
          const before=button.textContent, id=epoch
          button.textContent=review?t('正在复核…','Reviewing…'):t('正在补取…','Retrieving…')
          try{
            let job=await api(path,{id:review?x.frameId:x.captureId,generation,...(video?{scope:'video'}:{})})
            for(let n=0;job.running&&n<(video?220:review?100:48);n++){
              await new Promise(resolve=>setTimeout(resolve,1000))
              if(id!==epoch)return
              job=await api(path,{ticket:job.ticket,generation})
            }
            if(id!==epoch)return
            if(job.status!=='ok')throw Error(statuses[job.status]||statuses.timeout)
            feedback.textContent=''
            lastSnapshot=''
            await loadResults()
            if(video&&id===epoch){
              const item=[...latest.candidates,...(latest.pendingReview||[])].find(c=>c.id===x.id)
              const result=item?.videoReview
              if(result?.outcome==='clear'){
                if(listing==='pending'){listing='all';display()}
                feedback.textContent=t('已确认新画面 · ','Verified new frame · ')+offset(item.second)
              }else feedback.textContent=t('补帧未能确认，已保留原结果。','No conclusive new frame. Previous result kept.')
            }
          }finally{button.textContent=before}
        })
        if(video)return line(button,el('small',t('打开原视频，在附近和其他段落最多再取 5 帧，可能计入观看记录。','Opens the source for up to 5 nearby and other frames. May affect watch history.')))
        if(review){
          button.title=t('用当前任务条件和模型只看这张截图。未通过会移到待复核。','Check this screenshot with the current model and task. Unconfirmed picks move to Pending review.')
          return button
        }
        return line(button,el('small',t('将访问原视频，可能计入观看记录。','Opens the source and may affect watch history.')))
      }
      const outcome={...statuses,...strengthLabel,reviewTimeout:t('本轮复核未完成','Verification incomplete'),
        limit:t('本轮未读','Not read this run'),screenedOut:t('初筛未通过','Screened out'),
        notSelected:t('未入选','Not selected'),filtered:t('排除词过滤','Excluded'),visionUnavailable:t('画面未能判断','Vision unavailable'),
        running:t('查找中','Running'),interrupted:t('已中断','Interrupted'),partial:t('部分来源未完成','Incomplete sources'),limited:t('已达每日上限','Daily limit reached')}
      const describe=x=>x.stored?t('已存入精选','Saved'):x.matched?t('已命中，未存入','Matched, not saved'):
        outcome[x.outcome]|| (x.passed?t('通过初筛','Shortlisted'):x.read?t('已处理','Reviewed'):t('候选','Candidate'))
      const art=(x,index)=>{
        const frame=el('div')
        frame.className='disc-art'
        const fallback=el('span',String(index+1).padStart(2,'0'))
        frame.append(fallback)
        if(!x.thumbnail)return frame
        let u
        try{u=new URL(x.thumbnail)}catch{return frame}
        if(u.protocol!=='https:'||u.port||u.username||u.password||u.search||u.hash||u.href.length>512||
          !( /^i[012]\.hdslb\.com$/.test(u.hostname)&&u.pathname.startsWith('/bfs/') || u.hostname.endsWith('.xhscdn.com')))return frame
        const img=el('img')
        img.alt='';img.loading='lazy';img.decoding='async';img.referrerPolicy='no-referrer'
        img.onerror=()=>img.remove()
        img.src=u.href
        frame.append(img)
        return frame
      }
      let branch='all', selectedUrl, timeline=false
      const gallery=(run,same)=>{
        const root=el('div'), rail=el('nav'), main=el('div'), side=el('aside')
        root.className='disc-explore';rail.className='disc-tree';main.className='disc-board';side.className='disc-inspector'
        const rows=run.items||[], live=run.status==='running'
        if(!same){branch='all';selectedUrl=undefined}
        const platforms=run.feed?t('首页推荐','Home feed'):run.query?t('搜索结果','Search results'):t('全部候选','All items')
        const node=(key,name,predicate,children=[])=>({key,name,items:rows.filter(predicate),children})
        const saved=node('stored',t('存入精选','Saved'),x=>x.stored,[
          node('notified',t('已写入提示','Notices'),x=>x.notice)])
        const hit=node('hit',t('命中','Matched'),x=>x.matched,[saved])
        const checks=[
          node('miss',t('未命中','No match'),x=>['noMatch','notSelected'].includes(x.outcome)),
          node('possible',strengthLabel.possible,x=>x.outcome==='possible'),
          node('unconfirmed',strengthLabel.unconfirmed,x=>x.outcome==='unconfirmed'),
          node('unclear',t('证据不足或中断','Inconclusive'),x=>!x.matched&&x.passed&&x.read&&!['noMatch','notSelected','possible','unconfirmed'].includes(x.outcome)),
          hit]
        const unread=node('limit',t('本轮暂缓','Deferred'),x=>x.outcome==='limit')
        const dropped=node('out',t('初筛未通过','Screened out'),x=>x.outcome==='screenedOut')
        const other=node('other',live?t('待判断','Pending'):t('未判定','Undecided'),
          x=>!x.passed&&!x.matched&&!['limit','screenedOut'].includes(x.outcome))
        const read=node('read',t('深入查看','Inspected'),x=>x.read,run.feed?checks:[
          dropped,node('passed',t('初筛通过','Shortlisted'),x=>x.passed,checks),other])
        const tree=node('all',run.legacy?t('留存精选','Earlier picks'):platforms,()=>true,run.legacy?[]:
          run.feed?[dropped,node('passed',t('初筛通过','Shortlisted'),x=>x.passed,[unread,read]),other]:[unread,read])
        const buttons=new Map(), mobile=el('select')
        mobile.setAttribute('aria-label',t('选择分支','Select branch'))
        const status=el('div')
        status.className='disc-run-info'
        const title=run.label||sites[run.platform]||t('综合发现','Feeds')
        status.append(el('strong',title),el('small',[run.legacy?t('上一版记录','Legacy'):run.manual?t('手动','Manual'):t('自动','Scheduled'),
          ownerName,run.modelUsed||run.legacy?.modelUsed,formatRetry(run),run.endedAt&&Math.ceil((run.endedAt-run.startedAt)/1000)+t(' 秒','s')].filter(Boolean).join(' · ')))
        if(run.visualTarget)status.append(el('small',t('画面要求 · ','Must show · ')+run.visualTarget))
        rail.append(status)
        const walk=(part,depth)=>{
          const group=el('div'), row=el('div'), kids=el('div')
          group.className='disc-limb';row.className='disc-vertex';kids.className='disc-kids'
          const nested=part.children.filter(c=>c.items.length || !['limit','other','unclear','possible','unconfirmed','miss','notified'].includes(c.key))
          if(nested.length){
            const caret=el('button','⌄');caret.type='button'
            caret.setAttribute('aria-label',t('展开或折叠 ','Toggle ')+part.name)
            caret.setAttribute('aria-expanded','true')
            caret.onclick=()=>{kids.hidden=!kids.hidden;caret.setAttribute('aria-expanded',String(!kids.hidden))}
            row.append(caret)
          }else row.append(el('span'))
          const btn=el('button');btn.type='button'
          btn.append(el('span',part.name),el('b',part.items.length))
          btn.onclick=()=>show(part.key)
          row.append(btn);buttons.set(part.key,{part,btn})
          const option=el('option','　'.repeat(depth)+part.name+' · '+part.items.length);option.value=part.key;mobile.append(option)
          group.append(row,kids)
          for(const sub of nested)kids.append(walk(sub,depth+1))
          return group
        }
        rail.setAttribute('aria-label',t('发现分支','Discovery branches'))
        rail.append(walk(tree,0))
        if(run.nextAt)rail.append(el('small',t('计划下次 ','Next scheduled ')+format(run.nextAt)))
        const boardTop=el('div'),grid=el('div'),headline=el('strong'), summary=el('small')
        grid.className='disc-mosaic';boardTop.className='disc-board-top'
        boardTop.append(headline,mobile,summary)
        main.append(boardTop)
        const info=run.legacy?t('旧版只留下结果摘要和精选。','Only earlier picks and a summary are available.'):
          live?(stages[run.steps.at(-1)?.key]||t('读取中','Loading'))+'…':
          run.status==='ok'?null:run.status==='timeout'?runTimeout(run):[outcome[run.status]||run.status,stages[run.stage],rejections[run.rejection]].filter(Boolean).join(' · ')
        if(info){const note=el('p',info);note.className='disc-run-note';main.append(note)}
        main.append(grid);root.append(rail,main,side)
        const close=()=>{
          stopPlayer();root.classList.remove('show-detail')
          grid.querySelector('[aria-pressed=true]')?.focus({preventScroll:true})
        }
        const dismiss=el('button',t('返回列表','Back to list'))
        dismiss.type='button';dismiss.className='disc-inspector-back';dismiss.onclick=close
        let active
        const focusItem=(x,button,open)=>{
          if(!x)return
          if(open)root.classList.add('show-detail')
          if(active===button)return
          stopPlayer()
          selectedUrl=x.url
          active?.setAttribute('aria-pressed','false');active=button;active.setAttribute('aria-pressed','true')
          const detail=preview(x,'focused-'+rows.indexOf(x))
          detail.open=true
          const hero=x.frameId?frameView(x):art(x,rows.indexOf(x))
          const trail=[x.read&&t('已读','Read'),x.passed&&t('初筛通过','Shortlisted')]
          if(run.feed)trail.reverse()
          if(x.withCover!=null)trail.splice(run.feed?0:1,0,x.withCover?t('带图初筛','Screened with cover'):t('仅文字初筛','Text-only screening'))
          if(x.outcome)trail.push(describe(x))
          if(x.matched)trail.push(t('命中','Matched'))
          if(x.stored)trail.push(t('已入库','Saved'))
          if(x.notice)trail.push(t('已提示','Notified'))
          side.replaceChildren(dismiss,hero,el('small',trail.filter(Boolean).join(' › ')||describe(x)),detail)
          side.scrollTop=0
        }
        const show=key=>{
          stopPlayer()
          const target=buttons.get(key)||buttons.get('all')
          branch=target.part.key
          mobile.value=branch
          for(const {btn} of buttons.values())btn.setAttribute('aria-pressed',String(btn===target.btn))
          const list=target.part.items
          headline.textContent=target.part.name+' · '+list.length
          summary.textContent=[run.query,run.covers!=null&&t('带图初筛 ','Screened with covers ')+run.covers,run.seen&&numSeen(run.seen),run.filtered&&run.filtered+t(' 条已过滤',' excluded'),
            run.feed&&run.limit&&t('最多深入查看 ','Inspect up to ')+run.limit].filter(Boolean).join(' · ')
          grid.replaceChildren();side.replaceChildren()
          root.classList.remove('show-detail')
          if(!list.length){
            grid.append(el('p',live?t('这一分支还在处理中。','Processing this branch.'):t('这个分支暂无内容。','No items in this branch.')))
            side.append(el('small',t('选择其他分支查看内容。','Choose another branch to preview.')))
          }
          const selected=list.find(x=>x.url&&x.url===selectedUrl)||list.find(x=>x.stored)||list.find(x=>x.passed)||list[0]
          for(const x of list){
            const b=el('button'),pic=art(x.frameId?{}:x,rows.indexOf(x))
            if(x.frameId)pic.append(frameView(x,true))
            b.type='button';b.setAttribute('aria-pressed','false')
            const badge=el('span',describe(x));badge.className='disc-tag'
            if(x.passed||x.stored)badge.classList.add('picked')
            pic.append(badge)
            b.append(pic,el('strong',x.title||t('标题已隐藏','Title hidden')),el('small',x.author||modes[x.source]||''))
            b.onclick=()=>focusItem(x,b,true)
            grid.append(b)
            if(x===selected)focusItem(x,b,false)
          }
          main.scrollTop=0
        }
        const numSeen=n=>n+t(' 条已看过',' seen before')
        mobile.onchange=()=>show(mobile.value)
        show(branch)
        return root
      }
      const preview=(x,key,stage)=>{
        const entry=el('details'), summary=el('summary')
        entry.className='disc-preview';entry.dataset.track=key
        const label=stage==='notify'?(x.notice?t('已写入提示','Notice created'):t('未写入提示','No notice')):
          stage==='screen'&&x.passed?t('初筛通过','Passed screening'):
          stage==='media'&&x.seconds?.length?x.seconds.length+t(' 帧',' frames'):
          stage==='judge'&&x.matched?t('已命中','Matched'):describe(x)
        summary.append(el('span',x.title||t('标题已隐藏','Title hidden')),el('small',label))
        entry.append(summary)
        const byline=[x.author,modes[x.source]||({author:t('作者','Author'),web:t('资讯','News')})[x.source],
          label!==describe(x)&&describe(x)].filter(Boolean)
        if(byline.length)entry.append(el('small',byline.join(' · ')))
        if(x.frameId&&!key.startsWith('focused-'))entry.append(frameView(x))
        if(x.reason)entry.append(el('p',x.reason))
        if(x.proof)entry.append(el('small',proofLabel(x)))
        if(x.excerpt)entry.append(el('blockquote',x.excerpt))
        if(x.extraSeconds?.length)entry.append(el('small',t('补帧 ','Additional frames ')+x.extraSeconds.map(offset).join(' / ')))
        if(x.nearbyError)entry.append(el('small',t('补帧未完成 · ','Incomplete sampling · ')+(statuses[x.nearbyError]||x.nearbyError)))
        for(const v of x.checks||[])entry.append(el('small',[offset(v.second),strengthLabel[v.strength],
          v.strength==='clear'?null:v.observation,v.strength==='clear'?null:v.reason].filter(Boolean).join(' · ')))
        const context=[x.detail&&x.detail!=='ok'&&(statuses[x.detail]||x.detail),x.media&&x.media!=='ok'&&(statuses[x.media]||x.media),
          x.seconds?.length&&t('采样位置 ','Samples ')+x.seconds.map(offset).join(' · '),x.notice&&t('已写入助理提示','Notice created')].filter(Boolean)
        if(context.length)entry.append(el('small',context.join(' · ')))
        let url
        try{url=new URL(x.url)}catch{return entry}
        if(url.protocol!=='https:'||url.username||url.password)return entry
        const controls=line()
        const bili=url.hostname==='www.bilibili.com' && /^\/video\/(BV[a-z0-9]{10})\/?$/i.exec(url.pathname)
        if(bili&&Number.isInteger(x.second))url.searchParams.set('t',x.second)
        const link=el('a',t('打开原文','Open source')+(bili&&Number.isInteger(x.second)?' · '+offset(x.second):'')+' ↗')
        link.href=url.href;link.target='_blank';link.rel='noreferrer noopener'
        if(bili){
          const play=action(t('预览视频','Preview video'),()=>{
            if(entry.querySelector('iframe')){stop();return}
            stopPlayer()
            const player=el('iframe')
            player.title=t('B 站视频预览','Bilibili video preview')
            player.setAttribute('sandbox','allow-scripts allow-same-origin allow-presentation')
            player.allowFullscreen=true
            player.referrerPolicy='no-referrer'
            player.src='https://player.bilibili.com/player.html?autoplay=0&bvid='+bili[1]+(Number.isInteger(x.second)?'&t='+x.second:'')
            entry.append(player)
            play.textContent=t('关闭预览','Close preview')
            stopPlayer=stop
          })
          const stop=()=>{
            entry.querySelector('iframe')?.remove()
            play.textContent=t('预览视频','Preview video')
            if(stopPlayer===stop){stopPlayer=()=>{};if(page===3&&active())loadHistory()}
          }
          entry.ontoggle=()=>{if(!entry.open)stop()}
          controls.append(play)
        }
        controls.append(link);entry.append(controls)
        return entry
      }
      let runId, historyRequest=0, lastSnapshot='', stopPlayer=()=>{}
      this.dismissPreview=()=>{
        const picker=surface.querySelector('dialog[open]')
        if(picker){picker.close();return true}
        if(page!==3)return false
        if(historyPage.querySelector('iframe')){stopPlayer();return true}
        const btn=historyPage.querySelector('.show-detail .disc-inspector-back')
        if(btn?.offsetWidth){btn.click();return true}
        return false
      }
      this.addEventListener('keydown',event=>{
        if(event.key==='Escape'&&!event.defaultPrevented&&this.dismissPreview())event.preventDefault()
      })
      const loadHistory=async()=>{
        if(page!==3||!active())return
        const id=epoch, ticket=++historyRequest
        const current=()=>ticket===historyRequest && id===epoch && active() && page===3
        try{
          const {runs,run}=await api('discovery/history',{generation,id:runId})
          if(!current())return
          const stamp=JSON.stringify([runs,run?.id,run?.steps?.length,run?.status,run?.items?.map(x=>x.frameId)])
          if(stamp===lastSnapshot)return
          const same=historyPage.dataset.run===run?.id
          const scroll=same?historyPage.scrollTop:0
          const boardScroll=same?historyPage.querySelector('.disc-board')?.scrollTop:0
          const previewOpen=same&&!!historyPage.querySelector('.show-detail')
          const expanded=new Set(same?[...historyPage.querySelectorAll('details[open]')].map(d=>d.dataset.track):[])
          if(same && historyPage.querySelector('iframe'))return
          if(!same){const stop=stopPlayer;stopPlayer=()=>{};stop()}
          const body=el('div')
          const select=el('select')
          select.setAttribute('aria-label',t('选择发现轮次','Choose run'))
          for(const r of runs){
            const option=el('option',[format(r.startedAt),sites[r.platform]||t('综合发现','Feeds'),
              r.id==='previous'?t('历史摘要','Summary'):r.status==='ok'?t('已存入 ','Saved ')+r.stored:
              r.status==='timeout'?timeoutLabel(r.id===run?.id?run:r):outcome[r.status]||r.status].join('  ·  '))
            option.value=r.id;option.selected=r.id===run?.id;select.append(option)
          }
          select.onchange=()=>{runId=select.value===runs[0].id?undefined:select.value;loadHistory()}
          const reset=()=>{runId=undefined;lastSnapshot='';return loadHistory()}
          const switchView=action(timeline?t('分支图','Branches'):t('时间线','Timeline'),()=>{
            stopPlayer()
            timeline=!timeline
            lastSnapshot=''
            return loadHistory()
          })
          const top=line(select,switchView,action(runId?t('回到最新','Latest'):t('刷新','Refresh'),reset))
          top.classList.add('disc-run-select')
          if(!runs.length){select.remove();switchView.remove()}
          body.append(top)
          if(run&&!timeline){
            const view=gallery(run,same)
            if(previewOpen)view.classList.add('show-detail')
            body.append(view)
          }else{
          if(!run)body.append(el('p',t('暂无正式运行记录。自动或手动查找时，这里会显示每一步的结果。试判不会写入。','No runs yet. Scheduled and manual searches appear here. Trials stay separate.')))
          else if(run.legacy){
            body.append(el('p',t('旧版仅保留摘要和精选，未记录各阶段的名单。','Only a summary and saved items are available for this earlier run.')),
              el('small',reportText(run.legacy)))
            run.items.forEach((x,i)=>body.append(preview(x,'legacy'+i)))
          }else{
            const rows=run.items, forKey=key=>rows.filter(x=>x[key])
            const read=forKey('read'), pass=forKey('passed'), matches=forKey('matched'), stored=forKey('stored')
            const notRead=rows.filter(x=>x.outcome==='limit'), rejected=rows.filter(x=>x.outcome==='screenedOut')
            const list=el('div');list.className='disc-steps'
            const header=el('div');header.className='disc-run-head'
            header.append(el('strong',run.label||sites[run.platform]||t('综合发现','Feeds')),
              el('small',[run.manual?t('手动查找','Manual'):t('自动查找','Scheduled'),ownerName,run.modelUsed,
                run.endedAt&&Math.ceil((run.endedAt-run.startedAt)/1000)+t(' 秒','s')].filter(Boolean).join(' · ')))
            body.append(header)
            if(!['ok','running'].includes(run.status))body.append(el('p',run.status==='timeout'?runTimeout(run):[outcome[run.status]||run.status,
              stages[run.stage],rejections[run.rejection],statuses[run.mediaError]].filter(Boolean).join(' · ')))
            const names={...stages,plan:run.feed?t('浏览推荐流','Browse feed'):t('准备检索','Plan search'),collect:t('找到候选','Candidates'),read:t('读取内容','Review'),
              rank:t('筛选资讯','Rank news'),web:t('检索资讯','Search news'),store:t('存入精选','Save picks'),notify:t('助理提示','Notices')}
            const stageRows={collect:rows.filter(x=>x.source!=='web'),read:read.filter(x=>x.source!=='web'),
              screen:run.feed?rows:read.filter(x=>x.source!=='web'),media:pass.filter(x=>x.read),judge:pass.filter(x=>x.read),verifyFrame:rows.filter(x=>x.checks),store:matches,notify:stored,
              web:rows.filter(x=>x.source==='web'),rank:rows.filter(x=>x.source==='web')}
            const num=(n,zh,en)=>n+t(zh,en)
            for(const step of run.steps){
              const k=step.key, group=stageRows[k]||[], active=!step.until&&run.status==='running'
              const info={
                plan:run.query|| (run.limit?t('每轮最多读取 ','Read up to ')+run.limit:''),
                collect:[num(group.length,' 条',' items'),run.seen&&num(run.seen,' 条已看过',' seen'),run.filtered&&num(run.filtered,' 条已过滤',' excluded')].filter(Boolean).join(' · '),
                read:[num(group.length,' 条已读',' reviewed'),notRead.length&&num(notRead.length,' 条本轮未读',' skipped by limit')].filter(Boolean).join(' · '),
                screen:[num(group.filter(x=>x.passed).length,' 条通过',' passed'),num(rejected.length,' 条未通过',' rejected'),
                  group.filter(x=>!x.passed&&x.outcome!=='screenedOut').length&&t('另有未判定项','Some undecided')].filter(Boolean).join(' · '),
                media:num(run.sampledFrames??group.reduce((n,x)=>n+(x.seconds?.length||0),0),' 帧',' frames'),
                verifyFrame:[num(group.reduce((n,x)=>n+(x.checks?.length||0),0),' 帧复核',' frames checked'),
                  ...Object.keys(strengthLabel).map(k=>strengthLabel[k]+' '+group.filter(x=>(x.strength||x.outcome)===k).length)].join(' · '),
                judge:[num(matches.length,' 条命中',' matches'),run.frames!=null&&num(run.frames,' 帧已判断',' frames reviewed')].filter(Boolean).join(' · '),
                store:num(stored.length,' 条已存入',' saved'),notify:run.notify?num(run.notices,' 条已写入',' created'):t('提示关闭','Disabled')
              }
              const entry=el('details'), summary=el('summary')
              entry.dataset.track=k;entry.className='disc-step'
              const failed=(run.status==='timeout'?timedStage(run):run.stage)===k && !['ok','noMatch','running'].includes(run.status)
              entry.dataset.state=active?'active':failed?'failed':'done'
              summary.append(el('time',clock(step.at)),el('strong',names[k]),el('span',active?t('进行中…','In progress…'):!step.until?t('已中断','Interrupted'):info[k]??num(group.length,' 条',' items')))
              entry.append(summary)
              if(k==='plan')entry.append(el('small',run.query?t('本轮实际使用的检索词','Query used this run')+' · '+run.query:t('按已配置的来源查找。','Searching the configured sources.')))
              if(k==='collect')for(const s of run.sources||[])entry.append(el('small',[sites[s.platform],modes[s.mode],statuses[s.status]||s.status,s.count].filter(x=>x!=null).join(' · ')))
              if(k==='read'&&notRead.length)entry.append(el('small',t('其余候选受本轮阅读上限影响，可展开「找到候选」查看。','Other candidates exceeded this run’s reading limit. See Candidates.')))
              if(k==='judge'&&run.rejection)entry.append(el('small',rejections[run.rejection]))
              if(k==='notify')entry.append(el('small',t('记录写入助理提示的结果，不代表设备已读。','Created notices do not indicate device reads.')))
              if(group.length){
                const render=()=>{
                  if(entry.querySelector('.disc-step-list'))return
                  const content=el('div');content.className='disc-step-list'
                  const groups=k==='collect'&&!run.feed?[
                    [t('本轮已读','Reviewed'),group.filter(x=>x.read)],
                    [t('受上限影响，本轮未读','Skipped by limit'),group.filter(x=>x.outcome==='limit')],
                    [t('尚未处理','Pending'),group.filter(x=>!x.read&&x.outcome!=='limit')]]:
                    k==='screen'?[
                    [t('通过','Passed'),group.filter(x=>x.passed)],
                    [t('未通过','Rejected'),group.filter(x=>x.outcome==='screenedOut')],
                    [t('未判定','Undecided'),group.filter(x=>!x.passed&&x.outcome!=='screenedOut')]]:[[null,group]]
                  for(const [title,items] of groups){
                    if(!items.length)continue
                    if(title)content.append(el('small',title+' · '+items.length))
                    for(const x of items)content.append(preview(x,k+'-'+rows.indexOf(x),k))
                  }
                  entry.append(content)
                }
                entry.ontoggle=()=>{
                  if(entry.open)render()
                  else if(entry.querySelector('iframe'))stopPlayer()
                }
                const enteringLog=!same||!historyPage.querySelector('.disc-log-view')
                if(expanded.has(k)||enteringLog&&k==='store'&&stored.length){render();entry.open=true}
              }else if(entry.children.length===1)entry.classList.add('empty')
              list.append(entry)
            }
            body.append(list)
            if(run.nextAt)body.append(el('small',t('当时计划下次查找 ','Scheduled next at ')+format(run.nextAt)))
          }
          body.append(el('small',t('仅保留最近 30 轮正式查找。视频只在点预览后加载。','Last 30 searches. Videos load only on request.')))
          }
          body.className=timeline||!run?'disc-log-view':'disc-grid-view'
          for(const d of body.querySelectorAll('details'))if(expanded.has(d.dataset.track))d.open=true
          historyPage.replaceChildren(body)
          historyPage.dataset.run=run?.id||''
          historyPage.scrollTop=scroll
          if(boardScroll && !timeline)body.querySelector('.disc-board')?.scrollTo(0,boardScroll)
          lastSnapshot=stamp
        }catch(err){
          if(!current())return
          lastSnapshot=''
          if(historyPage.querySelector('iframe'))return
          historyPage.replaceChildren(el('p',err.message),action(t('重新读取最新记录','Reload latest'),()=>{runId=undefined;return loadHistory()}))
        }
      }
      const display = () => {
        const data=latest
        if (!data) return
        const rail=el('div'),feed=el('div')
        rail.className='disc-overview'
        feed.className='disc-picks'
        results.replaceChildren(feed,rail)
        const cfg=snapshotInfo?.sources
        const active=(cfg?.tasks||[]).filter(x=>x.enabled && !snapshotInfo.completedTasks?.includes(x.id) &&
          !data.reports?.some(r=>r.taskId===x.id && r.completed))
        const reports=(data.reports||[]).filter(r=>r.mode==='observe')
        const panel=el('div');panel.className='disc-status'
        const heading=el('strong',data.running?t('正在查找…','Searching…'):data.enabled?t('自动发现已开启','Discovery on'):t('自动发现已关闭','Discovery off'))
        const refresh=action(t('刷新结果','Refresh'),loadResults)
        const actions=line(heading,action(t('查看过程','View activity'),()=>selectPage(3)),refresh)
        panel.append(actions)
        if(editable && data.enabled && !data.running) actions.append(action(t('立即查找','Search now'),async()=>{
          const id=epoch
          const result=await api('discovery/run',{generation})
          if(id!==epoch)return
          if(!result.running)throw Error(t('未能启动，请刷新设置。','Could not start. Reload settings.'))
          await loadResults()
        }))
        if(editable && !data.enabled) actions.append(action(t('设置自动发现','Set up discovery'),()=>selectPage(2)))
        const notice=!data.notify?t('提示关闭','Notices off'):data.noticesAvailable===false?t('提示插件已停用','Notices plugin off'):
          data.sharePicks?t('已向配对设备共享新提示','New notices shared'):t('仅执行节点显示提示','Notices on owner only')
        panel.append(el('small',[ownerName,notice,data.checkedAt?t('上次 ','Last ')+format(data.checkedAt):!data.running&&t('尚未运行','Never run'),
          data.enabled&&data.nextAt>Date.now()&&t('下次检查 ','Next check ')+format(data.nextAt),
          data.enabled&&t('今天已选 ','Today ')+(data.delivered||0)+(cfg?'/'+cfg.dailyLimit:'')].filter(Boolean).join(' · ')))
        if(!data.enabled&&active.length)panel.append(el('p',t('已勾选的任务不会自动执行。可先在「搜集任务」里试判。','Selected tasks will not run automatically. Try a review in Tasks.')))
        if(data.notify && snapshotInfo?.remote && !data.sharePicks)panel.append(el('p',t('要在本机看到新提示，请在「设置」中打开共享。','Enable sharing in Preferences to see new notices here.')))
        if(data.enabled && cfg) {
          const blocked=active.filter(task=>!cfg.social[task.platform]?.track || (task.kind==='observe' && task.depth!=='quick' && !cfg.social[task.platform]?.details))
          if(blocked.length)panel.append(action(t('检查任务开关和详情权限','Check task settings')+' ('+blocked.length+')',()=>selectPage(1)))
          if(!active.length && !cfg.web && !Object.values(cfg.social).some(p=>p.search||p.recommend||p.following))
            panel.append(el('p',t('没有待执行的任务或已开启的内容来源。','No pending tasks or active sources.')))
        }
        if(reports.length && !data.running){
          const last=[...reports].sort((a,b)=>(b.checkedAt||0)-(a.checkedAt||0))[0]
          panel.append(el('p',[sites[last.platform],last.status==='timeout'?timeoutLabel(last):statuses[last.status]||last.status,
            t('候选 ','Candidates ')+last.count,t('已读 ','Reviewed ')+last.reviewed,t('符合 ','Matches ')+last.accepted].join(' · ')))
        }
        rail.append(panel)
        if(data.limited) rail.append(el('p',t('已达到当日上限。','Daily limit reached.')))
        if(data.modelUnavailable) rail.append(el('p',t('评估模型不可用，当前仅做本地匹配。带筛选要求的任务会保留。','Model unavailable. Only local matching is active. Filtered tasks are pending.')))
        if (data.error) rail.append(el('p',data.error))
        if (data.sourceCoverageLimited || data.unavailableSources) rail.append(el('p',t('部分来源未能完整读取','Some sources could not be fully read')))
        if(data.reports?.length || data.coverage?.length) {
          const details=el('details')
          const failed=data.reports?.filter(r=>!['ok','empty','noTasks','noMatch'].includes(r.status)).length || 0
          details.append(el('summary',t('读取记录','Source activity')+(failed?' · '+failed+t(' 项需留意',' need attention'):'')))
          details.open=failed>0
          for(const r of data.reports || []) if(r.mode==='observe')details.append(el('p',sites[r.platform]+' · '+t('观察','Observation')+' · '+reportText(r)))
          else details.append(el('p',[sites[r.platform],modes[r.mode],statuses[r.status]||r.status,
            r.count!==undefined?r.count+t(' 条',' items'):'',r.detail?t('详情 ','Details ')+(statuses[r.detail]||r.detail):'',
            r.completed?t('已完成','Completed'):''].filter(Boolean).join(' · ')))
          for(const s of data.coverage || []) details.append(el('small',s.provider+' · '+s.files+t(' 个文件，',' files, ')+s.messages+t(' 条记录',' records')))
          rail.append(details)
        }
        const bar=line()
        if(listing==='pending'&&!data.pendingReview?.length)listing='all'
        const pending=data.pendingReview?.length?[['pending',t('待复核','Pending review')+' '+data.pendingReview.length]]:[]
        for(const [id,name] of [['all',t('全部','All')],...pending,['save',t('稍后看','Saved')],['like',t('喜欢','Liked')],['dismiss',t('不感兴趣','Hidden')]]){
          const b=action(name,()=>{listing=id;display()});b.setAttribute('aria-pressed',String(id===listing));bar.append(b)
        }
        bar.classList.add('disc-filters');feed.append(bar)
        const cards=listing==='pending'?data.pendingReview:listing==='save'?data.saved:(data.candidates || []).filter(c=>listing==='all'?c.feedback!=='dismiss':c.feedback===listing)
        for(const candidate of cards || []) {
          const card=el('article')
          card.append(el('small',[strengthLabel[candidate.strength],sites[candidate.platform],candidate.mode==='observe'?t('观察任务','Observation'):modes[candidate.mode],candidate.author,format(candidate.firstSeenAt)].filter(Boolean).join(' · ')),
            el('h3',candidate.title),el('p',candidate.reason))
          if(candidate.frameId)card.append(frameView(candidate))
          else if(candidate.captureId)card.append(recoverButton(candidate))
          if(candidate.proof){
            if(!candidate.frameId)card.append(el('small',proofLabel(candidate)))
            card.append(el('blockquote',candidate.excerpt))
          }
          else if(candidate.excerpt || !candidate.platform) card.append(el('p',candidate.excerpt||candidate.nextStep))
          const controls=line()
          const result=candidate.videoReview
          if(result){
            const trail=el('details')
            trail.append(el('summary',t('补帧复核 · ','Video review · ')+strengthLabel[result.outcome]+' · '+format(result.at)),
              el('small',t('原画面 ','Previous frame ')+offset(result.from)+t(' · 补帧 ',' · Sampled ')+result.seconds.map(offset).join(' / ')))
            for(const c of result.checks)trail.append(el('p',[offset(c.second),strengthLabel[c.strength],c.observation,c.reason].join(' · ')))
            if(result.outcome!=='clear')trail.append(el('small',t('保留原结果。抽样不能确认整段视频都未出现目标。','Original result kept. Sampling cannot rule out other scenes.')))
            card.append(trail)
          }
          if(editable&&candidate.frameId&&listing!=='save'&&cfg?.tasks?.some(x=>x.id===candidate.taskId&&x.depth==='av')){
            controls.append(recoverButton(candidate,true))
            if(data.videoReviewAvailable&&candidate.platform==='bilibili'&&cfg.social?.bilibili?.details)
              card.append(recoverButton(candidate,true,true))
          }
          for(const href of candidate.sources || []) {
            let url
            try {url=new URL(href)} catch {continue}
            if(url.protocol!=='https:' || url.username || url.password)continue
            const a=el('a',t('查看原文 ↗','Open ↗'))
            if(url.hostname==='www.bilibili.com' && Number.isInteger(candidate.second))url.searchParams.set('t',candidate.second)
            a.href=url.href;a.target='_blank';a.rel='noreferrer noopener'
            controls.append(a)
          }
          if(editable)for(const [id,label] of [['save',t('稍后看','Save')],['like',t('喜欢','Like')],['dismiss',t('不感兴趣','Hide')]]){
            const active=(listing==='save'?'save':candidate.feedback)===id
            const b=action((active?t('取消','Undo '):'')+label,async()=>{
              await api('discovery/feedback',{id:candidate.id,action:active?'clear':id,generation})
              await loadResults();announce()
            });b.setAttribute('aria-pressed',String(active)); controls.append(b)
          }
          if(this.hasAttribute('data-assistant')){
            for(const [label,request] of [[t('让助理总结','Summarize'),t('请阅读并总结','Read and summarize')],[t('收录到思源','Save to SiYuan'),t('请整理成思源笔记草稿，等我确认','Prepare a SiYuan note for review')]]){
              controls.append(action(label,()=>{
                this.dispatchEvent(new CustomEvent('rh-discovery-draft',{bubbles:true,detail:[request,candidate.title,...candidate.sources].join('\n')}))
              }))
            }
          }
          card.append(controls);feed.append(card)
        }
        if(!cards?.length) feed.append(el('p',listing!=='all'?t('这里还没有内容。','Nothing here yet.'):
          data.running?t('本轮结束后将自动更新。','Results will refresh automatically.'):
          active.length || reports.length?t('还没有符合条件的精选。可展开读取记录查看原因。','No picks yet. Check source activity for details.'):
          t('还没有精选。可以先创建搜集任务。','No picks yet. Create a task to get started.')))
        if(editable && !cards?.length && listing==='all') feed.append(action(active.length?t('查看搜集任务','View tasks'):t('创建搜集任务','Create a task'),()=>selectPage(1)))
      }
      const follow=delay=>{
        clearTimeout(timer)
        if(!active() || document.hidden)return
        const id=epoch
        timer=setTimeout(async()=>{
          try {await loadResults(true)}
          catch(err){if(id===epoch){feedback.textContent=err.message;follow(12000)}}
        },delay)
      }
      const loadResults=async (background=false)=>{
        const id=epoch, seq=++sequence
        const data=await api('discovery')
        if(id!==epoch || seq!==sequence || !this.isConnected)return
        const previous=latest
        latest=data
        const changed=!previous || data.running!==previous.running || data.checkedAt!==previous.checkedAt ||
          data.pendingReview?.length!==previous.pendingReview?.length ||
          data.enabled!==previous.enabled || data.notify!==previous.notify
        if(page===3 && (!background||changed||data.running||!lastSnapshot))loadHistory()
        if(!background || changed){
          display()
          refreshTasks?.()
          if(previous && !data.running && changed)announce()
        }
        clearTimeout(timer)
        if(data.running || data.enabled)follow(data.running?2500:data.nextAt>Date.now()?Math.min(60000,data.nextAt-Date.now()+1500):10000)
      }
      const loadSettings = async () => {
        const id=epoch
        const snapshot = await api('discovery/config')
        if(id!==epoch || !this.isConnected)return
        snapshotInfo=snapshot
        const cfg = snapshot.sources
        for(const site of snapshot.sites||[]) sites[site.id]??=site.name
        editable=snapshot.processorAvailable!==false
        settings.replaceChildren(placement);tasks.replaceChildren();footer.replaceChildren()
        if(!editable) {tasks.append(el('p',t('当前节点不支持编辑任务。','Editing is unavailable here.')));settings.append(el('p',t('请连接本机的发现服务。','Connect the local discovery service.')));return}
        const check = (label,checked,into=settings) => {
          const box=el('input');box.type='checkbox';box.checked=checked
          const row=el('label');row.append(box,document.createTextNode(label));into.append(row)
          return box
        }
        const field=(parent,label,control)=>{
          const wrap=el('label',label);wrap.className='disc-field';wrap.append(control);parent.append(wrap);return control
        }
        const input=(value,placeholder='',type='text')=>{
          const x=el('input');x.type=type;x.value=value??'';x.placeholder=placeholder;return x
        }
        const options=(choices,value)=>{
          const x=el('select')
          for(const [key,label] of Object.entries(choices)){const o=el('option',label);o.value=key;x.append(o)}
          x.value=value;return x
        }
        const enabled=check(t('开启自动发现','Enable automatic discovery'),snapshot.enabled)
        const notify=check(t('新内容显示在助理提示','Show picks in assistant notices'),cfg.notify??snapshot.notify)
        const share=check(t('将新提示共享给已配对节点','Share new notices with paired nodes'),cfg.sharePicks)
        notify.onchange=()=>{share.disabled=!notify.checked;if(share.disabled)share.checked=false}
        notify.onchange()
        const limits=line();settings.append(limits)
        const hours=field(limits,t('间隔（小时）','Hours between runs'),input(cfg.intervalHours??6,'','number'))
        hours.min=1;hours.max=168
        const cap=field(limits,t('每日推荐上限','Daily limit'),input(cfg.dailyLimit??8,'','number'))
        cap.min=1;cap.max=50
        const models=snapshot.models||[]
        const modelKey=m=>JSON.stringify([m.provider,m.model])
        const roles={eval:t('跟随评估角色','Follow evaluation'),assistant:t('跟随个人助理','Follow assistant'),executor:t('跟随执行角色','Follow executor')}
        for(const [key,label] of Object.entries(roles)){
          const model=snapshot.roleModels?.[key]
          if(model?.model)roles[key]=label+' · '+model.provider+' / '+model.model
        }
        const control=field(settings,t('主动发现模型','Discovery model'),options(roles,cfg.evaluator||'eval'))
        const groups=new Map()
        for(const model of models){
          if(!groups.has(model.provider)){
            const group=el('optgroup');group.label=model.provider
            groups.set(model.provider,group);control.append(group)
          }
          const o=el('option',model.provider+' / '+model.model)
          o.value=modelKey(model);groups.get(model.provider).append(o)
        }
        if(cfg.model){
          const id=modelKey(cfg.model)
          if(!models.some(m=>modelKey(m)===id)){
            const unavailable=el('option',t('不可用 · ','Unavailable · ')+cfg.model.provider+' / '+cfg.model.model)
            unavailable.value=id;control.append(unavailable)
          }
          control.value=id
        }
        const selectedModel=()=>control.value.startsWith('[')?models.find(m=>modelKey(m)===control.value)||cfg.model:null
        const hint=el('small')
        const showModel=()=>{
          const fixed=selectedModel()
          const missing=fixed?!models.includes(fixed):!(snapshot.compatibleRoles||[]).includes(control.value)
          hint.textContent=ownerName+' · '+(missing?t('当前不可用，请重新选择。','Currently unavailable. Choose another model.'):
            t('选一个多模态模型即可判断文字、字幕、封面和视频画面。保存后生效，仅影响主动发现。',
              'Choose one multimodal model for text, captions, covers and video frames. Save to apply to discovery only.'))
        }
        control.onchange=showModel;showModel();settings.append(hint)
        const platforms=el('div');platforms.className='disc-platforms'
        settings.append(el('h3',t('内容平台','Platforms')),el('small',t('选择执行节点使用的浏览器。独立访客与 B 站专用登录各自使用独立资料。','Choose the browser on the assigned node. The Bilibili account stays separate from guests.')))
        const social={}
        for(const id of Object.keys(cfg.social||{})){
          const spec=cfg.social[id], panel=el('div');panel.className='disc-platform'
          const grid=line()
          panel.append(el('strong',sites[id]||id),grid)
          const toggles={}
          for(const [mode,label] of Object.entries(modes)){
            toggles[mode]=check(label,spec[mode],grid)
            toggles[mode].setAttribute('aria-label',sites[id]+' '+label)
          }
          const conn=el('details'),summary=el('summary');conn.append(summary)
          const choices={auto:t('独立访客','Isolated guest'),...(id==='bilibili'?{account:t('B 站专用登录','Dedicated Bilibili account')}:{}),
            manual:t('手动连接浏览器','Manual connection'),private:t('手动连接 · 访客窗口','Manual · guest window')}
          const mode=field(conn,t('浏览器与账号','Browser session'),options(choices,
            spec.accountBrowser?'account':spec.autoGuest?'auto':spec.guest?'private':'manual'))
          mode.setAttribute('aria-label',sites[id]+' '+t('浏览器与账号','Browser session'))
          const port=field(conn,t('执行节点端口','Owner port'),input(spec.port,'','number'));port.min=1024;port.max=65535
          const hint=el('small')
          const login=el('div');login.className='disc-signin'
          if(id==='bilibili'){
            login.append(el('small',t('在 '+ownerName+' 的 Windows 桌面按 Win + R，粘贴以下命令。扫码确认后关闭专用窗口。','On '+ownerName+' use Win + R to run this command. Scan the code and close the dedicated window.')),
              el('code',String.raw`"%ProgramFiles%\Google\Chrome\Application\chrome.exe" --user-data-dir="%LOCALAPPDATA%\RHarness\Discovery\bilibili" --disable-sync --disable-background-mode --no-first-run --no-default-browser-check --new-window https://passport.bilibili.com/login`))
          }
          conn.append(hint,login)
          const browserMode=()=>{
            const manual=['manual','private'].includes(mode.value)
            summary.textContent=t('浏览器与账号 · ','Browser · ')+choices[mode.value]
            port.disabled=port.parentElement.hidden=!manual
            login.hidden=mode.value!=='account'
            hint.textContent=manual?t('只连接执行节点本机的浏览器调试端口。','Connect only to the local browser port on the owner.'):
              mode.value==='account'?t('按需打开专用 Chrome，保留该账号登录状态。访问内容可能计入平台历史。','Chrome opens on demand and keeps this sign-in. Visits may appear in account history.'):
              t('使用临时资料，完成后自动清理。不能读取关注动态。','Temporary data is removed after each run. Following feeds require sign-in.')
          }
          mode.onchange=()=>{browserMode();refreshTasks?.()}
          browserMode()
          panel.append(conn);platforms.append(panel)
          const details=check(t('允许打开详情读正文或简介，可能影响浏览历史','Read details, which may affect history'),spec.details,panel)
          social[id]={toggles,mode,port,details}
        }
        const web=check(t('同时搜索通用网页','Include web news'),cfg.web!==false)
        settings.append(platforms,previewPanel??=trial(),el('h3',t('我的兴趣','Interests')))
        const interests=field(settings,t('兴趣词，用逗号分隔','Interests, comma separated'),input(cfg.interests?.join('，'),t('独立游戏，Rust，摄影','Indie games, Rust')))
        const exclude=field(settings,t('排除词','Exclude'),input(cfg.exclude?.join('，'),t('开箱，广告','Unboxing, ads')))
        if(snapshot.inferred?.length)settings.append(el('small',t('上次提炼的兴趣 · ','Inferred interests · ')+snapshot.inferred.join(' / ')))
        const split=box=>box.value.split(/[，,\n]/).map(s=>s.trim()).filter(Boolean)
        settings.append(el('h3',t('兴趣来源','Interest sources')),el('small',t('所选来源摘录、筛选要求与公共卡片可能发给评估模型。搜索词会发给启用的平台。','The model may receive source excerpts, filters and cards. Search terms go to enabled sites.')))
        const personal = !snapshot.remote && check(t('个人助理对话','Personal assistant'),cfg.includePersonalAssistant)
        const engineering = !snapshot.remote && check(t('RHarness 工程与工作组对话','RHarness engineering and Teamwork'),cfg.includeRharnessConversations)
        const rows = el('div'); settings.append(rows)
        const selections = []
        const add = (source, note = false) => {
          const row = el('div'); row.className = 'discovery-source'
          const select = el('select')
          select.setAttribute('aria-label',t('来源类型','Source type'))
          const presets = {codex:'Codex',antigravity:'Antigravity',dsh:'DSH',claude:'Claude Code',cursor:'Cursor',messages:t('其他对话目录','Other transcripts'),notes:t('笔记目录','Note folder')}
          const mode = note ? 'notes' : source.format || source.provider
          for (const [k,v] of Object.entries(presets)) { const o=el('option',v); o.value=k; select.append(o) }
          select.value = Object.hasOwn(presets,mode) ? mode : 'messages'
          const root = el('input'); root.value = source.root || ''; root.type = 'text'
          root.setAttribute('aria-label',t('节点上的目录','Folder on this node'))
          root.placeholder = t('自动定位，或选择目录','Auto-detect or choose a folder')
          const choose = action(t('选择目录','Browse'),async()=>{
            const picker=el('dialog'); picker.className='discovery-ui'; picker.setAttribute('aria-label',t('选择目录','Choose folder'))
            const list=el('div'), error=el('p')
            picker.append(action(t('关闭','Close'),()=>picker.close()),error,list)
            surface.append(picker); picker.onclose=()=>picker.remove()
            async function visit(path) {
              try {
                const query = path ? '?path='+encodeURIComponent(path) : '?locations=1'
                const page = await api('bridge/directories'+query)
                list.replaceChildren(el('p',page.path || t('位置','Locations')))
                if (page.path) list.append(action(t('使用此目录','Use this folder'),()=>{root.value=page.path;counts.textContent='';picker.close()}),
                  action(t('上一级','Up'),()=>visit(page.parent)))
                for (const f of page.folders) list.append(action(f.name,()=>visit(f.path)))
              } catch (err) {error.textContent=err.message}
            }
            picker.showModal(); await visit(root.value || null)
          })
          const descriptor = () => {
            const path = root.value.trim(), mode = select.value
            if ((mode === 'notes' || mode === 'messages') && !path) throw new Error(t('请选择本机目录。','Choose a local directory.'))
            if (mode === 'notes') return {provider:'curated-notes',format:'notes',root:path}
            const originalMode = source.format || source.provider
            const keep = mode === originalMode || (mode === 'messages' && !Object.hasOwn(presets,originalMode))
            return {provider:keep && source.provider ? source.provider : mode,
              ...(keep && source.format ? {format:source.format} : {}), ...(path?{root:path}:{})}
          }
          const entry = { descriptor }
          selections.push(entry)
          const counts = el('small')
          counts.setAttribute('role','status')
          const checkFolder = action(t('检查来源','Check source'),async()=>{
            counts.textContent=t('正在本机读取…','Checking on this node…')
            try {
              const c=await api('discovery/inspect',descriptor())
              counts.textContent=c.files+t(' 个文件，',' files, ')+c.messages+t(' 条记录',' records')+
                (c.unavailable ? ' · '+c.unavailable+t(' 处无法读取',' unavailable') : '')+
                (c.limited ? t(' · 仅检查了部分内容',' · partial check') : '')
            } catch(err) { counts.textContent=err.message }
          })
          select.onchange=root.oninput=()=>{counts.textContent=''}
          row.append(select,root,choose,checkFolder,action(t('移除','Remove'),()=>{selections.splice(selections.indexOf(entry),1);row.remove()}),counts)
          rows.append(row)
        }
        for (const source of cfg.platforms || []) add(source)
        for (const root of cfg.noteFolders || []) add({root},true)
        if(snapshot.remote)settings.append(el('small',t('对话、文件夹和笔记来源只在执行节点本机管理。','Manage local transcripts and folders on the owner.')))
        else settings.append(action(t('添加来源','Add source'),()=>add({provider:'codex'})))
        const list=el('div'), subscriptions=[]
        const switches=line()
        const automation=line()
        const auto=check(t('开启自动发现','Enable automatic discovery'),enabled.checked,automation)
        const alerts=check(t('助理提示','Assistant notices'),notify.checked,automation)
        const relay=check(t('共享给配对设备','Share with paired devices'),share.checked,automation)
        const problem=el('small')
        tasks.append(automation,problem)
        const indicators=new Map()
        refreshTasks=()=>{for(const refresh of indicators.values())refresh()}
        syncSwitches=()=>{
          auto.checked=enabled.checked;alerts.checked=notify.checked
          relay.checked=share.checked;relay.disabled=!notify.checked
          problem.textContent=!enabled.checked?t('自动发现关闭，只有手动试判可用。','Discovery is off. Only trials are available.'):
            notify.checked && snapshot.remote && !share.checked?t('当前只在执行节点提示。','Notices are visible only on the owner.'):''
          problem.hidden=!problem.textContent
          refreshTasks()
        }
        for(const [copy,source] of [[auto,enabled],[alerts,notify],[relay,share]]){
          copy.onchange=()=>{source.checked=copy.checked;source.dispatchEvent(new Event('change'))}
          source.addEventListener('change',()=>queueMicrotask(syncSwitches))
        }
        const configureModel=()=>{
          selectPage(2)
          control.focus({preventScroll:true})
          control.scrollIntoView({block:'center'})
        }
        const modelSummary=el('small',ownerName+' · '+control.selectedOptions[0].textContent)
        control.addEventListener('change',()=>{modelSummary.textContent=ownerName+' · '+control.selectedOptions[0].textContent+t('（保存后生效）',' (save to apply)')})
        tasks.append(line(modelSummary,
          action(t('设置模型','Model settings'),configureModel)))
        tasks.append(el('h3',t('想让助理关注什么？','What should I watch for?')),switches,
          el('small',t('写下要判断的内容。定时执行需要开启自动发现和对应平台的定向追踪。试判不用开定时。','Describe the content you want. Scheduled reviews require discovery and tracking. Trials run independently.')),list)
        for(const [id,p] of Object.entries(social)){
          const toggle=check(sites[id]+t(' 定向追踪',' tracking'),p.toggles.track.checked,switches)
          toggle.onchange=()=>{p.toggles.track.checked=toggle.checked;refreshTasks()}
          p.toggles.track.onchange=()=>{toggle.checked=p.toggles.track.checked;refreshTasks()}
          p.details.addEventListener('change',()=>refreshTasks())
        }
        const observationFields=(item,controls,platform,task)=>{
          const area=el('div');area.className='disc-watch'
          item.insertBefore(area,controls)
          const channels=line()
          const picks=Object.entries({recommend:t('推荐流','Home feed'),following:t('关注动态','Following'),author:t('指定作者','Author'),search:t('主动检索','Search')})
            .map(([key,name])=>[key,check(name,(task.channels||['recommend']).includes(key),channels)])
          area.append(el('strong',t('从哪里发现','Sources')),channels)
          const author=field(area,t('作者主页或 ID','Profile link or ID'),input(task.author))
          const params=line();area.append(params)
          const depth=field(params,t('判断深度','Review depth'),options({quick:t('快速 · 卡片摘要','Quick · card text'),
            read:t('深入 · 正文和字幕','Read · text and captions'),av:t('深入后采样视听','Read then sample video')},task.depth||'read'))
          const visualTarget=field(area,t('画面中必须出现（可选）','Required in the frame (optional)'),
            input(task.visualTarget||'',t('描述必须看得见的物品或特征，不能只靠字幕','Describe what must be visible. Text alone will not qualify.')))
          visualTarget.maxLength=240
          const limit=field(params,t('每轮最多查看','Review limit'),input(task.limit??2,'','number'));limit.min=1;limit.max=5
          const interval=field(params,t('间隔（小时）','Interval (hours)'),input(task.intervalHours??6,'','number'));interval.min=1;interval.max=168
          const advanced=el('details')
          advanced.append(el('summary',t('检索词、封面和关联背景','Queries, covers and context')))
          const queries=field(advanced,t('公开检索词（选填，最多 4 个）','Optional search phrases, up to 4'),input(task.queries?.join('，'),t('留空由模型生成，逗号分隔','Leave blank for model suggestions')))
          const cover=check(t('把可读取的封面交给模型初筛','Screen accessible covers with a vision model'),task.cover??true,advanced)
          const context=check(t('结合已授权对话与笔记提炼的主题','Use inferred topics from approved conversations and notes'),task.context,advanced)
          const notice=el('small')
          const detail=check(t('允许此平台定时打开详情（可能影响历史）','Allow scheduled detail reads on this platform'),false,area)
          detail.onchange=()=>{social[platform.value].details.checked=detail.checked;social[platform.value].details.dispatchEvent(new Event('change'))}
          const refresh=()=>{
            const enabled=k=>picks.find(([key])=>key===k)[1].checked
            author.parentElement.hidden=!enabled('author')
            queries.parentElement.hidden=!enabled('search')
            detail.checked=social[platform.value].details.checked
            detail.parentElement.hidden=depth.value==='quick'
            visualTarget.parentElement.hidden=depth.value!=='av'
            notice.textContent=[
              enabled('recommend')&&!enabled('search')&&!enabled('following')&&!enabled('author')&&t('先看首页推荐，再挑少量内容深入查看。没有合适的就等下一轮。','Screen the home feed first, then open only promising items. No search fallback.'),
              enabled('search')&&t('平台只收到公开检索词。','Only search phrases go to the site.'),
              t('目标与材料交给模型判断。','The model receives the goal and evidence.'),
              cover.checked&&t('含可读取的封面。','Includes accessible covers.'),
              depth.value!=='quick'&&t('试判也会打开详情。','Trial opens detail pages.'),
              depth.value==='av'&&t('初筛后每条最多发送 3 帧。引用的截图会单独复核，疑似时最多再取 2 帧。仅缓存入选截图。','Up to 3 frames per video, then an independent check of the cited frame and up to 2 nearby frames if uncertain. Only a saved pick’s frame is cached.'),
              depth.value==='av'&&(snapshot.asrConfigured?t('本机转写约 4 秒音频。','Transcribes 4 seconds locally.'):t('未配置本地转写。','Local transcription unavailable.'))
            ].filter(Boolean).join(' ')
          }
          for(const s of Object.values(social))s.details.addEventListener('change',refresh)
          for(const box of [platform,depth,cover,...picks.map(p=>p[1])])box.onchange=refresh
          if(!task.id)advanced.open=false
          refresh()
          area.append(advanced,notice)
          const output=el('div');output.className='disc-watch';output.hidden=true;output.setAttribute('aria-live','polite');item.append(output)
          const read=()=>({channels:picks.filter(p=>p[1].checked).map(p=>p[0]),author:author.value.trim(),queries:split(queries),
            depth:depth.value,...(depth.value==='av'&&visualTarget.value.trim()?{visualTarget:visualTarget.value.trim()}:{}),
            limit:Number(limit.value),intervalHours:Number(interval.value),cover:cover.checked,context:context.checked})
          const review=async task=>{
            output.hidden=false
            if(!task.value||!task.channels.length){output.textContent=t('请填写目标并选择来源。','Add a goal and source.');return}
            output.textContent=ownerName+t(' · 正在筛选与核对证据…',' · Reviewing evidence…')
            const rev=generation
            try{
              let state=await api('discovery/trial',{task,openDetails:task.depth!=='quick',generation:rev})
              // AV can have two bounded phases. Keep following the same trial ticket.
              for(let i=0;state.running&&i<(task.depth==='av'?245:125);i++){
                await new Promise(resolve=>setTimeout(resolve,2000))
                if(!output.isConnected)return
                state=await api('discovery/trial',{ticket:state.ticket,generation:rev})
              }
              if(!state.report)throw Error(state.error||statuses.timeout)
              output.textContent=reportText(state.report)
              if(['modelFailed','needsModel','invalidResponse'].includes(state.report.status))
                output.append(action(t('检查模型设置','Check model settings'),configureModel))
              if(['offline','accountUnavailable','accountSetup','login','guestUnavailable'].includes(state.report.status))output.append(action(t('检查浏览器设置','Check browser settings'),()=>{
                const port=state.report.status==='offline'?social[task.platform].port:social[task.platform].mode
                selectPage(2)
                port.closest('details').open=true
                port.focus({preventScroll:true})
                port.scrollIntoView({block:'center'})
              }))
              for(const card of state.cards||[]){
                const link=el('a',card.title+' ↗')
                const href=new URL(card.sources[0])
                if(href.protocol!=='https:')continue
                if(href.hostname==='www.bilibili.com'&&Number.isInteger(card.second))href.searchParams.set('t',card.second)
                link.href=href.href;link.target='_blank';link.rel='noopener noreferrer'
                output.append(link,el('p',card.reason),el('small',proofLabel(card)),el('blockquote',card.excerpt))
              }
              output.append(el('small',t('试判使用已保存的浏览器和模型设置。未修改任务、精选或自动发现。','Uses the saved browser and evaluator. No task, pick or schedule changes.')))
            }catch(err){output.textContent=err.message}
          }
          return {read,review}
        }
        const addTask=(task={})=>{
          if(subscriptions.length>=24)throw Error(t('最多可保存 24 条。','Up to 24 tasks.'))
          const id=task.id || crypto.randomUUID()
          const item=el('div');item.className='disc-platform'
          const row=line();item.append(row)
          const platform=field(row,t('平台','Platform'),options(Object.fromEntries(Object.keys(social).map(k=>[k,sites[k]])),task.platform||Object.keys(social)[0]))
          const observe=!task.kind||task.kind==='observe'
          const kind=observe?null:field(row,t('旧版任务','Legacy task'),options({keyword:t('关键词','Keyword'),author:t('指定作者','Author')},task.kind))
          const cycle=field(row,t('频率','Repeat'),options({repeat:t('持续追踪','Ongoing'),once:t('只观察一次','Once')},task.once?'once':'repeat'))
          const value=field(item,observe?t('观察目标','Objective'):t('要搜集的内容','Look for'),observe?el('textarea'):input(task.value))
          if(observe){
            value.value=task.value||'';value.rows=3;value.maxLength=800
            value.placeholder=t('例如，找真正跑过续航实测的掌机评测，关注功耗、帧率和电池表现。','Find real handheld battery tests with power and frame rate measurements.')
          }else{
            const update=()=>{value.placeholder=kind.value==='author'?t('作者主页链接或 ID','Profile URL or ID'):t('例如，掌机续航实测','e.g. handheld battery life')}
            kind.onchange=update;update()
          }
          const brief=field(item,t('筛选说明（可选）','Filter instructions (optional)'),el('textarea'))
          brief.value=task.brief||'';brief.maxLength=400;brief.rows=2
          brief.placeholder=t('只看实际测试，有帧率和续航数据。排除开箱。','Only benchmarks with battery life and frame rates.')
          const controls=line();item.append(controls)
          const extra=observe?observationFields(item,controls,platform,task):null
          const active=check(t('启用任务','Active'),task.enabled!==false,controls)
          const status=el('small');status.className='disc-task-state';item.insertBefore(status,controls)
          const updateStatus=()=>{
            const last=latest?.reports?.find(r=>r.taskId===id)
            const site=social[platform.value]
            const needsDetail=observe && extra.read().depth!=='quick' && !site.details.checked
            const done=cycle.value==='once' && (last?.completed||snapshot.completedTasks?.includes(id))
            const blocks=[!active.checked&&t('任务已暂停','Task paused'),!enabled.checked&&t('自动发现关闭','Discovery off'),
              !site.toggles.track.checked&&t('未开启平台定向追踪','Tracking off'),needsDetail&&statuses.needsDetails,
              observe && ['auto','private'].includes(site.mode.value) && extra.read().channels.includes('following') && statuses.login].filter(Boolean)
            status.textContent=[done?t('已完成','Completed'):blocks.length?blocks.join(' · '):cycle.selectedOptions[0].textContent,
              last&&(observe?reportText(last):statuses[last.status]||last.status)].filter(Boolean).join(' · ')
          }
          indicators.set(id,updateStatus)
          item.addEventListener('change',updateStatus)
          updateStatus()
          const entry=()=>({id,platform:platform.value,kind:observe?'observe':kind.value,value:value.value.trim(),brief:brief.value.trim(),enabled:active.checked,once:cycle.value==='once',...extra?.read()})
          subscriptions.push(entry)
          if(extra){
            const test=action(t('试判一次','Try review'),()=>extra.review(entry()))
            test.className='disc-review'
            controls.append(test)
          }
          controls.append(action(t('移除','Remove'),()=>{subscriptions.splice(subscriptions.indexOf(entry),1);indicators.delete(id);item.remove()}))
          list.append(item)
          if(!task.id)value.focus()
        }
        for(const item of cfg.tasks||[])addTask(item)
        tasks.append(action(t('＋ 新建搜集任务','+ New task'),()=>addTask()))
        const save = async run=>{
          const platforms=[],noteFolders=[]
          for(const {descriptor} of selections){
            const item=descriptor()
            if(item.format==='notes')noteFolders.push(item.root)
            else platforms.push(item)
          }
          const channels={}
          for(const [id,p] of Object.entries(social)){
            channels[id]={port:Number(p.port.value),guest:['auto','private'].includes(p.mode.value),autoGuest:p.mode.value==='auto',
              accountBrowser:p.mode.value==='account',details:p.details.checked}
            for(const [mode,box] of Object.entries(p.toggles)) channels[id][mode]=box.checked
          }
          const jobs=subscriptions.map(read=>read())
          if(jobs.some(task=>!task.value))throw Error(t('请填写要搜集的内容。','Enter what you want to find.'))
          if(run && !enabled.checked)throw Error(t('请先在设置中开启自动发现。','Enable discovery in Preferences first.'))
          const sources={...cfg,enabled:enabled.checked,notify:notify.checked,sharePicks:share.checked,web:web.checked,
            evaluator:selectedModel()?cfg.evaluator||'eval':control.value,model:selectedModel(),
            intervalHours:Number(hours.value),dailyLimit:Number(cap.value),interests:split(interests),exclude:split(exclude),
            social:channels,tasks:jobs,...(snapshot.remote?{}:{includePersonalAssistant:personal.checked,includeRharnessConversations:engineering.checked,platforms,noteFolders})}
          const updated=await api('discovery/config',{revision:snapshot.revision,sources,generation})
          snapshot.revision=updated.revision
          if(id!==epoch)return
          if(run)await api('discovery/run',{generation})
          if(id!==epoch)return
          const pending=jobs.filter(j=>j.enabled&&!channels[j.platform].track).length
          feedback.textContent=!sources.enabled?t('已保存。自动发现尚未开启。','Saved. Discovery is off.'):pending?
            t('已保存。仍有任务对应的平台未开启定向追踪。','Saved. Some tasks have tracking off.'):t('已保存。','Saved.')
          await loadSettings()
          if(id!==epoch)return
          await loadResults()
          if(id!==epoch)return
          selectPage(run?0:page)
          announce()
        }
        const runNow=action(t('保存并查找','Save and run'),()=>save(true))
        runNow.hidden=!enabled.checked
        enabled.onchange=()=>{runNow.hidden=!enabled.checked}
        syncSwitches()
        footer.append(action(t('保存设置','Save'),()=>save(false)),runNow)
      }
      const showPlacement = info => {
        generation=info?.generation
        ownerName=info?.owner||t('本机','Local')
        placement.hidden=!info?.choices?.length && !info?.tag
        if(placement.hidden)return
        const summary=el('summary',t('执行与数据 · ','Execution and data · ')+(info.owner||t('待分配','Unassigned'))+
          (info.tag?'  /  '+info.tag:info.local?t('（本机）',' (local)'):''))
        const select=el('select')
        select.setAttribute('aria-label',t('主动发现执行节点','Discovery device'))
        const empty=el('option',t('选择执行节点','Select a device'));empty.value=''
        select.append(empty)
        for(const {deviceId,name} of info.choices){
          const duplicate=info.choices.some(c=>c.name===name && c.deviceId!==deviceId)
          const option=el('option',duplicate ? name+' · '+deviceId.slice(0,8) : name)
          option.value=deviceId;select.append(option)
        }
        select.value=info.deviceId||''
        const apply=action(t('分配标签','Assign tag'),async()=>{
          if(!select.value)throw Error(t('请选择执行节点。','Select a device.'))
          const assigned=await api('discovery/placement',{tag:'主动发现',deviceId:select.value,generation:info.generation})
          placement.open=false
          await openPanel(assigned)
        })
        placement.replaceChildren(summary,el('small',t('「主动发现」专用标签只分给一台设备。搜集和存储都在该设备上完成。切换前请关闭原节点的自动发现，旧数据留在原处。','Only one device holds the discovery tag. It runs searches and stores results. Disable the previous schedule before switching. Existing data stays on its original node.')),line(select,apply))
        if(info.error)placement.open=true
      }
      const openPanel=async assigned=>{
        this.stopWatching()
        frames.clear()
        const id=epoch
        document.addEventListener('visibilitychange',visible)
        runId=undefined;lastSnapshot='';delete historyPage.dataset.run
        snapshotInfo=previewPanel=refreshTasks=undefined
        feedback.textContent='';editable=false;listing='all';latest=undefined
        for(const p of pages)p.replaceChildren(el('small',t('正在读取…','Loading…')))
        selectPage(page)
        const info=assigned||await api('discovery/placement').catch(()=>null)
        if(id!==epoch)return
        showPlacement(info)
        if(info?.error){
          for(const p of pages)p.replaceChildren(el('p',info.error))
          settings.prepend(placement)
          selectPage(2)
          return
        }
        try {await loadResults()} catch(err) {
          for(const p of pages)p.replaceChildren(el('p',err.message),action(t('重试','Retry'),()=>openPanel()))
          settings.prepend(placement)
          return
        }
        if(id!==epoch)return
        try {await loadSettings()} catch(err){
          const hint=t('请在执行节点的本机面板编辑设置。','Edit settings on the local node.')
          settings.replaceChildren(placement,el('p',hint+' '+err.message));tasks.textContent=hint
        }
        if(id!==epoch)return
        selectPage(page);display()
      }
      let started=false
      this.visibility=()=>{
        if(!active()){
          clearTimeout(timer)
          stopPlayer()
          surface.querySelector('dialog[open]')?.close()
          return
        }
        if(!started){
          started=true
          openPanel().catch(err=>{feedback.textContent=err.message})
        }else{
          document.addEventListener('visibilitychange',visible)
          if(latest){follow(0);if(page===3)loadHistory()}
        }
      }
      this.visibility()
    }
  })
}
