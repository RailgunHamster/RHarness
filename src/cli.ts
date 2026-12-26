#!/usr/bin/env node
/**
 * RHarness CLI (`rharness`) — Layered Configuration & Backup Management.
 *
 * Usage:
 *   rharness config get [path] [--json]
 *   rharness config trace|explain|blame [path] [--only-overridden] [--json]
 *   rharness config diff [path] [--json]
 *   rharness config scopes [--json]
 *   rharness config history [path] [--scope <scope>] [--limit <n>] [--json]
 *   rharness config set <path> <value> [--scope <local|global|cluster|runtime>] [--by <name>] [--note <text>]
 *   rharness config unset <path> [--scope <local|global|cluster|runtime>] [--by <name>] [--note <text>]
 *   rharness config reset --scope <local|global|cluster|runtime> [--by <name>] [--note <text>]
 *   rharness config reload
 *   rharness backup status [--json]
 *   rharness backup now [--no-secrets] [--json]
 *   rharness backup prune [--dry-run] [--json]
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  getDataCenterBackupDir,
  getFreeDiskSpaceMb,
  listDataCenterRollingSnapshots,
  pruneDataCenterRollingSnapshots,
  type BackupPrunePlan,
} from './app/cluster-update-and-backup.ts'
import {
  LayeredConfigManager,
  WRITABLE_CONFIG_SCOPES,
  currentActorName,
  formatConfigValue,
  formatTraceText,
  type ConfigAuditEntry,
  type ConfigFieldTrace,
  type ConfigScopeInfo,
  type WritableConfigScope,
} from './app/layered-config.ts'

export interface CliIo {
  stdout: (line: string) => void
  stderr: (line: string) => void
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
}

const HELP_TEXT = `RHarness CLI — Layered Configuration & Backup Management

Commands:
  codex-desktop                        Launch Codex for Windows with shared live turn control
  config get [path]                    Show effective value for a config path (or full config)
  config trace [path]                  Show full override chain (default -> global -> cluster -> local -> env -> runtime)
  config diff [path]                   Show only fields overridden from built-in defaults
  config scopes                        List all configuration layers, file paths, and warnings
  config history [path]                Show recent config mutation audit trail
  config set <path> <value>            Set a config field in --scope <local|global|cluster|runtime>
  config unset <path>                  Remove an override from --scope <local|global|cluster|runtime>
  config reset --scope <scope>         Clear all overrides in a writable scope
  config reload                        Force a running server to reload JSON config files

  backup status                        Show Data-Center backup directory, snapshots, disk budget, and active policy
  backup now [--no-secrets]            Trigger an immediate manual snapshot on the Data Center
  backup prune [--dry-run]             Apply (or preview with --dry-run) retention pruning rules

  mcp [--token <hex>]                  Run stdio-to-HTTP JSON-RPC bridge for the RHarness Federation MCP Server

Common options:
  --scope <local|global|cluster|runtime>  Target layer for set/unset/reset (default: local)
  --by <actor>                            Actor name recorded in provenance/audit metadata
  --note <text>                           Optional reason/note recorded with the change
  --url <http://host:port>                Running standalone server URL (default: http://127.0.0.1:4318)
  --state-dir <path>                      State directory for offline local config (default: .rharness-dev/superagent)
  --global-config <path>                  Override global config JSON path (~/.rharness/config.json)
  --local-config <path>                   Override local config JSON path (<stateDir>/config.json)
  --offline                               Do not contact a running server; read/write local files directly
  --only-overridden                       (config trace) Only display non-default fields
  --dry-run                               (backup prune) Preview deletions without removing files
  --json                                  Output machine-readable JSON
  -h, --help                              Show this help message
`

function normalizeServerUrl(raw?: string, port?: string): string {
  const candidate = raw?.trim() || process.env.RHARNESS_URL?.trim() || `http://127.0.0.1:${port?.trim() || process.env.DSH_SUPERAGENT_PORT || '4318'}`
  return candidate.replace(/\/+$/, '')
}

async function tryServerJson<T>(
  fetchFn: typeof fetch,
  baseUrl: string,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  timeoutMs = 3000,
): Promise<{ reachable: true; ok: boolean; status: number; data: T & { error?: string } } | { reachable: false; error: string }> {
  try {
    const res = await fetchFn(`${baseUrl}/orchestrator/standalone/${path}`, {
      method,
      headers: {
        'x-orchestrator-request': '1',
        origin: baseUrl,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const data = (await res.json()) as T & { error?: string }
    return { reachable: true, ok: res.ok, status: res.status, data }
  } catch (err) {
    return { reachable: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function formatScopesText(scopes: readonly ConfigScopeInfo[], mode: 'live' | 'offline'): string {
  const lines = [`[source: ${mode === 'live' ? 'running standalone server' : 'offline files + current shell env'}]`]
  for (const s of scopes) {
    const status = s.exists ? `${s.fieldCount} field(s)` : 'empty/missing'
    const rw = s.writable ? 'rw' : 'ro'
    lines.push(`  ${s.scope.padEnd(8)} [${rw}] ${status.padEnd(15)} ${s.location}${s.updatedAt ? `  (mtime: ${s.updatedAt})` : ''}`)
    for (const w of s.warnings ?? []) {
      lines.push(`           ! warning: ${w}`)
    }
  }
  return lines.join('\n')
}

function formatHistoryText(entries: readonly ConfigAuditEntry[], mode: 'live' | 'offline'): string {
  if (entries.length === 0) return `[source: ${mode}]\n(no config history entries)`
  const lines = [`[source: ${mode}]`]
  for (const e of entries) {
    const delta = e.action === 'unset'
      ? `${formatConfigValue(e.oldValue)} -> <unset>`
      : e.action === 'reset'
        ? '<cleared>'
        : `${e.oldValue !== undefined ? `${formatConfigValue(e.oldValue)} -> ` : ''}${formatConfigValue(e.newValue)}`
    lines.push(`  ${e.at}  [${e.scope}] ${e.action.toUpperCase()} ${e.path}: ${delta}  (by ${e.updatedBy} via ${e.via}${e.note ? ` | ${e.note}` : ''})`)
  }
  return lines.join('\n')
}

function formatPrunePlanText(plan: BackupPrunePlan, dryRun: boolean, mode: 'live' | 'offline'): string {
  const lines = [
    `[source: ${mode}] ${dryRun ? 'DRY-RUN PRUNE PREVIEW (no files removed)' : 'PRUNE EXECUTED'}`,
    `  Kept: ${plan.keep.length} snapshot(s) (${Math.round(plan.totalBytesAfter / 1024)} KB), Protected: ${plan.protectedFiles.length}, ${dryRun ? 'Would remove' : 'Removed'}: ${plan.remove.length} snapshot(s) (${Math.round((plan.totalBytesBefore - plan.totalBytesAfter) / 1024)} KB reclaimed)`,
  ]
  if (plan.freeDiskMb !== null) {
    lines.push(`  Free disk space: ${plan.freeDiskMb} MB`)
  }
  for (const item of plan.remove) {
    lines.push(`  - ${item.snapshot.fileName} (${item.snapshot.reason}, ${Math.max(1, Math.round(item.snapshot.sizeBytes / 1024))} KB)  <= ${item.rule}`)
  }
  return lines.join('\n')
}

export async function runRHarnessCli(
  argv: readonly string[],
  io: CliIo = { stdout: s => console.log(s), stderr: s => console.error(s) },
): Promise<number> {
  const env = io.env ?? process.env
  const fetchFn = io.fetchFn ?? fetch

  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        offline: { type: 'boolean' },
        'only-overridden': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'no-secrets': { type: 'boolean' },
        scope: { type: 'string', short: 's' },
        by: { type: 'string' },
        note: { type: 'string' },
        url: { type: 'string', short: 'u' },
        port: { type: 'string', short: 'p' },
        'state-dir': { type: 'string', short: 'd' },
        'global-config': { type: 'string' },
        'local-config': { type: 'string' },
        limit: { type: 'string' },
        token: { type: 'string' },
      },
      strict: false,
    })
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  const pos = parsed.positionals
  const v = parsed.values
  if (v.help || pos.length === 0) {
    io.stdout(HELP_TEXT.trimEnd())
    return 0
  }

  const asJson = v.json === true
  const offline = v.offline === true
  const baseUrl = normalizeServerUrl(typeof v.url === 'string' ? v.url : undefined, typeof v.port === 'string' ? v.port : undefined)
  const stateDir = resolve(typeof v['state-dir'] === 'string' ? v['state-dir'] : (env.DSH_SUPERAGENT_STATE_DIR ?? '.rharness-dev/superagent'))
  const globalConfigPath = typeof v['global-config'] === 'string' ? resolve(v['global-config']) : undefined
  const localConfigPath = typeof v['local-config'] === 'string' ? resolve(v['local-config']) : undefined

  const makeOfflineManager = () => new LayeredConfigManager({
    stateDir,
    ...(globalConfigPath ? { globalConfigPath } : {}),
    ...(localConfigPath ? { localConfigPath } : {}),
    env,
    watchFiles: false,
  })

  const group = pos[0]
  const action = pos[1]

  if (group === 'codex-desktop') {
    const { launchCodexDesktop } = await import('./app/codex-desktop.ts')
    await launchCodexDesktop(undefined, io.stdout)
    return 0
  }

  if (group === 'config') {
    if (!action || action === 'help') {
      io.stdout(HELP_TEXT.trimEnd())
      return 0
    }

    if (action === 'get') {
      const dotPath = pos[2] ?? ''
      if (!offline) {
        const qs = dotPath ? `?path=${encodeURIComponent(dotPath)}` : ''
        const res = await tryServerJson<{ value: unknown; mode: 'live' }>(fetchFn, baseUrl, `config${qs}`, 'GET')
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          io.stdout(asJson ? JSON.stringify(res.data, null, 2) : (typeof res.data.value === 'object' && res.data.value !== null ? JSON.stringify(res.data.value, null, 2) : formatConfigValue(res.data.value)))
          return 0
        }
      }
      try {
        const mgr = makeOfflineManager()
        const value = mgr.get(dotPath)
        io.stdout(asJson
          ? JSON.stringify({ mode: 'offline', path: dotPath || null, value, scopes: mgr.scopes() }, null, 2)
          : (typeof value === 'object' && value !== null ? JSON.stringify(value, null, 2) : formatConfigValue(value)))
        return 0
      } catch (err) {
        io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`)
        return 1
      }
    }

    if (action === 'trace' || action === 'explain' || action === 'blame' || action === 'diff') {
      const dotPath = pos[2] ?? ''
      const onlyOverridden = action === 'diff' || v['only-overridden'] === true
      if (!offline) {
        const qs = new URLSearchParams()
        if (dotPath) qs.set('path', dotPath)
        if (onlyOverridden) qs.set('onlyOverridden', '1')
        const res = await tryServerJson<{ traces: ConfigFieldTrace[]; scopes: ConfigScopeInfo[]; mode: 'live' }>(
          fetchFn,
          baseUrl,
          `config/trace${qs.toString() ? `?${qs.toString()}` : ''}`,
          'GET',
        )
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          io.stdout(asJson ? JSON.stringify(res.data, null, 2) : formatTraceText(res.data.traces, { onlyOverridden, mode: 'live' }))
          return 0
        }
      }
      try {
        const mgr = makeOfflineManager()
        const traces = onlyOverridden ? mgr.diff(dotPath) : mgr.trace(dotPath)
        io.stdout(asJson
          ? JSON.stringify({ mode: 'offline', path: dotPath || null, onlyOverridden, traces, scopes: mgr.scopes() }, null, 2)
          : formatTraceText(traces, { onlyOverridden, mode: 'offline' }))
        return 0
      } catch (err) {
        io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`)
        return 1
      }
    }

    if (action === 'scopes') {
      if (!offline) {
        const res = await tryServerJson<{ scopes: ConfigScopeInfo[]; mode: 'live' }>(fetchFn, baseUrl, 'config/scopes', 'GET')
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          io.stdout(asJson ? JSON.stringify(res.data, null, 2) : formatScopesText(res.data.scopes, 'live'))
          return 0
        }
      }
      const mgr = makeOfflineManager()
      const scopes = mgr.scopes()
      io.stdout(asJson ? JSON.stringify({ mode: 'offline', scopes }, null, 2) : formatScopesText(scopes, 'offline'))
      return 0
    }

    if (action === 'history') {
      const dotPath = pos[2] ?? ''
      const scope = typeof v.scope === 'string' ? v.scope.trim() : ''
      const limit = typeof v.limit === 'string' ? Number(v.limit) : 50
      if (!offline) {
        const qs = new URLSearchParams()
        if (dotPath) qs.set('path', dotPath)
        if (scope) qs.set('scope', scope)
        if (Number.isFinite(limit)) qs.set('limit', String(limit))
        const res = await tryServerJson<{ entries: ConfigAuditEntry[]; mode: 'live' }>(
          fetchFn,
          baseUrl,
          `config/history${qs.toString() ? `?${qs.toString()}` : ''}`,
          'GET',
        )
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          io.stdout(asJson ? JSON.stringify(res.data, null, 2) : formatHistoryText(res.data.entries, 'live'))
          return 0
        }
      }
      const mgr = makeOfflineManager()
      const entries = mgr.history({
        ...(dotPath ? { path: dotPath } : {}),
        ...(scope && (WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scope) ? { scope: scope as WritableConfigScope } : {}),
        limit: Number.isFinite(limit) ? limit : 50,
      })
      io.stdout(asJson ? JSON.stringify({ mode: 'offline', entries }, null, 2) : formatHistoryText(entries, 'offline'))
      return 0
    }

    if (action === 'set') {
      const dotPath = pos[2]
      const rawValue = pos[3]
      if (!dotPath || rawValue === undefined) {
        io.stderr('Usage: rharness config set <path> <value> [--scope local|global|cluster|runtime] [--by name] [--note text]')
        return 1
      }
      const scopeRaw = typeof v.scope === 'string' ? v.scope.trim() : 'local'
      if (!(WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeRaw)) {
        io.stderr(`Error: invalid --scope "${scopeRaw}". Allowed: ${WRITABLE_CONFIG_SCOPES.join(', ')}`)
        return 1
      }
      const scope = scopeRaw as WritableConfigScope
      const updatedBy = typeof v.by === 'string' ? v.by.trim() : currentActorName()
      const note = typeof v.note === 'string' ? v.note.trim() : undefined

      if (!offline) {
        const res = await tryServerJson<{
          ok: boolean
          path: string
          scope: WritableConfigScope
          value: unknown
          trace?: ConfigFieldTrace[]
          traces?: ConfigFieldTrace[]
          shadowedBy?: string
        }>(fetchFn, baseUrl, 'config/set', 'POST', {
          path: dotPath,
          value: rawValue,
          scope,
          updatedBy,
          via: 'cli',
          ...(note ? { note } : {}),
        })
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          if (asJson) {
            io.stdout(JSON.stringify({ mode: 'live', ...res.data }, null, 2))
          } else {
            io.stdout(`Updated ${dotPath} = ${formatConfigValue(res.data.value)} in scope "${scope}" (live).`)
            if (res.data.shadowedBy) {
              io.stdout(`Warning: "${scope}" is currently shadowed by higher-priority scope "${res.data.shadowedBy}".`)
            }
            const t = res.data.traces ?? res.data.trace
            if (t?.length) io.stdout(formatTraceText(t, { mode: 'live' }))
          }
          return 0
        }
        if (scope === 'cluster' || scope === 'runtime') {
          io.stderr(`Error: scope "${scope}" requires a running standalone server at ${baseUrl} (${res.error})`)
          return 1
        }
      } else if (scope === 'cluster' || scope === 'runtime') {
        io.stderr(`Error: scope "${scope}" cannot be modified in --offline mode`)
        return 1
      }

      try {
        const mgr = makeOfflineManager()
        const out = mgr.set(dotPath, rawValue, scope, { updatedBy, via: 'cli', ...(note ? { note } : {}) })
        if (asJson) {
          io.stdout(JSON.stringify({ mode: 'offline', ...out }, null, 2))
        } else {
          io.stdout(`Updated ${dotPath} = ${formatConfigValue(out.value)} in scope "${scope}" (offline).`)
          if (out.shadowedBy) {
            io.stdout(`Warning: "${scope}" is currently shadowed by higher-priority scope "${out.shadowedBy}".`)
          }
          io.stdout(formatTraceText(out.trace, { mode: 'offline' }))
        }
        return 0
      } catch (err) {
        io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`)
        return 1
      }
    }

    if (action === 'unset') {
      const dotPath = pos[2]
      if (!dotPath) {
        io.stderr('Usage: rharness config unset <path> [--scope local|global|cluster|runtime]')
        return 1
      }
      const scopeRaw = typeof v.scope === 'string' ? v.scope.trim() : 'local'
      if (!(WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeRaw)) {
        io.stderr(`Error: invalid --scope "${scopeRaw}". Allowed: ${WRITABLE_CONFIG_SCOPES.join(', ')}`)
        return 1
      }
      const scope = scopeRaw as WritableConfigScope
      const updatedBy = typeof v.by === 'string' ? v.by.trim() : currentActorName()
      const note = typeof v.note === 'string' ? v.note.trim() : undefined

      if (!offline) {
        const res = await tryServerJson<{ ok: boolean; removed: boolean; trace?: ConfigFieldTrace[]; traces?: ConfigFieldTrace[] }>(
          fetchFn,
          baseUrl,
          'config/unset',
          'POST',
          { path: dotPath, scope, updatedBy, via: 'cli', ...(note ? { note } : {}) },
        )
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          if (asJson) io.stdout(JSON.stringify({ mode: 'live', ...res.data }, null, 2))
          else {
            io.stdout(res.data.removed ? `Unset ${dotPath} from scope "${scope}" (live).` : `${dotPath} was not set in scope "${scope}" (live).`)
            const t = res.data.traces ?? res.data.trace
            if (t?.length) io.stdout(formatTraceText(t, { mode: 'live' }))
          }
          return 0
        }
        if (scope === 'cluster' || scope === 'runtime') {
          io.stderr(`Error: scope "${scope}" requires a running standalone server at ${baseUrl} (${res.error})`)
          return 1
        }
      } else if (scope === 'cluster' || scope === 'runtime') {
        io.stderr(`Error: scope "${scope}" cannot be modified in --offline mode`)
        return 1
      }

      try {
        const mgr = makeOfflineManager()
        const out = mgr.unset(dotPath, scope, { updatedBy, via: 'cli', ...(note ? { note } : {}) })
        if (asJson) io.stdout(JSON.stringify({ mode: 'offline', ...out }, null, 2))
        else {
          io.stdout(out.removed ? `Unset ${dotPath} from scope "${scope}" (offline).` : `${dotPath} was not set in scope "${scope}" (offline).`)
          io.stdout(formatTraceText(out.trace, { mode: 'offline' }))
        }
        return 0
      } catch (err) {
        io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`)
        return 1
      }
    }

    if (action === 'reset') {
      const scopeRaw = typeof v.scope === 'string' ? v.scope.trim() : ''
      if (!(WRITABLE_CONFIG_SCOPES as readonly string[]).includes(scopeRaw)) {
        io.stderr(`Usage: rharness config reset --scope <${WRITABLE_CONFIG_SCOPES.join('|')}>`)
        return 1
      }
      const scope = scopeRaw as WritableConfigScope
      const updatedBy = typeof v.by === 'string' ? v.by.trim() : currentActorName()
      const note = typeof v.note === 'string' ? v.note.trim() : undefined

      if (!offline) {
        const res = await tryServerJson<{ ok: boolean }>(fetchFn, baseUrl, 'config/reset', 'POST', {
          scope,
          updatedBy,
          via: 'cli',
          ...(note ? { note } : {}),
        })
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          io.stdout(asJson ? JSON.stringify({ mode: 'live', scope, ...res.data }, null, 2) : `Reset scope "${scope}" (live).`)
          return 0
        }
        if (scope === 'cluster' || scope === 'runtime') {
          io.stderr(`Error: scope "${scope}" requires a running standalone server at ${baseUrl} (${res.error})`)
          return 1
        }
      } else if (scope === 'cluster' || scope === 'runtime') {
        io.stderr(`Error: scope "${scope}" cannot be reset in --offline mode`)
        return 1
      }

      const mgr = makeOfflineManager()
      const out = mgr.resetScope(scope, { updatedBy, via: 'cli', ...(note ? { note } : {}) })
      io.stdout(asJson ? JSON.stringify({ mode: 'offline', scope, ...out }, null, 2) : `Reset scope "${scope}" (offline).`)
      return 0
    }

    if (action === 'reload') {
      const res = await tryServerJson<{ ok: boolean; config: unknown }>(fetchFn, baseUrl, 'config/reload', 'POST', {})
      if (!res.reachable) {
        io.stderr(`Error: server not reachable at ${baseUrl} (${res.error})`)
        return 1
      }
      if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
      io.stdout(asJson ? JSON.stringify(res.data, null, 2) : `Reloaded configuration on ${baseUrl}.`)
      return 0
    }

    io.stderr(`Unknown config subcommand: ${action}`)
    return 1
  }

  if (group === 'backup') {
    if (!action || action === 'help') {
      io.stdout(HELP_TEXT.trimEnd())
      return 0
    }

    if (action === 'status') {
      if (!offline) {
        const res = await tryServerJson<{
          isDataCenter: boolean
          dataCenterName: string | null
          backupDir: string
          totalSnapshotBytes: number
          freeDiskMb: number | null
          snapshots: { fileName: string; reason: string; createdAt: string; sizeBytes: number }[]
          backupConfig?: { datacenter: { retention: unknown; auto: unknown } }
          prunePreview?: { removeCount: number; reclaimBytes: number; protectedCount: number }
        }>(fetchFn, baseUrl, 'datacenter-backup/status', 'GET', undefined, 10_000)
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          if (asJson) {
            io.stdout(JSON.stringify({ mode: 'live', ...res.data }, null, 2))
          } else {
            io.stdout(`[source: live] Data Center: ${res.data.dataCenterName ?? 'local'}`)
            io.stdout(`  Backup dir : ${res.data.backupDir}`)
            io.stdout(`  Snapshots  : ${res.data.snapshots.length} file(s), ${Math.round((res.data.totalSnapshotBytes ?? 0) / 1024)} KB total${res.data.freeDiskMb !== null && res.data.freeDiskMb !== undefined ? `, ${res.data.freeDiskMb} MB disk free` : ''}`)
            if (res.data.prunePreview) {
              io.stdout(`  Prune next : ${res.data.prunePreview.removeCount} eligible (${Math.round(res.data.prunePreview.reclaimBytes / 1024)} KB), ${res.data.prunePreview.protectedCount} protected`)
            }
            for (const s of res.data.snapshots.slice(0, 10)) {
              io.stdout(`  - ${s.fileName}  [${s.reason}]  ${s.createdAt}  ${Math.max(1, Math.round(s.sizeBytes / 1024))} KB`)
            }
          }
          return 0
        }
      }
      const mgr = makeOfflineManager()
      const dcCfg = mgr.getConfig().backup.datacenter
      const backupDir = getDataCenterBackupDir(stateDir, dcCfg.dir)
      const snapshots = listDataCenterRollingSnapshots(stateDir, dcCfg.dir)
      const totalSnapshotBytes = snapshots.reduce((acc, s) => acc + s.sizeBytes, 0)
      const freeDiskMb = getFreeDiskSpaceMb(backupDir)
      const prunePreview = pruneDataCenterRollingSnapshots(stateDir, dcCfg.retention, { backupDir: dcCfg.dir, dryRun: true })
      if (asJson) {
        io.stdout(JSON.stringify({ mode: 'offline', backupDir, totalSnapshotBytes, freeDiskMb, snapshots, backupConfig: mgr.getConfig().backup, prunePreview }, null, 2))
      } else {
        io.stdout(`[source: offline] Backup dir: ${backupDir}`)
        io.stdout(`  Snapshots  : ${snapshots.length} file(s), ${Math.round(totalSnapshotBytes / 1024)} KB total${freeDiskMb !== null ? `, ${freeDiskMb} MB disk free` : ''}`)
        io.stdout(`  Prune next : ${prunePreview.remove.length} eligible, ${prunePreview.protectedFiles.length} protected`)
      }
      return 0
    }

    if (action === 'now' || action === 'snapshot') {
      const includeSecrets = v['no-secrets'] ? false : undefined
      const res = await tryServerJson<{ ok: boolean; snapshot: { fileName: string; sizeBytes: number } }>(
        fetchFn,
        baseUrl,
        'datacenter-backup/snapshot',
        'POST',
        includeSecrets === undefined ? {} : { includeSecrets },
        45_000,
      )
      if (!res.reachable) {
        io.stderr(`Error: backup now requires a running standalone server at ${baseUrl} (${res.error})`)
        return 1
      }
      if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
      io.stdout(asJson
        ? JSON.stringify(res.data, null, 2)
        : `Created snapshot: ${res.data.snapshot.fileName} (${Math.max(1, Math.round(res.data.snapshot.sizeBytes / 1024))} KB)`)
      return 0
    }

    if (action === 'prune') {
      const dryRun = v['dry-run'] === true
      if (!offline) {
        const res = await tryServerJson<{ ok: boolean; dryRun: boolean; plan: BackupPrunePlan }>(
          fetchFn,
          baseUrl,
          'datacenter-backup/prune',
          'POST',
          { dryRun },
          15_000,
        )
        if (res.reachable) {
          if (!res.ok) { io.stderr(`Error: ${res.data.error ?? `HTTP ${res.status}`}`); return 1 }
          io.stdout(asJson ? JSON.stringify({ mode: 'live', ...res.data }, null, 2) : formatPrunePlanText(res.data.plan, dryRun, 'live'))
          return 0
        }
      }
      const mgr = makeOfflineManager()
      const dcCfg = mgr.getConfig().backup.datacenter
      const plan = pruneDataCenterRollingSnapshots(stateDir, dcCfg.retention, { backupDir: dcCfg.dir, dryRun })
      io.stdout(asJson ? JSON.stringify({ mode: 'offline', dryRun, plan }, null, 2) : formatPrunePlanText(plan, dryRun, 'offline'))
      return 0
    }

    io.stderr(`Unknown backup subcommand: ${action}`)
    return 1
  }

  if (group === 'mcp') {
    const tokenArg = typeof v.token === 'string' && v.token.trim() ? v.token.trim() : env.RHARNESS_MCP_TOKEN?.trim()
    const tokenPath = join(stateDir, 'federation-mcp.token')
    const token = tokenArg || (existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : '')
    if (!token) {
      io.stderr(`Error: MCP token not found. Pass --token, set RHARNESS_MCP_TOKEN, or start RHarness at ${stateDir}.`)
      return 1
    }
    const endpoint = `${baseUrl}/orchestrator/standalone/mcp`
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of rl) {
      if (!line.trim()) continue
      let reqBody: unknown
      try { reqBody = JSON.parse(line) } catch { continue }
      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(reqBody),
          signal: AbortSignal.timeout(30_000),
        })
        if (res.status === 202) continue
        const text = await res.text()
        if (text.trim()) io.stdout(text.trim())
      } catch (err) {
        const id = (reqBody && typeof reqBody === 'object' && 'id' in reqBody) ? (reqBody as { id: unknown }).id : null
        io.stdout(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }))
      }
    }
    return 0
  }

  io.stderr(`Unknown command: ${group}. Run "rharness --help" for usage.`)
  return 1
}

const isMain = Boolean(process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
if (isMain) {
  runRHarnessCli(process.argv.slice(2)).then(code => {
    process.exit(code)
  }).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
