import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { BridgeTeams } from './bridge-team.ts'
import { sha256Hex, signOperation, validOperation, type DeviceIdentityRecord, type GroupClaim, type PeerOperation } from './device-group.ts'

const commandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('detail'), after: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('activity'), role: z.enum(['bridge', 'worker', 'auditor']), job: z.uuid().optional(), before: z.number().int().positive().optional() }),
  z.object({ kind: z.literal('message'), id: z.uuid(), text: z.string().trim().min(1) }),
  z.object({ kind: z.literal('rename'), title: z.string().trim().min(1).max(120) }),
  z.object({ kind: z.enum(['pause', 'resume']) }),
  z.object({ kind: z.literal('repository'), job: z.uuid(), repository: z.string().trim().min(1) }),
])
type Command = z.infer<typeof commandSchema>
type Operation = { team: string; command: Command }
type WireRequest = { prepare: string } | { operation: Operation; nonce?: string }
type Reply = { value: unknown } | { error: string }
const domain = 'teamwork-control-v1', receipt = 'teamwork-control-receipt-v1'
const writable = (command: Command) => command.kind !== 'detail' && command.kind !== 'activity'
const digest = (operation: Operation) => sha256Hex(JSON.stringify(operation))

async function execute(teams: BridgeTeams, team: string, command: Command) {
  // BridgeTeams owns only local executable threads. Replica rows never enter the scheduler.
  teams.get(team)
  switch (command.kind) {
    case 'detail': return { thread: teams.view(team), events: teams.events(team, command.after) }
    case 'activity': return teams.activity(team, command.role, command.job, command.before)
    case 'message': teams.message(team, command.text, command.id); break
    case 'rename': return teams.rename(team, command.title)
    case 'pause': teams.pause(team); break
    case 'resume': teams.resume(team); break
    case 'repository': await teams.retarget(team, command.job, command.repository); return teams.view(team)
  }
  return { id: team }
}

/** Serves signed live reads and consumes a single-use challenge before changing a local conversation. */
export class TeamOwnerControl {
  private challenges = new Map<string, { issuer: string; digest: string; until: number }>()
  async receive(identity: DeviceIdentityRecord, members: GroupClaim[], teams: () => BridgeTeams, envelope: Record<string, unknown>) {
    const proof = envelope.proof as PeerOperation | undefined, request = envelope.request as WireRequest | undefined
    if (!proof || !request || !validOperation(proof, domain, [identity.deviceId, request], members.map(m => m.publicKeyB64))) return
    let result: Reply
    try {
      if ('prepare' in request) {
        if (!/^[a-f0-9]{64}$/.test(request.prepare)) throw new Error('Invalid Teamwork operation digest')
        for (const [k, v] of this.challenges) if (v.until < Date.now()) this.challenges.delete(k)
        const nonce = randomUUID()
        this.challenges.set(nonce, { issuer: proof.issuer, digest: request.prepare, until: Date.now() + 30_000 })
        result = { value: nonce }
      } else {
        const team = z.uuid().parse(request.operation.team), command = commandSchema.parse(request.operation.command)
        if (writable(command)) {
          const nonce = request.nonce ?? '', check = this.challenges.get(nonce)
          if (!check || check.issuer !== proof.issuer || check.until < Date.now() || check.digest !== digest(request.operation))
            throw new Error('Expired or mismatched Teamwork operation')
          this.challenges.delete(nonce)
        }
        result = { value: await execute(teams(), team, command) }
      }
    } catch (e) { result = { error: e instanceof Error ? e.message : String(e) } }
    return { result, proof: signOperation(identity, proof.key, receipt, result) }
  }
}

/** Distinguishes a missing authenticated response from a command rejected by the owner. */
export class TeamOwnerUnavailable extends Error {}

export async function requestTeamOwner(identity: DeviceIdentityRecord, peer: GroupClaim, endpoints: string[], team: string,
  command: Command, signal: AbortSignal, connected: (endpoint: string) => void) {
  const operation = { team, command: commandSchema.parse(command) }
  const call = async (endpoint: string, request: WireRequest, cancel: AbortSignal) => {
    const proof = signOperation(identity, randomUUID(), domain, [peer.deviceId, request])
    const response = await fetch(endpoint + '/orchestrator/standalone/bridge/control', {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ proof, request }), signal: AbortSignal.any([signal, cancel, AbortSignal.timeout('nonce' in request ? 30_000 : 3500)]),
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const data = await response.json() as { proof: PeerOperation; result: Reply }
    if (data.proof?.key !== proof.key || !validOperation(data.proof, receipt, data.result, [peer.publicKeyB64]))
      throw new Error('Invalid Teamwork response signature')
    return { endpoint, result: data.result }
  }
  // Only reads or digests may be retried on alternative addresses. Send a write once, to the verified owner.
  const write = writable(operation.command)
  const initial = write ? { prepare: digest(operation) } : { operation }
  const probing = new AbortController()
  const [first, ...rest] = [...new Set(endpoints)]
  let accepted: Awaited<ReturnType<typeof call>>
  try {
    if (!first) throw new Error('No endpoint')
    try { accepted = await call(first, initial, probing.signal) }
    catch { accepted = await Promise.any(rest.map(url => call(url, initial, probing.signal))) }
  } catch {
    throw new TeamOwnerUnavailable('暂时无法连接工作组的执行节点')
  } finally { probing.abort() }
  connected(accepted.endpoint)
  if ('error' in accepted.result) throw new Error(accepted.result.error)
  if (!write) return accepted.result.value
  const nonce = z.uuid().parse(accepted.result.value)
  let reply: Reply
  try { reply = (await call(accepted.endpoint, { operation, nonce }, signal)).result }
  catch { throw new TeamOwnerUnavailable('尚未收到执行节点的回执，请刷新状态后重试') }
  if ('error' in reply) throw new Error(reply.error)
  return reply.value
}
