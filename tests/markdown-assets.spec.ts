import { createServer, type RequestListener, type Server } from 'node:http'
import { once } from 'node:events'
import { constants } from 'node:os'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { markdownEndpoints, markdownSources, proxyMarkdownAsset, videoTransferPriority } from '../src/server/markdown-assets.ts'

const active: Server[] = []
it('prioritizes the paired overlay and reuses a successful fallback only while still advertised', () => {
  const [lan, dns, overlay] = ['http://192.0.2.1:4318', 'http://test.invalid:4318', 'http://100.64.0.1:4318'] as const
  const candidates = [lan,dns,overlay]
  expect(markdownEndpoints(candidates,['100.64.0.1'])).toEqual([overlay,lan,dns])
  expect(markdownEndpoints(candidates,['100.64.0.1'],dns)).toEqual([dns,overlay,lan])
  expect(markdownEndpoints([lan,overlay],['100.64.0.1'],dns)).toEqual([overlay,lan])
  expect(candidates).toEqual([lan,dns,overlay])
})

it('contacts the signed source before discovery and skips stale, duplicate and unpaired shortcuts', () => {
  const overlay = 'http://100.64.0.1:4318'
  const lan = 'http://192.0.2.3:4318'
  const peer = {deviceId:'node-a', deviceName:'Alpha', endpoints:[lan,overlay], tailscaleIps:['100.64.0.1']}
  const registered = vi.fn(() => [{...peer, name:'Alpha', id:'a', url:lan, tags:[], status:'online' as const, lastSeenAt:''}])
  const known = new Map([['node-a','http://removed.invalid:4318']])
  const sources = markdownSources('alpha', registered, known, () => [peer])
  expect(sources.next().value).toMatchObject({key:'node-a', endpoints:[overlay]})
  expect(registered).not.toHaveBeenCalled()
  expect(sources.next().value).toMatchObject({key:'node-a', endpoints:[lan]})
  expect(registered).toHaveBeenCalledTimes(1)
  known.set('node-a',lan)
  expect(markdownSources('node-a',registered,known,()=>[peer]).next().value).toMatchObject({endpoints:[lan]})
  expect([...markdownSources('unknown',()=>[],known,()=>[peer])]).toEqual([])
  expect([...markdownSources('node-a',()=>[],known,()=>[])]).toEqual([])
})

it('restores inherited scheduling only after the last stream and the gap between seeks', () => {
  vi.useFakeTimers()
  try {
    let priority: number = constants.priority.PRIORITY_BELOW_NORMAL
    const write = vi.fn((value: number) => { priority = value })
    const start = videoTransferPriority({read:()=>priority,write})
    const first = new PassThrough()
    const second = new PassThrough()
    const seek = new PassThrough()
    start(first)
    start(second)
    first.emit('close')
    first.emit('close')
    vi.advanceTimersByTime(8000)
    expect(priority).toBe(constants.priority.PRIORITY_NORMAL)
    second.emit('close')
    vi.advanceTimersByTime(4000)
    start(seek)
    vi.advanceTimersByTime(3000)
    expect(write).toHaveBeenCalledTimes(1)
    seek.emit('close')
    vi.advanceTimersByTime(5000)
    expect(priority).toBe(constants.priority.PRIORITY_BELOW_NORMAL)
    expect(write).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers() }
})

it('keeps the Windows gateway responsive before the first request and between streams', () => {
  vi.useFakeTimers()
  try {
    let level: number = constants.priority.PRIORITY_BELOW_NORMAL
    const start = videoTransferPriority({read: () => level, write: value => { level = value }})
    const hub = createServer()
    start(hub)
    expect(level).toBe(constants.priority.PRIORITY_NORMAL)
    const response = new PassThrough()
    start(response)
    response.emit('close')
    vi.advanceTimersByTime(60000)
    expect(level).toBe(constants.priority.PRIORITY_NORMAL)
    hub.emit('close')
    vi.advanceTimersByTime(5000)
    expect(level).toBe(constants.priority.PRIORITY_BELOW_NORMAL)
  } finally { vi.useRealTimers() }
})

