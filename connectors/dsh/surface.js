// Public projection only. Never copy the session's raw log or assistant stream to RHarness.
const deliveryLine = /(?:^|\n)\[RH:DELIVER\]\s*$/
const text = blocks => (blocks ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')

export function summary(row, url) {
  const values = row.projections?.values ?? {}
  const title = values.title ?? values.titleSnapshot?.title
  const sel = values.modelSelection?.pending ?? values.modelSelection?.next ?? values.modelSelection?.lastUsed
  const provider = sel?.provider
  const model = sel?.model
  const effort = sel?.reasoningEffort
  const createdAt = typeof row.createdAt === 'number' ? row.createdAt : undefined
  const updatedAt = typeof row.updatedAt === 'number'
    ? row.updatedAt
    : typeof row.lastActivityAt === 'number'
      ? row.lastActivityAt
      : undefined
  return { id: row.sessionId, title: typeof title === 'string' && title ? title : `DSH · ${row.sessionId.slice(0, 8)}`,
    cwd: row.cwd, running: row.running,
    provider: typeof provider === 'string' ? provider : undefined,
    model: typeof model === 'string' ? model : undefined,
    effort: typeof effort === 'string' ? effort : undefined,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    url: `${url}/#rh-session=${encodeURIComponent(row.sessionId)}` }
}

export function project(snapshot, state, info) {
  const messages = []
  let turn = 0, delivered, closed, candidate, final, model = info.model
  for (const {event: ev} of snapshot.records) {
    const d = ev.data
    if (ev.type === 'turn/start') { turn = d.turn; final = candidate = delivered = closed = undefined }
    if (ev.type === 'user/message' && d.source?.kind === 'user') {
      const body = text(d.content)
      messages.push({ role: 'user', text: body || '〔非文本消息〕', at: ev.time, turn, seq: ev.seq, requestId: d.source.rpcId })
      final = candidate = undefined
    }
    if (ev.type === 'assistant/message') {
      turn = d.turn
      const body = text(d.message.content)
      model = d.message.source?.model ?? model
      final = candidate = undefined
      if (!body) continue
      if (messages.at(-1)?.turn === 0 && messages.at(-1)?.role === 'user') messages.at(-1).turn = turn
      const message = {role: 'assistant', text: body, at: ev.time, turn, seq: ev.seq, final:false}
      messages.push(message)
      if (!d.interrupted && !d.message.content.some(b => b.type === 'tool-call')) {
        final = message
        if (deliveryLine.test(body)) candidate = ev.seq
      }
    }
    if (ev.type === 'turn/end') {
      closed = d.reason?.kind
      if (final && closed === 'completed' && d.turn === turn) final.final = true
      delivered = closed === 'completed' && d.turn === turn ? candidate : undefined
    }
  }
  const pending = [...state.pendingInput]
  if (state.queue?.length) pending.push('queued')
  // Partial and aborted messages remain readable, but aren't eligible for submission.
  if (closed && closed !== 'completed' && !state.running) delivered = undefined
  const attempt = snapshot.assistantStream?.activeAttempt
  const live = (attempt?.stream ?? []).map(item => {
    if (item.type === 'text-chunks') return item.texts.join('')
    const chunk = item.chunk ?? item
    return chunk.type === 'text-delta' ? chunk.text : ''
  }).join('')
  return { ...info, model: info.model ?? model, messages, hasMore: snapshot.hasMore, pending, live, cursor: snapshot.cursor,
    running: state.running, delivered, lastEnd: closed }
}
