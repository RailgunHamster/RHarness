import { useState, type KeyboardEvent } from 'react'
import { Button, Icon, Modal, SegmentedControl } from './controls.tsx'
import { usePersistedState } from './panel-draft.ts'

const keys = ['Enter', 'Shift+Enter', 'Ctrl+Enter', 'Alt+Enter', 'Ctrl+Shift+Enter'] as const
type Shortcut = typeof keys[number]
type Action = 'send' | 'newline'
const defaults: Record<Shortcut, Action> = {
  Enter: 'send', 'Shift+Enter': 'newline', 'Ctrl+Enter': 'send', 'Alt+Enter': 'newline', 'Ctrl+Shift+Enter': 'newline',
}

export function useComposerKeys(zh: boolean) {
  const [saved, setSaved] = usePersistedState('fed:composer-keys-v1', defaults)
  const [open, setOpen] = useState(false)
  const bindings = {...defaults, ...saved}
  const label = zh ? '发送快捷键' : 'Send shortcuts'
  const sendKeys = keys.filter(key => bindings[key] === 'send').join(' / ')
  function handle(e: KeyboardEvent<HTMLTextAreaElement>, mention: (event: typeof e) => boolean, change: (text: string) => void) {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) return
    if (mention(e) || e.key !== 'Enter') return
    const ctrl = e.ctrlKey || e.metaKey
    const shortcut = ((ctrl ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + 'Enter') as Shortcut
    const field = e.currentTarget
    if (bindings[shortcut] === 'send') {
      e.preventDefault()
      if (!e.repeat && !field.form?.querySelector('button[type=submit]:disabled')) field.form?.requestSubmit()
    } else if (ctrl || e.altKey) {
      // Browsers do not consistently insert a newline for modified Enter.
      e.preventDefault()
      field.setRangeText('\n', field.selectionStart, field.selectionEnd, 'end')
      change(field.value)
    }
  }
  const control = <>
    <Button type="button" size="sm" variant="ghost" aria-label={label} className="rf-mention-btn rf-keys-btn"
      title={[label, sendKeys].filter(Boolean).join(' · ')} onClick={() => setOpen(true)}>
      <Icon name="keyboard" size={18} /><span>{zh ? '快捷键' : 'Keys'}</span>
    </Button>
    {open && <Modal open title={label} className="rf-dialog" onClose={() => setOpen(false)} closeLabel={zh ? '关闭' : 'Close'}
      description={zh ? '对话与协作消息共用，修改后立即保存。Mac 上也可以用 ⌘ 代替 Ctrl。'
        : 'Saved immediately for chats and space messages. On Mac, ⌘ also works as Ctrl.'}
      footer={<>
        <Button type="button" onClick={() => setSaved(defaults)}>{zh ? '恢复默认' : 'Reset'}</Button>
        <Button type="button" variant="primary" onClick={() => setOpen(false)}>{zh ? '完成' : 'Done'}</Button>
      </>}>
      {keys.map(key => <div className="rf-row rf-key-binding" key={key}>
        <kbd>{key}</kbd>
        <SegmentedControl<Action> label={key} value={bindings[key]}
          onChange={next => setSaved(prev => ({...prev, [key]: next}))}
          options={[{ value: 'send', label: zh ? '发送' : 'Send' }, { value: 'newline', label: zh ? '换行' : 'New line' }]} />
      </div>)}
    </Modal>}
  </>
  return {control, handle}
}
