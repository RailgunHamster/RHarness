import { useState } from 'react'
import { useDiagnostics } from './diagnostics-panel.tsx'
import { clientSettingsLink } from './app-back.ts'
import { useClientUpdates } from './client-updates.ts'
import { Button, Modal, Switch } from './controls.tsx'

const paletteKey = 'rharness.web.palette'
export const palettes = {
  jade: { zh: '青瓷', en: 'Jade' },
  blue: { zh: '海盐蓝', en: 'Marine' },
  apricot: { zh: '杏茶', en: 'Apricot' },
  iris: { zh: '鸢尾紫', en: 'Iris' },
  rose: { zh: '蔷薇', en: 'Rose' },
  graphite: { zh: '石墨灰', en: 'Graphite' },
}
export type PaletteId = keyof typeof palettes

export function appearancePreference<T extends string>(key: string, param: string, valid: (value: string) => value is T) {
  const preview = new URLSearchParams(window.location.search).get(param)
  if (preview && valid(preview)) return preview
  try {
    const stored = localStorage.getItem(key)
    if (stored && valid(stored)) return stored
  } catch { /* Storage can be disabled. */ }
}

export function saveAppearance(key: string, param: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* The choice still works in this tab. */ }
  const url = new URL(window.location.href)
  if (url.searchParams.has(param)) {
    url.searchParams.set(param, value)
    window.history.replaceState(window.history.state, '', url)
  }
}

export function useLightPalette(fallback: PaletteId) {
  const [choice, setChoice] = useState(() => appearancePreference(paletteKey, 'palette',
    (id): id is PaletteId => Object.hasOwn(palettes, id)))
  return {selected: choice ?? fallback, choose(id: PaletteId) {
    setChoice(id)
    saveAppearance(paletteKey, 'palette', id)
  }}
}

export function ClientSettings({ product, open, close, busy, zh, palette }: {
  palette?: ReturnType<typeof useLightPalette>
  product: 'RHarness' | 'RTeam'; open: boolean; close: () => void; busy?: boolean; zh: boolean
}) {
  // Keep the watcher mounted when the settings dialog and mobile menu are closed.
  const { automatic, temporary, toggle, state, check, bootstrap } = useClientUpdates(product, open, busy)
  const diagnostics = useDiagnostics(product, zh, close)
  const nodeSettings = clientSettingsLink()
  const title = zh ? '自动热更' : 'Automatic web updates'
  const message = {
    idle: '', checking: zh ? '正在检查…' : 'Checking…',
    current: zh ? '页面已是最新版本' : 'The page is up to date',
    available: zh ? '有新版可用' : 'Update available',
    loading: zh ? '正在下载新版…' : 'Downloading update…',
    busy: zh ? '当前操作结束后可重试' : 'Try again after the current activity finishes',
    error: zh ? '更新失败，请稍后重试' : 'Update failed. Try again later.',
  }[state]
  return <>{diagnostics.dialog}<Modal open={open} onClose={close} title={zh ? '客户端设置' : 'Client settings'}
    className="dt-client-settings" closeLabel={zh ? '关闭' : 'Close'}>
    {palette && <>
      <strong>{zh ? '浅色配色' : 'Light palettes'}</strong>
      <div className="dt-settings-colors" role="group" aria-label={zh ? '配色' : 'Colors'}>
        {(Object.keys(palettes) as PaletteId[]).map(id => <button type="button" key={id}
          className="dt-palette-choice" data-palette={id} aria-pressed={id === palette.selected}
          onClick={() => palette.choose(id)}>{palettes[id][zh ? 'zh' : 'en']}</button>)}
      </div>
    </>}
    <div className="dt-client-setting">
      <strong>{title}</strong>
      <Switch checked={automatic} onChange={toggle} label={title} />
    </div>
    <p>{automatic
      ? zh ? '有新版时，页面会在空闲时自动刷新。输入、发送消息或播放视频时会暂缓更新。' : 'Refresh when idle. Updates wait while you type, send messages or play videos.'
      : zh ? '当前页面不会自动刷新。重新打开应用时会加载节点上的最新页面。' : 'No automatic refresh. Reopening the page loads the latest version.'}</p>
    {temporary && <p role="status">{zh ? '无法保存设置，本次选择仅在当前页面生效。' : 'Storage unavailable. This change applies only to the current page.'}</p>}
    <div className="dt-client-setting">
      <span role="status">{message}</span>
      <Button variant="outline" disabled={state === 'checking' || state === 'loading'} onClick={() => void check()}>
        {state === 'available' || state === 'busy' ? (zh ? '立即更新' : 'Update now') : (zh ? '检查页面更新' : 'Check for updates')}
      </Button>
    </div>
    {nodeSettings && <div className="dt-client-native">
      <a href={nodeSettings}>{zh ? '节点与安卓客户端设置' : 'Node and Android settings'}</a>
      {/\bCordisAndroid\/3\b/.test(navigator.userAgent) && <a href="/__cordis_client__/update">
        {zh ? '从链接更新 APK' : 'Update APK from link'}</a>}
      {/\bCordisAndroid\/2\b/.test(navigator.userAgent) && <p>{zh
        ? '在节点设置中点「检查客户端更新」，升级后即可手填 APK 地址。'
        : 'Check for an app update in node settings to enable direct APK links.'}</p>}
      {bootstrap && <a href={bootstrap}>{zh ? '升级安卓客户端' : 'Update Android app'}</a>}
    </div>}
    {diagnostics.settings}
  </Modal></>
}
