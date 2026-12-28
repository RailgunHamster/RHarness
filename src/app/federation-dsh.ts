import { ArchiveCache, needsArchive, type HistoryRequest } from './federation-history.ts'
import { request } from 'node:http'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readdir, readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { MessageSearch, scanRecords } from './federation-search.ts'
import { decodeZstdLog } from './dsh-log.ts'
import type { GoalEdit, NativePermissions, PermissionPreset } from './federation-types.ts'
import type { NativeCreation, NativeGoalInfo, NativeGoalStep, NativeIndex, NativeModel, NativeRuntimeAdapter, NativeView, RuntimeCapabilities } from './federation-types.ts'

function mapGoalPhase(raw: unknown): NativeGoalInfo['phase'] {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'completed' || s === 'complete' || s === 'done') return 'completed'
  if (s === 'paused' || s === 'pause' || s === 'suspended') return 'paused'
  if (s === 'cancelled' || s === 'canceled' || s === 'stopped' || s === 'deleted') return 'cancelled'
  if (s === 'blocked') return 'blocked'
  if (s === 'failed' || s === 'error') return 'failed'
  return 'active'
}

function mapStepStatus(raw: unknown): NativeGoalStep['status'] {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done'
  if (s === 'in_progress' || s === 'inprogress' || s === 'active' || s === 'running') return 'in_progress'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'skipped' || s === 'cancelled' || s === 'canceled') return 'skipped'
  return 'pending'
}

export interface DshLogMeta {
  inspectedRequest?: string
  goal?: NativeGoalInfo
  provider?: string
  model?: string
  effort?: string
  teamMode?: boolean
}

