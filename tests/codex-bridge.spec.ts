import { ChildProcess, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import WebSocket from 'ws'
import { expect, it, vi } from 'vitest'
import { runBridge } from '../src/app/codex-bridge.ts'

const path = () => '/' + randomBytes(32).toString('hex')
const health = async (url:string) => (await fetch(url.replace('ws:', 'http:') + '/health')).json()

it('exits the standalone worker and releases its listener on an uninstall request', async () => {
  const dir = mkdtempSync(join(tmpdir(),'rh-bridge-stop-'))
  const worker = join(dir,'codex-bridge.mts')
  const probe = await runBridge({port:0,path:path()})
  const url = new URL(probe.url)
  probe.close()
  copyFileSync(new URL('../src/app/codex-bridge.ts',import.meta.url),worker)
  writeFileSync(join(dir,'bridge.json'),JSON.stringify({port:Number(url.port),path:url.pathname}))
  const child = spawn(process.execPath,['--experimental-strip-types',worker],{windowsHide:true,stdio:'ignore'})
  try {
    await vi.waitFor(async () => expect((await health(probe.url)).pid).toBe(child.pid),{timeout:5000})
    writeFileSync(join(dir,'stop.request'),'stop')
    await vi.waitFor(() => expect(child.exitCode).toBe(0),{timeout:5000})
    const replacement = await runBridge({port:Number(url.port),path:path()})
    replacement.close()
  } finally {
    if (child.exitCode === null) child.kill()
    rmSync(dir,{recursive:true,force:true})
  }
})
function refuses(url:string, origin?:string) {
  return new Promise<boolean>(resolve => {
    const ws = new WebSocket(url, {origin, handshakeTimeout:1500})
    ws.once('error', () => resolve(true))
    ws.once('open', () => { ws.close(); resolve(false) })
  })
}
function mockProxy(key:string) {
  const child = new ChildProcess()
  const input = new PassThrough(), output = new PassThrough()
  const stop = vi.fn(() => { input.destroy(); output.destroy() })
  const expected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  return {child, input, output, stop, expected, pending:Buffer.alloc(0)}
}

it('verifies the desktop before touching any backend, even with the correct URL', async () => {
  const identify = vi.fn(async () => { throw new Error('wrong user or executable') })
  const start = vi.fn(() => new ChildProcess())
  const connect = vi.fn(async (_binary:string,key:string) => mockProxy(key))
  const server = await runBridge({port:0,path:path(),identify,connect,start})
  try {
    expect(await refuses(server.url+'/wrong')).toBe(true)
    expect(await refuses(server.url,'https://example.invalid')).toBe(true)
    expect(identify).not.toHaveBeenCalled()
    expect(await refuses(server.url)).toBe(true)
    expect(identify).toHaveBeenCalledOnce()
    expect(connect).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(await health(server.url)).toMatchObject({connected:0,ownedBackend:false,lastFailure:'desktop-identity'})
    await expect(runBridge({port:Number(new URL(server.url).port),path:path()})).rejects.toMatchObject({code:'EADDRINUSE'})
  } finally { server.close() }
})

it('keeps the native service independent and reconnects with a fresh stream after a proxy failure', async () => {
  const proxies: ReturnType<typeof mockProxy>[] = []
  const connect = vi.fn(async (_binary:string,key:string) => {
    const proxy = mockProxy(key)
    proxies.push(proxy)
    return proxy
  })
  const start = vi.fn(() => new ChildProcess())
  const server = await runBridge({port:0,path:path(),identify:async ()=>'official',connect,start})
  try {
    const client = new WebSocket(server.url)
    await once(client,'open')
    expect(await health(server.url)).toMatchObject({connected:1,ownedBackend:false})
    const response = once(client,'message')
    proxies[0]!.output.write(Buffer.from([0x81,2,79,75]))
    expect((await response)[0].toString()).toBe('OK')
    const closed = once(client,'close')
    proxies[0]!.child.emit('exit',1)
    await closed
    const next = new WebSocket(server.url)
    await once(next,'open')
    expect(proxies[1]!.input.readableLength).toBe(0)
    expect(start).not.toHaveBeenCalled()
    const done = once(next,'close')
    next.terminate()
    await done
  } finally { server.close() }
})

it('starts just one local backend for simultaneous first connections and recovers after its exit', async () => {
  const backend = new ChildProcess()
  const start = vi.fn(() => backend)
  let attempts = 0
  const server = await runBridge({port:0, path:path(), identify:async ()=>'official', start,
    connect: async (_, key) => {
      if (++attempts <= 2 || attempts === 5) throw new Error('socket unavailable')
      return mockProxy(key)
    },
  })
  try {
    const clients = [new WebSocket(server.url),new WebSocket(server.url)]
    await Promise.all(clients.map(c=>once(c,'open')))
    expect(start).toHaveBeenCalledTimes(1)
    expect(await health(server.url)).toMatchObject({connected:2,ownedBackend:true})
    backend.emit('exit',1)
    const next = new WebSocket(server.url)
    await once(next,'open')
    expect(start).toHaveBeenCalledTimes(2)
    for (const client of [...clients,next]) client.terminate()
  } finally { server.close() }
})
