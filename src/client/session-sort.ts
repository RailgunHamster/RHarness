import type { NativeSession } from '../app/federation-types.ts'

const orders = [
  ['default', '默认顺序', 'Default', '排序', 'Sort'],
  ['runningFirst', '运行中优先', 'Running first', '运行中', 'Running'],
  ['titleAsc', '名称 A → Z', 'Name A → Z', '名称 ↑', 'Name ↑'],
  ['titleDesc', '名称 Z → A', 'Name Z → A', '名称 ↓', 'Name ↓'],
  ['projectAsc', '项目 A → Z', 'Project A → Z', '项目 ↑', 'Project ↑'],
  ['projectDesc', '项目 Z → A', 'Project Z → A', '项目 ↓', 'Project ↓'],
  ['updatedDesc', '最近更新', 'Recently updated', '更新 ↓', 'Updated ↓'],
  ['updatedAsc', '最早更新', 'Least recently updated', '更新 ↑', 'Updated ↑'],
  ['createdDesc', '创建时间（最新优先）', 'Newest created', '创建 ↓', 'Created ↓'],
  ['createdAsc', '创建时间（最早优先）', 'Oldest created', '创建 ↑', 'Created ↑'],
  ['deviceAsc', '设备 A → Z', 'Device A → Z', '设备 ↑', 'Device ↑'],
  ['deviceDesc', '设备 Z → A', 'Device Z → A', '设备 ↓', 'Device ↓'],
  ['runtimeAsc', '平台 A → Z', 'Platform A → Z', '平台 ↑', 'Platform ↑'],
  ['runtimeDesc', '平台 Z → A', 'Platform Z → A', '平台 ↓', 'Platform ↓'],
] as const
export type SessionSort = typeof orders[number][0]

export function sessionSortOptions(zh: boolean, compact = false) {
  return orders.map(([value, cn, en, shortCn, shortEn]) => {
    let label: string = zh ? cn : en
    if (compact && zh && value === 'createdAsc') label = '最早创建'
    if (compact && zh && value === 'createdDesc') label = '最新创建'
    if (compact && !zh && (value.startsWith('updated') || value.startsWith('created'))) label = shortEn
    return {value, label, compact: zh ? shortCn : shortEn}
  })
}

export function projectName(cwd?: string) {
  const path = cwd?.trim().replaceAll('\\', '/') ?? ''
  return path.replace(/\/+$/, '').split('/').at(-1) || (path ? '/' : '')
}

const collators = [new Intl.Collator('en', {numeric:true, sensitivity:'base'}),
  new Intl.Collator('zh-CN', {numeric:true, sensitivity:'base'})] as const

export function sessionComparator(order: SessionSort, zh: boolean) {
  const compare = collators[zh ? 1 : 0].compare
  const direction = order.endsWith('Desc') ? -1 : 1
  const title = (s: NativeSession) => s.title.trim() || s.id
  const projects = new Map<string, string>()
  const project = (cwd = '') => {
    if (!projects.has(cwd)) projects.set(cwd, projectName(cwd))
    return projects.get(cwd)
  }
  const updated = (s: NativeSession) => s.updatedAt || s.createdAt || 0
  const created = (s: NativeSession) => s.createdAt || 0
  // Missing dates and folders stay at the end in either direction.
  const time = (a: number, b: number, sign: number) => a && b ? sign * (a - b) : Number(!!b) - Number(!!a)
  const text = (a?: string, b?: string) => a && b ? direction * compare(a, b) : Number(!!b) - Number(!!a)
  const by = (a: NativeSession, b: NativeSession) => {
    switch (order) {
      case 'runningFirst': return Number(b.running) - Number(a.running)
      case 'titleAsc': case 'titleDesc': return text(title(a), title(b))
      case 'projectAsc': case 'projectDesc': return text(project(a.cwd), project(b.cwd))
      case 'updatedAsc': case 'updatedDesc': return time(updated(a), updated(b), direction)
      case 'createdAsc': case 'createdDesc': return time(created(a), created(b), direction)
      case 'deviceAsc': case 'deviceDesc': return text(a.deviceName || a.deviceId, b.deviceName || b.deviceId)
      case 'runtimeAsc': case 'runtimeDesc': return text(a.runtime ?? 'dsh', b.runtime ?? 'dsh')
      default: return 0
    }
  }
  return (a: NativeSession, b: NativeSession) => order === 'default' ? 0 :
    by(a, b) || time(updated(a), updated(b), -1) || compare(title(a), title(b)) || compare(a.id, b.id)
}
