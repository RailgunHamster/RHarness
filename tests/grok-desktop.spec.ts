import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CursorConnector } from '../src/app/federation-cursor.ts'
import { desktopError, grokDesktop, type GrokPanel } from '../src/app/grok-desktop.ts'

const id = '20000000-0000-4000-8000-000000000001'
let home: string, adapter: CursorConnector, panel: GrokPanel
const perform = vi.fn(async (_p: GrokPanel, _action: string, _message?: string) => {})
function metadata(isArchived = false) {
  const dir = join(home,'.grok','agent-host-daemon','sessions',id)
  mkdirSync(dir, {recursive:true})
  writeFileSync(join(dir,'session.sqlite'),'')
  writeFileSync(join(dir,'meta.json'), JSON.stringify({sessionId:id,schemaVersion:1,title:'Example',isArchived}))
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(),'grok-bridge-'))
  metadata()
  panel = {id,key:'1.2',running:false,blocked:false,cancel:false,steer:false}
  perform.mockClear()
  adapter = new CursorConnector(home,home,()=>undefined,()=>undefined,async()=>undefined,undefined,{
    panels:async()=>new Map([[panel.id,panel]]), perform, close:()=>{},
  })
})
afterEach(() => {adapter.close(); rmSync(home,{recursive:true,force:true})})

it('allows a visible desktop chat without pretending that Agent CLI is installed', async () => {
  expect(adapter.capabilities.create).toBe(false)
  expect((await adapter.index()).sessions[0]).toMatchObject({id,grokDesktop:true,capabilities:{send:true,steer:false,cancel:false,create:false}})
  expect(await adapter.view(id)).toMatchObject({running:false,grokDesktop:true})
  await Promise.all([adapter.send(id,'中文\nsecond','same'),adapter.send(id,'中文\nsecond','same')])
  expect(perform).toHaveBeenCalledTimes(1)
  expect(perform).toHaveBeenCalledWith(panel,'send','中文\nsecond')
})

it('requires distinct native controls for steer, queue and stop', async () => {
  Object.assign(panel,{running:true,cancel:true,stopKey:'3.4'})
  expect(await adapter.view(id)).toMatchObject({running:true,capabilities:{cancel:true,steer:false}})
  await expect(adapter.send(id,'steer','1','steer')).rejects.toMatchObject({notSent:true})
  await adapter.send(id,'queue','2','queue')
  panel.steer = true
  await adapter.send(id,'steer','3','steer')
  await adapter.cancel(id)
  expect(perform.mock.calls.map(c => c[1])).toEqual(['queue','steer','stop'])
})

it('protects drafts without losing the native stop control', async () => {
  Object.assign(panel,{running:true,cancel:true,blocked:true})
  expect(await adapter.view(id)).toMatchObject({capabilities:{send:false,cancel:true}})
  await expect(adapter.send(id,'payload','1')).rejects.toMatchObject({notSent:true})
  await adapter.cancel(id)
  expect(perform).toHaveBeenCalledTimes(1)
  expect(perform).toHaveBeenCalledWith(panel,'stop')
})

it('rechecks archive status and visible identity at dispatch, even after indexing', async () => {
  await adapter.index()
  metadata(true)
  await expect(adapter.send(id,'hi','x')).rejects.toThrow('只读')
  await expect(adapter.cancel(id)).rejects.toThrow('只读')
  metadata(false)
  panel.id = '20000000-0000-4000-8000-000000000002'
  expect((await adapter.view(id)).capabilities?.send).toBe(false)
  await expect(adapter.send(id,'hi','y')).rejects.toThrow('只读')
  expect(perform).not.toHaveBeenCalled()
})

it('never sends stale steers as a new turn or sends again after unknown completion', async () => {
  await expect(adapter.send(id,'steer','1','steer')).rejects.toThrow('对应操作')
  await expect(adapter.cancel(id)).rejects.toMatchObject({notSent:true})
  perform.mockRejectedValueOnce(desktopError('unknown'))
  for (let i=0;i<2;i++) await expect(adapter.send(id,'hi','2')).rejects.toMatchObject({notSent:false})
  expect(perform).toHaveBeenCalledTimes(1)
})

it('does not operate two prompts on one panel concurrently', async () => {
  const done = Promise.withResolvers<void>()
  perform.mockImplementationOnce(() => done.promise)
  const first = adapter.send(id,'first','a')
  await expect(adapter.send(id,'second','b')).rejects.toMatchObject({notSent:true})
  done.resolve()
  await first
  expect(perform).toHaveBeenCalledTimes(1)
})

it('disables access by default and rejects ambiguous visible UUIDs', async () => {
  const host = { request:vi.fn(async () => ({panels:[panel,{...panel,key:'different'}]})), close:vi.fn() }
  const bridge = grokDesktop(home,host)
  expect((await bridge.panels()).size).toBe(0)
  await expect(bridge.perform(panel,'send','x')).rejects.toMatchObject({notSent:true})
  expect(host.request).not.toHaveBeenCalled()
  writeFileSync(join(home,'.rharness-grok-bridge.enabled'),'enabled')
  expect((await bridge.panels()).size).toBe(0)
  expect(host.request).toHaveBeenCalledTimes(process.platform==='win32' ? 1 : 0)
  bridge.close()
})
