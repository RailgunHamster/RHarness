import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  signClaim, signOperation, validOperation, verifyAndExtractGroupMembers, verifySignedClaim,
  type DeviceGroupPacket, type DeviceIdentityRecord, type GroupClaim, type PeerOperation, type SignedGroupClaim,
} from './device-group.ts'
import { diagnosticEndpoints } from './node-connectivity.ts'

const domain = 'rh-discovery-v1'
const methods = z.enum(['discovery.status','discovery.settings','discovery.configure','discovery.run','discovery.feedback','discovery.notices'])
const assignment = z.object({ tag:z.string().trim().min(1).max(80), generation:z.number().int().nonnegative() }).strict()
const command = z.discriminatedUnion('kind',[
  z.object({ kind:z.literal('root') }),
  z.object({ kind:z.literal('select'), change:assignment }),
  z.object({ kind:z.literal('install'), root:z.object({payload:z.string(),signature:z.string()}) }),
  z.object({ kind:z.literal('invoke'), generation:z.number().int().positive(), method:methods, body:z.record(z.string(),z.unknown()) }),
])
type Command = z.infer<typeof command>
type Body = Record<string,unknown>
type Dependencies = {
  identity: () => DeviceIdentityRecord
  packet: () => DeviceGroupPacket | undefined
  save: (packet:DeviceGroupPacket) => void
  endpoints: (member:GroupClaim) => string[]
  invoke: (method:string,body:Body,remote:boolean) => Promise<unknown>
}

/** An actionable placement or peer failure, including the status to send to the operator. */
export class DiscoveryRouteError extends Error {
  constructor(message:string, readonly status=409) { super(message) }
}

export function guardDiscoveryRoot(current:DeviceGroupPacket, next:DeviceGroupPacket) {
  const before = verifySignedClaim(current.root), after = verifySignedClaim(next.root)
  if (before.publicKeyB64 !== after.publicKeyB64 || before.groupId !== after.groupId || before.groupId !== current.groupId)
    throw new DiscoveryRouteError('设备组根身份不匹配')
  const old = before.discovery, selected = after.discovery
  if (old && (!selected || selected.generation < old.generation ||
    (selected.generation === old.generation && (selected.tag !== old.tag || selected.deviceId !== old.deviceId))))
    throw new DiscoveryRouteError('拒绝旧版发现节点分配')
}

/** Routes signed group operations to one pinned tag owner. Only that node opens discovery storage. */
export class DiscoveryRouter {
  private replies = new Map<string,{expires:number;promise:Promise<unknown>}>()
  private preferred = new Map<string,string>()
  private selecting = false
  constructor(private readonly deps:Dependencies) {}

  private group() {
    const packet = this.deps.packet()
    if (!packet) return
    const members = verifyAndExtractGroupMembers(packet)
    const root = verifySignedClaim(packet.root)
    const authority = members.find(m => m.publicKeyB64 === root.publicKeyB64)
    if (!authority || !members.some(m => m.deviceId === this.deps.identity().deviceId))
      throw new DiscoveryRouteError('当前节点不在已验证的设备组中')
    return { packet, members, root, authority }
  }

  private resolve() {
    const group = this.group()
    const selected = group?.root.discovery
    if (!group || !selected) return
    const matches = group.members.filter(m => m.tags.includes(selected.tag))
    if (matches.length !== 1 || matches[0]!.deviceId !== selected.deviceId)
      throw new DiscoveryRouteError('发现标签未唯一匹配原节点，请重新分配')
    return {owner:matches[0]!, generation:selected.generation}
  }

  private install(root:SignedGroupClaim) {
    const current = this.deps.packet()
    if (!current) throw new DiscoveryRouteError('未配对')
    const packet = {...current,root}
    verifyAndExtractGroupMembers(packet)
    guardDiscoveryRoot(current,packet)
    const next = verifySignedClaim(root)
    if ((next.discovery?.generation ?? 0) > (verifySignedClaim(current.root).discovery?.generation ?? 0))
      this.deps.save({...packet, updatedAt:next.issuedAt})
  }

