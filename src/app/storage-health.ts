import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { loadPrivatePack } from './private-pack.ts'

const exec = promisify(execFile)
const number = z.number().finite()
export const diskSchema = z.object({
  id: z.string(), slot: z.string(), model: z.string(), observed: z.string().optional(), state: z.enum(['awake', 'standby', 'unavailable']),
  temperature: number.optional(), passed: z.boolean().optional(), counters: z.record(z.string(), number),
  test: z.string().optional(), testPassed: z.boolean().optional(), testHours: number.optional(), remaining: number.optional(),
  requested: z.object({ type:z.enum(['short','long']), startedAt:z.string(), state:z.enum(['started','running','passed','failed','check-log']) }).optional(),
  warning: number.optional(), critical: number.optional(), error: z.string().optional(),
})
export type Disk = z.infer<typeof diskSchema>
const pool = z.object({ name: z.string(), status: z.string(), layout: z.string().optional() })
export const snapshotSchema = z.object({
  at: z.iso.datetime(), disks: z.array(diskSchema), pools: z.array(pool), volumes: z.array(z.object({ name: z.string(), free: number, total: number })),
  notes: z.array(z.string()),
})
export type Snapshot = z.infer<typeof snapshotSchema>
type Device = { slot: string; type: string; warning?: number; critical?: number }
const bin = process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'smartmontools', 'bin') : '/usr/sbin'
const smart = join(bin, process.platform === 'win32' ? 'smartctl.exe' : 'smartctl')
const config = process.platform === 'win32' ? join(bin, 'smartd.conf') : '/etc/smartd.conf'
export const hasSmartConfig = () => existsSync(smart) && existsSync(config)

