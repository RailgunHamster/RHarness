export interface WorkerNodeRecord {
  deviceId?: string
  id: string
  name: string
  /** Primary URL (`'local'` for the built-in Hub node; `http://<ip-or-host>:<port>` for a remote LAN worker). */
  url: string
  /** Ordered multi-address fallback list: LAN IP (`192.168.x.y`), invariant `hostname`, Tailscale MagicDNS (`<name>.<tailnet>.ts.net`), and Tailscale IP (`100.x.y.z`). */
  endpoints?: string[]
  /** Invariant OS machine name (e.g. `dev-workstation`, `build-node`). */
  hostname?: string
  /** Invariant Tailscale MagicDNS FQDN (`<name>.<tailnet>.ts.net`). */
  tailscaleDnsName?: string
  /** Tailscale CGNAT IPv4 addresses (`100.x.y.z`). */
  tailscaleIps?: string[]
  /** Local LAN IPv4 addresses (`192.168.x.y`). */
  lanIps?: string[]
  tags: string[]
  status: 'online' | 'offline'
  /** Optional Git URL or LAN path that the Hub can `git fetch` from (e.g. `ssh://user@ip/D:/example/RHarness` or local path). */
  gitUrl?: string
  defaultModel?: { provider: string; model: string; reasoningEffort?: string }
  lastSeenAt: string
  activeTickets?: number
}