  async placement(change?:unknown) {
    const group = this.group()
    const self = this.deps.identity()
    if (change !== undefined) {
      const parsed = assignment.safeParse(change)
      if (!parsed.success || !group) throw new DiscoveryRouteError('请选择设备组内唯一标签',400)
      const root = group.authority.deviceId === self.deviceId ? await this.select(parsed.data) :
        await this.send(group.authority, {kind:'select',change:parsed.data})
      this.install(root as SignedGroupClaim)
      return this.describe()
    }
    // A gateway that was offline during a change can catch up from its pinned group root.
    if (group && group.authority.deviceId !== self.deviceId) {
      try {
        const signed = await this.send(group.authority,{kind:'root'})
        this.install(signed as SignedGroupClaim)
      } catch { /* A cached signed assignment still works when the authority is down. */ }
    }
    return this.describe()
  }

  private describe() {
    const group = this.group(), selected = group?.root.discovery
    const members = group?.members ?? []
    const choices = [...new Set(members.flatMap(m=>m.tags))].flatMap(tag=>{
      const matches = members.filter(m=>m.tags.includes(tag))
      return matches.length === 1 ? [{tag,name:matches[0]!.deviceName}] : []
    })
    const self = this.deps.identity()
    let owner:GroupClaim|undefined, error:string|undefined
    try { owner = this.resolve()?.owner } catch (e) {error=(e as Error).message}
    return {choices, generation:selected?.generation ?? 0, tag:selected?.tag,
      owner:owner?.deviceName ?? (selected ? undefined : self.deviceName), local:!selected || owner?.deviceId === self.deviceId,error}
  }

  private async select(change:z.infer<typeof assignment>): Promise<SignedGroupClaim> {
    const group = this.group(), self = this.deps.identity()
    if (!group || group.authority.deviceId !== self.deviceId) throw new DiscoveryRouteError('仅设备组根节点可签发分配',403)
    if (this.selecting || (group.root.discovery?.generation ?? 0) !== change.generation)
      throw new DiscoveryRouteError('节点分配已变更，请刷新')
    const matches = group.members.filter(m=>m.tags.includes(change.tag))
    if (matches.length !== 1) throw new DiscoveryRouteError('请选择只匹配一台节点的标签')
    const owner = matches[0]!
    this.selecting = true
    try {
      const old = group.root.discovery
      const previous = old && group.members.filter(m=>m.tags.includes(old.tag))
      if (old && old.deviceId !== owner.deviceId && previous?.length === 1 && previous[0]!.deviceId === old.deviceId) {
        const status = await this.invoke('discovery.status',{}) as {running:boolean;enabled:boolean}
        if (status.running || status.enabled) throw new DiscoveryRouteError('请先关闭原节点的主动发现并等待查找结束')
      }
      if (owner.deviceId !== self.deviceId) await this.send(owner,{kind:'root'})
      const current=this.deps.packet()
      if (current?.root.signature !== group.packet.root.signature || current.updatedAt !== group.packet.updatedAt)
        throw new DiscoveryRouteError('设备组已变更，请刷新')
      const root = signClaim({...group.root,issuedAt:new Date().toISOString(),
        discovery:{tag:change.tag,deviceId:owner.deviceId,generation:change.generation+1}},self.privateKeyPem)
      this.install(root)
      const peers=group.members.filter(m=>m.deviceId!==self.deviceId)
      const results=await Promise.allSettled(peers.map(m=>this.send(m,{kind:'install',root})))
      if (results.some((r,i)=>peers[i]!.deviceId===owner.deviceId && r.status==='rejected'))
        throw new DiscoveryRouteError('分配已保存，目标节点尚未确认，请检查连接后刷新',503)
      return root
    } finally { this.selecting = false }
  }

