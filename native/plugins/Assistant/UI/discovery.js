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
  customElements.define('rh-discovery', class extends HTMLElement {
    connectedCallback() {
      if (this.childElementCount) return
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
      const dialog = el('dialog')
      dialog.className = 'discovery-dialog'
      dialog.setAttribute('aria-label',t('主动发现','Discovery'))
      const feedback = el('p')
      feedback.setAttribute('role','status')
      const heading = el('header'), tabs = el('div'), footer = el('footer')
      const results = el('section'), tasks = el('section'), settings = el('section')
      const pages = [results, tasks, settings]
      const names = [t('精选','Discover'), t('定向搜集','Collections'), t('平台与兴趣','Preferences')]
      const modes = {recommend:t('推荐流','Home'),following:t('关注动态','Following'),search:t('兴趣搜索','Search'),track:t('定向追踪','Track')}
      const sites = {bilibili:t('B 站','Bilibili'),xiaohongshu:t('小红书','RedNote')}
      const statuses = {
        ok:t('已读取','Read'),empty:t('暂无更新','No updates'),verify:t('请在执行节点的浏览器中手动完成平台验证','Complete verification in the owner’s browser'),
        login:t('请先在执行节点的浏览器中登录','Sign in on the owner'),offline:t('无法连接执行节点的浏览器，请打开 Chrome 并检查调试端口','Open Chrome on the owner and check the debugging port.'),
        guest:t('访客页面未显示内容，可在执行节点登录后重试','No guest results. Try signing in on the owner.'),
        unknown:t('没有识别到内容卡片','Unrecognized cards'),redirect:t('页面跳转，请检查登录或页面地址','Unexpected redirect'),
        network:t('页面加载失败','Network error'),browser:t('浏览器操作失败','Browser error'),timeout:t('读取超时','Timed out'),
        paused:t('浏览器已暂停或插件已关闭','Browser paused or disabled'),queued:t('等待下一轮','Queued'),
        noTopics:t('请填写兴趣词或连接评估模型','Add interests or connect a model'),noTasks:t('暂无待执行任务','No pending collections'),
        needsModel:t('筛选要求需要可用的评估模型','A model is needed to apply instructions')
      }
      let page = 0, latest, listing = 'all', editable = false, generation, ownerName
      const selectPage = i => {
        page=i
        pages.forEach((p,n)=>{p.hidden=n!==i; tabs.children[n].setAttribute('aria-pressed',String(i===n))})
        footer.hidden=!editable || i===0
        dialog.scrollTop=0
      }
      tabs.className='disc-tabs'
      names.forEach((label,i)=>tabs.append(action(label,()=>selectPage(i))))
      const title=el('strong',t('主动发现','Discovery'))
      title.setAttribute('role','heading')
      title.setAttribute('aria-level','2')
      heading.append(title,action(t('关闭','Close'),()=>dialog.close()))
      dialog.addEventListener('close',()=>results.replaceChildren())
      const placement=el('details')
      placement.className='disc-owner'
      placement.hidden=true
      dialog.append(heading,placement,tabs,feedback,...pages,footer)
      const line = (...items) => {
        const row=el('div');row.className='disc-line';row.append(...items);return row
      }
      const format = at => new Date(at).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
      const trial = () => {
        const panel=el('details');panel.className='disc-trial'
        panel.open=!latest.enabled && !latest.candidates?.length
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
            if(data.status==='offline')output.append(el('small',t('在「平台与兴趣 → 浏览器与账号」查看配置的端口，默认为 9222。','See Preferences → Browser session. The default port is 9222.')))
          } catch(err) {output.textContent=prefix+err.message}
          finally {select.disabled=query.disabled=false}
        })
        query.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)go.click()}
        query.oninput=select.onchange=()=>output.replaceChildren()
        panel.append(el('summary',t('试搜一次','Try search')),line(select,query,go),
          el('small',t('仅向所选平台发送关键词，使用执行节点已保存的浏览器设置。不会开启定时任务或写入精选。','Uses the owner’s saved browser settings. Sends only your keyword to this site. No scheduling or saved picks.')),output)
        return panel
      }
      const display = () => {
        const data=latest
        if (!data) return
        results.replaceChildren()
        const state = data.running ? t('正在查找','Searching') : data.enabled ? t('自动发现已开启','Enabled') : t('自动发现已关闭','Disabled')
        const actions=line(el('strong',state),action(t('刷新结果','Refresh'),loadResults))
        if (editable && data.enabled && !data.running) actions.append(action(t('立即查找','Search now'),async()=>{
          await api('discovery/run',{generation}); await loadResults()
        }))
        results.append(actions)
        if(editable) results.append(trial())
        if (data.checkedAt) results.append(el('small',t('上次查找 ','Last run ')+format(data.checkedAt)+
          (data.nextAt && data.enabled ? t('  ·  下次 ','  ·  Next ')+format(data.nextAt):'')+
          t('  ·  当日已选 ','  ·  Daily picks ')+(data.delivered || 0)))
        if(data.limited) results.append(el('p',t('已达到当日上限。','Daily limit reached.')))
        if(data.modelUnavailable) results.append(el('p',t('评估模型不可用，当前仅做本地匹配。带筛选要求的任务会保留。','Model unavailable. Only local matching is active. Filtered tasks are pending.')))
        if (data.error) results.append(el('p',data.error))
        if (data.sourceCoverageLimited || data.unavailableSources) results.append(el('p',t('部分来源未能完整读取','Some sources could not be fully read')))
        if(data.reports?.length || data.coverage?.length) {
          const details=el('details')
          const failed=data.reports?.filter(r=>!['ok','empty','noTasks'].includes(r.status)).length || 0
          details.append(el('summary',t('读取记录','Source activity')+(failed?' · '+failed+t(' 项需留意',' need attention'):'')))
          details.open=failed>0
          for(const r of data.reports || []) details.append(el('p',[sites[r.platform],modes[r.mode],statuses[r.status]||r.status,
            r.count!==undefined?r.count+t(' 条',' items'):'',r.detail?t('详情 ','Details ')+(statuses[r.detail]||r.detail):'',
            r.completed?t('已完成','Completed'):''].filter(Boolean).join(' · ')))
          for(const s of data.coverage || []) details.append(el('small',s.provider+' · '+s.files+t(' 个文件，',' files, ')+s.messages+t(' 条记录',' records')))
          results.append(details)
        }
        const bar=line()
        for(const [id,name] of [['all',t('全部','All')],['save',t('稍后看','Saved')],['like',t('喜欢','Liked')],['dismiss',t('不感兴趣','Hidden')]]){
          const b=action(name,()=>{listing=id;display()});b.setAttribute('aria-pressed',String(id===listing));bar.append(b)
        }
        results.append(bar)
        const cards=listing==='save'?data.saved:(data.candidates || []).filter(c=>listing==='all'?c.feedback!=='dismiss':c.feedback===listing)
        for(const candidate of cards || []) {
          const card=el('article')
          card.append(el('small',[sites[candidate.platform],modes[candidate.mode],candidate.author,format(candidate.firstSeenAt)].filter(Boolean).join(' · ')),
            el('h3',candidate.title),el('p',candidate.reason))
          if(candidate.excerpt || !candidate.platform) card.append(el('p',candidate.excerpt||candidate.nextStep))
          const controls=line()
          for(const href of candidate.sources || []) {
            let url
            try {url=new URL(href)} catch {continue}
            if(url.protocol!=='https:' || url.username || url.password)continue
            const a=el('a',t('查看原文 ↗','Open ↗'))
            a.href=url.href;a.target='_blank';a.rel='noreferrer noopener'
            controls.append(a)
          }
          if(editable)for(const [id,label] of [['save',t('稍后看','Save')],['like',t('喜欢','Like')],['dismiss',t('不感兴趣','Hide')]]){
            const active=(listing==='save'?'save':candidate.feedback)===id
            const b=action((active?t('取消','Undo '):'')+label,async()=>{
              await api('discovery/feedback',{id:candidate.id,action:active?'clear':id,generation})
              await loadResults()
            });b.setAttribute('aria-pressed',String(active)); controls.append(b)
          }
          if(this.closest('.dt-assistant-page')){
            for(const [label,request] of [[t('让助理总结','Summarize'),t('请阅读并总结','Read and summarize')],[t('收录到思源','Save to SiYuan'),t('请整理成思源笔记草稿，等我确认','Prepare a SiYuan note for review')]]){
              controls.append(action(label,()=>{
                this.dispatchEvent(new CustomEvent('rh-discovery-draft',{bubbles:true,detail:[request,candidate.title,...candidate.sources].join('\n')}))
                dialog.close()
              }))
            }
          }
          card.append(controls);results.append(card)
        }
        if(!cards?.length) results.append(el('p',listing!=='all'?t('这里还没有内容。','Nothing here yet.'):t('还没有匹配的内容。可以先写一条定向搜集任务。','No results yet. Add a collection to get started.')))
        if(editable && !cards?.length && listing==='all') results.append(action(t('写搜集任务','Create a collection'),()=>selectPage(1)))
      }
      const loadResults=async()=>{latest=await api('discovery');display()}
      const loadSettings = async () => {
        const snapshot = await api('discovery/config')
        const cfg = snapshot.sources
        for(const site of snapshot.sites||[]) sites[site.id]??=site.name
        editable=snapshot.processorAvailable!==false
        settings.replaceChildren();tasks.replaceChildren();footer.replaceChildren()
        if(!editable) {settings.append(el('p',t('请连接本机的发现服务。','Connect the local discovery service.')));return}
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
        const notify=check(t('新内容显示在助理提示','Show picks in assistant notices'),snapshot.notify)
        const share=check(t('将新提示共享给已配对节点','Share new notices with paired nodes'),cfg.sharePicks)
        notify.onchange=()=>{share.disabled=!notify.checked;if(share.disabled)share.checked=false}
        notify.onchange()
        const limits=line();settings.append(limits)
        const hours=field(limits,t('间隔（小时）','Hours between runs'),input(cfg.intervalHours??6,'','number'))
        hours.min=1;hours.max=168
        const cap=field(limits,t('每日推荐上限','Daily limit'),input(cfg.dailyLimit??8,'','number'))
        cap.min=1;cap.max=50
        const role=field(limits,t('评估模型角色','Model role'),options({eval:t('评估','Evaluation'),assistant:t('助理','Assistant'),executor:t('执行','Executor')},cfg.evaluator||'eval'))
        const hint=el('small')
        role.onchange=()=>{hint.textContent=(snapshot.compatibleRoles||[]).includes(role.value)?t('使用该角色的当前模型，不调用工具。','Uses this role’s model without tools.'):t('此角色当前不兼容。可选 Ollama 或兼容的 API 模型。','Use Ollama or a compatible API model.')}
        role.onchange();settings.append(hint)
        settings.append(el('h3',t('内容平台','Platforms')),el('small',t('使用执行节点的 Chrome 调试端口。访客模式不读取登录状态，无法查看关注动态。','Use Chrome on the assigned node. Guest sessions cannot read following feeds.')))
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
          const conn=el('details');conn.append(el('summary',t('浏览器与账号','Browser session')))
          const port=field(conn,t('执行节点端口','Owner port'),input(spec.port,'','number'));port.min=1024;port.max=65535
          const guest=check(t('使用临时访客窗口','Use guest context'),spec.guest,conn)
          panel.append(conn);settings.append(panel)
          const details=check(t('允许打开详情读正文或简介，可能影响浏览历史','Read details, which may affect history'),spec.details,panel)
          social[id]={toggles,guest,port,details}
        }
        const web=check(t('同时搜索通用网页','Include web news'),cfg.web!==false)
        settings.append(el('h3',t('我的兴趣','Interests')))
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
            const picker=el('dialog'); picker.className='discovery-dialog'; picker.setAttribute('aria-label',t('选择目录','Choose folder'))
            const list=el('div'), error=el('p')
            picker.append(action(t('关闭','Close'),()=>picker.close()),error,list)
            dialog.append(picker); picker.onclose=()=>picker.remove()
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
        tasks.append(el('h3',t('想让助理找什么？','What should I look for?')),switches,
          el('small',t('开启平台追踪后才会执行。关键词会发给平台，筛选说明只发给评估模型。','Enable tracking per platform. Sites receive the keyword, only the model receives the filter.')),list)
        for(const [id,p] of Object.entries(social)){
          const toggle=check(sites[id]+t(' 定向追踪',' tracking'),p.toggles.track.checked,switches)
          toggle.onchange=()=>{p.toggles.track.checked=toggle.checked}
          p.toggles.track.onchange=()=>{toggle.checked=p.toggles.track.checked}
        }
        const addTask=(task={})=>{
          if(subscriptions.length>=24)throw Error(t('最多可保存 24 条。','Up to 24 collections.'))
          const id=task.id || crypto.randomUUID()
          const item=el('div');item.className='disc-platform'
          const row=line();item.append(row)
          const platform=field(row,t('平台','Platform'),options(Object.fromEntries(Object.keys(social).map(k=>[k,sites[k]])),task.platform||Object.keys(social)[0]))
          const kind=field(row,t('目标','Target'),options({keyword:t('关键词','Keyword'),author:t('指定作者','Author')},task.kind||'keyword'))
          const cycle=field(row,t('频率','Repeat'),options({repeat:t('持续追踪','Ongoing'),once:t('搜一次','Once')},task.once?'once':'repeat'))
          const value=field(item,t('要搜集的内容','Look for'),input(task.value))
          const update=()=>{value.placeholder=kind.value==='author'?t('作者主页链接或 ID','Profile URL or ID'):t('例如，掌机续航实测','e.g. handheld battery life')}
          kind.onchange=update;update()
          const brief=field(item,t('筛选说明（可选）','Filter instructions (optional)'),el('textarea'))
          brief.value=task.brief||'';brief.maxLength=400;brief.rows=2
          brief.placeholder=t('只看实际测试，有帧率和续航数据。排除开箱。','Only benchmarks with battery life and frame rates.')
          const controls=line();item.append(controls)
          const active=check(t('启用任务','Active'),task.enabled!==false,controls)
          const last=latest?.reports?.find(r=>r.taskId===id)
          if(snapshot.completedTasks?.includes(id)) controls.append(el('small',t('已完成','Completed')))
          else if(last) controls.append(el('small',statuses[last.status]||last.status))
          const entry=()=>({id,platform:platform.value,kind:kind.value,value:value.value.trim(),brief:brief.value.trim(),enabled:active.checked,once:cycle.value==='once'})
          subscriptions.push(entry)
          controls.append(action(t('移除','Remove'),()=>{subscriptions.splice(subscriptions.indexOf(entry),1);item.remove()}))
          list.append(item)
          if(!task.id)value.focus()
        }
        for(const item of cfg.tasks||[])addTask(item)
        tasks.append(action(t('＋ 新建搜集任务','+ New collection'),()=>addTask()))
        const save = async run=>{
          const platforms=[],noteFolders=[]
          for(const {descriptor} of selections){
            const item=descriptor()
            if(item.format==='notes')noteFolders.push(item.root)
            else platforms.push(item)
          }
          const channels={}
          for(const [id,p] of Object.entries(social)){
            channels[id]={port:Number(p.port.value),guest:p.guest.checked,details:p.details.checked}
            for(const [mode,box] of Object.entries(p.toggles)) channels[id][mode]=box.checked
          }
          const jobs=subscriptions.map(read=>read())
          if(jobs.some(task=>!task.value))throw Error(t('请填写要搜集的内容。','Enter the collection target.'))
          if(run && !enabled.checked)throw Error(t('请先在平台与兴趣中开启自动发现。','Enable discovery in Preferences first.'))
          const sources={...cfg,enabled:enabled.checked,notify:notify.checked,sharePicks:share.checked,web:web.checked,evaluator:role.value,
            intervalHours:Number(hours.value),dailyLimit:Number(cap.value),interests:split(interests),exclude:split(exclude),
            social:channels,tasks:jobs,...(snapshot.remote?{}:{includePersonalAssistant:personal.checked,includeRharnessConversations:engineering.checked,platforms,noteFolders})}
          const updated=await api('discovery/config',{revision:snapshot.revision,sources,generation})
          snapshot.revision=updated.revision
          if(run)await api('discovery/run',{generation})
          const pending=jobs.filter(j=>j.enabled&&!channels[j.platform].track).length
          feedback.textContent=!sources.enabled?t('已保存。自动发现尚未开启。','Saved. Discovery is off.'):pending?
            t('已保存。仍有任务对应的平台未开启定向追踪。','Saved. Some tasks have tracking off.'):t('已保存。','Saved.')
          await loadResults()
          await loadSettings()
          selectPage(run?0:page)
        }
        footer.append(action(t('保存设置','Save'),()=>save(false)),action(t('保存并查找','Save and run'),()=>save(true)))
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
        feedback.textContent='';editable=false;listing='all';latest=undefined
        for(const p of pages)p.replaceChildren(el('small',t('正在读取…','Loading…')))
        selectPage(0)
        const info=assigned||await api('discovery/placement').catch(()=>null)
        showPlacement(info)
        if(info?.error){for(const p of pages)p.replaceChildren(el('p',info.error));return}
        try {await loadResults()} catch(err) {
          for(const p of pages)p.replaceChildren(el('p',err.message),action(t('重试','Retry'),()=>openPanel()))
          return
        }
        try {await loadSettings()} catch(err){
          const hint=t('请在执行节点的本机面板编辑设置。','Edit settings on the local node.')
          settings.textContent=hint+' '+err.message;tasks.textContent=hint
        }
        selectPage(page);display()
      }
      selectPage(0)
      this.append(action(t('主动发现','Discovery'),async()=>{
        dialog.showModal();placement.hidden=true;placement.open=false
        await openPanel()
      }),dialog)
    }
  })
}
