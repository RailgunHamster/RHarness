import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AssistantEvents } from '../src/app/assistant-events.ts'
import {
  defaultAssistantAmbientConfig,
  defaultAssistantPersonaConfig,
  purgeExpiredStickerTrash,
  type StickerRecord,
} from '../src/app/assistant-persona-and-ambient.ts'
import {
  archiveAssistantMessagesToBackupDir,
  listAndPurgeAssistantChatBackups,
} from '../src/app/claw-assistant.ts'
import {
  createDataCenterBackupArchive,
  listDataCenterRollingSnapshots,
  planDataCenterBackupPruning,
  shouldRunAutoDailyBackup,
  writeDataCenterRollingSnapshot,
  type DataCenterSnapshotMeta,
} from '../src/app/cluster-update-and-backup.ts'
import { DATA_CENTER_TAG } from '../src/app/device-group.ts'
import {
  DEFAULT_RHARNESS_CONFIG,
  LayeredConfigManager,
  type ConfigLayerDocument,
} from '../src/app/layered-config.ts'
import {
  archiveMemoriesToBackupDir,
  listAndPurgeMemoryBackups,
} from '../src/app/memory-plugin.ts'
import { runRHarnessCli } from '../src/cli.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

function makeSnapMeta(
  fileName: string,
  createdAt: string,
  reason: DataCenterSnapshotMeta['reason'],
  sizeBytes = 1024 * 1024,
): DataCenterSnapshotMeta {
  return {
    fileName,
    createdAt,
    reason,
    sizeBytes,
    sha256: 'a'.repeat(64),
    summary: {
      residentAddressCount: 1,
      memoryCount: 2,
      assistantMessageCount: 3,
      personaLearningCount: 0,
      stickerCount: 0,
      stickerFileCount: 0,
      includesSecrets: false,
    },
  }
}

