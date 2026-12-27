import type { IncomingMessage } from 'node:http'
import { isIPv4 } from 'node:net'

function tailnetAddress(ip: string) {
  return isIPv4(ip) && ip.startsWith('100.') && Number(ip.split('.')[1]) >= 64 && Number(ip.split('.')[1]) <= 127
}

/** Direct access to the federation panel on a node bound to its private Tailscale IPv4 only.
 * Keep this separate from loopback management privileges and proxy header normalization. */
export function pairedPanelOrigin(
  req: Pick<IncomingMessage, 'headers' | 'method'> & { socket: { localAddress?: string; remoteAddress?: string } },
  listenHost: string, port: number, paired: (ip: string) => boolean,
) {
  const { headers, socket } = req
  const host = `${listenHost}:${port}`
  const peer = socket.remoteAddress ?? ''
  if (socket.localAddress !== listenHost || !tailnetAddress(listenHost) || !tailnetAddress(peer) ||
      headers.host !== host || headers['x-orchestrator-request'] !== '1' ||
      headers.forwarded !== undefined || headers['x-forwarded-host'] !== undefined || headers['x-forwarded-for'] !== undefined ||
      (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')) return false
  if (headers.origin !== `http://${host}` && !(headers.origin === undefined && req.method === 'GET')) return false
  return paired(peer)
}

export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
