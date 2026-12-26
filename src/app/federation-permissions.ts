import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { NativeCreation, RuntimeId } from './federation-types.ts'

// Only named native options cross the web/peer boundary, never arbitrary command-line flags.
export const permissionFields = {
  approvalPolicy: z.enum(['untrusted', 'on-request', 'never']).optional(),
  approvalsReviewer: z.enum(['user', 'auto_review']).optional(),
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']).optional(),
  cursorMode: z.enum(['agent', 'plan', 'ask', 'normal', 'auto-review']).optional(),
  cursorSandbox: z.enum(['enabled', 'disabled']).optional(),
  cursorTrust: z.boolean().optional(),
  cursorApproveMcps: z.boolean().optional(),
  agyMode: z.enum(['default', 'auto', 'accept-edits', 'plan', 'turbo']).optional(),
  agySandbox: z.boolean().optional(),
  dshPreset: z.string().trim().min(1).max(128).optional(),
}

export const permissionsSchema = z.discriminatedUnion('runtime', [
  z.object({ runtime: z.literal('dsh'), dshPreset: permissionFields.dshPreset.unwrap() }).strict(),
  z.object({ runtime: z.literal('antigravity'), agyMode: permissionFields.agyMode.unwrap(), agySandbox: z.boolean() }).strict(),
  z.object({ runtime: z.literal('codex'), approvalPolicy: permissionFields.approvalPolicy, approvalsReviewer: permissionFields.approvalsReviewer, sandbox: permissionFields.sandbox }).strict(),
  z.object({ runtime: z.literal('claude'), permissionMode: permissionFields.permissionMode.unwrap() }).strict(),
  z.object({
    runtime: z.literal('cursor'), cursorMode: permissionFields.cursorMode.unwrap(),
    cursorSandbox: permissionFields.cursorSandbox, cursorTrust: permissionFields.cursorTrust,
    cursorApproveMcps: permissionFields.cursorApproveMcps,
  }).strict(),
])

export type NativePermissions = z.infer<typeof permissionsSchema>
export type CreationPermissions = z.infer<z.ZodObject<typeof permissionFields>>

export function initialPermissions(runtime: RuntimeId, options: NativeCreation = {}): NativePermissions | undefined {
  switch (runtime) {
    case 'antigravity': return { runtime, agyMode: options.agyMode ?? 'default', agySandbox: options.agySandbox ?? false }
    case 'codex': return { runtime, approvalPolicy: options.approvalPolicy, approvalsReviewer: options.approvalsReviewer, sandbox: options.sandbox }
    case 'claude': return { runtime, permissionMode: options.permissionMode ?? 'default' }
    case 'cursor': return {
      runtime, cursorMode: options.cursorMode ?? 'normal', cursorSandbox: options.cursorSandbox,
      cursorTrust: options.cursorTrust ?? false, cursorApproveMcps: options.cursorApproveMcps ?? false,
    }
  }
}

/** Overrides live on the device running the CLI. DSH stores its presets in its own Session. */
export class SessionPermissions {
  private readonly db: DatabaseSync
  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true })
    this.db = new DatabaseSync(join(stateDir, 'federation-permissions.sqlite'))
    this.db.exec('CREATE TABLE IF NOT EXISTS overrides (runtime TEXT, session TEXT, settings TEXT NOT NULL, PRIMARY KEY(runtime,session))')
  }
  get(runtime: RuntimeId, id: string) {
    const row = this.db.prepare('SELECT settings FROM overrides WHERE runtime=? AND session=?').get(runtime, id)
    if (!row) return undefined
    const value = permissionsSchema.parse(JSON.parse(String(row.settings)))
    if (value.runtime !== runtime) throw new Error('会话权限与平台不匹配')
    return value
  }
  set(id: string, value: NativePermissions) {
    this.db.prepare('INSERT OR REPLACE INTO overrides VALUES (?,?,?)').run(value.runtime, id, JSON.stringify(value))
  }
  delete(runtime: RuntimeId, id: string) {
    this.db.prepare('DELETE FROM overrides WHERE runtime=? AND session=?').run(runtime, id)
  }
  close() { if (this.db.isOpen) this.db.close() }
}

export function agyPermissionArgs(value?: NativePermissions): string[] {
  if (value?.runtime !== 'antigravity') return []
  const args = value.agyMode === 'turbo' ? ['--dangerously-skip-permissions']
    : value.agyMode === 'default' ? [] : ['--mode', value.agyMode]
  if (value.agySandbox) args.push('--sandbox')
  return args
}

export function cursorPermissionArgs(value: Extract<NativePermissions, { runtime: 'cursor' }>): string[] {
  const mode = value.cursorMode
  const args = mode === 'ask' || mode === 'plan' ? ['--mode', mode]
    : mode === 'agent' ? ['--force'] : mode === 'auto-review' ? ['--auto-review'] : []
  if (value.cursorSandbox) args.push('--sandbox', value.cursorSandbox)
  if (value.cursorTrust ?? mode === 'agent') args.push('--trust')
  if (value.cursorApproveMcps) args.push('--approve-mcps')
  return args
}

export function codexPermissionParams(value?: NativePermissions) {
  if (value?.runtime !== 'codex') return {}
  const types = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }
  return {
    ...(value.approvalPolicy ? { approvalPolicy: value.approvalPolicy } : {}),
    ...(value.approvalsReviewer ? { approvalsReviewer: value.approvalsReviewer } : {}),
    ...(value.sandbox ? { sandboxPolicy: { type: types[value.sandbox] } } : {}),
  }
}
