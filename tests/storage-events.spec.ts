import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { AssistantEvents } from '../src/app/assistant-events.ts'
import { StorageService } from '../src/app/storage-service.ts'
import * as collector from '../src/app/storage-health.ts'
import { WorkspaceRecords } from '../src/app/workspace-records.ts'
import { createDeviceGroup, createGroupInvitation, createJoinRequest, ensureDeviceIdentity, redeemGroupInvitation } from '../src/app/device-group.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'
import { KV } from '../src/kv.ts'

const at = '2026-12-02T05:00:00.000Z'
const disk: collector.Disk = {id:'a'.repeat(24),model:'Example 14 TB',slot:'/dev/sda',state:'awake',observed:at,passed:true,counters:{5:16},temperature:31}
const snap: collector.Snapshot = {at,disks:[disk],pools:[{name:'Data',status:'Healthy',layout:'Mirror'}],volumes:[],notes:[]}
afterEach(() => vi.restoreAllMocks())

it('keeps sleeping/offline samples distinct and preserves usable SMART data with health status bits', () => {
  const dev = collector.parseDevices('DEVICESCAN\n/dev/sda -d ata -W 5,48,55 # monitor')[0]!
  expect(dev).toMatchObject({slot:'/dev/sda',warning:48,critical:55})
  expect(collector.decodeDisk(dev,{smartctl:{exit_status:3,messages:[{string:'Device is in STANDBY mode'}]}},at,disk)).toMatchObject({id:disk.id,state:'standby',observed:at})
  expect(collector.decodeDisk(dev,{smartctl:{exit_status:2}},at,disk).state).toBe('unavailable')
  const result=collector.decodeDisk(dev,{smartctl:{exit_status:8},model_name:'HDD',serial_number:'01',smart_status:{passed:false},
    ata_smart_self_test_log:{standard:{table:[{status:{passed:true,string:'Completed without error'},lifetime_hours:900}]}},
    ata_smart_attributes:{table:[{id:5,raw:{value:17}}]}},at)
  expect(result).toMatchObject({passed:false,counters:{5:17},testPassed:true,testHours:900})
  expect(JSON.stringify(result)).not.toContain('serial_number')
})

it('keeps a durable first baseline, deduplicates events, and emits one alert per observed transition', () => {
  const dir=mkdtempSync(join(tmpdir(),'rh-events-')), path=join(dir,'events.sqlite')
  let db=new AssistantEvents(path)
  try {
    db.save('owner',snap)
    expect(db.list()).toEqual([])
    const changed={...snap,at:'2026-12-02T06:00:00.000Z',disks:[{...disk,counters:{5:17},temperature:56}],pools:[{name:'Data',status:'Warning',layout:'Mirror'}]}
    db.save('owner',changed); db.save('owner',changed)
    db.close(); db=new AssistantEvents(path)
    db.save('owner',{...changed,at:'2026-12-02T07:00:00.000Z'})
    expect(db.pending()).toHaveLength(3)
    for(const event of db.pending()) db.delivered(event.id)
    db.save('owner',{...snap,at:'2026-12-02T08:00:00.000Z',disks:[{...disk,counters:{5:17}}]})
    expect(db.list().filter(e=>e.severity==='recovery')).toHaveLength(2)
    expect(db.list().find(e=>e.title.includes('05'))?.text).toBe('16 → 17')
    const row={id:100,level:2,at,text:'Device: /dev/sda, Temperature critical'}
    db.smartd('owner',row); db.smartd('owner',{...row,id:101})
    expect(db.pending()).toHaveLength(1)
    const arbitrary={source:'backup',key:'run-123',title:'备份完成',text:'验证通过',data:{files:4}}
    const first=db.publish('owner',arbitrary)
    expect(db.publish('owner',arbitrary)).toEqual(first)
    expect(db.publish('other',arbitrary).id).not.toBe(first.id)
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}) }
})

it('retains failed critical deliveries and delivers once on retry while keeping ordinary events on the web', async () => {
  const db = new AssistantEvents(':memory:'), id = ensureDeviceIdentity(undefined, 60000)
  const deliver = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(undefined)
  const service = new StorageService({db:()=>db,identity:()=>id,peers:()=>[],canDeliver:()=>true,enabled:()=>false,
    once:async (_k,_d,run)=>run(),deliver})
  try {
    const input = {source:'backup',key:'urgent',title:'校验失败',text:'摘要不符',severity:'critical' as const}
    db.publish(id.deviceId,input); db.publish(id.deviceId,{...input,key:'ok',severity:'info'})
    await service.tick()
    expect(db.pending()).toHaveLength(1)
    await service.tick(); db.publish(id.deviceId,input); await service.tick()
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(db.pending()).toHaveLength(0)
    expect(db.list()).toHaveLength(2)
  } finally {await service.close(); db.close()}
})

