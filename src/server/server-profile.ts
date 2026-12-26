import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isDataCenterNode } from '../app/device-group.ts'

const optional = ['assistant', 'discovery', 'storage', 'toolkit', 'siyuan', 'browser'] as const
const config = z.object({
  preset: z.enum(['auto', 'full', 'custom', 'worker']).default('auto'),
  include: z.array(z.enum(optional)).optional(),
}).strict()
export type NodeSelection = z.input<typeof config>
export type ModuleId = typeof optional[number] | 'coordinator' | 'team-web' | 'http' | 'cluster' | 'execution' | 'workspace'
export interface ServerProfile {
  preset: 'full' | 'custom' | 'worker' | 'rteam'
  source: 'default' | 'roles' | 'file' | 'override' | 'distribution' | 'hub'
  modules: readonly ModuleId[]
}

const shared: ModuleId[] = ['coordinator', 'team-web', 'http']
export function teamProfile(): ServerProfile {
  return { preset: 'rteam', source: 'distribution', modules: [...shared] }
}

/** Local startup policy. Only signed group membership supplies automatic worker roles. */
export function serverProfile(stateDir: string, tags: readonly string[], selection?: NodeSelection, hub = false): ServerProfile {
  const path = join(stateDir, 'server-profile.json')
  const file = existsSync(path)
  const specified = selection ?? (file ? JSON.parse(readFileSync(path, 'utf8')) : {})
  const requested = config.parse(specified)
  let source: ServerProfile['source'] = selection ? 'override' : file ? 'file' : 'default'
  let preset = requested.preset
  if (hub || isDataCenterNode(tags)) {
    preset = 'full'
    source = 'hub'
  } else if (preset === 'auto') {
    if (tags.includes('workstation')) preset = 'custom'
    else if (tags.includes('worker') || (tags.includes('cloud') && tags.includes('rhtoolkit'))) preset = 'worker'
    else preset = 'full'
    if (tags.length) source = 'roles'
  }
  const modules: ModuleId[] = [...shared, 'cluster', 'execution']
  if (preset !== 'worker') modules.push('workspace')
  const defaults = preset === 'worker'
    ? optional.filter(id => id === 'storage' || tags.includes(id === 'toolkit' ? 'rhtoolkit' : id === 'discovery' ? '主动发现' : id))
    : optional
  const chosen = preset === 'full' ? optional : requested.include ?? defaults
  if (preset === 'worker' && chosen.includes('assistant')) throw Error('The assistant requires a workspace profile')
  modules.push(...new Set(chosen))
  return { preset, source, modules }
}

const featureOf: Record<string, ModuleId> = {
  'dsh-claw-assistant': 'assistant', 'dsh-assistant-persona': 'assistant', 'dsh-personal-skills': 'assistant',
  'dsh-clawfeed': 'assistant', 'dsh-memory': 'assistant', 'dsh-self-improving': 'assistant',
  'dsh-lossless-context': 'assistant', 'dsh-rhtoolkit': 'toolkit', 'dsh-browser-bridge': 'browser',
  'dsh-storage-health': 'storage', 'dsh-federation': 'coordinator',
}

export function unavailablePlugins(profile: ServerProfile) {
  return Object.keys(featureOf).filter(key => !profile.modules.includes(featureOf[key]!))
}

/** Unmounted applications do not expose handlers even when a client supplies a direct URL. */
export function acceptsRoute(profile: ServerProfile, sub: string) {
  const name = sub.split('/')[0]!
  const feature: Record<string, ModuleId> = {
    assistant: 'assistant', clawfeed: 'assistant', memories: 'assistant', 'personal-notices': 'assistant',
    'personal-skills': 'assistant', browser: 'browser', discovery: 'discovery', storage: 'storage',
    rhtoolkit: 'toolkit', siyuan: 'siyuan', network: 'cluster', 'device-group': 'cluster', nodes: 'cluster',
    'cluster-update': 'cluster', config: 'cluster', 'worker-node': 'execution', 'model-profiles': 'execution',
    markdown: 'team-web', federation: 'coordinator', mcp: 'coordinator',
  }
  if (Object.hasOwn(feature, name)) return profile.modules.includes(feature[name]!)
  return profile.modules.includes('workspace')
}
