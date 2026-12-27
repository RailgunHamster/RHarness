import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { codexInput } from './federation-activity.ts'
import type { CodexQueuedMessage, NativeSendReceipt } from './federation-types.ts'

type Rpc = <T>(method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<T>
type Submission = {
  id: string
  clientUserMessageId: string
  input: Array<{type: string; text?: string}>
}
type RecordId = { client: string; submission: string | null }

const unknownDelivery = () => new Error('未能确认 Codex 原生队列回执。请核对原对话及待发送消息，避免重复投递。')
const unsupported = (error: unknown) => (error as { code?: number })?.code === -32601 ||
  (error instanceof Error && /method not found|unknown (?:variant|method|request)|unsupported method/i.test(error.message))

/**
 * The Codex process holding the thread writer drains its own queue. This connector
 * only uses public app-server methods. Its private receipt table stores IDs, never
 * input text. Native queue/add does not deduplicate clientUserMessageId.
 */
export class CodexNativeQueue {
  private db?: DatabaseSync
  private unavailable = false

  constructor(private rpc: Rpc, private stateDir?: string) {}

  private receipts() {
    if (!this.db) {
      const db = new DatabaseSync(this.stateDir ? join(this.stateDir, 'federation-codex-receipts.sqlite') : ':memory:')
      db.exec(`CREATE TABLE IF NOT EXISTS receipts (
        thread TEXT NOT NULL, request TEXT NOT NULL, client TEXT NOT NULL,
        submission TEXT, created INTEGER NOT NULL, PRIMARY KEY (thread, request), UNIQUE(thread, client)
      )`)
      db.prepare('DELETE FROM receipts WHERE created < ?').run(Date.now() - 30 * 86400_000)
      this.db = db
    }
    return this.db
  }

  resetConnection() { this.unavailable = false }

  close() {
    this.db?.close()
    this.db = undefined
  }

  private async entries(threadId: string): Promise<Submission[] | undefined> {
    if (this.unavailable) return
    try {
      const response = await this.rpc<{data?: Submission[]}>('thread/queue/list', {threadId, limit: 100}, 3500)
      if (Array.isArray(response?.data)) return response.data
    } catch (error) {
      if (!unsupported(error)) throw error
      this.unavailable = true
    }
  }

  async list(threadId: string): Promise<CodexQueuedMessage[] | undefined> {
    const items = await this.entries(threadId)
    if (!items) return
    if (!items.length) return []
    const owned = this.receipts().prepare('SELECT 1 FROM receipts WHERE thread = ? AND client = ? AND submission = ?')
    return items.map(item => {
      // Codex can inline a queued localImage as an image data URL.
      const text = item.input?.find(part => part.type === 'text')?.text ||
        (item.input?.some(part => part.type === 'localImage' || part.type === 'image') ? '[图片]' : '')
      return {
        id: item.id,
        preview: text.trim().slice(0, 160).replace(/\s+/g, ' '),
        canWithdraw: !!item.clientUserMessageId && !text.startsWith('[RH:') && !!owned.get(threadId, item.clientUserMessageId, item.id),
      }
    })
  }

  async withdraw(threadId: string, queuedSubmissionId: string) {
    const pending = await this.list(threadId)
    if (!pending?.some(item => item.id === queuedSubmissionId && item.canWithdraw)) {
      throw new Error('消息已离开队列或不属于本页可撤回的消息。')
    }
    const result = await this.rpc<{deleted: boolean}>('thread/queue/delete', {threadId, queuedSubmissionId}, 5000)
    if (!result.deleted) throw new Error('消息已经被 Codex 取走，无法撤回。')
    // Keep the receipt so a delayed duplicate HTTP request cannot recreate the withdrawn message.
  }

  private acknowledge(threadId: string, request: string, item: Submission): NativeSendReceipt {
    this.receipts().prepare('UPDATE receipts SET submission = ? WHERE thread = ? AND request = ? AND client = ?')
      .run(item.id, threadId, request, item.clientUserMessageId)
    return {codexQueued: {id: item.id, clientUserMessageId: item.clientUserMessageId}}
  }

  // Check before resume as well, since a retry might now be able to start a separate turn.
  async previous(threadId: string, request: string, echoed: (id: string) => Promise<boolean>): Promise<NativeSendReceipt | true | undefined> {
    const record = this.receipts().prepare('SELECT client, submission FROM receipts WHERE thread = ? AND request = ?')
      .get(threadId, request) as RecordId | undefined
    if (!record) return
    if (record.submission) return {codexQueued: {id: record.submission, clientUserMessageId: record.client}}
    const found = (await this.entries(threadId).catch(() => undefined))?.find(item => item.clientUserMessageId === record.client)
    if (found) return this.acknowledge(threadId, request, found)
    if (await echoed(record.client).catch(() => false)) return true
    throw unknownDelivery()
  }

  /** Undefined means queueing was unavailable before a write. Never fall through after a possibly accepted write. */
  async add(threadId: string, request: string, text: string, checkSettings: () => Promise<void>, images?: string[]): Promise<NativeSendReceipt | undefined> {
    const pending = await this.entries(threadId)
    if (!pending) return
    const client = z.uuid().safeParse(request).data ?? randomUUID()
    // A matching client ID without a local receipt does not establish ownership.
    if (pending.some(item => item.clientUserMessageId === client)) {
      throw new Error('同一消息标识已在 Codex 队列中，请在原客户端核对。')
    }
    await checkSettings()
    const db = this.receipts()
    const inserted = db.prepare('INSERT OR IGNORE INTO receipts (thread,request,client,created) VALUES (?,?,?,?)')
      .run(threadId, request, client, Date.now())
    if (!inserted.changes) throw unknownDelivery()
    try {
      const res = await this.rpc<{queuedSubmission: Submission}>('thread/queue/add', {
        threadId, clientUserMessageId: client, input: codexInput(text, images),
      }, 8000)
      if (res?.queuedSubmission?.clientUserMessageId === client && res.queuedSubmission.id) {
        return this.acknowledge(threadId, request, res.queuedSubmission)
      }
    } catch (error) {
      if (unsupported(error) || (error as {notSent?: boolean})?.notSent || (error as {code?: number})?.code === -32602) {
        db.prepare('DELETE FROM receipts WHERE thread = ? AND request = ? AND submission IS NULL').run(threadId, request)
        if (unsupported(error)) { this.unavailable = true; return }
        throw error
      }
    }
    // The response may have been lost after Codex committed. Reconcile by ID, without a second add.
    const item = (await this.entries(threadId).catch(() => undefined))?.find(row => row.clientUserMessageId === client)
    if (item) return this.acknowledge(threadId, request, item)
    throw unknownDelivery()
  }
}
