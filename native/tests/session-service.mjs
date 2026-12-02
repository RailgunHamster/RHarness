import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { startStandaloneServer } from '../../lib/standalone.js'

// Exercise the real session layer with an offline driver and a separate state directory.
const state = process.argv[2]
const server = await startStandaloneServer({
  host: '127.0.0.1', port: 0, stateDir: state, repoDir: state, liveAgents: false,
  driver: async ({ sessionId, signal }) => {
    if (sessionId !== 'claw-assistant-main') return ''
    writeFileSync(join(state, 'turn-started'), '1')
    while (!existsSync(join(state, 'turn-can-finish'))) await wait(25, undefined, { signal })
    return '原会话已完成'
  },
})
writeFileSync(join(state, 'session-port'), String(server.port))
process.stdin.resume()
process.stdin.once('end', async () => { await server.stop(); process.exit(0) })
