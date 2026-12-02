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
      dialog.setAttribute('aria-label', t('主动发现资讯','News discovery'))
      const feedback = el('p')
      feedback.setAttribute('role','status')
      const results = el('section'), settings = el('section')
      const heading = el('header')
      heading.append(el('h2',t('主动发现资讯','News discovery')),action(t('关闭','Close'),()=>dialog.close()))
      dialog.append(heading,feedback,results,settings)
      const loadResults = async () => {
        const data = await api('discovery')
        results.replaceChildren()
        const state = data.processorAvailable === false ? t('已保存的查找结果','Saved search results') :
          data.running ? t('正在查找资讯','Searching') : data.enabled ? t('已启用','Enabled') : t('未启用','Disabled')
        results.append(el('strong', state + (data.checkedAt ? ' · ' + new Date(data.checkedAt).toLocaleString() : '')))
        if (data.error) results.append(el('p',data.error))
        if (data.sourceCoverageLimited || data.unavailableSources) results.append(el('p',t('部分来源未能完整读取','Some sources could not be fully read')))
        for (const source of data.coverage || []) results.append(el('small',source.provider + ' · ' + source.files + t(' 个文件，',' files, ') +
          source.messages + t(' 条记录',' records') + (source.unavailable ? t('，部分不可用',', partially unavailable') : '')))
        results.append(action(t('刷新结果','Refresh results'),loadResults))
        if (data.enabled && !data.running) results.append(action(t('立即查找','Search now'),async()=>{
          await api('discovery/run',{}); await loadResults()
        }))
        for (const candidate of data.candidates || []) {
          const card = el('article')
          card.append(el('h3',candidate.title),el('p',candidate.reason),el('p',candidate.nextStep))
          for (const href of candidate.sources || []) {
            let url
            try { url = new URL(href) } catch { continue }
            if (url.protocol !== 'https:') continue
            const a = el('a',url.hostname)
            a.href = url.href; a.target = '_blank'; a.rel = 'noreferrer noopener'
            card.append(a)
          }
          results.append(card)
        }
        if (!data.candidates?.length) results.append(el('p',t('还没有匹配的资讯。','No matching news yet.')))
      }
      const loadSettings = async () => {
        const snapshot = await api('discovery/config')
        const cfg = snapshot.sources
        settings.replaceChildren(el('h3',t('来源与设置','Sources and settings')))
        if (snapshot.processorAvailable === false) {
          if (cfg.includePersonalAssistant) settings.append(el('p',t('个人助理对话','Personal assistant')))
          if (cfg.includeRharnessConversations) settings.append(el('p',t('RHarness 工程与工作组对话','RHarness engineering and Teamwork')))
          for (const s of cfg.platforms || []) settings.append(el('p',[s.provider,s.root].filter(Boolean).join(' · ')))
          for (const p of cfg.noteFolders || []) settings.append(el('p',p))
          settings.append(el('p',t('连接本机的资讯服务后可更改来源和发起查找。','Connect the news service on this node to edit sources or run a search.')))
          return
        }
        const check = (label,checked) => {
          const box = el('input'); box.type = 'checkbox'; box.checked = checked
          const row = el('label'); row.append(box,document.createTextNode(label)); settings.append(row)
          return box
        }
        const enabled = check(t('每六小时查找资讯','Check every six hours'),snapshot.enabled)
        const notify = check(t('在助理提示显示新资讯','Show new matches in assistant notices'),snapshot.notify)
        settings.append(el('p',t('所选来源的近期摘录会发给此节点的评估模型。搜索服务只收到提炼后的查询。','Selected excerpts go to this node’s evaluation model. Search receives derived queries.')))
        const personal = check(t('个人助理对话','Personal assistant'),cfg.includePersonalAssistant)
        const engineering = check(t('RHarness 工程与工作组对话','RHarness engineering and Teamwork'),cfg.includeRharnessConversations)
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
        settings.append(action(t('添加来源','Add source'),()=>add({provider:'codex'})),
          action(t('保存设置','Save settings'),async()=>{
            const platforms=[], noteFolders=[]
            for (const {descriptor} of selections) {
              const item = descriptor()
              if (item.format === 'notes') noteFolders.push(item.root)
              else platforms.push(item)
            }
            await api('discovery/config',{revision:snapshot.revision,sources:{...cfg,enabled:enabled.checked,notify:notify.checked,
              includePersonalAssistant:personal.checked,includeRharnessConversations:engineering.checked,platforms,noteFolders}})
            feedback.textContent=t('设置已保存。','Settings saved.')
            await Promise.all([loadSettings(),loadResults()])
          }))
      }
      this.append(action(t('主动发现资讯','News discovery'),async()=>{
        dialog.showModal(); feedback.textContent=''
        await Promise.all([loadResults(),loadSettings().catch(err=>{settings.textContent=err.message})])
      }),dialog)
    }
  })
}