  async invoke(method:string,body:Body) {
    const route = this.resolve()
    if (body.generation !== undefined && body.generation !== (route?.generation ?? 0))
      throw new DiscoveryRouteError('发现节点已变更，请重新打开面板')
    if (!route || route.owner.deviceId === this.deps.identity().deviceId) return this.deps.invoke(method,body,false)
    const parsed = methods.safeParse(method)
    if (!parsed.success) throw new DiscoveryRouteError('目录和文件来源请在执行节点本机管理',403)
    return this.send(route.owner,{kind:'invoke',method:parsed.data,generation:route.generation,body})
  }

  async receive(raw:Body) {
    const self = this.deps.identity(), proof=raw.proof as PeerOperation
    const group = this.group()
    const issuer = group?.members.find(m=>m.publicKeyB64 === proof?.issuer)
    if (!group || !issuer || !validOperation(proof,domain,[self.deviceId,raw.command],[issuer.publicKeyB64])) return
    const handle = async () => {
      const cmd=command.parse(raw.command)
      if (cmd.kind==='root') return group.packet.root
      if (cmd.kind==='install') {
        if (issuer.deviceId !== group.authority.deviceId) throw new DiscoveryRouteError('未授权的分配',403)
        this.install(cmd.root)
        return true
      }
      if (cmd.kind==='select') return this.select(cmd.change)
      const route=this.resolve()
      if (!route || route.owner.deviceId!==self.deviceId || cmd.generation!==route.generation)
        throw new DiscoveryRouteError('发现节点分配已变更，请刷新')
      return this.deps.invoke(cmd.method,cmd.body,true)
    }
    for (const [k,v] of this.replies) if (v.expires<Date.now()) this.replies.delete(k)
    const key=proof.issuer+'/'+proof.key
    let result:unknown
    try {
      // Retrying another address must not run a collection or change a setting twice.
      const op=raw.command as Partial<Command> | undefined
      const write=op?.kind==='select' || op?.kind==='invoke' && !['discovery.status','discovery.settings','discovery.notices'].includes(op.method!)
      if (!write) result={value:await handle()}
      else {
        let pending=this.replies.get(key)
        if (!pending) {
          if (this.replies.size>=256) throw new DiscoveryRouteError('请求过多',429)
          pending={expires:proof.at+300_000,promise:handle()}
          this.replies.set(key,pending)
        }
        result={value:await pending.promise}
      }
    } catch(e) {
      result={error:e instanceof Error ? e.message : '发现操作失败',status:(e as {status?:number})?.status ?? 400}
    }
    return {result,proof:signOperation(self,proof.key,domain+'/reply',result)}
  }

  private async send(to:GroupClaim,cmd:Command): Promise<unknown> {
    const self=this.deps.identity()
    const proof=signOperation(self,randomUUID(),domain,[to.deviceId,cmd])
    const urls=diagnosticEndpoints([this.preferred.get(to.deviceId) ?? '',...this.deps.endpoints(to)])
    const limit = cmd.kind==='select'?24_000:cmd.kind==='invoke'?cmd.method==='discovery.notices'?2000:12_000:4_000
    const deadline=Date.now()+limit
    for(const url of urls) {
      const remaining=deadline-Date.now()
      if (remaining<=0) break
      try {
        const response=await fetch(url+'/orchestrator/standalone/discovery/peer',{
          method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:cmd,proof}),
          signal:AbortSignal.timeout(Math.min(remaining,cmd.kind==='select'?limit:cmd.kind==='invoke'?6500:1600)),redirect:'error',
        })
        if(!response.ok){await response.body?.cancel();continue}
        const {result,proof:reply}=await response.json()
        if(reply?.key!==proof.key || !validOperation(reply,domain+'/reply',result,[to.publicKeyB64])) continue
        this.preferred.set(to.deviceId,url)
        if (result.error) throw new DiscoveryRouteError(result.error,result.status)
        return result.value
      } catch(e) { if (e instanceof DiscoveryRouteError) throw e }
    }
    throw new DiscoveryRouteError('无法连接发现节点 '+to.deviceName+'，请检查在线状态和版本',503)
  }
}
