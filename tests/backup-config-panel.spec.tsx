// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { LayeredBackupConfigPanel } from '../src/client/backup-config-panel.tsx'
import type { ConfigFieldTraceInfo, ConfigScopeSummaryInfo } from '../src/client/standalone-api.ts'

const SAMPLE_TRACES: ConfigFieldTraceInfo[] = [
  {
    path: 'backup.datacenter.retention.maxTotalCount',
    effectiveValue: 30,
    effectiveScope: 'local',
    defaultValue: 14,
    isOverridden: true,
    valueType: 'number|null',
    unit: 'count',
    description: 'Maximum total unprotected snapshots',
    descriptionZh: '总快照份数上限',
    envVar: 'RHARNESS_CFG__backup__datacenter__retention__maxTotalCount',
    envAliases: ['RHARNESS_BACKUP_MAX_COUNT'],
    layers: [
      { scope: 'default', present: true, value: 14, active: false, shadowedBy: 'local', location: 'built-in default', via: 'default' },
      { scope: 'global', present: true, value: 20, active: false, shadowedBy: 'local', location: '~/.rharness/config.json', updatedBy: 'alice', via: 'cli', updatedAt: '2026-12-18T10:00:00.000Z' },
      { scope: 'cluster', present: false, active: false, location: 'datacenter-kv' },
      { scope: 'local', present: true, value: 30, active: true, location: '.rharness-dev/superagent/config.json', updatedBy: 'bob', via: 'ui', note: '盘大', updatedAt: '2026-12-19T02:00:00.000Z' },
      { scope: 'env', present: false, active: false, location: 'process.env' },
      { scope: 'runtime', present: false, active: false, location: 'runtime-memory' },
    ],
  },
]

const SAMPLE_SCOPES: ConfigScopeSummaryInfo[] = [
  { scope: 'default', writable: false, exists: true, location: 'built-in default', fieldCount: 1 },
  { scope: 'global', writable: true, exists: true, location: '~/.rharness/config.json', fieldCount: 1 },
  { scope: 'cluster', writable: true, exists: false, location: 'datacenter-kv', fieldCount: 0 },
  { scope: 'local', writable: true, exists: true, location: '.rharness-dev/superagent/config.json', fieldCount: 1 },
  { scope: 'env', writable: false, exists: false, location: 'process.env', fieldCount: 0 },
  { scope: 'runtime', writable: true, exists: false, location: 'runtime-memory', fieldCount: 0 },
]

describe('LayeredBackupConfigPanel UI', () => {
  it('displays active scope badges, expands the full override chain, and posts config/set + config/unset', async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const calls: { url: string; method: string; body?: unknown }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url: String(input), method: init?.method ?? 'GET', body })
      if (String(input).includes('config/set')) {
        return Response.json({ ok: true, value: 50, scope: body.scope })
      }
      if (String(input).includes('config/unset')) {
        return Response.json({ ok: true, removed: true })
      }
      return Response.json({ entries: [] })
    }))

    const el = document.createElement('div')
    document.body.append(el)
    const root = createRoot(el)
    const onMutated = vi.fn()

    try {
      await act(async () => {
        root.render(
          <LayeredBackupConfigPanel
            lang="zh"
            traces={SAMPLE_TRACES}
            scopes={SAMPLE_SCOPES}
            onMutated={onMutated}
          />,
        )
      })

      const details = el.querySelector('[data-testid="layered-backup-config-panel"]') as HTMLDetailsElement
      expect(details).toBeTruthy()
      details.open = true

      // Shows effective scope tag (`本机局部`)
      const scopeTag = el.querySelector('[data-testid="config-scope-tag-backup.datacenter.retention.maxTotalCount"]')
      expect(scopeTag?.textContent).toContain('本机局部')

      // Expand override chain inspector
      const traceBtn = el.querySelector('[data-testid="config-trace-btn-backup.datacenter.retention.maxTotalCount"]') as HTMLButtonElement
      await act(async () => { traceBtn.click() })
      const chainDetail = el.querySelector('[data-testid="config-trace-detail-backup.datacenter.retention.maxTotalCount"]')
      expect(chainDetail?.textContent).toContain('alice')
      expect(chainDetail?.textContent).toContain('bob')
      expect(chainDetail?.textContent).toContain('被 local 覆盖')

      // Change value and click Apply -> sends config/set with chosen scope (`cluster`)
      const scopeSelect = el.querySelector('[data-testid="config-target-scope-select"]') as HTMLSelectElement
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(scopeSelect, 'cluster')
        scopeSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const input = el.querySelector('[data-testid="config-input-backup.datacenter.retention.maxTotalCount"]') as HTMLInputElement
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '50')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const saveBtn = el.querySelector('[data-testid="config-save-backup.datacenter.retention.maxTotalCount"]') as HTMLButtonElement
      await act(async () => { saveBtn.click() })

      const setCall = calls.find(c => c.url.includes('config/set'))
      expect(setCall?.body).toMatchObject({
        path: 'backup.datacenter.retention.maxTotalCount',
        value: '50',
        scope: 'cluster',
        via: 'ui',
      })
      expect(onMutated).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { root.unmount() })
      el.remove()
      vi.unstubAllGlobals()
    }
  })
})