describe('layered configuration engine, provenance chain, rich backup retention, and CLI', () => {
  it('resolves all 6 scopes in strict precedence order, tracks override chains, detects hand-edits, and logs audit history', () => {
    const root = makeTempDir('rharness-lcfg-')
    const stateDir = join(root, 'state')
    const globalPath = join(root, 'global', 'config.json')
    const localPath = join(stateDir, 'config.json')
    let clusterDoc: ConfigLayerDocument | undefined
    const env: NodeJS.ProcessEnv = {}

    const mgr = new LayeredConfigManager({
      stateDir,
      globalConfigPath: globalPath,
      localConfigPath: localPath,
      env,
      cluster: {
        locationLabel: 'test-cluster-kv',
        read: () => clusterDoc,
        write: doc => { clusterDoc = doc },
      },
      watchFiles: false,
    })

    const path = 'backup.datacenter.retention.maxTotalCount'
    // 1. Default
    expect(mgr.get(path)).toBe(14)
    expect(mgr.trace(path)[0]?.effectiveScope).toBe('default')

    // 2. Global overrides default
    mgr.set(path, 20, 'global', { updatedBy: 'alice', via: 'cli', note: 'global baseline' })
    expect(mgr.get(path)).toBe(20)
    expect(mgr.trace(path)[0]?.effectiveScope).toBe('global')

    // 3. Cluster overrides global
    mgr.set(path, 25, 'cluster', { updatedBy: 'bob', via: 'ui', note: 'cluster policy' })
    expect(mgr.get(path)).toBe(25)
    let trace = mgr.trace(path)[0]!
    expect(trace.effectiveScope).toBe('cluster')
    expect(trace.layers.find(l => l.scope === 'global')?.shadowedBy).toBe('cluster')

    // 4. Local overrides cluster
    mgr.set(path, 30, 'local', { updatedBy: 'carol', via: 'cli', note: 'big disk node' })
    expect(mgr.get(path)).toBe(30)
    expect(mgr.trace(path)[0]?.effectiveScope).toBe('local')

    // 5. Env overrides local (supports both ergonomic alias and RHARNESS_CFG__*)
    env.RHARNESS_BACKUP_MAX_COUNT = '40'
    expect(mgr.get(path)).toBe(40)
    trace = mgr.trace(path)[0]!
    expect(trace.effectiveScope).toBe('env')
    expect(trace.layers.find(l => l.scope === 'env')?.location).toBe('env:RHARNESS_BACKUP_MAX_COUNT')
    expect(trace.layers.find(l => l.scope === 'local')?.shadowedBy).toBe('env')

    // Generic RHARNESS_CFG__* with duration & size parsing
    env.RHARNESS_CFG__backup__datacenter__auto__intervalMs = '6h'
    env.RHARNESS_BACKUP_MAX_TOTAL_MB = '2gb'
    expect(mgr.get('backup.datacenter.auto.intervalMs')).toBe(6 * 3_600_000)
    expect(mgr.get('backup.datacenter.retention.maxTotalMb')).toBe(2048)

    // 6. Runtime overrides env
    mgr.set(path, 50, 'runtime', { updatedBy: 'dave', via: 'api', note: 'temporary test' })
    expect(mgr.get(path)).toBe(50)
    expect(mgr.trace(path)[0]?.effectiveScope).toBe('runtime')

    // Unset runtime & clear env -> falls back to local (30)
    mgr.unset(path, 'runtime', { updatedBy: 'dave', via: 'api' })
    delete env.RHARNESS_BACKUP_MAX_COUNT
    expect(mgr.get(path)).toBe(30)
    expect(mgr.trace(path)[0]?.effectiveScope).toBe('local')

    // Detect manual hand-edit on local JSON file (hot-reload + provenance marks manual-file-edit)
    const rawLocal = JSON.parse(readFileSync(localPath, 'utf8')) as Record<string, unknown>
    ;(rawLocal.backup as Record<string, unknown>).datacenter = { retention: { maxTotalCount: 33 } }
    writeFileSync(localPath, JSON.stringify(rawLocal, null, 2), 'utf8')
    expect(mgr.get(path)).toBe(33)
    const afterHandEdit = mgr.trace(path)[0]!.layers.find(l => l.scope === 'local')!
    expect(afterHandEdit.manuallyEdited).toBe(true)
    expect(afterHandEdit.via).toBe('manual-file-edit')

    // Audit history contains all mutations
    const hist = mgr.history({ path })
    expect(hist.length).toBeGreaterThanOrEqual(5)
    expect(hist.some(h => h.scope === 'global' && h.updatedBy === 'alice')).toBe(true)
    expect(hist.some(h => h.scope === 'cluster' && h.updatedBy === 'bob')).toBe(true)

    // Schema validation rejects invalid values
    expect(() => mgr.set('backup.datacenter.compressionLevel', 99, 'local')).toThrow()
    expect(() => mgr.set('backup.datacenter.auto.dailyAt', '25:99', 'local')).toThrow()
  })

  it('applies rich retention rules: protected manual snapshots, maxTotalMb, maxAgeDays, GFS tiers, and dailyAt schedule', () => {
    const baseRetention = structuredClone(DEFAULT_RHARNESS_CONFIG.backup.datacenter.retention)
    const now = new Date('2026-12-19T12:00:00Z')

    // Protected manual snapshot is NOT evicted by auto-daily count cap or maxTotalMb
    const snaps: DataCenterSnapshotMeta[] = [
      makeSnapMeta('a-1.rhbak.gz', '2026-12-19T10:00:00Z', 'auto-daily', 2 * 1024 * 1024),
      makeSnapMeta('a-2.rhbak.gz', '2026-12-18T10:00:00Z', 'auto-daily', 2 * 1024 * 1024),
      makeSnapMeta('a-3.rhbak.gz', '2026-12-17T10:00:00Z', 'auto-daily', 2 * 1024 * 1024),
      makeSnapMeta('m-1.rhbak.gz', '2026-11-01T10:00:00Z', 'manual-snapshot', 5 * 1024 * 1024),
      makeSnapMeta('p-1.rhbak.gz', '2026-12-19T09:00:00Z', 'pre-import', 1 * 1024 * 1024),
      makeSnapMeta('p-2.rhbak.gz', '2026-12-19T08:00:00Z', 'pre-import', 1 * 1024 * 1024),
    ]
    const plan = planDataCenterBackupPruning(snaps, {
      ...baseRetention,
      maxTotalCount: 2,
      maxAgeDays: 10,
      keepAtLeast: 1,
      byReason: {
        autoDaily: { maxCount: null, maxAgeDays: null, protected: false },
        manualSnapshot: { maxCount: null, maxAgeDays: null, protected: true },
        preImport: { maxCount: 1, maxAgeDays: null, protected: false },
      },
    }, { now })

    expect(plan.keep.some(s => s.fileName === 'm-1.rhbak.gz')).toBe(true)
    expect(plan.protectedFiles).toContain('m-1.rhbak.gz')
    expect(plan.remove.some(r => r.snapshot.fileName === 'p-2.rhbak.gz' && r.rule.includes('pre-import'))).toBe(true)

    // GFS bucketing: two snapshots in the same hour keep only the newer one when keepHourly=1, keepDaily=1
    const gfsSnaps: DataCenterSnapshotMeta[] = [
      makeSnapMeta('h-new.rhbak.gz', '2026-12-19T10:45:00Z', 'auto-daily'),
      makeSnapMeta('h-dup.rhbak.gz', '2026-12-19T10:15:00Z', 'auto-daily'),
      makeSnapMeta('d-prev.rhbak.gz', '2026-12-18T10:00:00Z', 'auto-daily'),
    ]
    const gfsPlan = planDataCenterBackupPruning(gfsSnaps, {
      ...baseRetention,
      maxTotalCount: null,
      keepAtLeast: 1,
      gfs: { enabled: true, keepHourly: 1, keepDaily: 2, keepWeekly: 0, keepMonthly: 0 },
    }, { now })
    expect(gfsPlan.keep.map(s => s.fileName)).toEqual(['h-new.rhbak.gz', 'd-prev.rhbak.gz'])
    expect(gfsPlan.remove.map(r => r.snapshot.fileName)).toEqual(['h-dup.rhbak.gz'])

    // dailyAt schedule check
    const autoCfg = { ...DEFAULT_RHARNESS_CONFIG.backup.datacenter.auto, dailyAt: '03:30' }
    const morningBefore = new Date(2026, 11, 19, 3, 0, 0)
    const morningAfter = new Date(2026, 11, 19, 4, 0, 0)
    const yesterdaySnap = [makeSnapMeta('y.rhbak.gz', new Date(2026, 11, 18, 4, 0, 0).toISOString(), 'auto-daily')]
    expect(shouldRunAutoDailyBackup(yesterdaySnap, autoCfg, morningBefore).due).toBe(false)
    expect(shouldRunAutoDailyBackup(yesterdaySnap, autoCfg, morningAfter).due).toBe(true)
  })

  it('honors configurable retention across memory trash, chat trash, sticker trash, and storage snapshots', () => {
    const dir = makeTempDir('rharness-aux-ret-')
    const t0 = new Date('2026-12-01T00:00:00Z')
    const tLater = new Date('2026-12-05T00:00:00Z')

    archiveMemoriesToBackupDir(dir, [{
      id: 'm1', title: 't', content: 'c', category: 'fact', tags: [], pinned: false, source: 'user',
      createdAt: t0.toISOString(), updatedAt: t0.toISOString(),
    }], 'single-delete', t0, { retentionDays: 2 })
    expect(listAndPurgeMemoryBackups(dir, new Date('2026-12-02T00:00:00Z'), { retentionDays: 2 }).length).toBe(1)
    expect(listAndPurgeMemoryBackups(dir, tLater, { retentionDays: 2 }).length).toBe(0)

    archiveAssistantMessagesToBackupDir(dir, [{
      id: 'c1', sender: 'operator', text: 'hi', at: t0.toISOString(),
    }], 'single-delete', t0, { retentionDays: 1 })
    expect(listAndPurgeAssistantChatBackups(dir, tLater, { retentionDays: 1 }).length).toBe(0)

    const sticker: StickerRecord = {
      id: 's1', name: 'wave', fileName: 'none.png', mediaType: 'image/png', sizeBytes: 10,
      sha256: 'x', tags: [], source: 'upload', useCount: 0, createdAt: t0.toISOString(), updatedAt: t0.toISOString(),
      deletedAt: '2026-12-19T00:00:00Z',
    }
    expect(purgeExpiredStickerTrash([sticker], new Date('2026-12-19T05:00:00Z'), 12).purged.length).toBe(0)
    expect(purgeExpiredStickerTrash([sticker], new Date('2026-12-19T05:00:00Z'), 4).purged.length).toBe(1)

    let dynamicCap = 3
    const ev = new AssistantEvents(join(dir, 'events.sqlite'), { maxSnapshotsPerNode: () => dynamicCap })
    try {
      for (let i = 1; i <= 5; i++) {
        ev.save('node-a', {
          at: `2026-12-19T0${i}:00:00.000Z`,
          disks: [],
          pools: [],
          volumes: [],
          notes: [],
        })
      }
      expect(ev.history('node-a', 10).length).toBe(3)
      dynamicCap = 2
      ev.save('node-a', {
        at: '2026-12-19T06:00:00.000Z',
        disks: [],
        pools: [],
        volumes: [],
        notes: [],
      })
      expect(ev.history('node-a', 10).length).toBe(2)
    } finally {
      ev.close()
    }
  })

  it('supports archive include filters and custom backup directories', () => {
    const dir = makeTempDir('rharness-custom-dir-')
    const customBackupDir = join(dir, 'nas-backups')
    const built = createDataCenterBackupArchive({
      reason: 'manual-snapshot',
      sourceDeviceName: 'dc-1',
      includesSecrets: false,
      personaConfig: defaultAssistantPersonaConfig(),
      personaLearnings: [],
      ambientConfig: defaultAssistantAmbientConfig(),
      memories: [{
        id: 'm1', title: 'secret', content: 'body', category: 'fact', tags: [], pinned: false, source: 'user',
        createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z',
      }],
      assistantMessages: [{ id: 'a1', sender: 'operator', text: 'hello', at: '2026-12-19T00:00:00Z' }],
      stickers: [],
      include: { memories: false, assistantMessages: true },
      compressionLevel: 9,
      now: new Date('2026-12-19T01:00:00Z'),
    })
    expect(built.payload.data.memories).toEqual([])
    expect(built.payload.data.assistantMessages.length).toBe(1)
    expect(built.payloadSha256).toHaveLength(64)

    writeDataCenterRollingSnapshot(dir, built.archiveGz, built.payload, DEFAULT_RHARNESS_CONFIG.backup.datacenter.retention, {
      backupDir: customBackupDir,
      filePrefix: 'nas',
      payloadSha256: built.payloadSha256,
    })
    const listed = listDataCenterRollingSnapshots(dir, customBackupDir)
    expect(listed.length).toBe(1)
    expect(listed[0]?.fileName.startsWith('nas-manual-snapshot-')).toBe(true)
    expect(listed[0]?.payloadSha256).toBe(built.payloadSha256)
  })

  it('exposes live config & backup HTTP APIs and works end-to-end via rharness CLI (live & offline)', async () => {
    const root = makeTempDir('rharness-cli-e2e-')
    const stateDir = join(root, 'state')
    const globalCfg = join(root, 'global-config.json')
    const localCfg = join(stateDir, 'config.json')
    mkdirSync(stateDir, { recursive: true })

    const srv = await startStandaloneServer({
      port: 0,
      host: '127.0.0.1',
      stateDir,
      liveAgents: false,
      globalConfigPath: globalCfg,
      localConfigPath: localCfg,
      watchConfigFiles: false,
    })

    const runCli = async (args: string[]) => {
      const out: string[] = []
      const err: string[] = []
      const code = await runRHarnessCli(args, {
        stdout: s => out.push(s),
        stderr: s => err.push(s),
        env: {},
      })
      return { code, stdout: out.join('\n'), stderr: err.join('\n') }
    }

    try {
      // Mark server as Data Center
      await fetch(`${srv.url}/orchestrator/standalone/device-group/retag`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1', origin: srv.url },
        body: JSON.stringify({ addTags: [DATA_CENTER_TAG] }),
      })

      // 1. CLI set in global, cluster, local, and runtime scopes against live server
      const r1 = await runCli(['config', 'set', 'backup.datacenter.retention.maxTotalCount', '20', '--scope', 'global', '--by', 'alice', '--note', 'global-set', '--url', srv.url])
      expect(r1.code).toBe(0)
      expect(r1.stdout).toContain('Updated backup.datacenter.retention.maxTotalCount = 20')

      const r2 = await runCli(['config', 'set', 'backup.datacenter.retention.maxTotalCount', '30', '--scope', 'cluster', '--by', 'bob', '--url', srv.url])
      expect(r2.code).toBe(0)

      const r3 = await runCli(['config', 'set', 'backup.datacenter.retention.maxTotalCount', '45', '--scope', 'local', '--by', 'carol', '--url', srv.url])
      expect(r3.code).toBe(0)

      // 2. CLI trace shows complete override chain & shadowing
      const traceRes = await runCli(['config', 'trace', 'backup.datacenter.retention.maxTotalCount', '--url', srv.url, '--json'])
      expect(traceRes.code).toBe(0)
      const traceJson = JSON.parse(traceRes.stdout) as { mode: string; traces: { effectiveValue: number; effectiveScope: string; layers: { scope: string; active: boolean; shadowedBy?: string; updatedBy?: string }[] }[] }
      expect(traceJson.mode).toBe('live')
      expect(traceJson.traces[0]?.effectiveValue).toBe(45)
      expect(traceJson.traces[0]?.effectiveScope).toBe('local')
      expect(traceJson.traces[0]?.layers.find(l => l.scope === 'global')?.shadowedBy).toBe('local')
      expect(traceJson.traces[0]?.layers.find(l => l.scope === 'cluster')?.updatedBy).toBe('bob')

      // 3. CLI diff & history & scopes
      const diffRes = await runCli(['config', 'diff', '--url', srv.url])
      expect(diffRes.code).toBe(0)
      expect(diffRes.stdout).toContain('backup.datacenter.retention.maxTotalCount = 45')

      const histRes = await runCli(['config', 'history', '--url', srv.url, '--json'])
      expect(histRes.code).toBe(0)
      const histJson = JSON.parse(histRes.stdout) as { entries: { scope: string; updatedBy: string }[] }
      expect(histJson.entries.length).toBeGreaterThanOrEqual(3)

      // 4. CLI unset local -> falls back to cluster (30)
      const unsetRes = await runCli(['config', 'unset', 'backup.datacenter.retention.maxTotalCount', '--scope', 'local', '--url', srv.url])
      expect(unsetRes.code).toBe(0)
      const getAfterUnset = await runCli(['config', 'get', 'backup.datacenter.retention.maxTotalCount', '--url', srv.url])
      expect(getAfterUnset.stdout.trim()).toBe('30')

      // 5. CLI backup now + status + prune --dry-run
      const snapRes = await runCli(['backup', 'now', '--url', srv.url, '--json'])
      expect(snapRes.code).toBe(0)
      const statusRes = await runCli(['backup', 'status', '--url', srv.url, '--json'])
      expect(statusRes.code).toBe(0)
      const statusJson = JSON.parse(statusRes.stdout) as { snapshots: unknown[]; backupConfig: { datacenter: { retention: { maxTotalCount: number } } } }
      expect(statusJson.snapshots.length).toBeGreaterThanOrEqual(1)
      expect(statusJson.backupConfig.datacenter.retention.maxTotalCount).toBe(30)

      const pruneRes = await runCli(['backup', 'prune', '--dry-run', '--url', srv.url])
      expect(pruneRes.code).toBe(0)
      expect(pruneRes.stdout).toContain('DRY-RUN PRUNE PREVIEW')

      // 6. Offline CLI mode reads/writes global & local JSON directly without server
      const offlineSet = await runCli([
        'config', 'set', 'backup.memoryTrash.retentionDays', '60',
        '--scope', 'local', '--offline',
        '--state-dir', stateDir, '--global-config', globalCfg, '--local-config', localCfg,
      ])
      expect(offlineSet.code).toBe(0)
      expect(offlineSet.stdout).toContain('(offline)')

      // Live server automatically hot-reloads the offline file edit!
      const liveCheck = await runCli(['config', 'get', 'backup.memoryTrash.retentionDays', '--url', srv.url])
      expect(liveCheck.stdout.trim()).toBe('60')
    } finally {
      await srv.stop()
    }
  }, 30_000)
})
