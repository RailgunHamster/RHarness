import { clientSettingsLink } from './app-back.ts'
import { useClientUpdates } from './client-updates.ts'
import { Button, Modal, Switch } from './controls.tsx'

export function ClientSettings({ product, open, close, busy, zh }: {
  product: 'RHarness' | 'RTeam'; open: boolean; close: () => void; busy?: boolean; zh: boolean
}) {
  // Keep the watcher mounted when the settings dialog and mobile menu are closed.
  const { automatic, temporary, toggle, state, check, bootstrap } = useClientUpdates(product, open, busy)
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
  return <Modal open={open} onClose={close} title={zh ? '客户端设置' : 'Client settings'}
    className="dt-client-settings" closeLabel={zh ? '关闭' : 'Close'}>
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
      {bootstrap && <a href={bootstrap}>{zh ? '升级安卓客户端' : 'Update Android app'}</a>}
    </div>}
  </Modal>
}
