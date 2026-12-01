import { randomUUID } from 'node:crypto'
import { signOperation, validOperation, type DeviceIdentityRecord, type GroupClaim, type PeerOperation } from './device-group.ts'
import type { ReplicaCursor, TeamPage, TeamworkReplica } from './teamwork-replica.ts'

type Exchange = { pull: ReplicaCursor } | { push: TeamPage }
type Reply = { page: TeamPage; want: ReplicaCursor } | { received: true }
const exchangeDomain = 'teamwork-history-v1'
const replyDomain = 'teamwork-history-receipt-v1'

export function receiveTeamHistory(identity: DeviceIdentityRecord, members: GroupClaim[], replica: () => TeamworkReplica, envelope: Record<string, unknown>) {
  const proof = envelope.proof as PeerOperation | undefined
  const request = envelope.request as Exchange | undefined
  const peer = members.find(m => m.publicKeyB64 === proof?.issuer && m.deviceId !== identity.deviceId)
  if (!proof || !request || !peer || !validOperation(proof, exchangeDomain, [identity.deviceId, request], [peer.publicKeyB64])) return
  const store = replica()
  let result: Reply
  if ('pull' in request) {
    if (typeof request.pull.epoch !== 'string' || !Number.isSafeInteger(request.pull.after) || request.pull.after < 0)
      throw new Error('Invalid Teamwork cursor')
    result = { page: store.page(request.pull), want: store.cursor(peer.deviceId) }
  } else {
    store.apply(peer.deviceId, request.push)
    result = { received: true }
  }
  return { result, proof: signOperation(identity, proof.key, replyDomain, result) }
}

/** One working connection carries both directions, including for an outbound-only worker. */
export async function exchangeTeamHistory(identity: DeviceIdentityRecord, peer: GroupClaim, store: TeamworkReplica, endpoint: string, signal: AbortSignal) {
  async function request(value: Exchange): Promise<Reply> {
    const key = randomUUID()
    const proof = signOperation(identity, key, exchangeDomain, [peer.deviceId, value])
    const response = await fetch(endpoint + '/orchestrator/standalone/bridge/replica', {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ proof, request: value }), signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })
    if (!response.ok) throw new Error('Teamwork sync HTTP ' + response.status)
    const receipt = await response.json() as { proof: PeerOperation; result: Reply }
    if (receipt.proof?.key !== key || !validOperation(receipt.proof, replyDomain, receipt.result, [peer.publicKeyB64]))
      throw new Error('Invalid Teamwork receipt')
    return receipt.result
  }
  // Bound each round so large archives cannot monopolize one node. Persist both cursors between rounds.
  for (let n = 0; n < 12; n++) {
    const result = await request({ pull: store.cursor(peer.deviceId) })
    if (!('page' in result)) throw new Error('Missing Teamwork page')
    signal.throwIfAborted()
    store.apply(peer.deviceId, result.page)
    const offer = store.page(result.want)
    if (offer.changes.length || offer.epoch !== result.want.epoch || offer.next !== result.want.after)
      await request({ push: offer })
    if (!offer.more && !result.page.more) break
  }
}
