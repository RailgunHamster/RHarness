import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startStandaloneServer } from '../src/server/standalone.ts'
import { NativeRuntime } from '../src/server/native-plugin.ts'
import {
  createDeviceGroup, createGroupInvitation, createJoinRequest, ensureDeviceIdentity,
  DISCOVERY_TAG, redeemGroupInvitation, retagOwnClaims, signClaim, verifyAndExtractGroupMembers, verifySignedClaim,
} from '../src/app/device-group.ts'
import { KV } from '../src/kv.ts'

it('routes discovery and feedback to the tagged member, keeps local sources private and fails closed on stale tags and disconnection',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'discovery-owner-'))
  const open=(name:string)=>startStandaloneServer({host:'127.0.0.1',port:0,stateDir:join(dir,name),repoDir:dir,liveAgents:false})
  const a=await open('owner'), b=await open('panel')
  let online=true
  const identity=(server:typeof a,deviceName:string,tag:string)=>({...ensureDeviceIdentity(undefined,server.port),deviceName,
    hostname:'127.0.0.1',lanIps:[],tailscaleIps:[],endpoints:[server.url],tags:['both',tag]})
  const main=identity(a,'Station','always-on'), panel=identity(b,'Desk',DISCOVERY_TAG)
  const assign=(deviceId:string,generation:number)=>({tag:DISCOVERY_TAG,deviceId,generation})
  const first=createDeviceGroup(main)
  const packet=redeemGroupInvitation(main,first,createGroupInvitation(main,first,false).token,createJoinRequest(panel))
  const raw=(server:typeof a,path:string,body?:unknown)=>fetch(server.url+'/orchestrator/standalone/'+path,{
    method:body===undefined?'GET':'POST',headers:{'x-orchestrator-request':'1','content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body)})
  const call=async(server:typeof a,path:string,body?:unknown)=>{
    const res=await raw(server,'discovery'+path,body)
    const value=await res.json()
    expect(res.ok,JSON.stringify(value)).toBe(true)
    return value
  }
  const second=new NativeRuntime(join(dir,'panel'),{RHARNESS_PROACTIVE_DISCOVERY:'0'})
  try{
    for(const [server,id] of [[a,main],[b,panel]] as const){
      server.runtime.store.set(KV.deviceGroup.identity,id)
      server.runtime.store.set(KV.deviceGroup.packet,packet)
      server.runtime.store.set(KV.plugins.state,{disabledPlugins:['dsh-personal-skills']})
    }
    expect((await raw(b,'discovery/peer',{command:{kind:'root'}})).status).toBe(403)
    const initial=await call(b,'/placement')
    expect(initial.error).toContain(DISCOVERY_TAG)
    expect(initial.choices).toEqual([{deviceId:main.deviceId,name:'Station'},{deviceId:panel.deviceId,name:'Desk'}])
    expect((await raw(b,'discovery/config')).status).toBe(409)
    await expect(second.request('news.discovery','discovery.status',{})).rejects.toThrow()
    expect(verifyAndExtractGroupMembers(packet).every(m=>!m.tags.includes(DISCOVERY_TAG))).toBe(true)
    for(const tag of ['both','always-on','missing']){
      expect((await raw(b,'discovery/placement',{tag,deviceId:main.deviceId,generation:0})).status).toBe(400)
    }
    expect((await raw(b,'device-group/retag',{addTags:[DISCOVERY_TAG]})).status).toBe(409)
    expect((await raw(b,'discovery/placement',assign('0'.repeat(64),0))).status).toBe(409)
    const route=await call(b,'/placement',assign(main.deviceId,0))
    expect(route).toMatchObject({owner:'Station',local:false,tag:'主动发现',generation:1})
    expect(await call(a,'/placement')).toMatchObject({owner:'Station',local:true,generation:1})
    expect(await call(b,'/placement',assign(main.deviceId,1))).toEqual(route)
    const old=await call(a,'/config')
    for(const node of ['panel','owner'])writeFileSync(join(dir,node,'model-catalog-cache.json'),JSON.stringify({
      catalogVersion:3,groups:[{id:'ollama-local',label:'private name',models:[
        {id:node+'-text',key:'private'},{id:node+'-vision',endpoint:'https://example.test'}]}]
    }))
    await call(a,'/config',{revision:old.revision,sources:{enabled:false,includePersonalAssistant:false,noteFolders:[dir]}})
    const signed=b.runtime.store.get(KV.deviceGroup.packet)!
    expect(verifySignedClaim(signed.root).discovery?.deviceId).toBe(main.deviceId)
    const roleHolders=async(server:typeof a)=> (await (await raw(server,'nodes')).json()).nodes
      .filter((n:{tags:string[]})=>n.tags.includes(DISCOVERY_TAG)).map((n:{id:string})=>n.id)
    expect(await roleHolders(a)).toEqual(['local'])
    expect(await roleHolders(b)).toEqual(['station'])
    expect((await raw(a,'discovery/placement',assign(panel.deviceId,0))).status).toBe(409)
    expect((await raw(b,'device-group/sync',{packet})).ok).toBe(false)
    await expect(second.request('news.discovery','discovery.status',{})).rejects.toThrow()
    const s=await call(b,'/config')
    const analysisModel={provider:'ollama-local',model:'owner-text'},visionModel={provider:'ollama-local',model:'owner-vision'}
    expect(s.models).toEqual([analysisModel,visionModel])
    expect((await raw(b,'discovery/config',{revision:s.revision,sources:{...s.sources,
      model:{provider:'ollama-local',model:'panel-text'}}})).status).toBe(409)
    a.runtime.store.set(KV.browser.paused,true)
    const preview={keyword:'coffee',platform:'bilibili',generation:1}
    const observe={kind:'observe',id:'first',platform:'bilibili',value:'find coffee reviews',channels:['search'],depth:'read'}
    const trial=await call(b,'/trial',{task:observe,generation:1,openDetails:true})
    expect((await raw(b,'discovery/trial',{ticket:trial.ticket,generation:0})).status).toBe(409)
    expect((await raw(b,'discovery/history',{generation:0})).status).toBe(409)
    const frameId='a'.repeat(64)
    expect((await raw(b,'discovery/frame',{id:frameId,generation:0})).status).toBe(409)
    expect((await raw(b,'discovery/recapture',{id:frameId,generation:0})).status).toBe(409)
    expect((await raw(b,'discovery/recheck',{id:frameId,generation:0})).status).toBe(409)
    expect((await raw(b,'discovery/recheck',{id:frameId,generation:1})).ok).toBe(false)
    expect((await raw(b,'discovery/frame',{id:'device-group-identity',generation:1})).ok).toBe(false)
    expect((await raw(b,'discovery/recapture',{id:frameId,url:'https://example.test',generation:1})).ok).toBe(false)
    const db = new DatabaseSync(join(dir,'owner','orchestrator.sqlite'))
    const jpeg='/9j/'+ 'YQAA'.repeat(25000)
    try {
      const put=db.prepare('INSERT INTO kv(key,value) VALUES(?,?)')
      put.run('discovery-frames-v1',JSON.stringify({[frameId]:'matched'}))
      put.run('discovery-frames-v1/'+frameId,JSON.stringify(jpeg))
    } finally { db.close() }
    expect(await call(b,'/frame',{id:frameId,generation:1})).toEqual({id:frameId,image:jpeg})
    await expect(second.request('news.discovery','discovery.frame',{body:{id:frameId}})).rejects.toThrow()
    await vi.waitFor(async()=>expect(await call(b,'/trial',{ticket:trial.ticket,generation:1})).toMatchObject({
      running:false,cards:[],report:{status:'needsModel'}
    }))
    expect(await call(b,'/preview',preview)).toEqual({status:'paused'})
    expect(await call(b,'/history',{generation:1})).toEqual({runs:[],run:null})
    expect((await raw(b,'discovery/preview',{...preview,platform:'other'})).ok).toBe(false)
    expect((await raw(b,'discovery/preview',{...preview,generation:0})).status).toBe(409)
    expect(await call(b,'/config')).toEqual(s)
    expect(a.runtime.store.get(KV.discovery.state)).toBeUndefined()
    expect((await raw(b,'discovery/run',{generation:0})).status).toBe(409)
    expect(s.remote).toBe(true)
    expect(s.sources.noteFolders).toBeUndefined()
    expect((await raw(b,'discovery/inspect',{root:dir})).status).toBe(403)
    expect((await raw(b,'discovery/config',{revision:s.revision,sources:{...s.sources,noteFolders:[dir]}})).status).toBe(403)
    const task={id:'example',platform:'bilibili',kind:'keyword',value:'coffee',brief:'comparisons',once:false,enabled:true}
    const shared=await call(b,'/config',{revision:s.revision,sources:{...s.sources,enabled:true,web:false,sharePicks:true,notify:true,
      model:visionModel,tasks:[task],social:{bilibili:{track:true}}}})
    expect((await call(a,'/config')).sources).toMatchObject({model:visionModel})
    expect(shared.sources.tasks).toEqual([task])
    expect((await call(a,'/config')).sources.noteFolders).toEqual([dir])
    expect((await raw(b,'discovery/placement',assign(panel.deviceId,1))).status).toBe(409)
    await call(b,'/run',{})
    await vi.waitFor(async()=>expect(await call(b,'')).toMatchObject({running:false,reports:[{taskId:'example',status:'paused'}]}),{timeout:6000})
    const activity=await call(b,'/history',{generation:1})
    expect(activity.run).toMatchObject({status:'partial',stored:0,notices:0,sources:[{status:'paused'}]})
    expect(await call(a,'/history',{id:activity.run.id})).toEqual(activity)
    expect((await raw(b,'discovery/history',{id:'device-group-identity',generation:1})).ok).toBe(false)
    expect(JSON.parse(readFileSync(join(dir,'owner','discovery-sources.json'),'utf8')).tasks).toEqual([task])
    const at=new Date().toISOString()
    const card={id:'result',title:'Sample',firstSeenAt:at,publishedAt:at,reason:'match',nextStep:'read',sources:['https://example.test/'],share:true}
    a.runtime.store.set(KV.discovery.state,{nextAt:Date.now()+3600000,candidates:[card]})
    a.runtime.store.set(KV.clawfeed.items,[{id:card.id,user:'test',tag:'Proactive discovery',message:'sample',at}])
    expect((await (await raw(b,'personal-notices')).json()).items).toContainEqual(expect.objectContaining({title:'Sample'}))
    await call(b,'/feedback',{id:card.id,action:'dismiss'})
    expect((await call(a,'')).candidates[0].feedback).toBe('dismiss')
    expect((await (await raw(b,'personal-notices')).json()).items).toHaveLength(0)
    b.runtime.store.set(KV.deviceGroup.packet,retagOwnClaims(signed,main,['both']))
    expect((await call(b,'')).candidates[0].feedback).toBe('dismiss')
    const legacy=signClaim({...verifySignedClaim(signed.root),discovery:{tag:'always-on',deviceId:main.deviceId,generation:1}},main.privateKeyPem)
    b.runtime.store.set(KV.deviceGroup.packet,{...signed,root:legacy})
    expect((await raw(b,'discovery')).status).toBe(409)
    b.runtime.store.set(KV.deviceGroup.packet,signed)
    const off = await call(b,'/config',{revision:shared.revision,sources:{...shared.sources,enabled:false}})
    expect(off.sources.enabled).toBe(false)
    expect(await call(a,'/placement',assign(panel.deviceId,1))).toMatchObject({generation:2,owner:'Desk'})
    expect(await roleHolders(a)).toEqual(['desk'])
    expect(await roleHolders(b)).toEqual(['local'])
    expect((await call(a,'')).candidates).toHaveLength(0)
    expect((await call(b,'/config')).sources.tasks).toHaveLength(0)
    expect((await raw(b,'discovery/config',{generation:1,revision:off.revision,sources:off.sources})).status).toBe(409)
    expect(await call(a,'/placement',assign(main.deviceId,2))).toMatchObject({generation:3,owner:'Station'})
    b.runtime.store.set(KV.deviceGroup.packet,signed)
    expect(await call(b,'/placement')).toMatchObject({generation:3,owner:'Station'})
    expect((await call(b,'/config')).sources.tasks).toEqual([task])
    expect((await call(b,'')).candidates[0].feedback).toBe('dismiss')
    await a.stop();online=false
    expect((await raw(b,'discovery/run',{})).status).toBe(503)
    expect((await raw(b,'discovery')).status).toBe(503)
    expect(existsSync(join(dir,'panel','discovery-sources.json'))).toBe(false)
    expect(b.runtime.store.get(KV.discovery.state)).toBeUndefined()
    expect(b.runtime.store.get(KV.discovery.feedback)).toBeUndefined()
  }finally{
    await second.stop()
    await b.stop()
    if(online)await a.stop()
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  }
},45000)
