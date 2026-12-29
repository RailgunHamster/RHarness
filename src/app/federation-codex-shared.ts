import { SharedConnection, changed, disconnected, type Rpc } from './codex-app-connection.ts'
export { rejectedInactiveTurn } from './codex-app-connection.ts'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { codexInput } from './federation-activity.ts'

// The desktop launcher owns this per-user file. Neither the endpoint nor its
// credentials are part of a session, peer request, browser setting or backup.
export function sharedCodexFile() {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'rharness', 'desktop.json')
}

const endpoint = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
})
type Turn = { id: string; status: string }

/** Binds controls to an active turn confirmed by its own app-server. */
export class CodexSharedControl {
  private connection?: SharedConnection
  private native?: SharedConnection
  private retryAfter = 0
  private closed = false
  constructor(private readonly file = sharedCodexFile(), private readonly findBinary?: () => string | undefined) {}

  private async connect() {
    const address = endpoint.parse(JSON.parse(await readFile(this.file, 'utf8')))
    if (this.closed) throw new Error(disconnected)
    process.kill(address.pid, 0) // Check liveness only. Never signal a desktop process.
    const prev = this.connection
    if (!prev?.usable() || typeof prev.address === 'string' || prev.address.token !== address.token || prev.address.port !== address.port || prev.address.pid !== address.pid) {
      prev?.close()
      this.connection = new SharedConnection(address)
    }
    const connection = this.connection!
    await connection.ready
    return connection.rpc
  }

  private async connectNative() {
    if (this.closed || !this.findBinary || Date.now() < this.retryAfter) return
    if (!this.native?.usable()) {
      const home = process.env.CODEX_HOME || join(homedir(), '.codex')
      // On Windows stat/existsSync can report false for a real AF_UNIX entry.
      const entries = await readdir(join(home, 'app-server-control')).catch((): string[] => [])
      if (this.closed || !entries.includes('app-server-control.sock')) return
      if (!this.native?.usable()) {
        const binary = this.findBinary()
        if (!binary) return
        this.native = new SharedConnection(binary)
      }
    }
    const client = this.native!
    try {
      await client.ready
      return client.rpc
    } catch {
      if (this.native === client) this.retryAfter = Date.now() + 10_000
      client.close()
    }
  }

  private async turns(rpc: Rpc, threadId: string, limit: number) {
    const page = await rpc<{data: Turn[]}>('thread/turns/list', {
      threadId, limit, sortDirection:'desc', itemsView:'notLoaded',
    })
    return page.data
  }

  private async current(rpc: Rpc, threadId: string) {
    let cursor: string | undefined
    const visited = new Set<string>()
    for (;;) {
      const page = await rpc<{data:string[];nextCursor?:string}>('thread/loaded/list', cursor ? {cursor} : {})
      if (page.data.includes(threadId)) break
      cursor = page.nextCursor
      if (!cursor || visited.has(cursor)) return
      visited.add(cursor)
    }
    const {thread} = await rpc<{thread:{id:string;status:{type:string}}}>('thread/read', {threadId,includeTurns:false})
    if (thread.id !== threadId || thread.status?.type !== 'active') return
    const [turn] = await this.turns(rpc, threadId, 1)
    if (turn?.status === 'inProgress' && z.uuid().safeParse(turn.id).success) return turn.id
  }

  private async locate(threadId: string, checked?: Rpc[]) {
    const desktop = await this.connect().catch(() => undefined)
    const desktopTurn = desktop && await this.current(desktop, threadId).then(id => {
      checked?.push(desktop)
      return id
    }).catch(() => undefined)
    if (desktop && desktopTurn) return {rpc: desktop, id: desktopTurn, native: false}
    const native = await this.connectNative().catch(() => undefined)
    const nativeTurn = native && await this.current(native, threadId)
    if (native) checked?.push(native)
    if (native && nativeTurn) return {rpc: native, id: nativeTurn, native: true}
    if (!desktop && !native) throw new Error(disconnected)
  }

  async activeTurn(threadId: string) {
    const match = await this.locate(threadId).catch(() => undefined)
    if (match) return {id:match.id, native:match.native}
  }

  async control(threadId: string, turnId: string, input?: {text:string; requestId:string; images?:string[]}) {
    const checked: Rpc[] = []
    const current = await this.locate(threadId, checked)
    const changedTurn = async (owners: Rpc[]) => {
      // An empty active-turn lookup alone is inconclusive. Verify that the exact displayed
      // turn is still the latest and completed normally. Never redirect into another turn.
      if (input && turnId && owners.length) {
        const latest = await Promise.all(owners.map(rpc => this.turns(rpc, threadId, 1).then(rows => rows[0]).catch(() => undefined)))
        const known = latest.filter(t => t !== undefined)
        if (known.length && known.every(t => t.id === turnId && t.status === 'completed'))
          return Object.assign(new Error(changed), {completedBeforeSteer:true})
      }
      return new Error(changed)
    }
    if (!current) throw await changedTurn(checked)
    if (!turnId || current.id !== turnId) throw new Error(changed)
    const {rpc} = current
    if (input) {
      const accepted = await rpc<{turnId:string}>('turn/steer', {
        threadId, expectedTurnId:turnId, input:codexInput(input.text, input.images), clientUserMessageId:input.requestId,
      }).catch(async error => {
        if (error?.inactiveTurn === true) throw await changedTurn([rpc])
        throw error
      })
      if (accepted?.turnId !== turnId) throw new Error('Codex 未确认插话，请核对原对话。未自动重发。')
      return
    }
    await rpc('turn/interrupt', {threadId, turnId})
    // An empty interrupt response acknowledges the request only. Check the
    // specific turn even when the desktop has already started a queued turn.
    for (let i = 0; i < 16; i++) {
      const turn = (await this.turns(rpc, threadId, 4)).find(t => t.id === turnId)
      if (turn?.status === 'interrupted') return
      if (!turn || turn.status !== 'inProgress') break
      await delay(160)
    }
    throw new Error('Codex 尚未确认这一轮已停止，请核对原对话。')
  }

  close() {
    this.closed = true
    this.connection?.close()
    this.native?.close()
  }
}
