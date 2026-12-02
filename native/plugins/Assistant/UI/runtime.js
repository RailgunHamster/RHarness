const base = '/orchestrator/standalone/'
const element = id => document.getElementById(id)
function node(tag, value, className) {
  const item = document.createElement(tag)
  item.textContent = value
  if (className) item.className = className
  return item
}
async function call(path, body) {
  const options = {headers: {'x-orchestrator-request': '1'}}
  if (body !== undefined) {
    options.method = 'POST'
    options.headers['content-type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(base + path, options)
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || String(response.status))
  return value
}
const date = raw => raw ? new Date(raw).toLocaleString('zh-CN', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'}) : ''
const quiet = text => node('p', text, 'quiet')
function history(data) {
  const view = element('history')
  const atEnd = view.scrollHeight - view.clientHeight - view.scrollTop < 12
  const cards = data.messages.map(message => {
    const item = node('article', '', message.bot ? 'message' : 'message mine')
    item.append(node('small', [message.bot ? '个人助理' : '我', date(message.at)].filter(Boolean).join(' · ')),
      node('p', (message.text || '（附件）') + (message.truncated ? '…' : '')))
    return item
  })
  view.replaceChildren(...(cards.length ? cards : [quiet('暂无聊天记录。')]))
  if (atEnd) view.scrollTop = view.scrollHeight
}
function events(data) {
  const names = {brief:'生活简报', todo:'今日待办', progress:'K 线进度', fit:'K 线契合度'}
  const items = data.items.map(event => {
    const item = node('details', '', event.severity === 'critical' ? 'event critical' : 'event')
    const heading = node('summary', event.title || names[event.kind] || '提示')
    item.append(heading, node('small', [event.originName, event.source || '飞书', date(event.at)].filter(Boolean).join(' · ')),
      node('p', event.text))
    return item
  })
  const view = element('events')
  view.replaceChildren(...items.slice(0, 6))
  if (items.length > 6) {
    const more = node('details', '', 'more-notices')
    more.append(node('summary', '更多提示（' + (items.length - 6) + '）'), ...items.slice(6))
    view.append(more)
  }
  if (data.partial) view.append(quiet('部分来源暂不可用，可稍后刷新。'))
  else if (!items.length) view.append(quiet('暂无提示。'))
}
async function loadNotices(topology) {
  const local = await call('assistant/events')
  const connected = (await topology).plugins.some(p => Object.values(p.routes).includes('notices.read'))
  if (!connected) return local
  try {
    const feed = await call('personal-notices')
    const merged = new Map([...local.items, ...feed.items].map(item => [item.id,item]))
    return {items:[...merged.values()].sort((a,b) => b.at.localeCompare(a.at)).slice(0,50), partial:feed.partial}
  } catch { return {...local, partial:true} }
}
function status(data) {
  const labels = {'assistant.chat':'个人助理', 'assistant.events':'提示列表', 'assistant.event-ingress':'事件接收',
    'models.profiles':'模型配置', 'operator.console':'网页', 'assistant.notice-feed':'飞书与节点提示'}
  const items = data.plugins.map(plugin => {
    const row = node('div', '', 'plugin')
    row.append(node('span', labels[plugin.id] || plugin.id),
      quiet((plugin.running ? '运行中' : '已停止') + ' · ' + plugin.revision))
    return row
  })
  element('plugins').replaceChildren(...items)
  element('compose').hidden = !data.plugins.some(p => p.running && Object.values(p.routes).includes('assistant.send'))
  if (data.reloadError) throw new Error('插件更新异常 · ' + data.reloadError)
}
async function refresh() {
  const button = element('refresh')
  button.disabled = true
  const topology = call('native/status')
  const sections = [
    ['对话', call('native/assistant/messages'), history], ['提示', loadNotices(topology), events],
    ['运行状态', topology, status], ['模型', call('native/model-profiles'), data => {
      element('profile').textContent = data.activeProfileId ? '当前模型配置 · ' + data.activeProfileId : '尚未选择模型配置'
    }]
  ]
  const results = await Promise.allSettled(sections.map(async ([, pending, show]) => show(await pending)))
  element('notice').textContent = results.flatMap((result, i) => result.status === 'rejected'
    ? [sections[i][0] + '加载异常 · ' + result.reason.message] : []).join(' / ')
  button.disabled = false
}
element('refresh').addEventListener('click', refresh)
element('compose').addEventListener('submit', async event => {
  event.preventDefault()
  const draft = element('draft')
  const message = draft.value
  if (!message.trim()) { draft.focus(); return }
  const send = event.currentTarget.querySelector('button')
  send.disabled = true
  try {
    const reply = await call('native/assistant/messages', {text: message})
    if (draft.value === message) draft.value = ''
    element('send-state').textContent = reply.ephemeralBtw ? reply.answer : '已提交，可刷新查看回复。'
    await refresh()
  } catch (error) {
    element('send-state').textContent = '请先刷新核对消息是否送达。' + error.message
  } finally { send.disabled = false }
})
refresh()
