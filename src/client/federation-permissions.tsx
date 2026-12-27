import { useState } from 'react'
import type { CreationPermissions } from '../app/federation-permissions.ts'
import type { CodexApproval, NativePermissions, PermissionPreset, RuntimeId } from '../app/federation-types.ts'
import { Button, Icon, Modal, Switch } from './controls.tsx'
import { SelectMenu, type SelectMenuOption } from './select-menu.tsx'

export function permissionLabel(runtime: RuntimeId, value: CreationPermissions, zh: boolean, presets?: PermissionPreset[]) {
  const fallback = zh ? '未提供权限信息' : 'Permissions unavailable'
  switch (runtime) {
    case 'dsh': return presets?.find(p => p.value === value.dshPreset)?.name ??
      (value.dshPreset === 'custom' ? (zh ? '自定义' : 'Custom') : value.dshPreset || fallback)
    case 'codex': {
      const sandbox = value.sandbox && {
        'read-only': zh ? '只读' : 'Read only',
        'workspace-write': zh ? '工作区写入' : 'Workspace write',
        'danger-full-access': zh ? '完全访问' : 'Full access',
      }[value.sandbox]
      const reviewer = value.approvalPolicy !== 'never' && value.approvalsReviewer &&
        (value.approvalsReviewer === 'auto_review' ? (zh ? '自动审查' : 'Auto review') : (zh ? '人工审批' : 'Manual'))
      const policy = zh && value.approvalPolicy
        ? { 'on-request': '按需确认', never: '不请求审批', untrusted: '非信任命令确认' }[value.approvalPolicy]
        : value.approvalPolicy
      return [sandbox, policy, reviewer].filter(Boolean).join(' · ') || fallback
    }
    case 'antigravity': {
      const mode = value.agyMode && value.agyMode !== 'default' ? value.agyMode === 'turbo' ? 'Turbo' : value.agyMode : fallback
      return value.agySandbox ? mode + (zh ? ' · 沙箱' : ' · Sandbox') : mode
    }
    case 'cursor': return [value.cursorMode === 'agent' ? 'Agent · Force' : value.cursorMode === 'auto-review'
      ? 'Smart Auto' : value.cursorMode === 'normal' ? 'Agent' : value.cursorMode || fallback,
      value.cursorSandbox === 'enabled' && (zh ? '沙箱' : 'Sandbox')].filter(Boolean).join(' · ')
    case 'claude': return value.permissionMode || fallback
    default: return fallback
  }
}

function elevated(v: CreationPermissions) {
  return v.agyMode === 'turbo' || v.sandbox === 'danger-full-access' || v.permissionMode === 'bypassPermissions'
    || v.dshPreset === 'danger-full-access' || v.cursorMode === 'agent' || v.cursorSandbox === 'disabled'
    || v.cursorTrust || v.cursorApproveMcps
}

