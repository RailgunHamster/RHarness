import { request } from 'node:http'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readdir, readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { decodeZstdLog } from './dsh-log.ts'
import type { NativeCreation, NativeGoalInfo, NativeGoalStep, NativeIndex, NativeModel, NativeRuntimeAdapter, NativeView, RuntimeCapabilities } from './federation-types.ts'

function mapGoalPhase(raw: unknown): NativeGoalInfo['phase'] {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'completed' || s === 'complete' || s === 'done') return 'completed'
  if (s === 'paused' || s === 'pause' || s === 'suspended') return 'paused'
  if (s === 'cancelled' || s === 'canceled' || s === 'stopped' || s === 'deleted') return 'cancelled'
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

/** Extracts the latest DSH session goal (`goal/change`, `<goal_round>`) and checklist steps (`todo_write`/`update_plan`) from a JSONL transcript. */
export function parseDshGoalFromJsonl(jsonl: string): NativeGoalInfo | undefined {
  let goal: NativeGoalInfo | undefined
  let steps: NativeGoalStep[] | undefined
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line || line[0] !== '{') continue
    if (!line.includes('goal') && !line.includes('todo_write') && !line.includes('update_plan') && !line.includes('update_steps')) continue
    let ev: Record<string, unknown>
    try { ev = JSON.parse(line) as Record<string, unknown> } catch { continue }
    const evType = typeof ev.type === 'string' ? ev.type : ''
    const data = ev.data && typeof ev.data === 'object' ? ev.data as Record<string, unknown> : undefined
    const at = typeof ev.time === 'number' ? ev.time : undefined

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
  if (!goal && !steps) return undefined
  if (goal) return steps ? { ...goal, steps } : goal
  const active = steps!.find(s => s.status === 'in_progress') ?? steps![0]!
  return {
    objective: active.label,
    phase: steps!.every(s => s.status === 'done' || s.status === 'skipped') ? 'completed' : 'active',
    steps,
    source: 'DSH',
  }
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
  private goalCache = new Map<string, { key: string; goal?: NativeGoalInfo }>()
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

  private async readLocalSessionGoal(nativeId: string): Promise<NativeGoalInfo | undefined> {
    try {
      const tsMap = await this.scanLocalSessionTimestamps()
      const logFile = tsMap.get(nativeId)?.logFile
      if (!logFile) return undefined
      const st = await stat(logFile)
      if (!st.isFile() || st.size === 0 || st.size > 32 * 1024 * 1024) return undefined
      const key = `${st.size}:${Math.round(st.mtimeMs)}`
      const cached = this.goalCache.get(nativeId)
      if (cached && cached.key === key) return cached.goal
      const rawBuf = await readFile(logFile)
      const jsonl = /\.zstd?$/i.test(logFile) ? decodeZstdLog(rawBuf) : rawBuf.toString('utf8')
      const goal = parseDshGoalFromJsonl(jsonl)
      this.goalCache.set(nativeId, { key, goal })
      if (this.goalCache.size > 200) {
        const oldest = this.goalCache.keys().next().value
        if (oldest) this.goalCache.delete(oldest)
      }
      return goal
    } catch {
      return undefined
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
  models() { return this.call<{models:NativeModel[]}>('models') }
  async view(id:string) {
    const view = await this.call<NativeView>('view',{id})
    const goal = await this.readLocalSessionGoal(view.nativeSessionId ?? id)
    return goal ? { ...view, goal } : view
  }
  create(options:NativeCreation) { return this.call<{id:string}>('create',options) }
  async send(id:string,text:string,requestId:string,mode:'steer'|'queue'='queue') {
    const result = await this.call<{accepted:boolean}>('send',{id,text,requestId,mode})
    if (!result.accepted) throw new Error('DSH 未确认投递')
  }
  async cancel(id:string) { await this.call('cancel',{id}) }
  async rename(id:string,title:string) { await this.call('rename',{id,title}) }
  async watch(ids:string[]) { await this.call('watch',{ids,owner:this.owner}) }
}