/** Extracts the latest DSH session goal, model selection, team mode, and checklist steps from a JSONL transcript. */
export function parseDshMetaFromJsonl(jsonl: string): DshLogMeta {
  let goal: NativeGoalInfo | undefined
  let steps: NativeGoalStep[] | undefined
  let provider: string | undefined
  let model: string | undefined
  let effort: string | undefined
  let teamMode: boolean | undefined
  let auditRequest: string | undefined, inspectedRequest: string | undefined
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line || line[0] !== '{') continue
    if (
      !line.includes('user/message') && !line.includes('tool/result') &&
      !line.includes('goal') &&
      !line.includes('todo_write') &&
      !line.includes('update_plan') &&
      !line.includes('update_steps') &&
      !line.includes('model/selection') &&
      !line.includes('team/mode')
    ) continue
    let ev: Record<string, unknown>
    try { ev = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const evType = typeof ev.type === 'string' ? ev.type : ''
    const data = ev.data && typeof ev.data === 'object' ? ev.data as Record<string, unknown> : undefined
    const at = typeof ev.time === 'number' ? ev.time : undefined

    if (evType === 'user/message' && data) {
      const source = data.source as {kind?:string}
      if (source?.kind === 'user') {
        auditRequest = /^\[RH:AUDIT:([a-f0-9-]{36})\]/i.exec(dshMessageText({type:evType, data}))?.[1]
        inspectedRequest = undefined
      }
    }
    if (evType === 'tool/result' && data && auditRequest && !data.private && !data.hidden && !data.redacted &&
        !data.isError && !data.error && !data.failed && (data.isError === false || data.success === true) &&
        /^(?:read|read_file|grep|glob|list_dir|search|file_read|rg|cat)$/i.test(String(data.name ?? data.tool)))
      inspectedRequest = auditRequest
    if (evType === 'model/selection' && data) {
      const sel = (data.selection && typeof data.selection === 'object' ? data.selection : data) as Record<string, unknown>
      if (typeof sel.provider === 'string' && sel.provider.trim()) provider = sel.provider.trim()
      if (typeof sel.model === 'string' && sel.model.trim()) model = sel.model.trim()
      if (typeof sel.reasoningEffort === 'string' && sel.reasoningEffort.trim()) effort = sel.reasoningEffort.trim()
      else if (sel.reasoningEffort === null) effort = undefined
      continue
    }

    if (evType === 'team/mode' && data) {
      if (typeof data.enabled === 'boolean') teamMode = data.enabled
      continue
    }

    if (evType === 'goal/change' && data) {
      const op = String(data.operation ?? '').toLowerCase()
      const g = data.goal && typeof data.goal === 'object' ? data.goal as Record<string, unknown> : undefined
      if (op === 'delete' || op === 'clear') {
        if (goal) goal = { ...goal, phase: 'cancelled', updatedAt: Number(data.updatedAt ?? at ?? Date.now()) }
        continue
      }
      if (g && typeof g.objective === 'string' && g.objective.trim()) {
        const roundVal = typeof data.roundsStarted === 'number' && data.roundsStarted > 0 ? data.roundsStarted : goal?.round
        const maxVal = typeof g.maxGoalRounds === 'number' && g.maxGoalRounds > 0 ? g.maxGoalRounds : goal?.maxRounds
        goal = {
          id: typeof g.id === 'string' ? g.id : goal?.id,
          objective: g.objective.trim(),
          phase: mapGoalPhase(g.phase),
          ...(roundVal !== undefined ? { round: roundVal } : {}),
          ...(maxVal !== undefined ? { maxRounds: maxVal } : {}),
          autonomous: true,
          updatedAt: Number(data.updatedAt ?? at ?? Date.now()),
          source: 'DSH',
        }
      }
      continue
    }

    if (evType === 'user/message' && data) {
      const src = data.source && typeof data.source === 'object' ? data.source as Record<string, unknown> : undefined
      if (src?.kind === 'goal') {
        const roundNum = typeof src.round === 'number' ? src.round : Number(src.round)
        const content = Array.isArray(data.content) ? data.content : []
        const text = content
          .map(c => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
          .join('\n')
        const objMatch = /Objective:\s*"([\s\S]*?)"\s*\nRound:/i.exec(text)
        const rMatch = /Round:\s*(\d+)\s*\/\s*(\d+)/i.exec(text)
        const parsedRound = Number.isFinite(roundNum) && roundNum > 0 ? roundNum : (rMatch ? Number(rMatch[1]) : goal?.round)
        const parsedMax = rMatch ? Number(rMatch[2]) : goal?.maxRounds
        const parsedObj = objMatch?.[1]?.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
        if (goal) {
          goal = {
            ...goal,
            ...(parsedRound !== undefined ? { round: parsedRound } : {}),
            ...(parsedMax !== undefined ? { maxRounds: parsedMax } : {}),
            ...(at !== undefined ? { updatedAt: at } : {}),
          }
        } else if (parsedObj) {
          goal = {
            id: typeof src.goalId === 'string' ? src.goalId : undefined,
            objective: parsedObj,
            phase: 'active',
            ...(parsedRound !== undefined ? { round: parsedRound } : {}),
            ...(parsedMax !== undefined ? { maxRounds: parsedMax } : {}),
            autonomous: true,
            ...(at !== undefined ? { updatedAt: at } : {}),
            source: 'DSH',
          }
        }
      }
      continue
    }

    if (evType === 'tool/call' && data) {
      const toolName = String(data.name ?? data.tool ?? '').toLowerCase()
      if (toolName === 'todo_write' || toolName === 'update_plan' || toolName === 'update_steps') {
        const args = data.arguments ?? data.args ?? data.input
        let parsedArgs: Record<string, unknown> | undefined
        if (typeof args === 'string') {
          try { parsedArgs = JSON.parse(args) as Record<string, unknown> } catch {}
        } else if (args && typeof args === 'object') {
          parsedArgs = args as Record<string, unknown>
        }
        const list = (parsedArgs?.todos ?? parsedArgs?.plan ?? parsedArgs?.steps) as unknown
        if (Array.isArray(list) && list.length > 0) {
          const nextSteps: NativeGoalStep[] = []
          for (const item of list) {
            if (!item || typeof item !== 'object') continue
            const row = item as Record<string, unknown>
            const label = String(row.content ?? row.step ?? row.title ?? row.label ?? '').trim()
            if (!label) continue
            nextSteps.push({ label, status: mapStepStatus(row.status) })
          }
          if (nextSteps.length > 0) steps = nextSteps
        }
      }
    }
  }
  let resolvedGoal: NativeGoalInfo | undefined
  if (goal) resolvedGoal = steps ? { ...goal, steps } : goal
  else if (steps) {
    const active = steps.find(s => s.status === 'in_progress') ?? steps[0]!
    resolvedGoal = {
      objective: active.label,
      phase: steps.every(s => s.status === 'done' || s.status === 'skipped') ? 'completed' : 'active',
      autonomous: false,
      steps,
      source: 'DSH',
    }
  }
  return {
    ...(inspectedRequest ? { inspectedRequest } : {}),
    ...(resolvedGoal ? { goal: resolvedGoal } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(teamMode !== undefined ? { teamMode } : {}),
  }
}

function dshMessageText(event: {type?:string; data?:{source?:{kind?:string}; message?:{content?:unknown}; content?:unknown}} | null) {
  const data = event?.data
  const content = event?.type === 'assistant/message' ? data?.message?.content
    : event?.type === 'user/message' && data?.source?.kind === 'user' ? data.content : undefined
  if (!Array.isArray(content)) return ''
  return content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
}

export async function readDshArchive(path: string, prompts: boolean) {
  const rows: NativeView['messages'] = []
  await scanRecords(path, AbortSignal.timeout(26000), prompts ? /user\/message/ : /user\/message|assistant\/message/, line => {
    let ev
    try { ev = JSON.parse(line) } catch { return }
    if (prompts && ev?.type !== 'user/message') return
    const text = dshMessageText(ev)
    if (text && Number.isSafeInteger(ev.seq)) rows.push({seq:ev.seq, text:prompts ? text.slice(0,240) : text, role:ev.type === 'user/message' ? 'user' : 'assistant',
      turn:ev.data.turn ?? 0, at:ev.time, requestId:ev.data.source?.rpcId})
  })
  return rows
}

export function searchDshMessages(jsonl: string, match: (text: string) => string | undefined) {
  for (const line of jsonl.split('\n').reverse()) {
    if (!line.includes('user/message') && !line.includes('assistant/message')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const text = dshMessageText(event)
    if (!text) continue
    const hit = match(text)
    if (hit) return hit
  }
}

export function parseDshGoalFromJsonl(jsonl: string): NativeGoalInfo | undefined {
  return parseDshMetaFromJsonl(jsonl).goal
}

const descriptor = z.object({version:z.literal(1), port:z.number().int().min(1).max(65535), secret:z.string().regex(/^[a-f0-9]{64}$/)})

export const DSH_CAPABILITIES: RuntimeCapabilities = {
  list: true,
  history: true,
  streaming: true,
  send: true,
  steer: true,
  queue: true,
  cancel: true,
  create: true,
  nativeOpen: true,
  concurrentControl: true,
}

/** Talk only to the same user's rotating loopback rendezvous; never forward a browser cookie or a user-supplied URL. */
export class DshConnector implements NativeRuntimeAdapter {
  readonly runtime = 'dsh' as const
  readonly label = 'DSH'
  readonly capabilities = DSH_CAPABILITIES
  private owner = randomUUID()
  private tsCache?: { at: number; map: Map<string, { createdAt?: number; updatedAt?: number; logFile?: string }> }
  private goalCache = new Map<string, { key: string; meta: DshLogMeta }>()
  constructor(private file = join(homedir(), '.rharness', 'links', 'dsh-web.json')) {}

  private async scanLocalSessionTimestamps(): Promise<Map<string, { createdAt?: number; updatedAt?: number; logFile?: string }>> {
    if (this.tsCache && Date.now() - this.tsCache.at < 8_000) return this.tsCache.map
    const map = new Map<string, { createdAt?: number; updatedAt?: number; logFile?: string }>()
    const root = join(homedir(), '.dsh', 'sessions')
    try {
      const workspaces = await readdir(root, { withFileTypes: true })
      await Promise.all(workspaces.map(async ws => {
        if (!ws.isDirectory()) return
        const wsDir = join(root, ws.name)
        let entries
        try { entries = await readdir(wsDir, { withFileTypes: true }) } catch { return }
        await Promise.all(entries.map(async entry => {
          const full = join(wsDir, entry.name)
          try {
            const st = await stat(full)
            let createdAt = Math.round(st.birthtimeMs || st.ctimeMs)
            let updatedAt = Math.round(st.mtimeMs)
            let logFile: string | undefined
            if (entry.isDirectory()) {
              const inner = await readdir(full).catch(() => [] as string[])
              for (const name of inner) {
                if (!/jsonl|events|session/i.test(name)) continue
                const fPath = join(full, name)
                const fst = await stat(fPath).catch(() => undefined)
                if (!fst) continue
                const fb = Math.round(fst.birthtimeMs || fst.ctimeMs)
                const fm = Math.round(fst.mtimeMs)
                if (fb && (!createdAt || fb < createdAt)) createdAt = fb
                if (fm && fm > updatedAt) updatedAt = fm
                if (/session\.v\d+\.jsonl\.zstd?$/i.test(name) || (!logFile && /\.jsonl(?:\.zstd?)?$/i.test(name))) {
                  logFile = fPath
                }
              }
            } else if (/\.jsonl(?:\.zstd?)?$/i.test(entry.name)) {
              logFile = full
            }
            const id = entry.name.replace(/\.(?:jsonl|zstd|json).*$/i, '')
            if (id) map.set(id, { createdAt: createdAt || undefined, updatedAt: updatedAt || undefined, ...(logFile ? { logFile } : {}) })
          } catch {}
        }))
      }))
    } catch {}
    this.tsCache = { at: Date.now(), map }
    return map
  }

  private async readLocalSessionMeta(nativeId: string): Promise<DshLogMeta> {
    try {
      const tsMap = await this.scanLocalSessionTimestamps()
      const logFile = tsMap.get(nativeId)?.logFile
      if (!logFile) return {}
      const st = await stat(logFile)
      if (!st.isFile() || st.size === 0 || st.size > 32 * 1024 * 1024) return {}
      const key = `${st.size}:${Math.round(st.mtimeMs)}`
      const cached = this.goalCache.get(nativeId)
      if (cached && cached.key === key) return cached.meta
      const rawBuf = await readFile(logFile)
      const jsonl = /\.zstd?$/i.test(logFile) ? decodeZstdLog(rawBuf) : rawBuf.toString('utf8')
      const meta = parseDshMetaFromJsonl(jsonl)
      this.goalCache.set(nativeId, { key, meta })
      if (this.goalCache.size > 200) {
        const oldest = this.goalCache.keys().next().value
        if (oldest) this.goalCache.delete(oldest)
      }
      return meta
    } catch {
      return {}
    }
  }

  private missingBridgeMessage(): string {
    const dshDir = join(homedir(), '.dsh')
    if (existsSync(dshDir)) {
      return '检测到本机已安装 DSH，但尚未启用「@rharness/native-session-bridge」插件（缺少 ~/.rharness/links/dsh-web.json）。'
    }
    return '未检测到 DSH 原生会话桥，请在本机 DSH 中启用连接器。'
  }

  private async call<T>(op: string, body: object = {}): Promise<T> {
    const key = await readFile(this.file,'utf8').then(s => descriptor.parse(JSON.parse(s))).catch(() => {
      throw Object.assign(new Error(this.missingBridgeMessage()),{notSent:true})
    })
    const json = JSON.stringify(body)
    return new Promise<T>((resolve, reject) => {
      const req = request({host:'127.0.0.1', port:key.port, path:'/'+op, method:'POST',
        headers:{authorization:`Bearer ${key.secret}`, 'content-type':'application/json','content-length':Buffer.byteLength(json)},
        signal:AbortSignal.timeout(op === 'create' ? 26000 : 12500)}, res => {
        const chunks: Buffer[] = []; let bytes=0
        res.on('data',(chunk:Buffer) => {
          if ((bytes += chunk.length) > 16*1024*1024) res.destroy(new Error('DSH 返回的数据过大'))
          else chunks.push(chunk)
        })
        res.on('error',reject)
        res.on('end',() => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (res.statusCode !== 200) throw new Error(value.error || `DSH ${res.statusCode}`)
            resolve(value)
          } catch (error) { reject(error) }
        })
      })
      req.on('error', e => reject(Object.assign(new Error(e.name === 'AbortError' ? 'DSH 请求超时，请先核对投递状态' : 'DSH 已断开，请检查本机会话桥'),{notSent:(e as NodeJS.ErrnoException).code === 'ECONNREFUSED'})))
      req.end(json)
    })
  }
  async probe() {
    try {
      const loc = await this.location()
      return { available: true, url: loc.url, detail: '已连接本机 DSH 会话桥' }
    } catch (err) {
      return { available: false, detail: err instanceof Error ? err.message : String(err) }
    }
  }
  async index() {
    const res = await this.call<Omit<NativeIndex,'bindings'>>('index')
    const ts = await this.scanLocalSessionTimestamps()
    return {
      ...res,
      sessions: res.sessions.map(s => {
        const hit = ts.get(s.nativeSessionId ?? s.id)
        if (!hit) return s
        return {
          ...s,
          ...(s.createdAt ? {} : hit.createdAt ? { createdAt: hit.createdAt } : {}),
          ...(s.updatedAt ? {} : hit.updatedAt ? { updatedAt: hit.updatedAt } : {}),
        }
      }),
    }
  }
  location() { return this.call<{url:string}>('location') }
  redeem(code:string) { return this.call<{ok:boolean}>('redeem',{code}) }
  localPairingCode() { return this.call<{code:string}>('code') }
  models() { return this.call<{models:NativeModel[];permissionPresets?:PermissionPreset[]}>('models') }
  async setPermissions(id:string, value:NativePermissions) {
    if (value.runtime !== 'dsh') throw new Error('请选择 DSH 权限预设')
    return this.call<NativePermissions>('set_permissions', {id, dshPreset:value.dshPreset})
  }
  private search = new MessageSearch()
  async searchText(id: string, match: (text: string) => string | undefined, signal: AbortSignal) {
    const path = (await this.scanLocalSessionTimestamps()).get(id)?.logFile
    if (!path) throw new Error('没有可搜索的本地 DSH 记录')
    return this.search.find(path, signal, /user\/message|assistant\/message/, line => searchDshMessages(line, text => text), match)
  }

  private archive = new ArchiveCache()
  private promptArchive = new ArchiveCache()
  async view(id:string, page?: HistoryRequest) {
    const view = await this.call<NativeView>('view',{id})
    if (view.hasMore && needsArchive(page)) {
      const path = (await this.scanLocalSessionTimestamps()).get(view.nativeSessionId ?? id)?.logFile
      if (path) {
        const prompts = page?.mode === 'prompts'
        const messages = await (prompts ? this.promptArchive : this.archive).get(path, () => readDshArchive(path, prompts))
        const combined = new Map([...messages, ...view.messages].map(m => [m.seq,m]))
        view.hasMore = combined.size <= view.messages.length
        view.messages = [...combined.values()].sort((a,b) => a.seq - b.seq)
      }
    }
    if (page?.mode === 'preview' || needsArchive(page)) return view
    const meta = await this.readLocalSessionMeta(view.nativeSessionId ?? id)
    const request = view.messages.findLast(m => m.role === 'user')
    const answer = view.messages.at(-1)
    if (meta.inspectedRequest && request?.text.startsWith('[RH:AUDIT:' + meta.inspectedRequest + ']') &&
        answer?.role === 'assistant' && answer.turn === request.turn && answer.final) answer.inspected = true
    const mergedGoal = view.goal
      ? { ...view.goal, phase: mapGoalPhase(view.goal.phase), ...(meta.goal?.steps ? { steps: meta.goal.steps } : {}) }
      : view.goalControlSupported && meta.goal?.autonomous ? undefined : meta.goal
    return {
      ...view,
      ...(view.provider ? {} : meta.provider ? { provider: meta.provider } : {}),
      ...(view.model ? {} : meta.model ? { model: meta.model } : {}),
      ...(view.effort ? {} : meta.effort ? { effort: meta.effort } : {}),
      ...(view.teamMode !== undefined ? {} : meta.teamMode !== undefined ? { teamMode: meta.teamMode } : {}),
      ...(mergedGoal ? { goal: mergedGoal } : {}),
    }
  }
  async setModel(id:string, opts:{provider?:string; model:string; effort?:string}) {
    try {
      const res = await this.call<{ok:boolean; provider?:string; model:string; effort?:string}>('set_model', { id, ...opts })
      this.goalCache.delete(id)
      return { provider: res.provider, model: res.model, effort: res.effort }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('无效的会话操作')) {
        throw new Error('本机 DSH 插件尚未重载最新桥接版本：请在 DSH (3080) 插件中心重载「RHarness 原生会话桥」或重启 DSH 后再切换模型')
      }
      throw err
    }
  }
  async setTeamMode(id:string, enabled:boolean) {
    try {
      const res = await this.call<{ok:boolean; teamMode:boolean}>('set_team_mode', { id, enabled })
      this.goalCache.delete(id)
      return { teamMode: Boolean(res.teamMode) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('无效的会话操作')) {
        throw new Error('本机 DSH 插件尚未重载最新桥接版本：请在 DSH (3080) 插件中心重载「RHarness 原生会话桥」或重启 DSH 后再切换智能体团队协作')
      }
      throw err
    }
  }
  async setGoal(id: string, edit: GoalEdit) {
    const res = await this.call<{goal:NativeGoalInfo}>('set_goal', { id, edit })
    this.goalCache.delete(id)
    return { ...res.goal, phase: mapGoalPhase(res.goal.phase) }
  }
  async goalAction(id:string, action:'pause'|'resume'|'complete'|'clear') {
    try {
      const res = await this.call<{ok:true; goal?:NativeGoalInfo}>('goal_action', { id, action })
      this.goalCache.delete(id)
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Older installed bridges tried .catch() on the synchronous cancel receipt after pausing.
      // Never retry a mutating command or report a pause without checking the native session.
      if (action === 'pause' && msg.includes('controller.cancel(...).catch is not a function')) {
        this.goalCache.delete(id)
        const current = await this.view(id)
        if (!current.running && current.goal?.phase === 'paused') {
          return { ok: true as const, goal: current.goal }
        }
      }
      if (msg.includes('无效的会话操作')) {
        if (action === 'pause') await this.cancel(id).catch(() => {})
        throw new Error('本机 DSH 插件尚未重载最新桥接版本：请在 DSH (3080) 插件中心重载「RHarness 原生会话桥」或重启 DSH 后即可直接控制目标状态')
      }
      throw err
    }
  }
  async create(options:NativeCreation) {
    if (options.dshPreset && !(await this.models()).permissionPresets?.some(o => o.value === options.dshPreset)) {
      throw new Error('当前 DSH 原生会话桥未提供此权限预设，请重载插件并刷新列表')
    }
    return this.call<{id:string}>('create',options)
  }
  async send(id:string,text:string,requestId:string,mode:'steer'|'queue'='queue') {
    const result = await this.call<{accepted:boolean}>('send',{id,text,requestId,mode})
    if (!result.accepted) throw new Error('DSH 未确认投递')
  }
  async cancel(id:string) { await this.call('cancel',{id}) }
  async rename(id:string,title:string) { await this.call('rename',{id,title}) }
  async watch(ids:string[]) { await this.call('watch',{ids,owner:this.owner}) }
}