it('serves signed remote snapshots without automatic collection, keeps offline history and runs reviewed tests only once', async () => {
  const root=mkdtempSync(join(tmpdir(),'rh-storage-peers-'))
  const open=(name:string)=>startStandaloneServer({host:'127.0.0.1',port:0,stateDir:join(root,name),repoDir:root,liveAgents:false})
  const a=await open('a'), b=await open('b')
  let bOnline=true
  const records=new WorkspaceRecords(join(root,'a','workspace-records.sqlite'))
  const smart=vi.spyOn(collector,'collectStorage').mockResolvedValue(snap)
  const run=vi.spyOn(collector,'startSelfTest').mockResolvedValue({state:'started',device:disk.id,type:'short',startedAt:at})
  try {
    const identity=(s:typeof a,name:string)=>({...ensureDeviceIdentity(undefined,s.port),deviceName:name,hostname:'127.0.0.1',
      tailscaleDnsName:'localhost',tailscaleIps:[],lanIps:[],endpoints:[s.url]})
    const alice=identity(a,'Panel'), bob=identity(b,'Storage'), group=createDeviceGroup(alice)
    const packet=redeemGroupInvitation(alice,group,createGroupInvitation(alice,group,false).token,createJoinRequest(bob))
    for (const [s,id] of [[a,alice],[b,bob]] as const) {
      s.runtime.store.set(KV.deviceGroup.identity,id); s.runtime.store.set(KV.deviceGroup.packet,packet)
      s.runtime.store.set(KV.plugins.state,{disabledPlugins:['dsh-personal-skills']})
    }
    const query=(s:typeof a,path:string,body?:unknown)=>fetch(s.url+'/orchestrator/standalone/'+path,{
      method:body===undefined?'GET':'POST',headers:{'x-orchestrator-request':'1','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)})
    expect((await (await query(a,'storage/health?node=Storage')).json()).history).toEqual([])
    expect(smart).not.toHaveBeenCalled()
    expect((await query(a,'storage/peer',{command:{kind:'test'}})).status).toBe(403)
    expect((await (await query(a,'storage/refresh?node=Storage',{})).json()).snapshot).toEqual(snap)
    expect(smart).toHaveBeenCalledTimes(1)
    const event={source:'ci',key:'build-91',title:'完成',text:'all green',type:'build',data:{tests:12}}
    expect((await query(b,'assistant/events',event)).status).toBe(200)
    await query(b,'assistant/events',event)
    const feed=await (await query(a,'personal-notices')).json()
    expect(feed.items).toHaveLength(1)
    expect(feed.items[0]).toMatchObject({...event,origin:bob.deviceId})
    const candidate={id:'discovery-1',title:'Sample',firstSeenAt:at,publishedAt:at,reason:'match',nextStep:'read',sources:['https://example.org/item']}
    b.runtime.store.set(KV.clawfeed.items,[candidate.id,'discovery-2'].map(id=>({id,tag:'Proactive discovery',user:'test',at,message:'msg'})))
    b.runtime.store.set(KV.discovery.state,{nextAt:Date.now()+3600000,candidates:[candidate,{...candidate,id:'discovery-2',share:true}]})
    expect((await (await query(a,'personal-notices')).json()).items).toHaveLength(1)
    writeFileSync(join(root,'b','discovery-sources.json'),JSON.stringify({enabled:true,notify:true,sharePicks:true}))
    for (let i=0;i<2;i++) {
      const items=(await (await query(a,'personal-notices')).json()).items
      expect(items).toHaveLength(2)
      expect(items).toContainEqual(expect.objectContaining({origin:bob.deviceId,key:'discovery-2',type:'discovery.news'}))
    }
    const propose=()=>records.propose('claw-assistant-main','storage_run_selftest',bob.deviceId,{node:'Storage',device:disk.id,type:'short',model:disk.model})
    const skipped=propose()
    await query(a,'workspace/decide',{id:skipped.id,revision:skipped.revision,approve:false})
    expect(run).not.toHaveBeenCalled()
    const action=propose(), decision={id:action.id,revision:action.revision,approve:true}
    expect((await (await query(a,'workspace/decide',decision)).json()).state).toBe('done')
    await query(a,'workspace/decide',decision)
    expect(run).toHaveBeenCalledTimes(1)
    await b.stop(); bOnline=false
    const offline=await (await query(a,'storage/health?node=Storage')).json()
    expect(offline.error).toBeTruthy(); expect(offline.snapshot).toEqual(snap)
    expect(smart).toHaveBeenCalledTimes(1)
  } finally { records.close(); await a.stop(); if(bOnline) await b.stop(); rmSync(root,{recursive:true,force:true}) }
},40_000)