export function PermissionFields({ runtime, value: v, onChange, zh, presets, supportsCursorSandbox, editing = false }: {
  runtime: RuntimeId
  value: CreationPermissions
  onChange: (v: CreationPermissions) => void
  zh: boolean
  presets?: PermissionPreset[]
  supportsCursorSandbox?: boolean
  editing?: boolean
}) {
  function menu(key: Exclude<keyof CreationPermissions, 'agySandbox' | 'cursorTrust' | 'cursorApproveMcps'>, aria: string, title: string, options: SelectMenuOption[]) {
    const value = v[key] ?? ''
    const choices = [...options]
    if (!editing || key === 'cursorSandbox' || !value || !choices.some(o => o.value === value)) {
      choices.unshift({ value: '', label: zh ? '沿用原生默认设置' : 'Inherit runtime default' })
      if (value && !options.some(o => o.value === value)) choices.unshift({ value, label: permissionLabel(runtime, v, zh, presets) })
    }
    return <div className="rf-field"><span>{title}</span>
      <SelectMenu ariaLabel={aria} value={value} options={choices}
        onChange={next => onChange({ ...v, ...(key === 'cursorMode' ? { cursorTrust: !!v.cursorTrust } : {}), [key]: next || undefined })} />
    </div>
  }
  if (runtime === 'chatgpt') return null
  if (runtime === 'dsh' && !presets?.length) return null
  const description = presets?.find(p => p.value === v.dshPreset)?.description
  return <div className="rf-permission-fields">
    {runtime === 'codex' && <>
      <div className="rf-chips">
        <Button size="sm" variant="outline" onClick={() => onChange({ ...v, sandbox: 'read-only', approvalPolicy: 'never' })}>{zh ? '只读' : 'Read only'}</Button>
        <Button size="sm" variant="outline" onClick={() => onChange({ ...v, sandbox: 'workspace-write', approvalPolicy: 'on-request' })}>{zh ? '工作区写入' : 'Workspace write'}</Button>
        <Button size="sm" variant="outline" onClick={() => onChange({ ...v, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' })}>{zh ? '自动审查' : 'Auto review'}</Button>
        <Button size="sm" variant="outline" onClick={() => onChange({ ...v, sandbox: 'danger-full-access', approvalPolicy: 'never' })}>{zh ? '完全访问' : 'Full access'}</Button>
      </div>
      <div className="rf-limits-grid">
        {menu('approvalPolicy', 'codex-approval-policy', zh ? 'Codex 审批策略 (approvalPolicy)' : 'Codex approvalPolicy', [
          { value: 'on-request', label: zh ? 'on-request（按需确认）' : 'on-request' },
          { value: 'untrusted', label: zh ? 'untrusted（非信任命令确认）' : 'untrusted' },
          { value: 'never', label: zh ? 'never（不请求审批）' : 'never' },
        ])}
        {menu('sandbox', 'codex-sandbox', zh ? 'Codex 沙箱权限 (sandbox)' : 'Codex sandbox', [
          { value: 'read-only', label: zh ? 'read-only（只读）' : 'read-only' },
          { value: 'workspace-write', label: zh ? 'workspace-write（工作区可写）' : 'workspace-write' },
          { value: 'danger-full-access', label: zh ? 'danger-full-access（完全访问）' : 'danger-full-access' },
        ])}
      </div>
      {v.approvalPolicy !== 'never' && menu('approvalsReviewer', 'codex-approvals-reviewer', zh ? '审批方式' : 'Approvals reviewer', [
        { value: 'user', label: zh ? '人工审批 · 由我确认' : 'Manual approval' },
        { value: 'auto_review', label: zh ? '自动审查 · 由 Codex 评估风险' : 'Codex auto review' },
      ])}
      {editing && (!v.sandbox || !v.approvalPolicy) && <small>{zh ? '请选择预设，或分别指定审批策略和沙箱。' : 'Choose a preset or specify both policy and sandbox.'}</small>}
    </>}
    {runtime === 'antigravity' && <>
      {menu('agyMode', 'antigravity-mode', zh ? 'Antigravity 权限模式' : 'Antigravity permissions', [
        ...(editing ? [{ value: 'default', label: zh ? '跟随 agy 设置' : 'Use agy settings' }] : []),
        { value: 'plan', label: zh ? 'Plan · 规划' : 'Plan' },
        { value: 'accept-edits', label: zh ? 'Accept edits · 自动接受编辑' : 'Accept edits' },
        { value: 'auto', label: zh ? 'Auto · 自动模式' : 'Auto' },
        { value: 'turbo', label: zh ? 'Turbo · 跳过权限询问' : 'Turbo · Skip permission prompts' },
      ])}
      <div className="rf-row"><span>{zh ? '启用沙箱 (--sandbox)' : 'Enable sandbox (--sandbox)'}</span>
        <Switch label="antigravity-sandbox" checked={!!v.agySandbox} onChange={agySandbox => onChange({ ...v, agySandbox })} />
      </div>
    </>}
    {runtime === 'claude' && menu('permissionMode', 'claude-permission-mode', zh ? 'Claude Code 权限模式 (--permission-mode)' : 'Claude permissionMode', [
      { value: 'default', label: zh ? 'default（标准交互）' : 'default' },
      { value: 'acceptEdits', label: zh ? 'acceptEdits（自动允许文件编辑）' : 'acceptEdits' },
      { value: 'plan', label: zh ? 'plan（只读规划）' : 'plan' },
      { value: 'auto', label: zh ? 'auto（自动审查）' : 'auto' },
      { value: 'dontAsk', label: zh ? 'dontAsk（拒绝需确认的操作）' : 'dontAsk' },
      { value: 'bypassPermissions', label: zh ? 'bypassPermissions（跳过权限检查）' : 'bypassPermissions' },
    ])}
    {runtime === 'cursor' && menu('cursorMode', 'cursor-mode', zh ? 'Cursor 执行模式' : 'Cursor mode', [
      { value: 'normal', label: zh ? 'Agent · 按原生权限执行' : 'Agent · Native permissions' },
      { value: 'auto-review', label: zh ? 'Smart Auto · 自动审查' : 'Smart Auto' },
      { value: 'plan', label: zh ? 'Plan · 只读规划' : 'Plan' },
      { value: 'ask', label: zh ? 'Ask · 只读问答' : 'Ask' },
      { value: 'agent', label: 'Run Everything (--force / --yolo)' },
    ])}
    {runtime === 'cursor' && <>
      {menu('cursorSandbox', 'cursor-sandbox', zh ? 'Cursor 沙箱' : 'Cursor sandbox', [
        ...(supportsCursorSandbox === false ? [] : [{ value: 'enabled', label: zh ? '启用沙箱' : 'Enabled' }]),
        { value: 'disabled', label: zh ? '关闭沙箱' : 'Disabled' },
      ])}
      {supportsCursorSandbox === false && <small>{zh ? '此节点的 Cursor CLI 不支持启用沙箱。' : 'This node cannot enable the Cursor CLI sandbox.'}</small>}
      <div className="rf-row"><span>{zh ? '信任当前工作区 (--trust)' : 'Trust workspace (--trust)'}</span>
        <Switch label="cursor-trust" checked={v.cursorTrust ?? v.cursorMode === 'agent'} onChange={cursorTrust => onChange({ ...v, cursorTrust })} />
      </div>
      <div className="rf-row"><span>{zh ? '自动批准所有 MCP 服务器' : 'Approve all MCP servers'}</span>
        <Switch label="cursor-approve-mcps" checked={!!v.cursorApproveMcps} onChange={cursorApproveMcps => onChange({ ...v, cursorApproveMcps })} />
      </div>
    </>}
    {runtime === 'dsh' && menu('dshPreset', 'dsh-permission-preset', zh ? 'DSH 权限预设' : 'DSH permission preset',
      (presets ?? []).map(p => ({ value: p.value, label: p.name, title: p.description })))}
    {description && <small>{description}</small>}
    {elevated(v) && <div className="rf-banner" role="note"><Icon name="shield" size={16} />
      {v.agyMode === 'turbo'
        ? (zh ? 'Turbo 会自动批准所有工具调用（--dangerously-skip-permissions）。' : 'Turbo approves all tool calls (--dangerously-skip-permissions).')
        : (zh ? '此模式会放宽沙箱或审批限制，仅用于可信任务。' : 'This relaxes sandbox or approval restrictions. Use only for trusted tasks.')}
    </div>}
  </div>
}

export function CodexApprovalControl({ request, zh, disabled, answer, failure }: {
  request: CodexApproval
  zh: boolean
  disabled: boolean
  answer: (accept: boolean) => Promise<boolean>
  failure?: string
}) {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const title = {
    command: zh ? '审批命令' : 'Review command',
    files: zh ? '审批文件修改' : 'Review file changes',
    permissions: zh ? '审批本轮权限' : 'Review turn permissions',
  }[request.kind]
  async function decide(accept: boolean) {
    setFailed(false)
    if (await answer(accept)) setOpen(false)
    else setFailed(true)
  }
  return <>
    <Button variant="primary" size="sm" type="button" onClick={() => setOpen(true)} disabled={disabled}>{title}</Button>
    <Modal open={open} className="rf-dialog" title={title} closeLabel={zh ? '关闭' : 'Close'} onClose={() => setOpen(false)}
      description={zh ? '以下为 Codex 发来的请求。核对范围后再批准。' : 'Review the requested scope before approving.'}
      footer={<>
        <Button disabled={disabled} onClick={() => void decide(false)}>{zh ? '拒绝' : 'Decline'}</Button>
        <Button variant="primary" disabled={disabled} onClick={() => void decide(true)}>
          {request.kind === 'permissions' ? (zh ? '允许本轮' : 'Allow this turn') : (zh ? '允许一次' : 'Allow once')}
        </Button>
      </>}>
      <pre className="rf-approval-details">{request.details}</pre>
      {failed && <p role="alert">{failure || (zh ? '审批失败' : 'Could not answer request')}</p>}
    </Modal>
  </>
}

export function SessionPermissionControl({ current, next, unreported, presets, supportsCursorSandbox, disabled, zh, apply, failure }: {
  current: NativePermissions
  next?: NativePermissions
  unreported?: boolean
  presets?: PermissionPreset[]
  supportsCursorSandbox?: boolean
  disabled: boolean
  zh: boolean
  apply: (settings: NativePermissions) => Promise<boolean>
  failure?: string
}) {
  const [draft, setDraft] = useState<CreationPermissions>()
  const [failed, setFailed] = useState(false)
  const { runtime } = current
  const title = zh ? '会话权限' : 'Session permissions'
  const label = unreported ? (zh ? '未提供权限信息' : 'Permissions unavailable') : permissionLabel(runtime, current, zh, presets)
  const nextLabel = next && permissionLabel(runtime, next, zh, presets)
  const valid = draft && (runtime !== 'codex' || (draft.sandbox && draft.approvalPolicy)) &&
    (runtime !== 'dsh' || presets?.some(p => p.value === draft.dshPreset))
  async function save() {
    if (disabled || !valid) return
    setFailed(false)
    if (await apply({ ...draft, runtime } as NativePermissions)) setDraft(undefined)
    else setFailed(true)
  }
  return <>
    <button type="button" className="rf-team-toggle rf-permission-toggle" data-elevated={elevated(current)}
      aria-label={title} aria-haspopup="dialog" title={title + ' · ' + label} disabled={disabled}
      onClick={() => { setDraft(next ?? current); setFailed(false) }}>
      <Icon name="shield" size={14} /><span>{label}</span>
      {nextLabel && <span>{zh ? '下轮 · ' : 'Next · '}{nextLabel}</span>}
    </button>
    {draft && <Modal open title={title} closeLabel={zh ? '关闭' : 'Close'} className="rf-dialog"
      onClose={() => setDraft(undefined)}
      description={runtime === 'dsh' ? (zh ? '直接修改当前 DSH 会话的原生权限预设。' : 'Updates this DSH session directly.')
        : (zh ? '仅对当前会话生效。从 RHarness 发起的下一轮开始使用，正在执行的任务保持原权限。' : 'Applies to the next RHarness turn in this chat. Running tasks keep their permissions.')}
      footer={<>
        <Button onClick={() => setDraft(undefined)}>{zh ? '取消' : 'Cancel'}</Button>
        <Button variant="primary" disabled={disabled || !valid} onClick={() => void save()}>{zh ? '应用权限' : 'Apply permissions'}</Button>
      </>}>
      {nextLabel && <small>{zh ? '当前 · ' : 'Current · '}{label}</small>}
      <PermissionFields editing supportsCursorSandbox={supportsCursorSandbox} runtime={runtime} zh={zh} presets={presets} value={draft} onChange={setDraft} />
      {failed && <p role="alert">{failure || (zh ? '无法更新会话权限' : 'Failed to update permissions')}</p>}
    </Modal>}
  </>
}