it('leaves manual priority changes and other scheduling levels alone and tolerates denied adjustments', () => {
  vi.useFakeTimers()
  try {
    const {PRIORITY_HIGH, PRIORITY_LOW, PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL} = constants.priority
    let level: number = PRIORITY_BELOW_NORMAL
    const write = vi.fn((value: number) => { level = value })
    const start = videoTransferPriority({read:()=>level,write})
    const stream = new PassThrough()
    start(stream)
    level = PRIORITY_HIGH
    stream.emit('close')
    vi.advanceTimersByTime(5000)
    expect(level).toBe(PRIORITY_HIGH)
    for (const value of [PRIORITY_NORMAL, PRIORITY_HIGH, PRIORITY_LOW]) {
      level = value
      start(new PassThrough())
    }
    expect(write).toHaveBeenCalledExactlyOnceWith(PRIORITY_NORMAL)
    const denied = videoTransferPriority({read:()=>PRIORITY_BELOW_NORMAL, write:()=>{throw new Error('Access denied')}})
    expect(() => denied(stream)).not.toThrow()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

async function listen(handler: RequestListener) {
  const server = createServer(handler)
  active.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server has no port')
  return 'http://127.0.0.1:' + address.port
}
afterEach(async () => {
  await Promise.all(active.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})
async function relay(handler: RequestListener) {
  const worker = await listen(handler)
  return listen(async (req,res) => {
    const result = await proxyMarkdownAsset(req,res,worker,'video/mp4')
    if (result === 'served') return
    res.writeHead(result === 'missing' ? 404 : 502)
    res.end()
  })
}

it('passes one exact range, validator, HEAD and 416 through the hub without browser credentials', async () => {
  const requests: unknown[] = []
  const hub = await relay((req,res) => {
    requests.push({method:req.method,range:req.headers.range,validator:req.headers['if-range'],
      cookie:req.headers.cookie, auth:req.headers.authorization, peer:req.headers['x-orchestrator-request']})
    if (req.method === 'HEAD') {
      res.writeHead(200, {'content-length':12,'etag':'"same"'})
      res.end()
    } else if (req.headers.range === 'bytes=12-') {
      res.writeHead(416, {'content-range':'bytes */12','content-length':0})
      res.end()
    } else {
      res.writeHead(206, {'content-length':4,'content-range':'bytes 8-11/12','etag':'"same"','set-cookie':'ignored'})
      res.end('data')
    }
  })
  const head = await fetch(hub, {method:'HEAD'})
  expect(head.headers.get('etag')).toBe('"same"')
  expect(head.headers.get('content-length')).toBe('12')
  expect(await head.text()).toBe('')
  const response = await fetch(hub, {headers:{range:'bytes=8-', 'if-range':'"same"',cookie:'browser',authorization:'browser'}})
  expect(response.status).toBe(206)
  expect(response.headers.get('content-length')).toBe('4')
  expect(response.headers.get('content-range')).toBe('bytes 8-11/12')
  expect(response.headers.get('content-type')).toBe('video/mp4')
  expect(response.headers.get('accept-ranges')).toBe('bytes')
  expect(response.headers.has('set-cookie')).toBe(false)
  expect(await response.text()).toBe('data')
  const eof = await fetch(hub,{headers:{range:'bytes=12-'}})
  expect(eof.status).toBe(416)
  expect(eof.headers.get('content-range')).toBe('bytes */12')
  expect(await eof.text()).toBe('')
  expect(requests).toEqual([{method:'HEAD',peer:'1'}, {method:'GET',peer:'1',range:'bytes=8-',validator:'"same"'},
    {method:'GET',peer:'1',range:'bytes=12-'}])
})

it.each([false,true])('cancels abandoned upstream reads even before headers arrive (stream started %s)', async started => {
  const ready = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const hub = await relay((_req,res) => {
    res.once('close', () => closed.resolve())
    if (started) {
      res.writeHead(206, {'content-range':'bytes 0-999999/1000000','content-length':1000000})
      res.write('first bytes')
    }
    ready.resolve()
    // The server does not close the response itself. Only downstream cancellation can finish this test.
  })
  const ac = new AbortController()
  const request = fetch(hub,{signal:ac.signal,headers:{range:'bytes=0-'}})
  await ready.promise
  if (started) {
    const reader = (await request).body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first bytes')
    await reader.cancel()
  } else {
    ac.abort()
    await expect(request).rejects.toMatchObject({name:'AbortError'})
  }
  await closed.promise
}, 4000)

it('never treats a truncated range as a complete response or retries after committing bytes', async () => {
  let count = 0
  const interrupt = Promise.withResolvers<void>()
  const hub = await relay(async (_req,res) => {
    count++
    res.writeHead(206,{'content-length':50000,'content-range':'bytes 0-49999/50000'})
    res.write('data')
    await interrupt.promise
    res.destroy()
  })
  const reader = (await fetch(hub)).body!.getReader()
  expect((await reader.read()).value?.length).toBe(4)
  interrupt.resolve()
  await expect(reader.read()).rejects.toThrow()
  expect(count).toBe(1)
})

it('distinguishes a reachable worker without the asset from a failed endpoint', async () => {
  const missing = await relay((_req,res) => {res.writeHead(404);res.end()})
  expect((await fetch(missing)).status).toBe(404)
  const failed = await relay((_req,res) => res.destroy())
  expect((await fetch(failed)).status).toBe(502)
})
