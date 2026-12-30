import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DesktopStatus, NativeSession } from './federation-types.ts'

// The installer and the desktop own this connection. Return only coarse
// health flags. Never put the local endpoint, config or last error on the wire.
export async function codexBridgeStatus(folder = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'RHarness', 'CodexBridge') : ''): Promise<DesktopStatus> {
  if (!folder) return {state:'unsupported'}
  const path = join(folder,'bridge.json')
  if (!existsSync(path)) return {state:existsSync(folder) ? 'conflict' : 'missing'}
  try {
    const cfg = JSON.parse(await readFile(path,'utf8'))
    if (cfg?.service !== 'RHarness.CodexBridge' || !Number.isInteger(cfg.port) || cfg.port < 1024 || cfg.port > 65535 ||
        typeof cfg.path !== 'string' || !/^\/[0-9a-f]{64}$/.test(cfg.path)) return {state:'conflict'}
    const result = await fetch('http://127.0.0.1:' + cfg.port + cfg.path + '/health', {
      redirect:'error', signal:AbortSignal.timeout(900),
    }).catch(() => undefined)
    if (!result?.ok) return {state:'offline'}
    const status = await result.json() as {service?: string; connected?: number}
    if (status?.service !== cfg.service || !Number.isSafeInteger(status.connected)) return {state:'conflict'}
    return {state:status.connected! > 0 ? 'connected' : 'waiting'}
  } catch { return {state:'conflict'} }
}

export function grokBridgeStatus(sessions: NativeSession[], home = homedir(), windows = process.platform === 'win32'): DesktopStatus {
  if (!windows) return {state:'unsupported'}
  if (!existsSync(join(home,'.rharness-grok-bridge.enabled'))) return {state:'disabled'}
  const visible = sessions.filter(s => s.grokDesktop)
  if (!visible.length) return {state:'waiting'}
  return {state:'connected', visible:visible.length, send:visible.some(s => s.capabilities?.send),
    steer:visible.some(s => s.capabilities?.steer), cancel:visible.some(s => s.capabilities?.cancel)}
}