export function parseDevices(text: string): Device[] {
  const result: Device[] = []
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split('#')[0]!.trim().split(/\s+/)
    const slot = fields[0]
    if (!slot || !/^\/dev\/[\w./-]+$/.test(slot) || slot.includes('..') || result.some(x => x.slot === slot)) continue
    const opt = (key: string) => fields.includes(key) ? fields[fields.indexOf(key) + 1] : undefined
    const [, warn, crit] = (opt('-W') ?? '').split(',').map(Number)
    result.push({ slot, type: opt('-d') ?? 'auto', warning: warn || undefined, critical: crit || undefined })
  }
  return result
}
function devices() { return hasSmartConfig() ? parseDevices(readFileSync(config, 'utf8')) : [] }
async function smartJson(device: Device, options: string[]) {
  const args = ['-j', '-d', device.type, '-n', 'standby,3', ...options, device.slot]
  let stdout: string
  try { stdout = (await exec(smart, args, { timeout: 12_000, windowsHide: true, maxBuffer: 2_000_000 })).stdout }
  catch (err) {
    const output = (err as { stdout?: string }).stdout
    if (!output) throw new Error('smartctl unavailable or timed out')
    stdout = output
  }
  return JSON.parse(stdout)
}
const stableId = (serial: string, model: string) => createHash('sha256').update(model + '\0' + serial).digest('hex').slice(0, 24)
export function decodeDisk(d: Device, json: any, at: string, old?: Disk): Disk {
  const base: Disk = { ...d, id: 'slot:' + d.slot, model: d.slot, counters: {}, state: 'unavailable' }
  const code = json.smartctl?.exit_status
  const msg = (json.smartctl?.messages ?? []).map((m: {string?: string}) => m.string).join(' ')
  if (code === 3 && /standby|sleep/i.test(msg + ' ' + json.power_mode)) return { ...base, ...old, state: 'standby', error: undefined }
  if (typeof code !== 'number' || (code & 3) || !json.serial_number) return { ...base, ...old, state: 'unavailable', error: msg.slice(0, 240) || 'SMART identity unavailable' }
  const model = json.model_name ?? json.product ?? d.slot
  const disk: Disk = { ...base, id: stableId(json.serial_number, model), model, observed: at, state: 'awake',
    temperature: json.temperature?.current, passed: json.smart_status?.passed, ...(code & 4 ? { error: 'Incomplete SMART data' } : {}) }
  for (const a of json.ata_smart_attributes?.table ?? []) {
    if ([5, 196, 197, 198, 199].includes(a.id) && Number.isSafeInteger(a.raw?.value)) disk.counters[a.id] = a.raw.value
  }
  const latest = json.ata_smart_self_test_log?.extended?.table?.[0] ?? json.ata_smart_self_test_log?.standard?.table?.[0]
  disk.test = latest?.status?.string
  disk.testPassed = latest?.status?.passed
  disk.testHours = latest?.lifetime_hours
  const status = json.ata_smart_data?.self_test?.status
  if (typeof status?.remaining_percent === 'number' && ((status.value >> 4) === 15)) disk.remaining = status.remaining_percent
  return disk
}
const windowsStorage = `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$p=@(Get-StoragePool -IsPrimordial $false | ForEach-Object {@{name=$_.FriendlyName;status=[string]$_.HealthStatus;layout='Pool'}})
$p+=@(Get-VirtualDisk | ForEach-Object {@{name=$_.FriendlyName;status=[string]$_.HealthStatus;layout=[string]$_.ResiliencySettingName}})
$v=@(Get-Volume | Where-Object {$_.DriveLetter -and $_.DriveType -eq 'Fixed'} | ForEach-Object {@{name=([string]$_.DriveLetter+':');free=$_.SizeRemaining;total=$_.Size}})
@{pools=$p;volumes=$v}|ConvertTo-Json -Depth 4 -Compress`
export async function collectStorage(previous?: Snapshot): Promise<Snapshot> {
  const at = new Date().toISOString(), result: Snapshot = { at, disks: [], pools: [], volumes: [], notes: [] }
  const policy = loadPrivatePack()?.manifest.storageHealth
  const configured = devices().map(d => ({...d, warning: policy?.warningTemperatureC ?? d.warning, critical:policy?.criticalTemperatureC ?? d.critical}))
  if (!configured.length) result.notes.push('未配置显式 SMART 设备')
  for (const d of configured) {
    const old = previous?.disks.find(x => x.slot === d.slot)
    try { result.disks.push(decodeDisk(d, await smartJson(d, ['-a']), at, old)) }
    catch { result.disks.push({ id: 'slot:' + d.slot, model: d.slot, counters: {}, ...old, slot: d.slot, state: 'unavailable', error: 'SMART 读取失败' }) }
  }
  try {
    if (process.platform === 'win32') {
      const raw = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsStorage], { windowsHide: true, timeout: 25_000 })
      const data = snapshotSchema.pick({ pools: true, volumes: true }).parse(JSON.parse(raw.stdout))
      Object.assign(result, data)
    } else {
      const { statfs } = await import('node:fs/promises')
      const fs = await statfs('/')
      result.volumes.push({ name: '/', free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize })
    }
  } catch { result.notes.push('存储池或卷信息不可用') }
  return result
}
export async function startSelfTest(id: string, type: 'short' | 'long', snapshot?: Snapshot) {
  const disk = snapshot?.disks.find(d => d.id === id)
  const device = devices().find(d => d.slot === disk?.slot)
  if (!device) throw new Error('请先刷新，确认设备仍在监控列表中')
  const current = decodeDisk(device, await smartJson(device, ['-a']), new Date().toISOString())
  if (current.state !== 'awake' || current.id !== id) throw new Error('设备待机、无法识别或已更换')
  if (current.remaining !== undefined) throw new Error('该盘已有自检在运行')
  const reply = await smartJson(device, ['-t', type])
  if (typeof reply.smartctl?.exit_status !== 'number' || (reply.smartctl.exit_status & 7)) throw new Error('硬盘未接受自检')
  return { state: 'started', device: id, type, startedAt: new Date().toISOString() }
}
