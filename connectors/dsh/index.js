import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { chatActivity, project, streamProgress, summary } from './surface.js'

export const inject = ['sessionController', 'modelController', 'workspaceRegistry', 'webApp', 'llm', 'systemPrompt', 'connection']
const idPattern = /^[\w-]{1,128}$/
const limit = 180
const promptHint = 'This main session is linked to an independent RHarness reviewer. Only when delivering the completed work requested by the user, append a separate final line [RH:DELIVER] to your final answer. Never mark progress, chat, a question, or an unfinished task. Do not call the reviewer yourself.'

// A short-lived view holds the public projection, never a copy of the full native log.
function views(controller) {
  const leases = new Map()
  function connect(id) {
    const abort = new AbortController()
    const { promise, resolve, reject } = Promise.withResolvers()
    const lease = {abort, promise, touched: Date.now()}
    leases.set(id, lease)
    async function run() {
      const address = {kind:'session', sessionId:id}
      const stream = controller.follow({address, maxMessages:limit, assistantStream:true}, abort.signal)
      let history, live = '', progress = '', attempt
      for await (const frame of stream) {
        if (frame.type === 'snapshot') {
          const initial = frame.assistantStream?.activeAttempt
          history = {cursor:frame.cursor, hasMore:frame.hasMore, records:[]}
          for (const {event} of frame.records) fold(history, event)
          attempt = initial?.attemptId
          const active = initial && project({records:[],assistantStream:frame.assistantStream},{pendingInput:[],running:true},{})
          live = active?.live ?? ''
          progress = (initial?.stream ?? []).reduce((prev, item) => appendChatProgress(prev, item.chunk ?? item), '')
          resolve(() => ({history, live, progress}))
        } else if (frame.type === 'event') {
          if (frame.event.seq <= history.cursor) continue
          history.cursor = frame.event.seq
          fold(history, frame.event)
          if (frame.event.type === 'assistant/message' || frame.event.type === 'turn/end') live = progress = ''
        } else if (frame.type === 'assistant-stream') {
          const f = frame.frame
          if (f.type === 'start') { attempt = f.attemptId; live = progress = '' }
          if (attempt !== f.attemptId) continue
          if (f.type === 'chunk' && f.chunk?.type === 'text-delta') live += f.chunk.text
          if (f.type === 'chunk') progress = appendChatProgress(progress, f.chunk)
          if (f.type === 'end') { live = progress = ''; attempt = undefined }
        }
      }
      throw new Error('DSH 会话已断开')
    }
    void run().catch(error => {
      if (leases.get(id) === lease) leases.delete(id)
      reject(error)
    })
    return lease
  }
  function fold(history, event) {
    const {type,seq,time,data} = event
    let safe
    if (type === 'turn/start' || type === 'turn/end') safe = {turn:data.turn, reason:{kind:data.reason?.kind}}
    if (type === 'user/message' && data.source?.kind === 'user') safe = {source:{kind:'user',rpcId:data.source.rpcId}, content:publicContent(data.content)}
    if (type === 'assistant/message') safe = {turn:data.turn, interrupted:data.interrupted,
      message:{source:{model:data.message.source?.model},content:publicContent(data.message.content)}}
    if (!safe) return
    history.records.push({event:{type,seq,time,data:safe}})
    if (history.records.length > limit * 3) { history.records.shift(); history.hasMore = true }
  }
  function appendChatProgress(previous, block) {
    const piece = chatActivity(block)
    return streamProgress(previous, piece ? {type:'reasoning-summary-delta',text:piece} : block)
  }
  function publicContent(blocks) {
    return blocks.flatMap(b => {
      if (b.type === 'text') return [{type:'text',text:b.text}]
      const display = chatActivity(b)
      if (b.type === 'tool-call') return [{type:b.type, name:display.slice(2)}]
      return display ? [{type:'reasoning-summary',text:display.slice(-32000)}] : []
    })
  }
  const sweep = setInterval(() => {
    for (const [id,lease] of leases) if (Date.now() - lease.touched > 25_000) {leases.delete(id); lease.abort.abort()}
  }, 10_000)
  sweep.unref()
  return {
    async read(info, signal) {
      const lease = leases.get(info.id) ?? connect(info.id)
      lease.touched = Date.now()
      const snapshot = await lease.promise
      const state = await controller.state({sessionId:info.id}, signal)
      const {history,live,progress} = snapshot()
      const result = project(history, state, info)
      if (state.cursor > result.cursor) result.pending.push('syncing')
      const liveProgress = [result.liveProgress, progress].filter(Boolean).join('\n\n').slice(-32000)
      return {...result, live:state.running ? live : '', liveProgress:state.running ? liveProgress : undefined}
    },
    close() {clearInterval(sweep); for (const lease of leases.values()) lease.abort.abort(); leases.clear()},
  }
}

