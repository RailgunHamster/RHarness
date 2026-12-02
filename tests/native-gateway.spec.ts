import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { NativeRuntime } from '../src/server/native-plugin.ts'
import { gatewayCompatibility } from '../src/app/cluster-update-and-backup.ts'

it('hot-swaps a packaged plugin on the existing Rust process and retains the last valid graph after a rejected update and cold start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rh-test-gateway-'))
  const lib = join(dir,'lib')
  const root = join(lib,'native/assistant')
  const rid = ({win32:'win',darwin:'osx',linux:'linux'} as Record<string,string>)[process.platform] + '-' + process.arch
  const shipped = join(process.cwd(),'.artifacts/native/assistant')
  cpSync(join(shipped,rid),join(root,rid),{recursive:true})
  cpSync(join(shipped,'drivers'),join(root,'drivers'),{recursive:true})
  copyFileSync(join(shipped,'host-source.json'),join(root,'host-source.json'))
  const state = join(dir,'state')
  mkdirSync(state)
  const runtime = () => new NativeRuntime(state,{RHARNESS_PROACTIVE_DISCOVERY:'0'},dir)
  let node = runtime()
  type Status = {pid:number;generation:string;reloadError:string|null;plugins:{id:string;pid:number}[]}
  const status = async () => await node.request('','gateway.status') as Status
  try {
    const original = await status()
    expect(original).toMatchObject({core:{name:'rh-cordis',version:'0.1.0'}})
    expect(original.plugins).toEqual(expect.arrayContaining([
      expect.objectContaining({id:'workspace.records',state:'Active',manifest:expect.objectContaining({id:'workspace.records'})}),
    ]))
    const hostHash = gatewayCompatibility(lib)
    const profilePath = join(root,rid,'profile.json')
    const profile = JSON.parse(readFileSync(profilePath,'utf8'))
    const driverPath = join(root,'drivers/evaluate.mjs')
    writeFileSync(driverPath,readFileSync(driverPath,'utf8') + '\n')
    for (const p of profile.plugins) p.revision = createHash('sha256')
      .update(readFileSync(join(root,rid,p.program))).update(readFileSync(driverPath)).digest('hex')
    writeFileSync(profilePath,JSON.stringify(profile))
    expect(gatewayCompatibility(lib)).toBe(hostHash)
    await node.refreshPlugins()
    const updated = await status()
    expect(updated.pid).toBe(original.pid)
    expect(updated.generation).not.toBe(original.generation)
    expect(updated.plugins.find(p=>p.id==='news.discovery')!.pid).not.toBe(original.plugins.find(p=>p.id==='news.discovery')!.pid)
    profile.plugins[0].routes['/orchestrator/standalone/missing'] = 'method.missing'
    writeFileSync(profilePath,JSON.stringify(profile))
    await expect(node.refreshPlugins()).rejects.toThrow(/rejected/)
    expect((await status()).generation).toBe(updated.generation)
    await node.stop()
    node = runtime()
    expect((await status()).generation).toBe(updated.generation)
    expect(await node.request('news.discovery','discovery.status')).toMatchObject({processorAvailable:true})
    await expect(node.request('news.discovery','lifecycle.drain')).rejects.toMatchObject({status:404})
    delete profile.plugins[0].routes['/orchestrator/standalone/missing']
    profile.plugins[0].requires = ['workspace.records']
    writeFileSync(profilePath,JSON.stringify(profile))
    const restore = await node.refreshPlugins()
    const repaired = await status()
    expect(repaired.reloadError).toBeNull()
    expect(repaired.plugins).toContainEqual(expect.objectContaining({id:profile.plugins[0].id,
      manifest:expect.objectContaining({requires:[expect.objectContaining({id:'workspace.records'})]})}))
    await restore()
    expect((await status()).generation).toBe(updated.generation)
    writeFileSync(join(lib,'standalone.js'),'new host')
    expect(gatewayCompatibility(lib)).not.toBe(hostHash)
  } finally {
    await node.stop()
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  }
})