export async function apply(ctx) {
  const controller = ctx.sessionController
  const lifetime = new AbortController()
  const feeds = views(controller)
  const watches = new Map(), sent = new Map()
  ctx.systemPrompt.context({name:'rharness-delivery', order:910, interpolate:false, text:({session}) =>
    session && [...watches.values()].some(w => w.until > Date.now() && w.ids.has(session.id)) ? promptHint : ''})
  const url = () => new URL(ctx.webApp.getAdvertisedUrl()).origin
  // DSH's exact API routes are restricted to authenticated owner peers. The local
  // browser proves it is an owner once, without sharing its DSH login with RHarness.
  const codes = new Map()
  const issue = () => {
    for (const [key,expiry] of codes) if (expiry <= Date.now()) codes.delete(key)
    if (codes.size >= 10) codes.delete(codes.keys().next().value)
    const code = randomBytes(8).toString('hex')
    codes.set(code,Date.now()+120_000)
    return code
  }
  ctx.effect(() => ctx.connection.fetch.register({path:'/api/rharness/code', methods:['GET'],requestBody:'buffered',
    fetch:async () => new Response(`RHarness · 本机一次性配对码 / Local pairing code\n\n${issue()}\n\n两分钟内仅粘贴到本机 RHarness「原生会话」。配对后此浏览器可读写本机 DSH 主会话。请勿转发。\nOnly paste into your local RHarness. Expires in 2 minutes.`,
      {headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff'}})}))
  let cached, expires = 0
  async function sessions(signal, fresh = false) {
    if (!fresh && cached && Date.now() < expires) return cached
    const {items} = await controller.list({}, signal)
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
    cached = items.filter(r => r.origin !== 'subagent' && r.origin !== 'side' && !archived.has(r.sessionId)
      && r.formatStatus !== 'migration-required' && idPattern.test(r.sessionId)).map(r => summary(r,url()))
    expires = Date.now()+2500
    return cached
  }
  async function models() {
    const {groups} = await ctx.modelController.catalog()
    return groups.flatMap(group => group.models.map(m => ({id:m.id, name:m.name, provider:group.id,
      efforts:m.reasoning?.efforts?.map(e => e.id) ?? []})))
  }
  function presetOptions(service) {
    return service?.catalog().options.map(({value, name, description}) => ({value, name, description}))
  }
  function requirePreset(value) {
    const service = ctx.get('permissionPresets')
    if (!presetOptions(service)?.some(o => o.value === value)) throw new Error('该 DSH 权限预设不可用')
    return service
  }
  async function api(action, b, signal) {
    if (action === 'location') return {url:url()}
    if (action === 'code') return {code:issue()}
    if (action === 'redeem') {
      const expiry = codes.get(b.code)
      codes.delete(b.code)
      return {ok:!!expiry && expiry > Date.now()}
    }
    if (action === 'index') return {url:url(), sessions:await sessions(signal,true)}
    if (action === 'models') return {models:await models(), permissionPresets:presetOptions(ctx.get('permissionPresets'))}
    if (action === 'watch') {
      if (!idPattern.test(b.owner) || !Array.isArray(b.ids) || b.ids.some(id => !idPattern.test(id))) throw new Error('无效的订阅')
      for (const [k,v] of watches) if (v.until < Date.now()) watches.delete(k)
      if (b.ids.length) watches.set(b.owner,{ids:new Set(b.ids), until:Date.now()+35_000})
      else watches.delete(b.owner)
      return {ok:true}
    }
    if (action === 'create') {
      const permissions = b.dshPreset ? requirePreset(b.dshPreset) : undefined
      let selection
      if (b.provider || b.model) {
        const item = (await models()).find(m => m.provider === b.provider && m.id === b.model)
        if (!item || (b.effort && !item.efforts.includes(b.effort))) throw new Error('DSH 模型或推理强度不可用')
        selection = {provider:b.provider, model:b.model, ...(b.effort && {reasoningEffort:b.effort})}
        await ctx.llm.resolveCallConfig(selection, signal)
      }
      const cwd = b.cwd
      if (cwd && (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory())) throw new Error('请选择已有目录的绝对路径')
      const workspace = cwd && ctx.workspaceRegistry.list().find(w => resolve(w.path) === resolve(cwd))
      const {sessionId} = await controller.create(workspace ? {workspaceId:workspace.id} : {cwd})
      expires = 0
      // selectModel also changes the user's global default. Only change the new agent.
      if (selection || permissions) {
        const result = await controller.resolveAgent(sessionId)
        if (result.error) throw result.error
        if (selection) result.agent.model.select(selection)
        if (permissions) permissions.setPreset({sessionId, preset:b.dshPreset})
      }
      if (b.title) await controller.rename({sessionId,title:b.title})
      return {id:sessionId}
    }
    async function liveExtras(sessionId) {
      const agentTeams = ctx.get('agentTeams')
      const goals = ctx.get('goals')
      const out = {
        teamModeSupported: Boolean(agentTeams),
        goalControlSupported: Boolean(goals),
        goalEditSupported: Boolean(goals?.edit && goals?.create),
      }
      try {
        const res = await controller.resolveAgent(sessionId)
        const agent = res?.agent
        if (!agent) return out
        const permissions = ctx.get('permissionPresets')
        if (permissions) {
          out.permissionPresets = presetOptions(permissions)
          out.permissions = {runtime:'dsh', dshPreset:permissions.current(agent.session)}
        }
        const sel = agent.model?.current?.()
        if (sel) {
          if (sel.provider) out.provider = sel.provider
          if (sel.model) out.model = sel.model
          out.effort = sel.reasoningEffort ?? undefined
        }
        if (agentTeams) {
          try { out.teamMode = Boolean(agentTeams.isEnabled(agent)) } catch {}
        }
        if (goals) {
          try {
            const g = goals.get(agent)
            if (g) {
              out.goal = {
                id: g.id,
                revision: g.revision,
                objective: g.objective,
                phase: g.phase,
                round: g.roundsStarted,
                maxRounds: g.maxGoalRounds,
                autonomous: true,
                updatedAt: g.updatedAt,
                source: 'DSH',
              }
            }
          } catch {}
        }
      } catch {}
      return out
    }
    const info = (await sessions(signal, action !== 'view')).find(s => s.id === b.id)
    if (!info || ctx.workspaceRegistry.archivedSessionIds.includes(b.id)) throw new Error('仅可连接可见的普通 DSH 主会话')
    if (action === 'view') {
      const [base, extra] = await Promise.all([feeds.read(info, signal), liveExtras(b.id)])
      return {
        ...base,
        permissions: extra.permissions,
        permissionPresets: extra.permissionPresets,
        ...(extra.provider ? { provider: extra.provider } : {}),
        ...(extra.model ? { model: extra.model } : {}),
        ...(extra.effort !== undefined ? { effort: extra.effort } : {}),
        ...(extra.teamMode !== undefined ? { teamMode: extra.teamMode } : {}),
        teamModeSupported: extra.teamModeSupported,
        goalControlSupported: extra.goalControlSupported,
        goalEditSupported: extra.goalEditSupported,
        ...(extra.goal ? { goal: extra.goal } : {}),
      }
    }
    if (action === 'set_model') {
      const provider = typeof b.provider === 'string' && b.provider.trim() ? b.provider.trim() : undefined
      const model = typeof b.model === 'string' && b.model.trim() ? b.model.trim() : undefined
      const effort = typeof b.effort === 'string' && b.effort.trim() ? b.effort.trim() : undefined
      if (!model) throw new Error('请选择目标模型')
      const catalog = await models()
      const hit = catalog.find(m => m.id === model && (!provider || m.provider === provider))
      if (!hit) throw new Error('所选 DSH 模型不可用')
      if (effort && !hit.efforts.includes(effort)) throw new Error('所选推理等级不可用')
      const selection = { provider: hit.provider, model: hit.id, ...(effort ? { reasoningEffort: effort } : {}) }
      await ctx.llm.resolveCallConfig(selection, signal)
      const result = await controller.resolveAgent(b.id)
      if (result.error) throw result.error
      result.agent.model.select(selection)
      expires = 0
      return { ok: true, provider: selection.provider, model: selection.model, ...(effort ? { effort } : {}) }
    }
    if (action === 'set_permissions') {
      const service = requirePreset(b.dshPreset)
      const result = await controller.resolveAgent(b.id)
      if (result.error) throw result.error
      const {currentValue} = service.setPreset({sessionId:b.id, preset:b.dshPreset})
      return {runtime:'dsh', dshPreset:currentValue}
    }
    if (action === 'set_team_mode') {
      const agentTeams = ctx.get('agentTeams')
      if (!agentTeams) throw new Error('当前 DSH 实例未启用智能体团队协作插件')
      const enabled = Boolean(b.enabled)
      const result = await controller.resolveAgent(b.id)
      if (result.error) throw result.error
      await agentTeams.setEnabled(result.agent, enabled, signal)
      return { ok: true, teamMode: enabled }
    }
    if (action === 'goal_action' || action === 'set_goal') {
      const goals = ctx.get('goals')
      if (!goals) throw new Error('当前 DSH 实例未启用任务目标服务')
      const op = action === 'set_goal' ? 'edit' : b.action
      if (action === 'goal_action' && !['pause', 'resume', 'complete', 'clear'].includes(op)) throw new Error('无效的目标操作')
      const result = await controller.resolveAgent(b.id)
      if (result.error) throw result.error
      const current = goals.get(result.agent)
      let updated
      if (action === 'set_goal') {
        const {objective, expected} = b.edit ?? {}
        if (typeof objective !== 'string' || !objective.trim() || objective.length > 8000) throw new Error('目标内容无效')
        if (current?.id !== expected?.id || current?.revision !== expected?.revision || current?.objective !== expected?.objective) {
          throw new Error('目标已更新，请重新打开编辑器')
        }
        const input = { objective: objective.trim() }
        updated = current
          ? await goals.edit(result.agent, { id: current.id, revision: current.revision }, input)
          : await goals.create(result.agent, input)
        if (!updated?.objective) throw new Error('DSH 未返回保存后的目标')
      } else {
        if (!current) throw new Error('当前会话没有可操作的任务目标')
        updated = await goals[op](result.agent, { id: current.id, revision: current.revision })
      }
      if (op === 'pause') {
        // DSH versions may return a synchronous cancellation receipt.
        await controller.cancel({ sessionId: b.id })
      }
      if (op === 'clear' || !updated?.objective) {
        return { ok: true }
      }
      return {
        ok: true,
        goal: {
          id: updated.id,
          revision: updated.revision,
          objective: updated.objective,
          phase: updated.phase,
          round: updated.roundsStarted,
          maxRounds: updated.maxGoalRounds,
          autonomous: true,
          updatedAt: updated.updatedAt,
          source: 'DSH',
        },
      }
    }
    if (action === 'cancel') return controller.cancel({sessionId:b.id})
    if (action === 'rename') {
      const title = typeof b.title === 'string' ? b.title.trim() : ''
      if (!title || title.length > 250) throw new Error('无效的会话标题')
      await controller.rename({sessionId:b.id, title})
      expires = 0
      return {ok:true}
    }
    if (action !== 'send' || !['steer','queue'].includes(b.mode) || !idPattern.test(b.requestId) || !b.text?.trim()) throw new Error('无效的会话操作')
    const key = b.id + ':' + b.requestId
    if (!sent.has(key)) {
      if (sent.size >= 2048) sent.delete(sent.keys().next().value)
      const pending = controller.prompt({sessionId:b.id, requestId:b.requestId, mode:b.mode,
        content:[{type:'text',text:b.text}], clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone},signal)
      sent.set(key,pending)
      void pending.catch(() => { if (sent.get(key) === pending) sent.delete(key) })
    }
    return sent.get(key)
  }
  // A local, per-launch capability. No DSH browser cookies, account keys or public proxy.
  const dir = join(homedir(), '.rharness', 'links')
  const file = join(dir,'dsh-web.json')
  const secret = randomBytes(32).toString('hex')
  const server = createServer(async (req,res) => {
    res.setHeader('cache-control','no-store'); res.setHeader('content-type','application/json; charset=utf-8')
    if (req.method !== 'POST' || req.headers.origin || req.headers['sec-fetch-site'] ||
        req.headers.host !== `127.0.0.1:${req.socket.localPort}` || req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(403); res.end('{}'); return
    }
    try {
      const chunks = []; let length=0
      for await (const chunk of req) { length += chunk.length; if (length > 1024 * 1024) throw new Error('消息过长'); chunks.push(chunk) }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const signal = AbortSignal.any([lifetime.signal,AbortSignal.timeout(25_000)])
      const result = await api(req.url.slice(1),data,signal)
      res.end(JSON.stringify(result))
    } catch (err) {
      res.statusCode=400; res.end(JSON.stringify({error:String(err.message ?? err).slice(0,300)}))
    }
  })
  ctx.effect(() => async () => {
    lifetime.abort(); feeds.close(); server.closeAllConnections()
    if (server.listening) await new Promise(done => server.close(done))
    try { if (JSON.parse(await readFile(file,'utf8')).secret === secret) await rm(file) } catch {}
  })
  await mkdir(dir,{recursive:true,mode:0o700})
  await new Promise((done,fail) => { server.once('error',fail); server.listen(0,'127.0.0.1',done) })
  const temp = `${file}.${randomBytes(8).toString('hex')}`
  await writeFile(temp,JSON.stringify({version:1,port:server.address().port,secret}),{mode:0o600,flag:'wx'})
  await rename(temp,file)
}
