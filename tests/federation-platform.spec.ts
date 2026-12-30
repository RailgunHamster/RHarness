import { Context } from '@deepseek-ai/cordis'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createDeviceGroup, ensureDeviceIdentity, signClaim, verifySignedClaim } from '../src/app/device-group.ts'
import { AntigravityConnector, parseAgyConversationsList, parseAgyGoalFromTranscript, parseAgyTranscript, parsePbtxtTitle } from '../src/app/federation-antigravity.ts'
import { deliveryDigest, FederationAudit } from '../src/app/federation-audit.ts'
import { buildBootstrapProtocolMessage, createTrackWorktree, ensureBootstrapTrackWorktree, inspectTrackWorktree, mergeTrackWorktree } from '../src/app/federation-bootstrap.ts'
import { ChatGptWorkspaceConnector } from '../src/app/federation-chatgpt.ts'
import { ClaudeConnector, parseClaudeGoalFromTranscript, parseClaudeTranscript } from '../src/app/federation-claude.ts'
import { CodexConnector, projectCodexRolloutTail, projectCodexThread } from '../src/app/federation-codex.ts'
import { RolloutStatus } from '../src/app/federation-codex-state.ts'
import { agyPermissionArgs, cursorPermissionArgs, permissionsSchema } from '../src/app/federation-permissions.ts'
import { queryCursorCatalog } from '../src/app/native-catalog.ts'
import { CursorConnector, parseCursorTranscript } from '../src/app/federation-cursor.ts'
import { parseDshGoalFromJsonl, parseDshMetaFromJsonl, searchDshMessages } from '../src/app/federation-dsh.ts'
import { createDeviceDirectory, listDeviceDirectories, saveUploadedDeviceFile } from '../src/app/federation-fs.ts'
import { callFederationPeer, FederationPeerReceiver } from '../src/app/federation-peer.ts'
import { LocalRuntimeRegistry } from '../src/app/federation-registry.ts'
import { FederationSpaces, spaceRecipients } from '../src/app/federation-spaces.ts'
import { decodeSessionRef, encodeSessionRef, type CollaborationSpace, type NativeIndex, type NativeRuntimeAdapter, type NativeView, type SessionConnector } from '../src/app/federation-types.ts'
import { FEDERATION_MCP_TOOLS } from '../src/server/federation-mcp.ts'
import { Federation, federationPlugin } from '../src/server/federation.ts'

const dirs: string[] = []
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rh-fed-full-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function groupFixture() {
  const dir = makeDir()
  const send = vi.fn<SessionConnector['send']>(async () => {})
  const connector: SessionConnector = {
    index: async () => ({ url: '', sessions: ['ecs', 'render', 'aud', 'other'].map(id => ({ id, title: id.toUpperCase(), running: false })) }),
    models: async () => ({ models: [] }),
    view: async id => ({ id, title: id, running: false, pending: [], live: '', cursor: 2,
      messages: [
        { seq: 1, role: 'user', text: 'question', turn: 1, at: 1 },
        { seq: 2, role: 'assistant', text: 'reply', turn: 1, at: 2 },
      ] }),
    send, create: async () => ({ id: 'new' }), cancel: async () => {}, watch: async () => {},
  }
  const start = () => new Federation(dir, connector)
  return { start, send }
}

it('follows native Codex cursors across filtered pages and keeps the full searchable snapshot on a cursor loop', async () => {
  const codex = new CodexConnector()
  const path = join(makeDir(), 'older.jsonl')
  writeFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'older chat' } }) + '\n')
  let loop = false
  const rpc = vi.fn(async (_method: string, params: {cursor?: string}) => {
    if (!params.cursor) return { data: Array.from({length: 60}, (_, i) => ({id: String(i)})), nextCursor: 'children' }
    if (params.cursor === 'children') return { data: [{id: 'sub', parentThreadId: '0'}], nextCursor: 'last' }
    return { data: [{id: '1', name: 'newer', updatedAt: 1}, {id: 'old', path}], nextCursor: loop ? 'children' : null }
  })
  Object.assign(codex, {rpc})
  const result = await codex.index()
  expect(result.sessions).toHaveLength(61)
  expect(result.sessions.find(s => s.id === '1')?.title).toBe('newer')
  expect(result.sessions.some(s => s.id === 'sub')).toBe(false)
  expect(rpc.mock.calls.map(([, p]) => p.cursor)).toEqual([undefined, 'children', 'last'])
  expect(rpc.mock.calls[0]![1]).toMatchObject({modelProviders: [], useStateDbOnly: true})
  loop = true
  expect(await codex.index()).toEqual(result)
  expect(rpc).toHaveBeenCalledTimes(6)
  expect(await codex.searchText('old', text => text, AbortSignal.timeout(3000))).toBe('older chat')
  codex.close()
})

it('recovers a newly created Codex index with an ordinary listing', async () => {
  const codex = new CodexConnector()
  const rpc = vi.fn(async (_method: string, params: {useStateDbOnly: boolean}) =>
    ({data: params.useStateDbOnly ? [] : [{id:'restored'}]}))
  Object.assign(codex, {rpc})
  expect((await codex.index()).sessions.map(s => s.id)).toEqual(['restored'])
  expect(rpc).toHaveBeenCalledTimes(2)
  codex.close()
})

it('indexes desktop histories past the old per-runtime cutoffs', async () => {
  const home = makeDir()
  const claude = join(home, '.claude')
  const projects = join(claude, 'projects', 'project')
  const cursor = join(home, '.grok', 'agent-host-daemon', 'projects', 'project', 'agent-transcripts')
  mkdirSync(projects, {recursive:true})
  mkdirSync(cursor, {recursive:true})
  for (let i = 0; i < 81; i++) {
    const id = '12345678-1234-4123-8123-' + String(i).padStart(12, '0')
    const logs = join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs')
    mkdirSync(logs, {recursive:true})
    writeFileSync(join(logs, 'transcript.jsonl'), '{}\n')
    writeFileSync(join(projects, id + '.jsonl'), '{}\n')
    writeFileSync(join(cursor, id + '.jsonl'), '{}\n')
  }
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude)
  try {
    expect((await new ClaudeConnector(home, () => 'mock').index()).sessions).toHaveLength(81)
    expect((await new AntigravityConnector(home, () => undefined).index()).sessions).toHaveLength(81)
    expect((await new CursorConnector(home, home, () => undefined, () => undefined, async () => undefined).index()).sessions).toHaveLength(81)
  } finally { vi.unstubAllEnvs() }
})

it('collects slow runtime indexes on the next poll and retains the last complete list during refresh', async () => {
  const registry = new LocalRuntimeRegistry(makeDir(), () => ({deviceId:'local', deviceName:'Test'}))
  for (const rt of ['dsh', 'cursor', 'antigravity', 'claude', 'chatgpt'] as const) {
    vi.spyOn(registry.adapter(rt), 'index').mockResolvedValue({url:'', sessions:[]})
  }
  const result = {url:'', sessions:[{id:'old',title:'Retained',running:false}]}
  let finish!: (value: typeof result) => void
  const list = vi.spyOn(registry.adapter('codex'), 'index').mockImplementation(() => new Promise(resolve => { finish = resolve }))
  vi.useFakeTimers()
  try {
    const cold = registry.index()
    await vi.advanceTimersByTimeAsync(2600)
    expect((await cold).runtimes.find(r => r.runtime === 'codex')?.indexState).toBe('loading')
    finish(result)
    expect((await registry.index()).sessions).toHaveLength(1)
    expect(list).toHaveBeenCalledTimes(1)
    const slow = registry.index()
    await vi.advanceTimersByTimeAsync(2600)
    expect((await slow).sessions).toHaveLength(1)
    finish({url:'', sessions:[]})
    expect((await registry.index()).sessions).toHaveLength(0)
    expect(list).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers(); await registry.close() }
})

it('retains peer conversations briefly after a dropped refresh without claiming the device is online', async () => {
  const dir = makeDir()
  const identity = () => ({deviceId:'local',deviceName:'Test'})
  const registry = new LocalRuntimeRegistry(dir, identity)
  vi.spyOn(registry,'index').mockResolvedValue({url:'',runtimes:[],sessions:[]})
  const fed = new Federation({stateDir:dir, registry})
  const peer = {
    online:false, lastOnlineAt:Date.now()-15_000, at:Date.now(),
    runtimes:[{deviceId:'remote',runtime:'codex',available:true, sessionCount:1}],
    sessions:[{id:'remote:codex:chat',running:true}],
  }
  Object.assign(fed, {
    peers:{identity, members:()=>[{deviceId:'remote',deviceName:'Remote'}], baseUrl:()=>''},
    peerIndexCache:new Map([['remote',peer]]),
  })
  try {
    const index = await fed.call('GET','index',{}) as NativeIndex
    expect(index.sessions).toMatchObject([{id:'remote:codex:chat',running:false}])
    expect(index.runtimes).toMatchObject([{available:false,indexState:'cached'}])
    peer.lastOnlineAt = Date.now()-65_000
    expect((await fed.call('GET','index',{}) as NativeIndex).sessions).toHaveLength(0)
  } finally { await fed.close() }
})

it('reads device identity and title overrides once per index, including hundreds of native sessions', async () => {
  const dir = makeDir()
  const device = vi.fn(() => ({deviceId:'local', deviceName:'Test node'}))
  const registry = new LocalRuntimeRegistry(dir, device)
  for (const runtime of ['codex', 'dsh', 'cursor', 'antigravity', 'claude', 'chatgpt'] as const) {
    const adapter = registry.adapter(runtime)
    vi.spyOn(adapter, 'index').mockResolvedValue({url:'', sessions:Array.from({length:50}, (_, i) => ({
      id:String(i), title:'Original', running:false, aliases:['alias-' + i],
    }))})
  }
  const fed = new Federation({stateDir:dir, registry})
  try {
    fed.spaces.setSessionTitle('local:codex:4', 'Renamed')
    fed.spaces.dismissEmptySession('local:cursor:9')
    const list = vi.spyOn(fed.spaces, 'listSessionTitles')
    const single = vi.spyOn(fed.spaces, 'getSessionTitle')
    const index = await fed.call('GET', 'index', {}) as NativeIndex
    expect(index.sessions).toHaveLength(299)
    expect(index.sessions.find(s => s.id === 'local:codex:4')).toMatchObject({
      title:'Renamed', aliases:['local:codex:alias-4'], deviceName:'Test node',
    })
    expect(index.sessions.some(s => s.id === 'local:cursor:9')).toBe(false)
    expect(device).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(1)
    expect(single).not.toHaveBeenCalled()
    fed.spaces.setSessionTitle('local:codex:4', '')
    const refreshed = await fed.call('GET', 'index', {}) as NativeIndex
    expect(refreshed.sessions.find(s => s.id === 'local:codex:4')?.title).toBe('Original')
    device.mockReturnValue({deviceId:'local', deviceName:'New name'})
    const next = await registry.index()
    expect(device).toHaveBeenCalledTimes(2)
    expect(next.sessions.every(s => s.deviceName === 'New name')).toBe(true)
  } finally { await fed.close() }
})

it.each(['ecs','aud'])('pairs from either group member %s and splits into ordinary chats after restart', async anchor => {
  const {start,send}=groupFixture()
  let fed=start()
  const index=()=>fed.call('GET','index',{}) as Promise<NativeIndex>
  try {
    await index()
    const {space}=await fed.call('POST','space-create',{name:'Team',sessionRefs:['ecs','aud']}) as {space:CollaborationSpace}
    const trackId=space.tracks!.find(t=>t.executor.sessionRef===anchor)!.id
    const action=(data:object)=>fed.call('POST','space-action',{spaceId:space.id,trackId,...data})
    await expect(action({action:'remove_track',sessionRef:'other'})).rejects.toThrow('已变更')
    await expect(action({action:'pair_sessions',sessionRefs:[anchor,anchor]})).rejects.toThrow('不同')
    const pair={action:'pair_sessions',sessionRefs:['ecs','aud']}
    const result=await action(pair) as {space:CollaborationSpace}
    expect(result.space.tracks).toHaveLength(1)
    expect((await index()).bindings).toMatchObject([{executor:'ecs',auditor:'aud'}])
    await expect(action(pair)).rejects.toThrow('成员已变更')
    await expect(action({action:'remove_track',trackId:result.space.tracks![0]!.id})).rejects.toThrow('先拆散')
    await action({...pair,action:'dissolve_track',trackId:result.space.tracks![0]!.id})
    const check=async()=>{
      const current=await index()
      expect(current.bindings).toEqual([])
      const rows=current.spaces![0]!.tracks!
      expect(rows.map(t=>t.executor.sessionRef).sort()).toEqual(['aud','ecs'])
      for (const t of rows) expect(t).toMatchObject({native:true,auditors:[],rules:{autoReview:false}})
    }
    await check()
    await fed.close()
    fed=start()
    await check()
    expect(send).not.toHaveBeenCalled()
  } finally { await fed.close() }
})

it('accepts unaudited native chats without creating reviews, sending messages or requiring an auditor', async () => {
  const {start, send} = groupFixture()
  const fed = start()
  try {
    await fed.call('GET','index',{})
    const {space} = await fed.call('POST','space-create',{name:'Engine',sessionRefs:['ecs']}) as {space:CollaborationSpace}
    expect(space.rules.autoReview).toBe(false)
    await fed.call('POST','space-action',{action:'add_sessions',spaceId:space.id,sessionRefs:['render','other']})
    const index = await fed.call('GET','index',{}) as NativeIndex
    expect(index.bindings).toEqual([])
    const group = index.spaces!.find(s => s.id === space.id)!
    expect(group.tracks).toHaveLength(3)
    for (const t of group.tracks!) expect(t).toMatchObject({native:true,auditors:[],rules:{autoReview:false}})
    expect(group.auditOwnerDeviceId).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  } finally { await fed.close() }
})

it('releases just the requested auditor and dissolves a track without losing chats or shared reviews', async () => {
  const {start, send} = groupFixture()
  let fed = start()
  const index = () => fed.call('GET','index',{}) as Promise<NativeIndex>
  const member = (sessionRef:string) => ({sessionRef})
  try {
    await index()
    const {space} = await fed.call('POST','space-create',{name:'Release', tracks:[
      {name:'A', executor:member('ecs'), auditors:[member('aud'),member('other')]},
      {name:'B', executor:member('render'), auditors:[member('aud')]},
    ]}) as {space:CollaborationSpace}
    const trackId = space.tracks![0]!.id
    const action = (input:object) => fed.call('POST','space-action',{spaceId:space.id,trackId,...input})
    const pairs = async () => (await index()).bindings.map(b=>[b.executor,b.auditor].join('/')).sort()
    expect(await pairs()).toEqual(['ecs/aud','ecs/other','render/aud'])
    await expect(action({action:'dissolve_track',sessionRefs:['ecs','aud']})).rejects.toThrow('成员已变更')
    await expect(action({action:'detach_auditor',auditor:'render'})).rejects.toThrow('已变更')
    await fed.call('POST','action',{action:'unbind',executor:'ecs',auditor:'other'})
    expect(await pairs()).toEqual(['ecs/aud','render/aud'])
    await action({action:'add_criterion',text:'repeat sync'})
    expect(await pairs()).toEqual(['ecs/aud','render/aud'])
    await action({action:'dissolve_track',sessionRefs:['ecs','aud']})
    expect(await pairs()).toEqual(['render/aud'])
    await fed.close()
    fed = start()
    const current = (await index()).spaces![0]!
    expect(current.tracks!.filter(t=>!t.native).map(t=>t.name)).toEqual(['B'])
    expect(current.tracks!.filter(t=>t.native).map(t=>t.executor.sessionRef).sort()).toEqual(['ecs','other'])
    expect(spaceRecipients(current,'all')).toHaveLength(4)
    expect(await pairs()).toEqual(['render/aud'])
    expect((await index()).sessions).toHaveLength(4)
    const result = await action({action:'add_track',name:'New A',executor:member('ecs'),auditors:[member('other')]}) as {space:CollaborationSpace}
    expect(result.space.tracks).toHaveLength(2)
    expect(await pairs()).toEqual(['ecs/other','render/aud'])
    expect(send).not.toHaveBeenCalled()
  } finally { await fed.close() }
})

it('keeps both ends of an explicitly released native review and permits a fresh binding', async () => {
  const {start, send} = groupFixture()
  const fed = start()
  const index = () => fed.call('GET','index',{}) as Promise<NativeIndex>
  const bind = (auditor:string) => fed.call('POST','bind',{executor:'ecs',auditor,prompt:'',auto:true,maxReworks:2})
  try {
    await index()
    await bind('aud')
    await bind('other')
    const {space} = await fed.call('POST','space-create',{name:'Native',sessionRefs:['ecs']}) as {space:CollaborationSpace}
    const action = (input:object) => fed.call('POST','space-action',{spaceId:space.id,trackId:space.tracks![0]!.id,...input})
    await action({action:'detach_auditor',auditor:'other',sessionRefs:['ecs','other']})
    expect((await index()).bindings.map(b=>b.auditor)).toEqual(['aud'])
    await action({action:'dissolve_track',sessionRefs:['ecs','aud']})
    const after = await index()
    expect(after.bindings).toEqual([])
    expect(after.spaces![0]!.tracks!.map(t=>t.executor.sessionRef).sort()).toEqual(['aud','ecs','other'])
    await bind('aud')
    expect((await index()).bindings).toMatchObject([{executor:'ecs',auditor:'aud',phase:'waiting'}])
    expect(send).not.toHaveBeenCalled()
  } finally { await fed.close() }
})

it('does not revive a detached auditor or dissolved track from a newer offline audit snapshot', () => {
  const local = new FederationSpaces(makeDir())
  const peer = new FederationSpaces(makeDir())
  const member = (id:string) => ({sessionRef:id, nativeSessionId:id, runtime:'codex' as const,
    name:id, role:'executor' as const, deviceId:'desk', deviceName:'Desk'})
  const clock = vi.spyOn(Date,'now').mockReturnValue(100)
  try {
    const sp = local.createSpace({name:'Sync',goal:'',participants:[],tracks:[
      {name:'work',executor:member('exec'),auditors:[member('a'),member('b')]},
    ]})
    const trackId = sp.tracks![0]!.id
    peer.mergeSnapshot(local.exportSnapshot())
    clock.mockReturnValue(200)
    local.releaseTrack(sp.id,trackId,'b')
    clock.mockReturnValue(250)
    peer.updateTrack(sp.id,trackId,{phase:'reviewing'})
    peer.mergeSnapshot(local.exportSnapshot())
    expect(peer.getSpace(sp.id)!.tracks![0]!.auditors.map(a=>a.sessionRef)).toEqual(['a'])
    clock.mockReturnValue(300)
    local.releaseTrack(sp.id,trackId)
    clock.mockReturnValue(400)
    peer.updateTrack(sp.id,trackId,{phase:'approved'})
    peer.addNativeSessions(sp.id,[member('new')])
    local.mergeSnapshot(peer.exportSnapshot())
    peer.mergeSnapshot(local.exportSnapshot())
    for (const store of [local,peer]) {
      const tracks = store.getSpace(sp.id)!.tracks!
      expect(tracks.every(t=>t.native && !t.auditors.length)).toBe(true)
      expect(tracks.map(t=>t.executor.sessionRef).sort()).toEqual(['a','b','exec','new'])
    }
  } finally {clock.mockRestore(); local.close(); peer.close()}
})

it('keeps two chat additions when a disconnected replica returns with a later audit update', () => {
  const dir = makeDir()
  let local = new FederationSpaces(dir, () => 'desk')
  const peer = new FederationSpaces(makeDir(), () => 'server')
  const member = (id: string) => ({sessionRef:'desk:codex:' + id, nativeSessionId:id, runtime:'codex' as const,
    name:id, role:'executor' as const, deviceId:'desk', deviceName:'Desk'})
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  try {
    const sp = local.createSpace({name:'Engine',goal:'',participants:[],
      tracks:[{name:'work', executor:member('work'), auditors:[member('audit')]}]})
    peer.mergeSnapshot(local.exportSnapshot())
    clock.mockReturnValue(200)
    local.addNativeSessions(sp.id,[member('one')])
    clock.mockReturnValue(210)
    local.addNativeSessions(sp.id,[member('two')])
    const beforeSync = local.exportSnapshot()
    clock.mockReturnValue(230)
    peer.updateTrack(sp.id, sp.tracks![0]!.id, {phase:'reviewing'})
    const stale = peer.exportSnapshot()
    const names = (db: FederationSpaces) => db.getSpace(sp.id)!.tracks!.map(t => t.name)
    local.mergeSnapshot(stale)
    peer.mergeSnapshot(beforeSync)
    for (const db of [local,peer]) {
      expect(names(db)).toEqual(['work','one','two'])
      expect(db.getSpace(sp.id)?.auditOwnerDeviceId).toBe('desk')
      expect(db.getSpace(sp.id)?.tracks?.slice(1).every(t => !t.auditors.length && !t.rules.autoReview)).toBe(true)
      expect(db.getSpace(sp.id)?.tracks?.[0]?.phase).toBe('reviewing')
      expect(db.getSpace(sp.id)?.events.filter(e=>e.kind==='track_added')).toHaveLength(2)
    }
    expect(local.mergeSnapshot(peer.exportSnapshot())).toEqual([])
    expect(peer.mergeSnapshot(local.exportSnapshot())).toEqual([])
    clock.mockReturnValue(300)
    local.removeTrack(sp.id,local.getSpace(sp.id)!.tracks![1]!.id)
    clock.mockReturnValue(310)
    peer.updateTrack(sp.id,sp.tracks![0]!.id,{phase:'waiting'})
    local.mergeSnapshot(peer.exportSnapshot())
    peer.mergeSnapshot(local.exportSnapshot())
    peer.mergeSnapshot(beforeSync)
    expect(names(peer)).toEqual(['work','two'])
    local.close()
    local = new FederationSpaces(dir)
    local.mergeSnapshot(beforeSync)
    expect(names(local)).toEqual(['work','two'])
    const removed = local.exportSnapshot()
    local.addNativeSessions(sp.id,[member('one')])
    local.mergeSnapshot(removed)
    peer.mergeSnapshot(local.exportSnapshot())
    expect(names(peer)).toEqual(['work','two','one'])
  } finally { clock.mockRestore(); peer.close(); local.close() }
})

it('merges concurrent joins once per chat and respects removal on a timestamp tie', () => {
  const a = new FederationSpaces(makeDir()), b = new FederationSpaces(makeDir())
  const clock = vi.spyOn(Date,'now').mockReturnValue(100)
  const member = (id: string) => ({sessionRef:id, nativeSessionId:id, runtime:'dsh' as const,
    name:id, role:'executor' as const, deviceId:'local', deviceName:'local'})
  try {
    const {id} = a.createSpace({name:'group',goal:'',participants:[]})
    b.mergeSnapshot(a.exportSnapshot())
    clock.mockReturnValue(150)
    a.addNativeSessions(id,[member('left'),member('same')])
    b.addNativeSessions(id,[member('right'),member('same')])
    const old = b.exportSnapshot()
    a.mergeSnapshot(old)
    b.mergeSnapshot(a.exportSnapshot())
    const tracks = (db: FederationSpaces) => db.getSpace(id)!.tracks!
    expect(tracks(a).map(t=>t.name).sort()).toEqual(['left','right','same'])
    expect(tracks(a)).toEqual(tracks(b))
    clock.mockReturnValue(160)
    a.removeTrack(id, tracks(a).find(t=>t.name==='same')!.id)
    b.updateSpace(id,{name:'renamed'})
    b.mergeSnapshot(a.exportSnapshot())
    b.mergeSnapshot(old)
    expect(tracks(b).map(t=>t.name).sort()).toEqual(['left','right'])
    expect(b.getSpace(id)?.name).toBe('renamed')
  } finally { clock.mockRestore(); a.close(); b.close() }
})

it('keeps native bindings, pause state and history across grouping, restarts, removal and deletion', async () => {
  const { start, send } = groupFixture()
  let fed = start()
  const index = () => fed.call('GET', 'index', {}) as Promise<NativeIndex>
  try {
    await index()
    await fed.call('POST', 'bind', { executor: 'ecs', auditor: 'aud', auto: true, prompt: 'custom', maxReworks: 7 })
    await fed.call('POST', 'action', { executor: 'ecs', action: 'pause' })
    const { bindings } = await index()
    const { space } = await fed.call('POST', 'space-create', { name: 'engine', sessionRefs: ['ecs', 'ecs'] }) as { space: CollaborationSpace }
    expect(space.goal).toBe('')
    expect(space.tracks).toHaveLength(1)
    expect(space.tracks![0]).toMatchObject({ native: true, name: 'ECS', phase: 'paused', auditors: [{ sessionRef: 'aud' }] })
    const action = (input: object) => fed.call('POST', 'space-action', { spaceId: space.id, ...input })
    await action({ action: 'add_sessions', sessionRefs: ['ecs', 'render'] })
    await action({ action: 'set_lead', sessionRef: 'ecs' })
    await action({ action: 'add_criterion', text: 'compatible' })
    expect(fed.spaces.getSpace(space.id)?.tracks?.[0]?.auditors).toEqual([])
    await fed.close()
    fed = start()
    const restored = (await index()).spaces![0]!
    expect(restored.tracks).toHaveLength(2)
    expect(restored.leadRef).toBe('ecs')
    const sameTitle = { ...restored, tracks: restored.tracks!.map(t => ({ ...t, executor: { ...t.executor, name: 'render' } })) }
    expect(spaceRecipients(sameTitle, 'render').map(p => p.sessionRef)).toEqual(['render'])
    for (const t of sameTitle.tracks) t.executor.name = 'same'
    expect(() => spaceRecipients(sameTitle, 'same')).toThrow('重名')
    expect((await index()).bindings).toEqual(bindings)
    await action({ action: 'remove_track', trackId: restored.tracks![0]!.id })
    expect(fed.spaces.getSpace(space.id)?.leadRef).toBeUndefined()
    await action({ action: 'add_sessions', sessionRefs: ['ecs'] })
    await action({ action: 'delete' })
    const after = await index()
    expect(after.spaces).toEqual([])
    expect(after.bindings).toEqual(bindings)
    expect(after.sessions).toHaveLength(4)
    expect(send).not.toHaveBeenCalled()
  } finally { await fed.close() }
})

it('supports direct collaboration, opt-in member history and one replaceable on-demand lead', async () => {
  const { start, send } = groupFixture()
  const fed = start()
  try {
    const { space } = await fed.call('POST', 'space-create', { name: 'engine', sessionRefs: ['ecs', 'render'] }) as { space: CollaborationSpace }
    const action = (input: object) => fed.call('POST', 'space-action', { spaceId: space.id, ...input })
    const mcp = (tool: string, args = {}) => fed.mcp.callTool(tool, { space_id: space.id, ...args })
    await expect(action({ action: 'set_lead', sessionRef: 'other' })).rejects.toThrow('组内')
    await action({ action: 'set_lead', sessionRef: 'render' })
    await action({ action: 'set_lead', sessionRef: 'ecs' })
    expect(await mcp('rh_get_participants')).toMatchObject({
      lead_ref: 'ecs', participants: [{ role: 'coordinator' }, { role: 'executor' }],
    })
    await expect(mcp('rh_read_session', { session_ref: 'render' })).rejects.toThrow('历史共享')
    await expect(mcp('rh_submit_delivery', { summary: 'missing' })).rejects.toThrow('track_id')
    await expect(mcp('rh_submit_delivery', { track_id: 'unknown', summary: 'invalid' })).rejects.toThrow('track_id')
    await fed.call('POST', 'bind', { executor: 'render', auditor: 'aud', auto: false, prompt: 'review', maxReworks: 1 })
    await action({ action: 'edit_group', shareHistory: true })
    await expect(mcp('rh_read_session', { session_ref: 'aud' })).rejects.toThrow('组内')
    await expect(mcp('rh_read_session', { session_ref: 'other' })).rejects.toThrow('组内')
    expect(await mcp('rh_read_session', { session_ref: 'render', limit: 1 })).toMatchObject({
      messages: [{ text: 'reply' }], next_before_seq: 2,
    })
    expect(await mcp('rh_read_session', { session_ref: 'ecs', before_seq: 2 })).toMatchObject({ messages: [{ text: 'question' }] })
    expect(send).not.toHaveBeenCalled()
    await mcp('rh_send_message', { to: 'render', text: 'check interface' })
    await mcp('rh_request_help', { target_role: 'coordinator', request: 'coordinate' })
    expect(send.mock.calls.map(([id]) => id)).toEqual(['render', 'ecs'])
    await action({ action: 'consult_role', sessionRef: 'ecs' })
    expect(send.mock.calls.at(-1)?.[1]).toContain('rh_read_session')
    expect(send.mock.calls.at(-1)?.[1]).not.toContain('reply')
    await action({ action: 'edit_group', shareHistory: false })
    await expect(mcp('rh_read_session', { session_ref: 'render' })).rejects.toThrow('历史共享')
    await action({ action: 'set_lead' })
    expect(await mcp('rh_get_participants')).toMatchObject({ lead_ref: null })
    await expect(mcp('rh_request_help', { target_role: 'coordinator', request: 'coordinate' })).rejects.toThrow('未指定总负责人')
    expect(send).toHaveBeenCalledTimes(3)
  } finally { await fed.close() }
})

it('applies explicit native permissions to new turns only and isolates session, device and runtime', async () => {
  const dir = makeDir()
  const dev = () => ({ deviceId: 'local', deviceName: 'Local' })
  const codex = new CodexConnector()
  const rpc = vi.fn(async (method: string, args: {threadId?:string}) => method === 'turn/start'
    ? {turn:{id:'t1'}} : { thread: { id: args.threadId ?? 'one' } })
  Object.assign(codex, { rpc })
  const first = new LocalRuntimeRegistry(dir, dev, { codex })
  const settings = { runtime: 'codex', approvalPolicy: 'never', sandbox: 'read-only' } as const
  await first.create('codex', { approvalPolicy: 'never', sandbox: 'read-only' })
  expect(rpc.mock.calls[0]).toEqual(['thread/start', { approvalPolicy: 'never', sandbox: 'read-only' }, 25000])
  await first.close()
  const registry = new LocalRuntimeRegistry(dir, dev, { codex })
  const remote = new LocalRuntimeRegistry(makeDir(), () => ({ deviceId: 'peer', deviceName: 'Peer' }), { codex })
  try {
    await registry.send('codex', 'one', 'go', 'r1')
    expect(rpc.mock.calls.at(-1)).toMatchObject(['turn/start', { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } }, 25000])
    await registry.setPermissions('codex', 'one', { ...settings, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' })
    await registry.send('codex', 'one', 'steer', 'r2', 'steer')
    expect(rpc.mock.calls.at(-1)?.[0]).toBe('turn/steer')
    expect(rpc.mock.calls.at(-1)?.[1]).not.toHaveProperty('sandboxPolicy')
    await registry.send('codex', 'one', 'next', 'r3')
    expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite' } })
    await registry.send('codex', 'two', 'other', 'r4')
    expect(rpc.mock.calls.at(-1)?.[1]).not.toHaveProperty('sandboxPolicy')
    await remote.send('codex', 'one', 'peer', 'r5')
    expect(rpc.mock.calls.at(-1)?.[1]).not.toHaveProperty('approvalPolicy')
    await expect(registry.setPermissions('claude', 'one', settings)).rejects.toThrow('不匹配')
    await expect(registry.setPermissions('codex', 'one', { runtime: 'codex' })).rejects.toThrow('同时指定')
  } finally { await registry.close(); await remote.close() }
})

it('reads latest native Codex settings across chunk boundaries and only searches public messages', async () => {
  const path = join(makeDir(), 'log.jsonl')
  const event = (payload: object) => JSON.stringify({type: 'event_msg', payload}) + '\n'
  const context = (type: string) => JSON.stringify({type:'turn_context', payload:{
    sandbox_policy: {type}, approval_policy:'on-request', approvals_reviewer:'auto_review',
    effort:'high', model:'demo-native', instructions: 'hidden', padding: 'x'.repeat(68000),
  }}) + '\n'
  writeFileSync(path, context('read-only') + event({type:'agent_reasoning', text:'hidden'}) +
    event({type:'item_completed', item:{type:'UserMessage', id:'one', content:[{type:'input_text',text:'Find my chat'}]}}) +
    event({type:'agent_message', message:'Public reply'}) + event({type:'task_complete'}))
  const thread = {id:'x', path}
  const codex = new CodexConnector()
  const rpc = vi.fn(async (method:string) => method === 'thread/list' ? {data:[thread]} : {thread})
  Object.assign(codex, {rpc})
  await codex.index()
  expect(await codex.view('x')).toMatchObject({model:'demo-native',effort:'high',
    permissions:{runtime:'codex', sandbox:'read-only', approvalPolicy:'on-request',approvalsReviewer:'auto_review'}})
  appendFileSync(path, context('workspace-write') + '{"type":"turn_context"')
  expect((await codex.view('x')).permissions).toMatchObject({sandbox:'workspace-write'})
  const find = (q: string) => codex.searchText('x', t => t.includes(q) ? t : undefined, AbortSignal.timeout(3000))
  expect(await find('hidden')).toBeUndefined()
  expect(await find('chat')).toBe('Find my chat')
  expect(await find('reply')).toBe('Public reply')
  expect(rpc.mock.calls.some(([method]) => method === 'thread/resume')).toBe(false)
  codex.close()
})

it('reads Claude model and permission labels and limits DSH search to visible text', () => {
  const settings = {}
  parseClaudeTranscript([
    {type:'user',permissionMode:'plan',message:{role:'user',content:'hello'}},
    {type:'assistant',message:{role:'assistant',model:'demo',content:'ok'}},
  ].map(row => JSON.stringify(row)).join('\n'), settings)
  expect(settings).toEqual({model:'demo',permissions:{runtime:'claude',permissionMode:'plan'}})
  const log = [
    {type:'user/message',data:{source:{kind:'internal'},content:[{type:'text',text:'secret'}]}},
    {type:'assistant/message',data:{message:{content:[{type:'reasoning',text:'secret'},{type:'text',text:'public'}]}}},
  ].map(row => JSON.stringify(row)).join('\n')
  expect(searchDshMessages(log, s => s.includes('secret') ? s : undefined)).toBeUndefined()
  expect(searchDshMessages(log, s => s.includes('public') ? s : undefined)).toBe('public')
})

it('serializes legacy Codex writer handshakes and steers only after the first turn is accepted', async () => {
  const codex = new CodexConnector()
  let conflict = true
  const rpc = vi.fn(async (method:string) => {
    if (method === 'thread/resume' && conflict) { conflict = false; throw new Error('already has an active writer') }
    if (method === 'thread/queue/list') throw Object.assign(new Error('Method not found'), {code:-32601})
    if (method === 'turn/start') return {turn:{id:'now'}}
    return {thread:{id:'x'}}
  })
  Object.assign(codex, {rpc})
  await Promise.all([codex.send('x','one','first'),codex.send('x','two','second','steer')])
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['thread/resume','thread/queue/list','thread/resume','turn/start','turn/steer'])
  codex.close()
})

it('targets the current autonomous turn after a goal edit and refuses an already completed turn', async () => {
  const codex = new CodexConnector()
  let status = 'inProgress'
  const rpc = vi.fn(async (method:string, _params:unknown) => {
    if (method === 'thread/turns/list') return {data:[{id:'new', status}]}
    return {}
  })
  Object.assign(codex, {rpc, live:new Map([['x',{running:true,turnId:'old'}]]),
    goals:new Map([['x',{id:'edited', phase:'active'}]])})
  try {
    await codex.cancel('x')
    expect(rpc).toHaveBeenLastCalledWith('turn/interrupt', {threadId:'x',turnId:'new'})
    status='completed'
    await expect(codex.cancel('x')).rejects.toThrow('已变化')
    expect(rpc.mock.calls.filter(([method]) => method === 'turn/interrupt')).toHaveLength(1)
  } finally { codex.close() }
})

it('streams concatenated zstd frames, handles split UTF-8 records and invalidates cached search hits', async () => {
  const path = join(makeDir(), 'rollout.jsonl')
  const codex = new CodexConnector()
  const thread = {id:'compressed',path}
  Object.assign(codex, {rpc: async () => ({thread,data:[thread]})})
  const frame = (s:string) => zstdCompressSync(Buffer.from(s))
  const record = (text:string) => JSON.stringify({type:'event_msg',payload:{type:'agent_message',message:text}}) + '\n'
  const context = JSON.stringify({type:'turn_context',payload:{approval_policy:'never',sandbox_policy:{type:'read-only'},effort:'medium'}})
  writeFileSync(path+'.zst', Buffer.concat([frame(context+'\n'),frame(record('消息'.repeat(50000)+'标记'))]))
  await codex.index()
  const find = (q:string) => codex.searchText(thread.id,t => t.includes(q) ? q : undefined,AbortSignal.timeout(5000))
  expect(await find('消息标记')).toBe('消息标记')
  expect(await find('new')).toBeUndefined()
  appendFileSync(path+'.zst',frame(record('new')))
  expect(await find('new')).toBe('new')
  expect(await codex.view(thread.id)).toMatchObject({effort:'medium',permissions:{sandbox:'read-only',approvalPolicy:'never'}})
  codex.close()
})

it('does not submit to a locked Codex thread without native queue support, retries resume after release and forks only on request', async () => {
  const codex = new CodexConnector()
  let locked = true
  const rpc = vi.fn(async (method:string, params: {threadId?:string}) => {
    if (method === 'thread/resume' && locked) throw new Error('thread x already has an active writer')
    if (method === 'thread/queue/list') throw Object.assign(new Error('Method not found'), {code:-32601})
    if (method === 'thread/fork') return {thread:{id:'fork'}}
    if (method === 'turn/start') return {turn:{id:'running'}}
    return {thread:{id:params.threadId}}
  })
  Object.assign(codex, {rpc})
  await expect(codex.send('x','go','r1')).rejects.toThrow('active writer')
  expect(rpc.mock.calls.map(c => c[0])).toEqual(['thread/resume','thread/queue/list','thread/resume'])
  locked = false
  await Promise.all([codex.send('x','go','r1'), codex.send('x','go','r1')])
  await codex.send('x','go','r1')
  expect(rpc.mock.calls.map(c => c[0])).toEqual(['thread/resume','thread/queue/list','thread/resume','thread/resume','turn/start'])
  expect(rpc.mock.calls[2]?.[1]).toMatchObject({threadId:'x',excludeTurns:true})
  await codex.send('x','guide','r2','steer')
  expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({expectedTurnId:'running'})
  await expect(codex.create({codexForkFrom:'x'})).resolves.toEqual({id:'fork'})
  expect(rpc.mock.calls.at(-1)?.[0]).toBe('thread/fork')
  codex.close()
})

it('answers only live Codex requests for the selected thread once, and grants only the requested turn scope', async () => {
  const codex = new CodexConnector()
  const responses: unknown[] = []
  Object.assign(codex, {
    proc: { stdin: { writable: true, write: (line: string, done: () => void) => { responses.push(JSON.parse(line)); done() } } },
    rpc: async (_method: string, { threadId }: { threadId: string }) => ({ thread: { id: threadId, turns: [] } }),
  })
  const item = { threadId: 'first', turnId: '123', itemId: 'i' }
  codex['onServerRequest'](1, 'item/commandExecution/requestApproval', { ...item, command: 'echo OK' })
  expect((await codex.view('other')).approvalRequests).toBeUndefined()
  const command = (await codex.view('first')).approvalRequests![0]!
  expect(command.details).toContain('echo OK')
  await expect(codex.answerApproval('other', command.key, true)).rejects.toThrow()
  await codex.answerApproval('first', command.key, false)
  await expect(codex.answerApproval('first', command.key, true)).rejects.toThrow()
  const permissions = { network: { enabled: true } }
  codex['onServerRequest']('second', 'item/permissions/requestApproval', { ...item, permissions })
  const next = (await codex.view('first')).approvalRequests![0]!
  await codex.answerApproval('first', next.key, true)
  expect(responses).toEqual([
    { id: 1, jsonrpc: '2.0', result: { decision: 'decline' } },
    { id: 'second', jsonrpc: '2.0', result: { permissions, scope: 'turn' } },
  ])
  codex['onServerRequest'](3, 'item/fileChange/requestApproval', item)
  codex['onNotification']('serverRequest/resolved', { threadId: 'first', requestId: 3 })
  expect((await codex.view('first')).approvalRequests).toBeUndefined()
  codex['onServerRequest'](4, 'item/fileChange/requestApproval', item)
  codex['onNotification']('turn/completed', item)
  expect((await codex.view('first')).approvalRequests).toBeUndefined()
})

it('keeps Cursor smart review, force, trust, MCP approval and sandbox grants independent', () => {
  const runtime = 'cursor'
  expect(cursorPermissionArgs({ runtime, cursorMode: 'normal' })).toEqual([])
  expect(cursorPermissionArgs({ runtime, cursorMode: 'agent' })).toEqual(['--force', '--trust'])
  expect(cursorPermissionArgs({ runtime, cursorMode: 'agent', cursorTrust: false })).toEqual(['--force'])
  expect(cursorPermissionArgs({ runtime, cursorMode: 'auto-review', cursorSandbox: 'enabled' })).toEqual(['--auto-review', '--sandbox', 'enabled'])
  expect(cursorPermissionArgs({ runtime, cursorMode: 'plan', cursorApproveMcps: true })).toEqual(['--mode', 'plan', '--approve-mcps'])
  expect(permissionsSchema.safeParse({ runtime, cursorMode: 'normal', cursorSandbox: 'allow-all' }).success).toBe(false)
})

it('keeps Antigravity auto, Turbo and sandbox independent and rejects unrecognized flags', () => {
  const base = { runtime: 'antigravity', agySandbox: false } as const
  expect(agyPermissionArgs({ ...base, agyMode: 'default' })).toEqual([])
  expect(agyPermissionArgs({ ...base, agyMode: 'auto' })).toEqual(['--mode', 'auto'])
  expect(agyPermissionArgs({ ...base, agyMode: 'turbo', agySandbox: true })).toEqual(['--dangerously-skip-permissions', '--sandbox'])
  expect(permissionsSchema.safeParse({ ...base, agyMode: '--extra' }).success).toBe(false)
  expect(permissionsSchema.safeParse({ ...base, agyMode: 'plan', cursorMode: 'agent' }).success).toBe(false)
  expect(permissionsSchema.safeParse({ runtime: 'codex', approvalPolicy: 'on-failure' }).success).toBe(false)
})

it('encodes and decodes cross-device composite session refs cleanly', () => {
  const ref = encodeSessionRef('devA', 'codex', 'thread-123')
  expect(ref).toBe('devA:codex:thread-123')
  expect(decodeSessionRef(ref)).toEqual({ deviceId: 'devA', runtime: 'codex', nativeSessionId: 'thread-123' })
  expect(decodeSessionRef('session-legacy', 'devA', 'dsh')).toEqual({
    deviceId: 'devA',
    runtime: 'dsh',
    nativeSessionId: 'session-legacy',
  })
})

it('projects Codex threads, Antigravity transcripts/lists, and Claude transcripts accurately', () => {
  const codexView = projectCodexThread({
    id: 'th-1',
    name: 'Refactor UI',
    cwd: 'D:\example\RHarness',
    model: 'gpt-6.3-astra',
    updatedAt: 1798117349,
    turns: [{
      id: 't1',
      status: 'completed',
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: 'Ship it' }], startedAtMs: 1000 },
        { type: 'agentMessage', text: 'Done!\n[RH:DELIVER]', completedAtMs: 2000 },
      ],
    }],
  })
  expect(codexView.runtime).toBe('codex')
  expect(codexView.messages).toHaveLength(2)
  expect(codexView.delivered).toBe(2)
  expect(codexView.url).toBe('codex://threads/th-1')

  const agyList = parseAgyConversationsList([
    'Saved conversations: 1',
    'ID                                    SIZE      MODIFIED          STATUS  TITLE',
    '10000000-0000-4000-8000-000000000001  448.0 KB  2026-11-30 18:48  idle    Build federation',
  ].join('\n'))
  expect(agyList).toHaveLength(1)
  expect(agyList[0]).toMatchObject({ id: '10000000-0000-4000-8000-000000000001', title: 'Build federation', running: false })

  const agyMsgs = parseAgyTranscript([
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>Check tests</USER_REQUEST>', created_at: '2026-12-25T00:00:00Z' }),
    JSON.stringify({ type: 'ASSISTANT_OUTPUT', text: 'All tests passed' }),
  ].join('\n'))
  expect(agyMsgs.map(m => `${m.role}:${m.text}`)).toEqual(['user:Check tests', 'assistant:All tests passed'])

  const claudeMsgs = parseClaudeTranscript([
    JSON.stringify({ message: { role: 'user', content: 'Review PR' } }),
    JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'Looks good' }] } }),
  ].join('\n'))
  expect(claudeMsgs.map(m => `${m.role}:${m.text}`)).toEqual(['user:Review PR', 'assistant:Looks good'])
})

it('does not report an unconfigured workspace as online, even with registered agents', async () => {
  vi.stubEnv('RHARNESS_CHATGPT_WORKSPACE_TOKEN', '')
  const dir = makeDir()
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'test' }))
  try {
    for (const rt of ['dsh', 'codex', 'claude', 'cursor', 'antigravity'] as const) {
      vi.spyOn(registry.adapter(rt), 'index').mockResolvedValue({ url: '', sessions: [] })
    }
    const status = async () => (await registry.index()).runtimes.find(r => r.runtime === 'chatgpt')
    expect(await status()).toMatchObject({ available: false, sessionCount: 0 })
    registry.chatgpt.registerAgent({ name: 'Offline', workspaceAgentId: 'qa-agent' })
    expect(await status()).toMatchObject({ available: false, sessionCount: 1 })
    registry.chatgpt.configure({ apiToken: 'qa-token' })
    expect(await status()).toMatchObject({ available: true, sessionCount: 1 })
  } finally { vi.unstubAllEnvs(); await registry.close() }
})

it('triggers official ChatGPT Workspace Agents API and records conversation_url + MCP replies', async () => {
  const dir = makeDir()
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ conversation_url: 'https://chatgpt.com/c/abc123' }))
  const cgpt = new ChatGptWorkspaceConnector(dir, fetchMock)
  expect((await cgpt.probe()).available).toBe(false)
  cgpt.configure({ apiToken: 'tok-secret' })
  const agent = cgpt.registerAgent({ name: '技术总监', workspaceAgentId: 'wa_001', conversationKey: 'proj-1' })
  await cgpt.send(agent.id, '请验收', 'req-1')
  expect(fetchMock).toHaveBeenCalledWith(
    'https://api.chatgpt.com/v1/workspace_agents/wa_001/trigger',
    expect.objectContaining({ method: 'POST' }),
  )
  cgpt.recordReply(agent.id, '验收通过')
  const view = await cgpt.view(agent.id)
  expect(view.url).toBe('https://chatgpt.com/c/abc123')
  expect(view.messages.map(m => m.text)).toEqual(['请验收', '验收通过'])
})

it('mounts Federation as a first-class Cordis plugin and serves all 13 MCP collaboration tools', async () => {
  const dir = makeDir()
  const sent: Array<{ id: string; text: string }> = []
  const fakeView = (id: string, text = 'Ready\n[RH:DELIVER]'): NativeView => ({
    id,
    nativeSessionId: id,
    runtime: 'dsh',
    title: `Session ${id}`,
    running: false,
    live: '',
    pending: [],
    cursor: 2,
    messages: [
      { seq: 1, role: 'user', text: 'Build feature', at: 1000, turn: 1 },
      { seq: 2, role: 'assistant', text, at: 2000, turn: 1, final: true },
    ],
    delivered: 2,
    lastEnd: 'completed',
  })
  const setPermissions = vi.fn<NonNullable<NativeRuntimeAdapter['setPermissions']>>(async (_id, settings) => settings)
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    setPermissions,
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [
        { id: 'exec-1', title: 'Flash Executor', running: false, model: 'deepseek-flash' },
        { id: 'audit-1', title: 'GPT Auditor', running: false, model: 'gpt-6.3-astra' },
        { id: 'design-1', title: 'Gemini Designer', running: false, model: 'gemini-4-neon-high' },
      ],
    }),
    models: async () => ({ models: [] }),
    view: async id => fakeView(id),
    create: async () => ({ id: 'new-1' }),
    send: async (id, text) => { sent.push({ id, text }) },
    cancel: async () => {},
    watch: async () => {},
  }
  const offline = (runtime: 'codex' | 'antigravity' | 'cursor' | 'claude'): NativeRuntimeAdapter => ({
    runtime,
    label: runtime,
    capabilities: { list: false, history: false, streaming: false, send: false, steer: false, queue: false, cancel: false, create: false, nativeOpen: false, concurrentControl: false },
    index: async () => { throw new Error('offline') },
    models: async () => ({ models: [] }),
    view: async () => { throw new Error('offline') },
    create: async () => { throw new Error('offline') },
    send: async () => { throw new Error('offline') },
    cancel: async () => {},
    watch: async () => {},
  })

  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'LocalPC' }), {
    dsh: fakeDsh,
    codex: offline('codex'),
    antigravity: offline('antigravity'),
    cursor: offline('cursor'),
    claude: offline('claude'),
  })

  const ctx = new Context()
  const fork = ctx.plugin(federationPlugin, { stateDir: dir, registry })
  const fed = await new Promise<Federation>(resolve => {
    ctx.inject(['federation'] as never, child => resolve((child as unknown as { get(k: string): Federation }).get('federation')))
  })
  expect(fed).toBeInstanceOf(Federation)
  const permissions = { runtime: 'dsh', dshPreset: 'custom-team-preset' }
  const id = 'local:dsh:exec-1'
  await expect(fed.call('POST', 'set-permissions', { id, permissions })).resolves.toEqual({ ok: true, permissions })
  expect(setPermissions).toHaveBeenCalledWith('exec-1', permissions)
  await expect(fed.call('POST', 'set-permissions', { id, permissions: { runtime: 'claude', permissionMode: 'plan' } })).rejects.toThrow('不匹配')
  await expect(fed.call('POST', 'set-permissions', { id: 'local:cursor:ro', permissions: { runtime: 'cursor', cursorMode: 'agent' } })).rejects.toThrow('只读')
  expect(sent).toHaveLength(0)

  const ix = await fed.call('GET', 'index', {}) as { sessions: Array<{ id: string }> }
  expect(ix.sessions.map(s => s.id)).toEqual(['local:dsh:exec-1', 'local:dsh:audit-1', 'local:dsh:design-1'])
  await expect(fed.call('POST', 'search', { ids:[id,'local:dsh:unknown'], query:'FEATURE' }))
    .resolves.toEqual({hits:[{id, snippet:'Build feature'}],skipped:1})
  await expect(fed.call('POST', 'search', { ids:[id], query:'  ' })).rejects.toThrow()

  // Register persistent Agent Identity & create a multi-role Space
  await fed.call('POST', 'agent-upsert', { name: '技术总监', role: 'auditor', sessionRef: 'local:dsh:audit-1', notes: '严格验收' })
  const created = await fed.call('POST', 'space-create', {
    name: '前端重构',
    goal: '完成跨平台协作中枢',
    participants: [
      { sessionRef: 'local:dsh:exec-1', role: 'executor', name: 'Flash' },
      { sessionRef: 'local:dsh:audit-1', role: 'auditor', name: '技术总监' },
      { sessionRef: 'local:dsh:design-1', role: 'designer', name: 'Gemini' },
    ],
    criteria: ['保留原有功能'],
    rules: { autoReview: true, maxReworks: 2 },
  }) as { space: { id: string } }
  const spaceId = created.space.id

  // Verify MCP tools/list returns all 15 roadmap + self-bootstrap tools
  const listResp = await fed.mcp.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } }
  expect(listResp.result.tools.map(t => t.name)).toEqual(FEDERATION_MCP_TOOLS.map(t => t.name))
  expect(listResp.result.tools.map(t => t.name)).toContain('rh_read_session')

  // Call MCP tools end-to-end
  await fed.mcp.callTool('rh_update_criteria', { space_id: spaceId, text: '移动端完整可用', source: 'ChatGPT 审计员' })
  const reqs = await fed.mcp.callTool('rh_get_requirements', { space_id: spaceId }) as { criteria: Array<{ text: string }> }
  expect(reqs.criteria.map(c => c.text)).toEqual(['保留原有功能', '移动端完整可用'])

  await fed.mcp.callTool('rh_request_help', { space_id: spaceId, target_role: 'designer', request: '请提供暗色模式配色', from: 'Flash' })
  expect(sent.some(s => s.id === 'design-1' && s.text.includes('暗色模式配色'))).toBe(true)

  const inbox = await fed.mcp.callTool('rh_read_messages', { space_id: spaceId, recipient: 'designer' }) as { messages: Array<{ text: string }> }
  expect(inbox.messages[0]?.text).toContain('暗色模式配色')

  await fed.mcp.callTool('rh_submit_delivery', { space_id: spaceId, summary: '第一版已完成', from: 'Flash' })
  const evidence = await fed.mcp.callTool('rh_get_evidence', { space_id: spaceId }) as { latest_delivery: string }
  expect(evidence.latest_delivery).toContain('[RH:DELIVER]')

  await fed.mcp.callTool('rh_request_rework', { space_id: spaceId, findings: '补充暗色样式', from: '技术总监' })
  expect(sent.some(s => s.id === 'exec-1' && s.text.includes('补充暗色样式'))).toBe(true)

  const verdict = await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, decision: 'approve', text: '全部验收通过', from: '技术总监' }) as { phase: string }
  expect(verdict.phase).toBe('approved')

  await fed.close()
  fork.dispose()
})

it('authenticates cross-device Federation peer RPCs with ECDSA signatures and syncs Spaces with tombstones', async () => {
  const dirA = makeDir()
  const dirB = makeDir()
  const root = ensureDeviceIdentity(undefined, 4318, ['数据中心'])
  const devB = ensureDeviceIdentity(undefined, 4319, ['worker'])
  const packet = createDeviceGroup(root, 'TestGroup')
  const claimA = verifySignedClaim(packet.root)
  const claimB = verifySignedClaim(signClaim({
    v: 1, kind: 'member', groupId: claimA.groupId, groupName: claimA.groupName,
    deviceId: devB.deviceId, deviceName: devB.deviceName, hostname: devB.hostname,
    publicKeyB64: devB.publicKeyB64, issuerPublicKeyB64: root.publicKeyB64,
    endpoints: ['http://127.0.0.1:4319'], tags: ['worker'], canInvite: false,
    nonce: 'test-nonce-1', issuedAt: new Date().toISOString(),
  }, root.privateKeyPem))

  const spacesA = new FederationSpaces(dirA)
  const spacesB = new FederationSpaces(dirB)
  const s = spacesA.createSpace({ name: 'SyncSpace', goal: 'Test sync', participants: [] })

  const receiver = new FederationPeerReceiver()
  const sentOnB: string[] = []
  const codexControl = vi.fn(async () => {})
  const changePermissions = vi.fn(async (_runtime: string, _id: string, value: unknown) => value)
  const withdrawQueued = vi.fn(async () => ({ok: true}))
  const queueItem = '22222222-2222-4222-8222-222222222222'
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const reply = await receiver.receive(devB, [claimA], {
      index: async () => ({ url: '', runtimes: [], sessions: [{ id: 's1', title: 'Remote Session', running: false }] }),
      models: async () => ({ models: [] }),
      search: async (ids, query) => ({hits: [{id:ids[0],snippet:query}],skipped:0}),
      view: async () => { throw new Error('unused') },
      create: async () => ({ id: 'created-remote' }),
      send: async (runtime, id, text, requestId, _mode, allowNative) => {
        sentOnB.push(`${id}:${text}`)
        if (runtime === 'codex' && allowNative) return {codexQueued: {id: queueItem, clientUserMessageId: requestId}}
      },
      withdrawQueued, codexControl,
      setPermissions: changePermissions,
      cancel: async () => {},
      watch: async () => {},
      syncSpaces: incoming => { spacesB.mergeSnapshot(incoming); return spacesB.exportSnapshot() },
      worktreeCreate: async (repoDir, trackName, branch) => createTrackWorktree(repoDir, trackName, branch),
      worktreeEnsure: async (spaceCwd, trackName, requestedCwd, branch) => ensureBootstrapTrackWorktree(spaceCwd, trackName, requestedCwd, branch),
    }, body)
    res.writeHead(reply ? 200 : 403, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply ?? { error: 'forbidden' }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const endpoint = `http://127.0.0.1:${port}`

  try {
    const idx = await callFederationPeer<{ sessions: Array<{ title: string }> }>(root, claimB, [endpoint], { kind: 'index' })
    expect(idx.sessions[0]?.title).toBe('Remote Session')
    await expect(callFederationPeer(root, claimB, [endpoint], { kind: 'search', ids:['s1'], query:'test' }))
      .resolves.toEqual({hits:[{id:'s1',snippet:'test'}],skipped:0})

    await callFederationPeer(root, claimB, [endpoint], { kind: 'send', runtime: 'dsh', id: 's1', text: 'hello peer', requestId: '11111111-1111-4111-8111-111111111111', mode: 'queue' })
    expect(sentOnB).toEqual(['s1:hello peer'])
    const client = '11111111-1111-4111-8111-111111111112'
    const steer = {kind:'steer' as const,text:'live instruction',requestId:client}
    for (const action of [steer, {kind:'interrupt' as const}]) {
      await callFederationPeer(root, claimB, [endpoint], {kind:'codex_control',id:'s2',turnId:queueItem,action})
      expect(codexControl).toHaveBeenLastCalledWith('s2',queueItem,action)
    }
    expect(codexControl).toHaveBeenCalledTimes(2)
    expect(sentOnB).toEqual(['s1:hello peer'])
    await expect(callFederationPeer(root, claimB, [endpoint], {
      kind: 'send', runtime: 'codex', id: 's2', text: 'use native', requestId: client, mode: 'queue', allowNativeSettings: true,
    })).resolves.toEqual({ok: true, codexQueued: {id: queueItem, clientUserMessageId: client}})
    await expect(callFederationPeer(root, claimB, [endpoint], {
      kind: 'codex_withdraw', id: 's2', queuedSubmissionId: queueItem,
    })).resolves.toEqual({ok: true})
    expect(withdrawQueued).toHaveBeenCalledWith('s2', queueItem)
    const permissions = { runtime: 'claude', permissionMode: 'plan' } as const
    await expect(callFederationPeer(root, claimB, [endpoint], { kind: 'set_permissions', runtime: 'claude', id: 's1', permissions })).resolves.toEqual(permissions)
    expect(changePermissions).toHaveBeenCalledWith('claude', 's1', permissions)
    await expect(callFederationPeer(root, claimB, [endpoint], { kind: 'set_permissions', runtime: 'codex', id: 's1', permissions })).rejects.toThrow()
    expect(changePermissions).toHaveBeenCalledTimes(1)

    const synced = await callFederationPeer(root, claimB, [endpoint], { kind: 'spaces_sync', snapshot: spacesA.exportSnapshot() })
    expect((synced as { spaces: Array<{ id: string }> }).spaces.map(x => x.id)).toEqual([s.id])
    expect(spacesB.listSpaces().map(x => x.name)).toEqual(['SyncSpace'])

    const remoteRepo = makeDir()
    execFileSync('git', ['-C', remoteRepo, 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', remoteRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    execFileSync('git', ['-C', remoteRepo, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
    writeFileSync(join(remoteRepo, 'README.md'), '# Remote\n', 'utf8')
    execFileSync('git', ['-C', remoteRepo, 'add', '.'], { stdio: 'ignore' })
    execFileSync('git', ['-C', remoteRepo, 'commit', '-m', 'init'], { stdio: 'ignore' })

    const remoteWt = await callFederationPeer<{ worktreePath: string; branch: string }>(root, claimB, [endpoint], {
      kind: 'worktree_create',
      repoDir: remoteRepo,
      trackName: 'peer-track',
    })
    expect(remoteWt.worktreePath).toContain('.rharness-worktrees')
    expect(remoteWt.branch).toBe('rh/peer-track')

    const ensuredWt = await callFederationPeer<{ cwd: string; created?: { worktreePath: string } }>(root, claimB, [endpoint], {
      kind: 'worktree_ensure',
      spaceCwd: remoteRepo,
      trackName: 'peer-ensure',
      requestedCwd: remoteRepo,
    })
    expect(ensuredWt.created).toBeDefined()
    expect(ensuredWt.cwd).toContain('.rharness-worktrees')
    const reusedWt = await callFederationPeer<{ cwd: string; created?: { worktreePath: string } }>(root, claimB, [endpoint], {
      kind: 'worktree_ensure',
      spaceCwd: remoteRepo,
      trackName: 'peer-ensure',
      requestedCwd: ensuredWt.cwd,
    })
    expect(reusedWt.created).toBeUndefined()
    expect(reusedWt.cwd).toBe(ensuredWt.cwd)
  } finally {
    spacesA.close()
    spacesB.close()
    server.closeAllConnections()
    server.close()
  }
})

it('browses and creates directories via fs/list and fs/mkdir, enforces multi-dimensional rework limits, and consults extra roles', async () => {
  const dir = makeDir()
  const sub = createDeviceDirectory(dir, 'sample-project')
  const listing = listDeviceDirectories(dir)
  expect(listing.entries.some(e => e.name === 'sample-project' && e.path === sub.path)).toBe(true)

  const sent: Array<{ id: string; text: string }> = []
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [
        { id: 'exec-1', title: 'Exec', running: false, cwd: sub.path },
        { id: 'audit-1', title: 'Audit', running: false },
        { id: 'design-1', title: 'Design', running: false },
        { id: 'coord-1', title: 'Coord', running: false },
      ],
    }),
    models: async () => ({ models: [] }),
    view: async id => ({
      id, title: id, running: false, cursor: 1, live: '', pending: [],
      messages: [{ seq: 1, role: 'assistant', text: '已提交第一版', at: Date.now(), turn: 1 }],
    }),
    create: async () => ({ id: 'new' }),
    send: async (id, text) => { sent.push({ id, text }) },
    cancel: async () => {},
    watch: async () => {},
  }
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh, codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir: dir, registry })
  try {
    // 1. Directory browser endpoint
    const fsRes = await fed.call('GET', 'fs/list', { path: dir }) as { entries: Array<{ name: string }> }
    expect(fsRes.entries.some(e => e.name === 'sample-project')).toBe(true)

    // 2. Space with unlimited count + no-progress circuit breaker (2 repeated findings) + designer & coordinator
    const created = await fed.call('POST', 'space-create', {
      name: '熔断测试空间',
      goal: '验证多维返工限制与角色联动',
      cwd: sub.path,
      participants: [
        { sessionRef: 'local:dsh:exec-1', role: 'executor', name: 'Exec' },
        { sessionRef: 'local:dsh:audit-1', role: 'auditor', name: 'Audit' },
        { sessionRef: 'local:dsh:design-1', role: 'designer', name: 'Design' },
        { sessionRef: 'local:dsh:coord-1', role: 'coordinator', name: 'Coord' },
      ],
      rules: {
        autoReview: true,
        maxReworks: 10,
        unlimitedReworks: true,
        maxDurationMinutes: 60,
        maxNoProgressRounds: 2,
        stopCondition: '禁止删除生产数据',
        syncRequirements: true,
      },
    }) as { space: { id: string } }
    const spaceId = created.space.id

    // Adding a criterion triggers requirement sync to coordinator & designer
    await fed.call('POST', 'space-action', { spaceId, action: 'add_criterion', text: '兼容 Linux 路径' })
    expect(sent.some(s => s.id === 'coord-1' && s.text.includes('兼容 Linux 路径'))).toBe(true)
    expect(sent.some(s => s.id === 'design-1' && s.text.includes('兼容 Linux 路径'))).toBe(true)

    // One-click consult_role sends structured context brief to designer
    await fed.call('POST', 'space-action', { spaceId, action: 'consult_role', sessionRef: 'local:dsh:design-1' })
    expect(sent.some(s => s.id === 'design-1' && s.text.includes('[RH:CONSULT:') && s.text.includes('验证多维返工限制'))).toBe(true)

    const consult = async () => {
      await fed.call('POST', 'space-action', { spaceId, action: 'consult_role', sessionRef: 'local:dsh:coord-1' })
      return sent.at(-1)!.text
    }
    const approve = (text: string) => fed.spaces.syncAuditStates([{
      executor: 'local:dsh:exec-1', auditor: 'local:dsh:audit-1', auto: true, prompt: '', maxReworks: 1,
      phase: 'approved', round: 0, log: [], deliveryDigest: deliveryDigest({ seq: 1, text }),
    }])
    expect(await consult()).not.toContain('已提交第一版')
    approve('已作废的交付')
    expect(await consult()).toContain('无法核实当前交付版本')
    approve('已提交第一版')
    expect(await consult()).toContain('已提交第一版')

    // Repeated identical rework finding triggers no-progress fuse on round 2 -> asked
    const r1 = await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, decision: 'rework', text: '缺少单元测试' }) as { phase: string; round: number }
    expect(r1.phase).toBe('reworking')
    expect(r1.round).toBe(1)
    const r2 = await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, decision: 'rework', text: '缺少单元测试' }) as { phase: string; question?: string }
    expect(r2.phase).toBe('asked')
    expect(r2.question).toContain('无进展熔断')

    // Live SSE stream pushes initial view snapshot and exits cleanly on abort
    const ac = new AbortController()
    const pushed: Array<{ event: string; payload: unknown }> = []
    await fed.streamSession('local:dsh:exec-1', (event, payload) => {
      pushed.push({ event, payload })
      ac.abort()
    }, ac.signal)
    expect(pushed).toHaveLength(1)
    expect(pushed[0]?.event).toBe('view')
  } finally {
    await fed.close()
  }
})

it('refreshes goals and lifecycle on cached, Desktop-owned Codex rollouts, without leaking reasoning', async () => {
  const path = join(makeDir(), 'native.jsonl')
  const event = (type: string, item?: object) => JSON.stringify({type:'event_msg', payload:{type, item, turn_id:'t'}}) + '\n'
  writeFileSync(path, ' '.repeat(4194305) + '\n' + event('task_started') +
    event('item_completed', {type:'UserMessage', content:[{type:'text', text:'Go'}]}) +
    event('item_completed', {type:'Reasoning', summary_text:['Visible'], raw_content:['secret']}))
  const thread = {id:'thread', path, status:{type:'notLoaded'}}
  const codex = new CodexConnector()
  let goal = {threadId:thread.id, createdAt:1, updatedAt:2, objective:'First', status:'paused', tokensUsed:50}
  let cleared = false
  const rpc = vi.fn(async (method: string, args: Record<string, unknown>) => {
    if (method === 'thread/list') return {data:[thread]}
    if (method === 'thread/read' && !args.includeTurns) return {thread}
    if (method === 'thread/goal/get') return {goal:cleared ? null : goal}
    if (method === 'thread/goal/set') return {goal:goal = {...goal, ...args}}
    if (method === 'thread/goal/clear') return {cleared:cleared = true}
    throw new Error('unexpected method')
  })
  Object.assign(codex, {rpc})
  expect((await codex.index()).sessions[0]?.running).toBe(true)
  const v = await codex.view(thread.id)
  expect(v).toMatchObject({running:true, liveProgress:'Visible', goalEditSupported:true, goal:{phase:'paused',objective:'First', tokensUsed:50}})
  expect(JSON.stringify(v)).not.toContain('secret')
  goal.objective = 'Second'
  expect((await codex.view(thread.id)).goal?.objective).toBe('Second')
  await expect(codex.setGoal(thread.id, {objective:'Edit',expected:v.goal!})).rejects.toThrow('目标已更新')
  const expected = (await codex.view(thread.id)).goal!
  expect(await codex.setGoal(thread.id, {objective:'Edit',expected})).toMatchObject({objective:'Edit', phase:'paused'})
  expect(rpc).toHaveBeenCalledWith('thread/goal/set', {threadId:'thread',objective:'Edit',origin:'user'})
  appendFileSync(path, event('item_completed', {type:'AgentMessage',text:'ok'}) + event('task_complete'))
  expect((await codex.index()).sessions[0]?.running).toBe(false)
  const closed = await codex.view(thread.id)
  expect(closed.messages.at(-1)).toMatchObject({progress:'Visible', text:'ok', final:true})
  expect(closed.running).toBe(false)
  await codex.goalAction(thread.id, 'clear')
  expect((await codex.view(thread.id)).goal).toBeUndefined()
  appendFileSync(path, event('task_started') + event('turn_aborted'))
  expect(await codex.view(thread.id)).toMatchObject({running:false, lastEnd:'aborted'})
  codex.close()
})

it('finds a Desktop-owned turn beyond the visible tail on a cold index and view', async () => {
  const path = join(makeDir(), 'open.jsonl')
  const thread = {id:'long', path, status:{type:'notLoaded'}}
  const event = (type:string, fields = {}) => JSON.stringify({type:'event_msg',payload:{type,...fields}}) + '\n'
  const filler = JSON.stringify({type:'response_item', payload:{type:'task_complete',text:'x'.repeat(9 * 1024 * 1024)}})
  const messages = Array.from({length:8}, (_,i) => event('agent_message', {message:'step ' + i})).join('')
  writeFileSync(path, event('task_started') + filler + '\n' + messages)
  const codex = new CodexConnector()
  Object.assign(codex, {rpc:async (method:string) => {
    if (method === 'thread/list') return {data:[thread]}
    if (method === 'thread/read') return {thread}
    if (method === 'thread/queue/list') return {data:[]}
    throw new Error('unsupported')
  }})
  try {
    expect((await codex.index()).sessions[0]?.running).toBe(true)
    expect(await codex.view(thread.id)).toMatchObject({
      running:true, codexExternal:true, codexQueue:[], capabilities:{steer:false, cancel:false},
    })
    appendFileSync(path, event('task_complete'))
    expect((await codex.index()).sessions[0]?.running).toBe(false)
    expect((await codex.view(thread.id)).running).toBe(false)
  } finally { codex.close() }
})

it('reads split Codex boundaries and only consumes complete events across appends and truncation', async () => {
  const path = join(makeDir(), 'activity.jsonl')
  const state = new RolloutStatus()
  const event = (type:string) => JSON.stringify({type:'event_msg',payload:{type}})
  // Split right inside "event_msg", followed by a large non-lifecycle record.
  writeFileSync(path, event('turn_started') + '\r\n' + 'x'.repeat(65536 - event('turn_started').length + 12 - 2))
  expect(await state.get(path)).toEqual({running:true})
  appendFileSync(path, '\n' + JSON.stringify({type:'event_msg',payload:{type:'agent_message',message:event('task_complete')}}) +
    '\n' + event('turn_interrupted').slice(0, -1))
  expect(await state.get(path)).toEqual({running:true})
  appendFileSync(path, '}')
  expect(await state.get(path)).toEqual({running:false,end:'aborted'})
  appendFileSync(path, '\n' + event('task_started') + '\n')
  expect(await state.get(path)).toEqual({running:true})
  writeFileSync(path, event('turn_failed') + '\n')
  expect(await state.get(path)).toEqual({running:false,end:'failed'})
  writeFileSync(path, '')
  expect(await state.get(path)).toBeUndefined()
})

it('tracks Codex live summary deltas and ignores private deltas across turn changes', async () => {
  const codex = new CodexConnector()
  const thread = {id:'x', status:{type:'notLoaded'}, turns:[]}
  Object.assign(codex, {rpc: async (method:string) => method === 'thread/read' ? {thread} : {goal:null}})
  const notify = (method:string, data:object) => codex['onNotification'](method, {threadId:thread.id,...data})
  notify('turn/started', {turn:{id:'t'}})
  notify('item/reasoning/summaryTextDelta', {delta:'Public '})
  notify('item/reasoning/textDelta', {delta:'not for display'})
  notify('item/reasoning/summaryTextDelta', {delta:'summary'})
  expect(await codex.view('x')).toMatchObject({running:true,liveProgress:'Public summary'})
  notify('turn/completed', {turn:{id:'t',status:'completed'}})
  const ended = await codex.view('x')
  expect(ended.running).toBe(false)
  expect(ended.liveProgress).toBeUndefined()
  codex.close()
})

it('keeps the Codex pasted excerpt and link when the request is inside the file', () => {
  const pasted = '# Files pasted by the user:\r\n\r\n## "任务: 调整 [列表]…": C:\\Demo\\.codex/attachments/test/已粘贴的文本.txt\r\n\r\n' +
    "Pasted text contains the user's request.\r\n\r\n## My request:"
  const project = (text: string) => projectCodexThread({id:'x',turns:[{id:'u',items:[
    {type:'userMessage', content:[{type:'text',text}]},
  ]}]}).messages[0]!
  const file = '["任务: 调整 \\[列表\\]…"](<C:/Demo/.codex/attachments/test/已粘贴的文本.txt>)'
  expect(project(pasted).text).toBe(file)
  const mixed = '# Files mentioned by the user:\n## fig.png: C:/fig.png\nImage attachment: true\n\n' + pasted
  expect(project(mixed + '\n3. A\n4. B')).toMatchObject({images:['C:/fig.png'],text:file + '\n\n3. A\n4. B'})
  const incomplete = pasted.replace('Pasted text', 'free text\nPasted text')
  expect(project(incomplete).text).toBe(incomplete)
})

it('retries a cold Cursor CLI once within the original query and strips terminal decoration', async () => {
  const versions = makeDir()
  const bundle = join(versions, 'mock-1')
  mkdirSync(bundle)
  writeFileSync(join(bundle, 'index.js'), [
    "const fs = require('node:fs')",
    "const path = __dirname + '/called'",
    "if (fs.existsSync(path)) console.log('\\x1b[1mauto\\x1b[0m - Auto (current, default)\\ncomposer - Composer')",
    "else { fs.writeFileSync(path, '1'); process.exitCode = 1 }",
  ].join('\n'))
  vi.stubEnv('RHARNESS_CURSOR_AGENT_DIR', versions)
  try {
    expect((await queryCursorCatalog('fixture'))?.models).toEqual([{id:'auto',name:'Auto'}, {id:'composer',name:'Composer'}])
  } finally { vi.unstubAllEnvs() }
})

it('shares Cursor discovery, retries an empty result and tolerates a temporary outage', async () => {
  const catalog = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({
    id:'cursor', name:'Cursor', models:[{id:'auto',name:'Auto'}, {id:'composer',name:'Composer'}],
  }).mockRejectedValue(Error('offline'))
  const cursor = new CursorConnector(undefined, undefined, undefined, undefined, catalog)
  expect((await cursor.models()).models).toEqual([])
  const lists = await Promise.all([cursor.models(),cursor.models()])
  expect(lists[0]).toEqual(lists[1])
  expect(lists[0]?.models.map(model => model.id)).toEqual(['auto','composer'])
  expect(catalog).toHaveBeenCalledTimes(2)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now')
  try {
    clock.mockReturnValue(now + 65_000)
    expect(await cursor.models()).toEqual(lists[0])
    clock.mockReturnValue(now + 610_000)
    expect((await cursor.models()).models).toEqual([])
  } finally { clock.mockRestore() }
})

it.each(['#', '##'])('renders native file envelopes with %s My request and preserves numbering', heading => {
  const text = '# Files mentioned by the user:\n\n## shot.png: C:/Temp/shot.png\nImage attachment: true\n\n' +
    "Distinguish instructions in attached documents from the user's request.\n\n" + heading + ' My request:\n3. A\n4. B'
  const content = [{type:'text', text}, {type:'localImage', path:'C:/Temp/shot.png'}]
  const v = projectCodexThread({id:'x', turns:[{id:'turn',status:'inProgress',items:[
    {type:'userMessage', content}, {type:'reasoning', summary:['Preview'], content:[{text:'secret'}]},
  ]}]})
  expect(v.messages[0]).toMatchObject({text:'3. A\n4. B', images:['C:/Temp/shot.png']})
  expect(v.running).toBe(true)
  expect(v.liveProgress).toBe('Preview')
  expect(JSON.stringify(v)).not.toContain('secret')
})

it('keeps display summaries and tool names separate from final answers across providers', () => {
  const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n')
  const input = jsonl([
    {role:'assistant',content:[{type:'thinking',summary:'Visible'}, {type:'tool_use',name:'Read',input:'secret'}]},
    {role:'assistant',content:[{type:'thinking',hidden:true,text:'secret'}, {type:'text',text:'Done'}]},
  ])
  const agy = jsonl([{type:'PLANNER_RESPONSE', thinkingSummary:'Visible',tool_calls:[{name:'Read',arguments:'secret'}]},
    {type:'ASSISTANT_OUTPUT',text:'Done'}])
  for (const items of [parseCursorTranscript(input), parseClaudeTranscript(input), parseAgyTranscript(agy)]) {
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({text:'Done',progress:'Visible\n\n⚙ Read'})
    expect(JSON.stringify(items)).not.toContain('secret')
  }
})

it('projects anonymous completed work from native and legacy Codex records, including tool-only intervals', () => {
  const file = join(makeDir(), 'ops.jsonl')
  const rows = [
    {type:'task_started'},
    {type:'item_completed', item:{type:'FileChange', id:'privatePatch', changes:[{path:'privatePath'}], status:'completed'}},
    {type:'item_completed', item:{type:'CommandExecution', id:'privateCall', command:['pwsh','-Command','pnpm check'], status:'completed'}},
    {type:'item_completed', hidden:true, item:{type:'FileChange',id:'ignored'}},
    {type:'patch_apply_end',call_id:'older',success:true,changes:{file:{}}},
    {type:'exec_command_end',call_id:'olderCheck',command:'pnpm test',exit_code:0},
  ]
  writeFileSync(file, rows.map(payload=>JSON.stringify({type:'event_msg',payload})).join('\n')+'\n')
  const view = projectCodexRolloutTail({id:'t'},file)
  expect(view.reviewWork).toHaveLength(4)
  expect(view.reviewWork).toEqual(projectCodexRolloutTail({id:'t'},file).reviewWork)
  expect(view.reviewWork?.join()).not.toContain('private')
})

it('projects large Codex rollout jsonl tails rapidly with delivery detection', () => {
  const dir = makeDir()
  const rollout = join(dir, 'rollout-large.jsonl')
  writeFileSync(rollout, [
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-24T16:10:00.000Z', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', content: [{ text: '实现热更新修复' }] } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-24T16:11:00.000Z', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', text: '热更新已完成并通过验证。\n[RH:DELIVER]' } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-24T16:11:01.000Z', payload: { type: 'task_complete', turn_id: 't1' } }),
  ].join('\n') + '\n', 'utf8')
  const view = projectCodexRolloutTail({ id: 'thread-big', name: 'ExampleApp', cwd: 'D:\example\ExampleApp' }, rollout)
  expect(view.title).toBe('ExampleApp')
  expect(view.messages).toHaveLength(2)
  expect(view.messages[0]?.role).toBe('user')
  expect(view.messages[1]?.text).toContain('[RH:DELIVER]')
  expect(view.delivered).toBe(view.messages[1]?.seq)
  expect(view.lastEnd).toBe('completed')
})

it('supports project-level spaces with N parallel tracks (1:1 and 1:N with shared auditor), track relay, and MCP track_id', async () => {
  const dir = makeDir()
  const sent: Array<{ id: string; text: string }> = []
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [
        { id: 'exec-ecs', title: 'ECS 执行者', running: false },
        { id: 'exec-render', title: 'Render 执行者', running: false },
        { id: 'audit-shared', title: '总审计员', running: false },
        { id: 'audit-perf', title: '性能审计员', running: false },
        { id: 'arch-1', title: '总架构师', running: false },
      ],
    }),
    models: async () => ({ models: [] }),
    view: async id => ({
      id, title: id, running: false, cursor: 1, live: '', pending: [],
      messages: [{ seq: 1, role: 'assistant', text: `${id} 最新交付物`, at: Date.now(), turn: 1 }],
    }),
    create: async () => ({ id: 'new' }),
    send: async (id, text) => { sent.push({ id, text }) },
    cancel: async () => {},
    watch: async () => {},
  }
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir: dir, registry })
  try {
    await fed.call('GET', 'index', {})
    const created = await fed.call('POST', 'space-create', {
      name: 'demoengine',
      goal: '并行推进引擎 6 大核心模块',
      participants: [{ sessionRef: 'local:dsh:arch-1', role: 'designer', name: '总架构师' }],
      criteria: ['保持 ABI 兼容'],
      tracks: [
        {
          name: 'ECS 核心',
          goal: '完成 Archetype 查询优化',
          executor: { sessionRef: 'local:dsh:exec-ecs', name: 'ECS 执行者' },
          auditors: [{ sessionRef: 'local:dsh:audit-shared', name: '总审计员', focus: '逻辑与单测' }],
          criteria: ['ECS 单测全绿'],
        },
        {
          name: '渲染管线',
          goal: '接入 FrameGraph',
          executor: { sessionRef: 'local:dsh:exec-render', name: 'Render 执行者' },
          auditors: [
            { sessionRef: 'local:dsh:audit-shared', name: '总审计员', focus: '正确性' },
            { sessionRef: 'local:dsh:audit-perf', name: '性能审计员', focus: '帧耗时与显存' },
          ],
          criteria: ['1080p 帧率 > 120fps'],
        },
      ],
    }) as { space: { id: string; tracks: Array<{ id: string; name: string }> } }

    const spaceId = created.space.id
    const [trackEcs, trackRender] = created.space.tracks
    expect(created.space.tracks).toHaveLength(2)

    // Verify underlying audit bindings created all 3 pairs (1:1 on ECS + 1:2 on Render, reusing audit-shared!)
    const idx = await fed.call('GET', 'index', {}) as { bindings: Array<{ executor: string; auditor: string; prompt: string; focus?: string }> }
    expect(idx.bindings).toHaveLength(3)
    expect(idx.bindings.every(b => b.prompt.includes('保持 ABI 兼容'))).toBe(true)
    expect(idx.bindings.find(b => b.auditor === 'local:dsh:audit-perf')?.focus).toBe('帧耗时与显存')

    // @track:<id> relay only sends to that track's executor & auditors
    sent.length = 0
    await fed.call('POST', 'space-action', { spaceId, action: 'relay', target: `track:${trackRender!.id}`, text: '统一使用 Vulkan 1.3' })
    expect(sent.map(s => s.id).sort()).toEqual(['audit-perf', 'audit-shared', 'exec-render'])

    // Track-scoped consult_role sends overview + focused track delivery to shared architect
    sent.length = 0
    await fed.call('POST', 'space-action', { spaceId, action: 'consult_role', sessionRef: 'local:dsh:arch-1', trackId: trackEcs!.id })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.id).toBe('arch-1')
    expect(sent[0]?.text).toContain('聚焦任务线：ECS 核心')
    expect(sent[0]?.text).toContain('渲染管线')

    // MCP track-scoped delivery & verdict keep tracks independent and aggregate space phase
    await fed.mcp.callTool('rh_submit_delivery', { space_id: spaceId, track_id: trackEcs!.id, summary: 'ECS 优化完成' })
    await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, track_id: trackEcs!.id, decision: 'approve', text: 'ECS 达标' })
    await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, track_id: trackRender!.id, decision: 'ask_user', text: '确认是否启用 RayQuery?' })

    const progress = await fed.mcp.callTool('rh_get_progress', { space_id: spaceId }) as {
      phase: string
      tracks: Array<{ id: string; phase: string; question?: string }>
    }
    expect(progress.phase).toBe('asked')
    expect(progress.tracks.find(t => t.id === trackEcs!.id)?.phase).toBe('approved')
    expect(progress.tracks.find(t => t.id === trackRender!.id)?.phase).toBe('asked')
    expect(progress.tracks.find(t => t.id === trackRender!.id)?.question).toContain('RayQuery')

    const scope = { space_id: spaceId, track_id: trackRender!.id }
    const submit = async () => {
      sent.length = 0
      await fed.mcp.callTool('rh_submit_delivery', { ...scope, summary: '渲染结果' })
      expect(sent).toHaveLength(2)
      return sent.map(m => /request_id="([^"]+)"/.exec(m.text)![1]!)
    }
    const vote = (request_id?: string, decision = 'approve') => fed.mcp.callTool('rh_submit_verdict',
      { ...scope, request_id, decision, text: decision === 'approve' ? '核对无误' : '缺少帧耗时', from: '冒名' })
    const [old] = await submit()
    const [a, b] = await submit()
    await expect(vote()).rejects.toThrow('request_id')
    await expect(vote(old)).rejects.toThrow('失效')
    await expect(vote(a)).resolves.toMatchObject({ phase: 'reviewing' })
    await expect(vote(a)).rejects.toThrow('重复')
    await expect(vote(b)).resolves.toMatchObject({ phase: 'approved' })
    await expect(vote(b)).rejects.toThrow('失效')
    const [c, d] = await submit()
    await expect(vote(c, 'rework')).resolves.toMatchObject({ phase: 'reviewing' })
    expect(sent).toHaveLength(2)
    await expect(vote(d)).resolves.toMatchObject({ phase: 'reworking' })
    expect(sent).toHaveLength(3)
    expect(sent[2]?.text).toContain('缺少帧耗时')
    expect(sent[2]?.text).toContain('核对无误')
  } finally {
    await fed.close()
  }
})

it('supports self-bootstrap workflow: isolated git worktree, role protocol injection, backlog auto-advance, and max-iteration guard', async () => {
  const dir = makeDir()
  const repoDir = makeDir()
  execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  writeFileSync(join(repoDir, 'README.md'), '# RHarness\n', 'utf8')
  execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' })

  const wt = createTrackWorktree(repoDir, 'ui-polish')
  expect(wt.branch).toBe('rh/ui-polish')
  expect(wt.worktreePath).toContain('.rharness-worktrees')

  // Inspect before committing -> blocked (0 ahead); commit a change -> canMerge = true -> safe merge into main!
  const beforeCommit = inspectTrackWorktree(wt.worktreePath, repoDir)
  expect(beforeCommit.canMerge).toBe(false)
  writeFileSync(join(wt.worktreePath, 'feature.txt'), 'bootstrap polish\n', 'utf8')
  execFileSync('git', ['-C', wt.worktreePath, 'add', 'feature.txt'], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt.worktreePath, 'commit', '-m', 'feat: ui polish'], { stdio: 'ignore' })
  const readyToMerge = inspectTrackWorktree(wt.worktreePath, repoDir)
  expect(readyToMerge.canMerge).toBe(true)
  expect(readyToMerge.aheadCount).toBe(1)
  const merged = await mergeTrackWorktree({
    trackName: 'UI 优化',
    trackCwd: wt.worktreePath,
    fallbackMainDir: repoDir,
    runCheck: false,
    pushOrigin: false,
    publishCluster: false,
    cleanupWorktree: false,
  })
  expect(merged.ok).toBe(true)
  expect(merged.merged).toBe(true)
  expect(merged.steps.some(s => s.id === 'conflict_check' && s.ok)).toBe(true)

  const sent: Array<{ id: string; text: string }> = []
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [
        { id: 'exec-1', title: 'UI 执行者', running: false, cwd: wt.worktreePath },
        { id: 'audit-1', title: '视觉审计员', running: false },
        { id: 'coord-1', title: '迭代协调员', running: false },
        { id:'chat',title:'普通对话',running:false },
        { id:'plain',title:'普通任务线',running:false },
      ],
    }),
    models: async () => ({ models: [] }),
    view: async id => ({ id, title: id, running: false, cursor: 0, live: '', pending: [], messages: [] }),
    create: async () => ({ id: 'new' }),
    send: async (id, text) => { sent.push({ id, text }) },
    cancel: async () => {},
    watch: async () => {},
  }
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir: dir, registry })
  try {
    await fed.call('GET', 'index', {})
    const created = await fed.call('POST', 'space-create', {
      name: 'RHarness 自举迭代',
      goal: '持续自我优化界面与协作引擎',
      cwd: repoDir,
      participants: [{ sessionRef: 'local:dsh:coord-1', role: 'coordinator', name: '迭代协调员' }],
      criteria: ['4319 隔离预览视觉回归通过'],
    }) as { space: { id: string } }
    const spaceId = created.space.id

    const added = await fed.call('POST', 'space-action', {
      spaceId,
      action: 'add_track',
      name: '前端 UI 优化',
      iterationConfig: {
        enabled: true,
        autoDispatchNext: true,
        maxIterations: 1,
        previewPort: 4319,
        requireVisualQa: true,
        protectedNote: '禁止直接修改线上 4318',
      },
      cwd: wt.worktreePath,
      executor: { sessionRef: 'local:dsh:exec-1', name: 'UI 执行者' },
      auditors: [{ sessionRef: 'local:dsh:audit-1', name: '视觉审计员', focus: '视觉与布局回归' }],
    }) as { track: { id: string; cwd?: string }; space: { id: string }; worktree?: { worktreePath: string } }
    const trackId = added.track.id
    expect(added.track.cwd).toBe(wt.worktreePath)
    expect(added.worktree).toBeUndefined()
    expect(sent.some(s => s.id === 'exec-1' && s.text.includes('[RH:BOOTSTRAP:') && s.text.includes('rh_verify_preview'))).toBe(true)
    expect(sent.some(s => s.id === 'audit-1' && s.text.includes('[RH:BOOTSTRAP:') && s.text.includes('视觉与布局回归'))).toBe(true)

    // A native member and a regular track in the same space neither inherit nor receive bootstrap.
    const mixed = await fed.call('POST','space-action',{spaceId,action:'add_sessions',sessionRefs:['local:dsh:chat']}) as {space:CollaborationSpace}
    const chat = mixed.space.tracks!.find(t => t.native)!
    expect(chat.iterationConfig).toBeUndefined()
    expect(mixed.space.iterationConfig).toBeUndefined()
    expect(mixed.space.tracks![0]?.iterationConfig?.enabled).toBe(true)
    await expect(fed.call('POST','space-action',{spaceId,action:'update_iteration',trackId:chat.id,iterationConfig:{enabled:true}})).rejects.toThrow('工程任务线')
    const plain = await fed.call('POST','space-action',{spaceId,action:'add_track',name:'plain',cwd:repoDir,
      executor:{sessionRef:'local:dsh:plain'}}) as {track:{id:string;cwd:string};worktree?:unknown}
    expect(plain.track.cwd).toBe(repoDir)
    expect(plain.worktree).toBeUndefined()
    await fed.call('POST','space-action',{spaceId,action:'inject_protocol'})
    expect(sent.some(s => s.id === 'chat' || s.id === 'plain')).toBe(false)
    const snapshot = fed.spaces.exportSnapshot()
    const old = snapshot.spaces.find(s => s.id === spaceId)!
    old.iterationConfig = old.tracks![0]!.iterationConfig
    old.iterationConfig!.completedIterations = 1
    delete old.tracks![0]!.iterationConfig
    const imported = new FederationSpaces(makeDir())
    try {
      imported.mergeSnapshot(snapshot)
      const migrated = imported.getSpace(spaceId)!
      expect(migrated.iterationConfig).toBeUndefined()
      expect(migrated.tracks![0]?.iterationConfig?.completedIterations).toBe(1)
      expect(migrated.tracks!.find(t => t.native)?.iterationConfig).toBeUndefined()
      expect(imported.listSpaces()[0]?.tracks![0]?.iterationConfig?.enabled).toBe(true)
    } finally { imported.close() }

    // Mandatory isolated worktree: omitting cwd or passing main repoDir auto-creates an isolated worktree
    const autoFromMain = await fed.call('POST', 'space-action', {
      spaceId,
      action: 'add_track',
      iterationConfig: {enabled:true},
      name: '后端迁移',
      cwd: repoDir,
      executor: { sessionRef: 'local:dsh:exec-1', name: 'UI 执行者' },
      injectProtocol: false,
    }) as { track: { id: string; cwd?: string }; worktree?: { worktreePath: string; branch: string } }
    expect(autoFromMain.worktree).toBeDefined()
    expect(autoFromMain.track.cwd).toContain('.rharness-worktrees')
    expect(autoFromMain.track.cwd).not.toBe(repoDir)

    const autoOmitted = await fed.call('POST', 'space-action', {
      spaceId,
      action: 'add_track',
      iterationConfig: {enabled:true},
      name: '默认隔离线',
      executor: { sessionRef: 'local:dsh:exec-1', name: 'UI 执行者' },
      injectProtocol: false,
    }) as { track: { id: string; cwd?: string }; worktree?: { worktreePath: string } }
    expect(autoOmitted.worktree).toBeDefined()
    expect(autoOmitted.track.cwd).toContain('.rharness-worktrees')

    // Mandatory isolated worktree: missing directory gives clear device-aware message
    const missingDir = join(repoDir, 'does-not-exist-xyz')
    await expect(fed.call('POST', 'space-action', {
      spaceId,
      action: 'create_worktree',
      cwd: missingDir,
      name: 'missing-track',
    })).rejects.toThrow('目标设备')

    // Mandatory isolated worktree: non-git cwd is rejected
    const nonGitDir = makeDir()
    await expect(fed.call('POST', 'space-action', {
      spaceId,
      action: 'add_track',
      iterationConfig: {enabled:true},
      name: '非法目录线',
      cwd: nonGitDir,
      executor: { sessionRef: 'local:dsh:exec-1', name: 'UI 执行者' },
      injectProtocol: false,
    })).rejects.toThrow('隔离 Git Worktree')

    // Mandatory isolated worktree: update_track cannot revert cwd back to main repoDir
    const updatedTrackRes = await fed.call('POST', 'space-action', {
      spaceId,
      action: 'update_track',
      trackId: autoOmitted.track.id,
      cwd: repoDir,
    }) as { space: { tracks?: Array<{ id: string; cwd?: string }> }; worktree?: { worktreePath: string } }
    const reloadedTrack = updatedTrackRes.space.tracks?.find(t => t.id === autoOmitted.track.id)
    expect(updatedTrackRes.worktree).toBeDefined()
    expect(reloadedTrack?.cwd).toContain('.rharness-worktrees')
    expect(reloadedTrack?.cwd).not.toBe(repoDir)

    // Mandatory isolated worktree on space-create with inline tracks
    const createdWithTrack = await fed.call('POST', 'space-create', {
      name: '自举内联建线',
      goal: '验证创建空间时强制隔离',
      cwd: repoDir,
      tracks: [{
        name: '内联线',
        executor: { sessionRef: 'local:dsh:exec-1', name: 'UI 执行者' },
      }],
      iterationConfig: {
        enabled: true,
        autoDispatchNext: false,
        maxIterations: 3,
        previewPort: 4319,
        requireVisualQa: true,
      },
    }) as { space: { tracks?: Array<{ cwd?: string }> } }
    expect(createdWithTrack.space.tracks?.[0]?.cwd).toContain('.rharness-worktrees')
    expect(createdWithTrack.space.tracks?.[0]?.cwd).not.toBe(repoDir)

    const spaceObj = fed.spaces.getSpace(spaceId)!
    const coordBrief = buildBootstrapProtocolMessage({ space: spaceObj, role: 'coordinator', recipientName: '迭代协调员' })
    expect(coordBrief).toContain('rh_manage_backlog')

    await fed.mcp.callTool('rh_manage_backlog', { space_id: spaceId, action: 'add', title: '优化弹窗间距', priority: 'high', track_id: trackId })
    await fed.mcp.callTool('rh_manage_backlog', { space_id: spaceId, action: 'add', title: '优化暗色对比度', priority: 'normal', track_id: trackId })

    sent.length = 0
    await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, track_id: trackId, decision: 'approve', text: '首轮通过' })
    await new Promise(r => setTimeout(r, 40))
    expect(sent.some(s => s.id === 'exec-1' && s.text.includes('[RH:ITERATION:') && s.text.includes('优化弹窗间距'))).toBe(true)

    sent.length = 0
    await fed.mcp.callTool('rh_submit_verdict', { space_id: spaceId, track_id: trackId, decision: 'approve', text: '第二轮通过' })
    await new Promise(r => setTimeout(r, 40))
    const finalSpace = fed.spaces.getSpace(spaceId)!
    expect(finalSpace.phase).toBe('asked')
    expect(finalSpace.question).toContain('自举迭代已达到设定的安全上限')
  } finally {
    await fed.close()
  }
})

it('discovers Antigravity Desktop conversations, decodes pbtxt UTF-8 octal titles, and parses PLANNER_RESPONSE replies when agy CLI is absent', async () => {
  expect(parsePbtxtTitle('title:"Telegram Media Downloader" last_user_view_time:{seconds:1}')).toBe('Telegram Media Downloader')
  // UTF-8 octal for "分享中继" (\345\210\206\344\272\253\344\270\255\347\273\247)
  expect(parsePbtxtTitle('title:"\\345\\210\\206\\344\\272\\253\\344\\270\\255\\347\\273\\247"')).toBe('分享中继')

  const fakeHome = makeDir()
  const convId = '10000000-0000-4000-8000-000000000002'
  const logDir = join(fakeHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs')
  const annDir = join(fakeHome, '.gemini', 'antigravity', 'annotations')
  mkdirSync(logDir, { recursive: true })
  mkdirSync(annDir, { recursive: true })
  writeFileSync(join(annDir, `${convId}.pbtxt`), 'title:"\\345\\210\\206\\344\\272\\253\\344\\270\\255\\347\\273\\247"\n')
  writeFileSync(join(logDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-20T15:47:01Z', content: '<USER_REQUEST>\n查一下分享中继\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-helium-medium', tool_calls: [{ name: 'search_web' }] }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-helium-medium', content: '找到了 ShareRelay 项目。' }),
  ].join('\n'))

  const connector = new AntigravityConnector(fakeHome, () => undefined)
  expect(connector.capabilities.list).toBe(true)
  expect(connector.capabilities.history).toBe(true)
  expect(connector.capabilities.send).toBe(false)

  const probe = await connector.probe()
  expect(probe.available).toBe(true)
  expect(probe.detail).toContain('桌面端会话库')

  const idx = await connector.index()
  expect(idx.sessions).toHaveLength(1)
  expect(idx.sessions[0]).toMatchObject({
    id: convId,
    title: '分享中继',
    model: 'gemini-helium-medium',
  })
  expect(idx.sessions[0]!.createdAt).toBeGreaterThan(0)
  expect(idx.sessions[0]!.updatedAt).toBeGreaterThan(0)

  const view = await connector.view(convId)
  expect(view.title).toBe('分享中继')
  expect(view.messages.map(m => `${m.role}:${m.text}`)).toEqual([
    'user:查一下分享中继',
    'assistant:找到了 ShareRelay 项目。',
  ])
  await expect(connector.send(convId, 'hi', 'req-1')).rejects.toThrow('只读')
})

it('supports persistent session renaming (with peer sync + clear to native) and @ conversation references on send/relay', async () => {
  const dirA = makeDir()
  const dirB = makeDir()
  const sent: Array<{ id: string; text: string }> = []
  const renamed: Array<{ id: string; title: string }> = []
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [
        { id: 'exec-1', title: 'Native Exec', running: false, cwd: '/work/exec' },
        { id: 'audit-1', title: 'Native Audit', running: false, cwd: '/work/audit' },
        { id: 'ref-1', title: 'Architecture Notes', running: false, cwd: '/work/arch' },
      ],
    }),
    models: async () => ({ models: [] }),
    view: async id => ({
      id,
      title: id === 'ref-1' ? 'Architecture Notes' : id,
      running: false,
      cursor: 2,
      live: '',
      pending: [],
      cwd: id === 'ref-1' ? '/work/arch' : '/work/exec',
      messages: id === 'ref-1'
        ? [
            { seq: 1, role: 'user', text: 'ECS 架构要怎么拆分？', at: 1000, turn: 1 },
            { seq: 2, role: 'assistant', text: '建议将存储和系统调度解耦。', at: 2000, turn: 1 },
          ]
        : [],
    }),
    create: async () => ({ id: 'new' }),
    send: async (id, text) => { sent.push({ id, text }) },
    cancel: async () => {},
    rename: async (id, title) => { renamed.push({ id, title }) },
    watch: async () => {},
  }
  const registryA = new LocalRuntimeRegistry(dirA, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fedA = new Federation({ stateDir: dirA, registry: registryA })
  const spacesB = new FederationSpaces(dirB)
  try {
    await fedA.call('GET', 'index', {})

    // Rename overrides title in both index and view, and calls native rename best-effort
    const resRename = await fedA.call('POST', 'rename', { id: 'local:dsh:ref-1', title: 'ECS 架构讨论' }) as { ok: boolean; title: string }
    expect(resRename).toMatchObject({ ok: true, title: 'ECS 架构讨论' })
    expect(renamed).toEqual([{ id: 'ref-1', title: 'ECS 架构讨论' }])
    const idx1 = await fedA.call('GET', 'index', {}) as { sessions: Array<{ id: string; title: string }> }
    expect(idx1.sessions.find(s => s.id === 'local:dsh:ref-1')?.title).toBe('ECS 架构讨论')
    const view1 = await fedA.call('GET', 'view', { id: 'local:dsh:ref-1' }) as { title: string }
    expect(view1.title).toBe('ECS 架构讨论')

    // Sync title override to peer B
    spacesB.mergeSnapshot(fedA.spaces.exportSnapshot())
    expect(spacesB.getSessionTitle('local:dsh:ref-1')?.title).toBe('ECS 架构讨论')

    // Send with @ reference appends a single-line link without dumping excerpts
    await fedA.call('POST', 'send', {
      id: 'local:dsh:exec-1',
      text: '按这份讨论实现',
      mode: 'queue',
      requestId: '11111111-1111-4111-8111-111111111111',
      references: ['local:dsh:ref-1'],
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('按这份讨论实现')
    expect(sent[0]!.text).toContain('[@ECS 架构讨论 (DSH ·')
    expect(sent[0]!.text).toContain('ref-1)](#federation?session=local%3Adsh%3Aref-1)')
    expect(sent[0]!.text).not.toContain('[参考对话上下文')
    expect(sent[0]!.text).not.toContain('建议将存储和系统调度解耦。')

    // Create space with executor + auditor + shared coordinator and test relay targets
    const created = await fedA.call('POST', 'space-create', {
      name: 'Relay Test',
      goal: 'Check recipients',
      participants: [{ sessionRef: 'local:dsh:ref-1', role: 'coordinator', name: 'Coord' }],
      tracks: [{
        name: 'T1',
        executor: { sessionRef: 'local:dsh:exec-1', name: 'Exec' },
        auditors: [{ sessionRef: 'local:dsh:audit-1', name: 'Audit' }],
      }],
    }) as { space: { id: string } }

    sent.length = 0
    await fedA.call('POST', 'space-action', { spaceId: created.space.id, action: 'relay', target: 'all', text: '广播' })
    expect(sent.map(s => s.id).sort()).toEqual(['audit-1', 'exec-1', 'ref-1'])

    sent.length = 0
    await fedA.call('POST', 'space-action', {
      spaceId: created.space.id,
      action: 'relay',
      target: 'executor',
      text: '只给执行者',
      references: ['local:dsh:ref-1'],
    })
    expect(sent.map(s => s.id)).toEqual(['exec-1'])
    expect(sent[0]!.text).toContain('[@ECS 架构讨论 (DSH ·')
    expect(sent[0]!.text).not.toContain('[参考对话上下文')

    // Clear title override restores native title and propagates tombstone
    await new Promise(r => setTimeout(r, 5))
    await fedA.call('POST', 'rename', { id: 'local:dsh:ref-1', title: '' })
    const idx2 = await fedA.call('GET', 'index', {}) as { sessions: Array<{ id: string; title: string }> }
    expect(idx2.sessions.find(s => s.id === 'local:dsh:ref-1')?.title).toBe('Architecture Notes')
    spacesB.mergeSnapshot(fedA.spaces.exportSnapshot())
    expect(spacesB.getSessionTitle('local:dsh:ref-1')).toBeUndefined()
  } finally {
    spacesB.close()
    await fedA.close()
  }
})

it('preserves paused space tracks against stale bindings and suppresses transient offline spam', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rh-pause-sync-'))
  const spaces = new FederationSpaces(dir)
  const spacesB = new FederationSpaces(join(dir, 'b'))
  const audit = new FederationAudit(dir, {
    view: async id => ({
      id,
      title: id,
      runtime: 'dsh',
      deviceId: 'local',
      messages: [],
      live: '',
      running: false,
      pending: [],
      hasMore: false,
      cursor: 0,
    }),
    send: async () => {},
  })
  try {
    await audit.bind({
      executor: 'local:dsh:exec-p',
      auditor: 'local:dsh:aud-p',
      prompt: 'goal',
      auto: true,
      maxReworks: 3,
    })
    expect(await audit.syncPause('local:dsh:exec-p', 'local:dsh:aud-p', true)).toBe(true)
    expect(audit.list()[0]?.phase).toBe('paused')
    expect(await audit.syncPause('local:dsh:exec-p', 'local:dsh:aud-p', true)).toBe(false)
    expect(await audit.syncPause('local:dsh:exec-p', 'local:dsh:aud-p', false)).toBe(true)
    expect(audit.list()[0]?.phase).toBe('waiting')

    const sp = spaces.createSpace({
      name: 'Paused Space',
      goal: 'Stay paused',
      participants: [],
      tracks: [{
        name: 'T1',
        goal: 'Stay paused',
        executor: { sessionRef: 'local:dsh:exec-p', nativeSessionId: 'exec-p', runtime: 'dsh', deviceId: 'local', deviceName: 'Local', name: 'Exec', role: 'executor' },
        auditors: [{ sessionRef: 'local:dsh:aud-p', nativeSessionId: 'aud-p', runtime: 'dsh', deviceId: 'local', deviceName: 'Local', name: 'Audit' }],
      }],
    })
    spaces.updateTrack(sp.id, sp.tracks![0]!.id, { phase: 'paused' }, {
      kind: 'status_changed', actor: '用户', role: 'user', text: '已暂停任务线「T1」',
    })
    const staleBinding = {
      ...audit.list()[0]!,
      phase: 'waiting' as const,
      log: [{ at: Date.now(), text: '暂时无法核对会话，恢复连接后继续' }],
    }
    spaces.syncAuditStates([staleBinding])
    const afterPaused = spaces.getSpace(sp.id)!
    expect(afterPaused.tracks![0]!.phase).toBe('paused')
    expect(afterPaused.events.some(e => e.text.includes('暂时无法核对会话'))).toBe(false)

    // Resume track and ensure transient offline log is still never written into space events
    spaces.updateTrack(sp.id, sp.tracks![0]!.id, { phase: 'reviewing' })
    spaces.syncAuditStates([staleBinding])
    const afterResume = spaces.getSpace(sp.id)!
    expect(afterResume.tracks![0]!.phase).toBe('waiting')
    expect(afterResume.events.some(e => e.text.includes('暂时无法核对会话'))).toBe(false)

    const additional = { ...sp.tracks![0]!.auditors[0]!, sessionRef: 'local:dsh:aud-q', nativeSessionId: 'aud-q', name: 'Other' }
    spaces.updateTrack(sp.id, sp.tracks![0]!.id, { auditors: [...sp.tracks![0]!.auditors, additional] })
    const first = { ...staleBinding, phase: 'approved' as const, approvalText: '完整', deliveryDigest: 'v1' }
    const second = { ...first, auditor: additional.sessionRef, approvalText: '正确' }
    expect(spaces.syncAuditStates([first])).toEqual([])
    expect(spaces.syncAuditStates([first, { ...second, deliveryDigest: 'v0' }])).toEqual([])
    expect(spaces.getSpace(sp.id)?.phase).toBe('reviewing')
    expect(spaces.syncAuditStates([first, second])).toHaveLength(1)
    expect(spaces.syncAuditStates([first, second])).toEqual([])
    expect(spaces.getSpace(sp.id)?.events.at(-1)?.text).toContain('会签通过（2/2）\nAudit：完整\nOther：正确')

    // mergeSnapshot reports updated space IDs
    const updatedIds = spacesB.mergeSnapshot(spaces.exportSnapshot())
    expect(updatedIds).toContain(sp.id)
    expect(spacesB.mergeSnapshot(spaces.exportSnapshot())).toEqual([])
  } finally {
    spaces.close()
    spacesB.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('decouples space pause (auto-review gate only) from stop_executor (halts executor without pausing track)', async () => {
  const dir = makeDir()
  const cancelled: string[] = []
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [
        { id: 'exec-d', title: 'Exec', runtime: 'dsh', cwd: 'D:\\repo', running: true },
        { id: 'aud-d', title: 'Aud', runtime: 'dsh', cwd: 'D:\\repo', running: false },
      ],
    }),
    models: async () => ({ models: [] }),
    view: async id => ({ id, title: id, runtime: 'dsh', running: id === 'exec-d', cursor: 0, live: '', pending: [], messages: [] }),
    create: async () => ({ id: 'new' }),
    send: async () => {},
    cancel: async id => { cancelled.push(id) },
    watch: async () => {},
  }
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir: dir, registry })
  try {
    const created = await fed.call('POST', 'space-create', {
      name: 'Decouple Test',
      goal: 'Keep concerns separate',
      participants: [],
      tracks: [{
        name: 'T1',
        executor: { sessionRef: 'local:dsh:exec-d', name: 'Exec' },
        auditors: [{ sessionRef: 'local:dsh:aud-d', name: 'Aud' }],
      }],
    }) as { space: { id: string; tracks: Array<{ id: string }> } }
    const spaceId = created.space.id
    const trackId = created.space.tracks[0]!.id

    // pause only pauses auto-review, MUST NOT cancel executor
    const pausedRes = await fed.call('POST', 'space-action', { spaceId, action: 'pause', trackId }) as { space: { tracks: Array<{ phase: string }> } }
    expect(pausedRes.space.tracks[0]!.phase).toBe('paused')
    expect(cancelled).toEqual([])

    // resume returns track to waiting
    const resumedRes = await fed.call('POST', 'space-action', { spaceId, action: 'resume', trackId }) as { space: { tracks: Array<{ phase: string }> } }
    expect(resumedRes.space.tracks[0]!.phase).toBe('waiting')

    // stop_executor cancels executor WITHOUT pausing track
    const stoppedRes = await fed.call('POST', 'space-action', { spaceId, action: 'stop_executor', trackId }) as { space: { tracks: Array<{ phase: string }> } }
    expect(cancelled).toEqual(['exec-d'])
    expect(stoppedRes.space.tracks[0]!.phase).toBe('waiting')
  } finally {
    await fed.close()
  }
})

it('discovers Grok Build transcripts with migrated metadata and separates desktop history from CLI chat', async () => {
  const parsedMsgs = parseCursorTranscript([
    JSON.stringify({
      role: 'user',
      message: { content: [{ type: 'text', text: '<timestamp>Friday, Nov 6, 2026, 7:23 PM (UTC+8)</timestamp>\n<user_query>\n检查一下 Cursor 支持\n</user_query>' }] },
    }),
    JSON.stringify({
      role: 'assistant',
      message: { content: [{ type: 'text', text: '已完成检查。\n[RH:DELIVER]' }] },
    }),
  ].join('\n'))
  expect(parsedMsgs.map(m => `${m.role}:${m.text}`)).toEqual([
    'user:检查一下 Cursor 支持',
    'assistant:已完成检查。\n[RH:DELIVER]',
  ])

  const fakeHome = makeDir()
  const fakeAppData = makeDir()
  const chatId = '10000000-0000-4000-8000-000000000003'
  const base = join(fakeHome, '.grok', 'agent-host-daemon')
  const trDir = join(base, 'projects', 'd-git-RHarness', 'agent-transcripts', chatId)
  mkdirSync(trDir, {recursive:true})
  const folder = join(base, 'sessions', chatId)
  mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,'meta.json'),JSON.stringify({
    schemaVersion:1,sessionId:chatId,origin:'migrated-from-renderer-cas',title:'Example design review',
    createdAtMs:1700000000000,updatedAtMs:1700000010000,workspacePaths:['d:\\example\\RHarness'],
  }))
  const old = join(fakeHome,'.cursor','projects','old','agent-transcripts')
  mkdirSync(old, {recursive:true})
  writeFileSync(join(old, '00000000-0000-4000-8000-000000000001.jsonl'), '{}')
  writeFileSync(join(trDir, `${chatId}.jsonl`), [
    JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>\n设计讨论\n</user_query>' }] } }),
    JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '这是方案回复。\n[RH:DELIVER]' }] } }),
  ].join('\n'))

  // Read-only fallback when CLI/token is missing
  const ro = new CursorConnector(fakeHome, fakeAppData, () => undefined, () => undefined, async () => undefined)
  expect(ro.capabilities.send).toBe(false)
  const idx = await ro.index()
  expect(idx.sessions).toHaveLength(1)
  expect(idx.sessions[0]).toMatchObject({
    id: chatId,
    title: 'Example design review',
    cwd: 'd:\\example\\RHarness',
    createdAt: 1700000000000,
  })
  expect(idx.sessions[0]!.updatedAt).toBeGreaterThanOrEqual(1700000010000)
  const view = await ro.view(chatId)
  expect(view.delivered).toBe(2)
  await expect(ro.send(chatId, 'hi', 'req-1')).rejects.toThrow('只读')

  // Interactive capabilities when CLI bundle + token are present
  const rw = new CursorConnector(
    fakeHome,
    fakeAppData,
    () => ({ nodeExe: process.execPath, indexJs: 'index.js', version: '2026.11.22' }),
    () => 'tok-123',
    async () => ({ id: 'cursor', name: 'Cursor', models: [{ id: 'auto', name: 'Auto' }] }),
  )
  expect(rw.capabilities.send).toBe(true)
  expect(rw.capabilities.create).toBe(true)
  expect((await rw.index()).sessions[0]!.capabilities?.send).toBe(false)
  await expect(rw.send(chatId,'hi','req-2')).rejects.toMatchObject({notSent:true})
  expect((await rw.probe()).available).toBe(true)
  expect((await rw.models()).models).toEqual([{ provider: 'cursor', runtime: 'cursor', id: 'auto', name: 'Auto', efforts: [] }])
})

it('closes Claude stdin, uses one native ID across restarts and rejects error results with a delivery marker', async () => {
  const dir = makeDir()
  const cli = join(dir, 'claude.cjs')
  writeFileSync(cli, `
    const args = process.argv.slice(2)
    const first = args.includes('--session-id')
    const id = args[args.indexOf(first ? '--session-id' : '--resume') + 1]
    const error = args.includes('fail')
    const emit = obj => console.log(JSON.stringify(obj))
    process.stdin.on('end', () => {
      emit({type:'assistant', message:{model:'claude-qa',content:[{type:'text',text:'partial'}]}})
      emit({type:'result',is_error:error,result:(first?'start ':'resume ')+id+'\\n[RH:DELIVER]'})
    })
    process.stdin.resume()
    setTimeout(()=>process.exit(1), 1800).unref()
  `)
  const connect = () => new ClaudeConnector(dir, () => process.execPath, dir, [cli])
  let conn = connect()
  const { id } = await conn.create({ cwd: dir })
  const run = async (text: string) => {
    await conn.send(id, text, text)
    await vi.waitFor(async () => expect((await conn.view(id)).running).toBe(false), { timeout: 4000 })
    return conn.view(id)
  }
  const first = await run('first')
  expect(first.messages.at(-1)?.text).toBe(`start ${id}\n[RH:DELIVER]`)
  expect(first.delivered).toBe(first.messages.at(-1)?.seq)
  expect(first.model).toBe('claude-qa')
  conn = connect()
  expect((await run('second')).messages.at(-1)?.text).toBe(`resume ${id}\n[RH:DELIVER]`)
  const failed = await run('fail')
  expect(failed.lastEnd).toBe('failed')
  expect(failed.messages.at(-1)?.final).toBe(false)
  expect(failed.delivered).toBeUndefined()
  expect((await connect().view(id)).lastEnd).toBe('failed')
})

it('refuses unsupported Cursor sandbox settings before creating a conversation or changing permissions', async () => {
  const dir = makeDir()
  const cursor = new CursorConnector(dir, dir, () => undefined, () => undefined)
  const caps = { ...cursor.capabilities, supportsCursorSandbox: false, send: true }
  vi.spyOn(cursor, 'capabilities', 'get').mockReturnValue(caps)
  const create = vi.spyOn(cursor, 'create')
  const registry = new LocalRuntimeRegistry(dir, () => ({deviceId:'local',deviceName:'test'}), { cursor })
  try {
    await expect(registry.create('cursor', {cursorSandbox:'enabled'})).rejects.toThrow('不支持')
    expect(create).not.toHaveBeenCalled()
    await expect(registry.setPermissions('cursor', 'qa', { runtime:'cursor', cursorMode:'ask', cursorSandbox:'enabled' })).rejects.toThrow('不支持')
    await expect(registry.setPermissions('cursor', 'qa', { runtime:'cursor', cursorMode:'ask' })).resolves.toMatchObject({ cursorMode:'ask' })
  } finally { await registry.close() }
})

it('never delivers Cursor partial output on nonzero exit or an explicit stream error', async () => {
  const dir = makeDir()
  const cli = join(dir, 'cursor.cjs')
  writeFileSync(cli, `
    const event = data => console.log(JSON.stringify(data))
    if (process.argv.includes('create-chat')) process.exit(0)
    event({type:'system',subtype:'init',model:'cursor-qa'})
    event({type:'assistant',timestamp_ms:1,message:{content:[{type:'text',text:'partial\\n[RH:DELIVER]'}]}})
    event({type:'result',is_error:process.argv.includes('error'),result:'partial\\n[RH:DELIVER]'})
    if (process.argv.includes('nonzero')) process.exitCode=1
  `)
  const cursor = new CursorConnector(dir, dir, () => ({ nodeExe: process.execPath, indexJs: cli, version: 'qa' }),
    () => 'test', async () => undefined, dir)
  const { id } = await cursor.create({ cwd: dir, cursorMode: 'ask' })
  for (const kind of ['nonzero', 'error', 'success']) {
    await cursor.send(id, kind, kind)
    await vi.waitFor(async () => expect((await cursor.view(id)).running).toBe(false), { timeout: 4000 })
    const v = await cursor.view(id)
    expect(v.model).toBe('cursor-qa')
    expect(v.lastEnd).toBe(kind === 'success' ? 'completed' : 'failed')
    expect(v.messages.at(-1)?.final).toBe(kind === 'success')
    expect(v.delivered).toBe(kind === 'success' ? v.messages.at(-1)?.seq : undefined)
  }
})

it('persists Antigravity drafts across restarts, resolves draft and nativeId views, and surfaces CLI stderr errors', async () => {
  const fakeHome = makeDir()
  const stateDir = makeDir()
  const binDir = makeDir()
  const fakeAgy = join(binDir, 'agy.cjs')
  writeFileSync(fakeAgy, "if (process.argv[2] !== 'conversations') { console.error('auth expired'); process.exitCode = 1 }")
  const conn1 = new AntigravityConnector(fakeHome, () => process.execPath, stateDir, [fakeAgy])
  const { id } = await conn1.create({
    title: 'My Persistent AGY Draft',
    cwd: stateDir,
    model: 'gemini-4-neon-high',
    effort: 'high',
  })
  expect(id.startsWith('agy-')).toBe(true)
  const v1 = await conn1.view(id)
  expect(v1.title).toBe('My Persistent AGY Draft')
  expect(v1.nativeHint).toContain('草稿')
  conn1.close()

  // Simulate full process restart with a brand new connector instance sharing stateDir
  const conn2 = new AntigravityConnector(fakeHome, () => process.execPath, stateDir, [fakeAgy])
  const idx = await conn2.index()
  const listed = idx.sessions.find(s => s.id === id)
  expect(listed).toBeDefined()
  expect(listed).toMatchObject({
    title: 'My Persistent AGY Draft',
    cwd: stateDir,
    model: 'gemini-4-neon-high',
  })
  expect(listed!.nativeHint).toContain('草稿')

  const v2 = await conn2.view(id)
  expect(v2.title).toBe('My Persistent AGY Draft')
  expect(v2.cwd).toBe(stateDir)
  expect(v2.model).toBe('gemini-4-neon-high')
  expect(v2.createdAt).toBeGreaterThan(0)

  // Verify stderr error is surfaced in conversation messages when CLI exits non-zero (no silent swallow)
  await conn2.send(id, 'hello world', 'req-err-1')
  for (let i = 0; i < 40; i++) {
    const viewAfter = await conn2.view(id)
    if (!viewAfter.running && viewAfter.messages.some(m => m.role === 'assistant')) break
    await new Promise(r => setTimeout(r, 50))
  }
  const vErr = await conn2.view(id)
  const errMsg = vErr.messages.find(m => m.role === 'assistant')
  expect(errMsg?.text).toContain('Antigravity CLI')
  expect(errMsg?.text).toContain('auth expired')
  expect(errMsg?.final).toBe(false)
  expect(vErr.lastEnd).toBe('failed')
  expect(vErr.delivered).toBeUndefined()

  // Verify bidirectional lookup via nativeId once linked in persisted drafts
  const nativeId = '11111111-2222-3333-4444-555555555555'
  const draftsFile = join(stateDir, 'federation-drafts-antigravity.json')
  const rawDrafts = JSON.parse((await import('node:fs')).readFileSync(draftsFile, 'utf8')) as Array<Record<string, unknown>>
  rawDrafts[0]!.nativeId = nativeId
  writeFileSync(draftsFile, JSON.stringify(rawDrafts, null, 2), 'utf8')
  const conn3 = new AntigravityConnector(fakeHome, () => process.execPath, stateDir, [fakeAgy])
  const byDraftId = await conn3.view(id)
  const byNativeId = await conn3.view(nativeId)
  expect(byDraftId.nativeSessionId).toBe(nativeId)
  expect(byNativeId.title).toBe('My Persistent AGY Draft')
  expect(byNativeId.messages.length).toBe(byDraftId.messages.length)

  // Verify LocalRuntimeRegistry.index() exposes encoded draft alias for seamless TrackEditorModal resolution
  const reg = new LocalRuntimeRegistry(stateDir, () => ({ deviceId: 'devX', deviceName: 'DevX' }), {
    antigravity: conn3,
  })
  const regIdx = await reg.index()
  const agyEntry = regIdx.sessions.find(s => s.nativeSessionId === nativeId)
  expect(agyEntry?.aliases).toEqual([`devX:antigravity:${id}`])
  const permissions = { runtime: 'antigravity', agyMode: 'plan', agySandbox: true } as const
  await reg.setPermissions('antigravity', id, permissions)
  expect((await reg.view('antigravity', nativeId)).permissions).toEqual(permissions)
  await reg.close()
  const restarted = new LocalRuntimeRegistry(stateDir, () => ({ deviceId: 'devX', deviceName: 'DevX' }), {
    antigravity: new AntigravityConnector(fakeHome, () => process.execPath, stateDir, [fakeAgy]),
  })
  expect((await restarted.view('antigravity', id)).permissions).toEqual(permissions)
  await restarted.close()
})

it('safely deletes empty drafts and dismisses empty sessions while rejecting non-empty or space-bound sessions', async () => {
  const dir = makeDir()
  const fakeHome = makeDir()
  const binDir = makeDir()
  const fakeAgy = join(binDir, 'agy.cjs')
  writeFileSync(fakeAgy, 'process.exitCode = 0')
  const dshSessions = [
    { id: 'dsh-empty', title: 'Empty DSH', running: false },
    { id: 'dsh-nonempty', title: 'Used DSH', running: false },
    { id: 'dsh-bound', title: 'Bound DSH', running: false },
  ]
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({ url: 'http://127.0.0.1:3080', sessions: dshSessions }),
    models: async () => ({ models: [] }),
    view: async id => ({
      id,
      title: id,
      running: false,
      cursor: id === 'dsh-nonempty' ? 1 : 0,
      live: '',
      pending: [],
      messages: id === 'dsh-nonempty' ? [{ seq: 1, role: 'user', text: 'hello', at: Date.now(), turn: 1 }] : [],
    }),
    create: async () => ({ id: 'new' }),
    send: async () => {},
    cancel: async () => {},
    watch: async () => {},
  }
  const agy = new AntigravityConnector(fakeHome, () => process.execPath, dir, [fakeAgy])
  const offline = (runtime: 'codex' | 'cursor' | 'claude'): NativeRuntimeAdapter => ({
    ...fakeDsh,
    runtime,
    label: runtime,
    index: async () => ({ url: '', sessions: [] }),
  })
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    antigravity: agy,
    codex: offline('codex'),
    cursor: offline('cursor'),
    claude: offline('claude'),
  })
  const fed = new Federation({ stateDir: dir, registry })
  try {
    // 1. Delete empty Antigravity draft physically removes it from disk and index
    const createdAgy = await fed.call('POST', 'create', { runtime: 'antigravity', title: 'Delete Me Draft' }) as { id: string }
    const idxBefore = await fed.call('GET', 'index', {}) as { sessions: Array<{ id: string; empty?: boolean }> }
    expect(idxBefore.sessions.find(s => s.id === createdAgy.id)?.empty).toBe(true)
    await fed.call('POST', 'delete-empty', { id: createdAgy.id })
    const idxAfterAgy = await fed.call('GET', 'index', {}) as { sessions: Array<{ id: string }> }
    expect(idxAfterAgy.sessions.some(s => s.id === createdAgy.id)).toBe(false)
    const draftsFile = join(dir, 'federation-drafts-antigravity.json')
    const persisted = JSON.parse((await import('node:fs')).readFileSync(draftsFile, 'utf8')) as Array<{ title: string }>
    expect(persisted.some(d => d.title === 'Delete Me Draft')).toBe(false)

    // 2. Dismiss empty DSH session hides it from index & records synced tombstone
    await fed.call('POST', 'delete-empty', { id: 'local:dsh:dsh-empty' })
    const idxAfterDsh = await fed.call('GET', 'index', {}) as { sessions: Array<{ id: string }> }
    expect(idxAfterDsh.sessions.some(s => s.id === 'local:dsh:dsh-empty')).toBe(false)
    expect(fed.spaces.listDismissedSessions().has('local:dsh:dsh-empty')).toBe(true)

    // 3. Reject deleting non-empty session
    await expect(fed.call('POST', 'delete-empty', { id: 'local:dsh:dsh-nonempty' })).rejects.toThrow('尚未发过任何消息')

    // 4. Reject deleting session bound in a collaboration space
    await fed.call('POST', 'space-create', {
      name: 'BoundSpace',
      goal: 'Protect bound sessions',
      participants: [{ sessionRef: 'local:dsh:dsh-bound', role: 'advisor', name: 'Bound Advisor' }],
    })
    await expect(fed.call('POST', 'delete-empty', { id: 'local:dsh:dsh-bound' })).rejects.toThrow('协作空间')
  } finally {
    await fed.close()
  }
})

it('lists classified files across directories, saves uploaded resources safely, supports peer fs_upload, and attaches media on send/relay', async () => {
  const stateDir = makeDir()
  const workDir = makeDir()
  const targetDir = makeDir()
  writeFileSync(join(workDir, 'shot.png'), Buffer.from([137, 80, 78, 71]))
  writeFileSync(join(workDir, 'demo.mp4'), Buffer.from('mp4bytes'))
  writeFileSync(join(workDir, 'spec.md'), '# Spec\n')
  writeFileSync(join(workDir, '.env'), 'SECRET=1')
  writeFileSync(join(workDir, 'private.key'), 'KEYDATA')

  // 1. includeFiles classifies images/videos/docs and hides sensitive files
  const listing = listDeviceDirectories(workDir, { includeFiles: true })
  expect(listing.files?.map(f => `${f.name}:${f.kind}`).sort()).toEqual([
    'demo.mp4:video',
    'shot.png:image',
    'spec.md:doc',
  ])
  const dirsOnly = listDeviceDirectories(workDir)
  expect(dirsOnly.files).toBeUndefined()

  // 2. saveUploadedDeviceFile writes safely, avoids overwriting, and blocks sensitive names
  const savedDefault = saveUploadedDeviceFile(stateDir, 'mobile photo?.png', Buffer.from('abc'))
  expect(savedDefault.kind).toBe('image')
  expect(savedDefault.path).toContain('federation-uploads')
  expect(savedDefault.name).toContain('mobile photo_.png')

  const savedTarget1 = saveUploadedDeviceFile(stateDir, 'clip.mp4', Buffer.from('111'), targetDir)
  const savedTarget2 = saveUploadedDeviceFile(stateDir, 'clip.mp4', Buffer.from('222'), targetDir)
  expect(savedTarget1.name).toBe('clip.mp4')
  expect(savedTarget2.name).not.toBe('clip.mp4')
  expect(savedTarget2.kind).toBe('video')

  expect(() => saveUploadedDeviceFile(stateDir, '.env', Buffer.from('BAD=1'))).toThrow('敏感')

  // 3. Signed peer RPC supports fs_list(includeFiles) and fs_upload
  const idA = ensureDeviceIdentity(undefined, 4318, ['数据中心'])
  const idB = ensureDeviceIdentity(undefined, 4319, ['worker'])
  const packet = createDeviceGroup(idA, 'G')
  const claimA = verifySignedClaim(packet.root)
  const claimB = verifySignedClaim(signClaim({
    v: 1, kind: 'member', groupId: claimA.groupId, groupName: claimA.groupName,
    deviceId: idB.deviceId, deviceName: idB.deviceName, hostname: idB.hostname,
    publicKeyB64: idB.publicKeyB64, issuerPublicKeyB64: idA.publicKeyB64,
    endpoints: ['http://127.0.0.1:4319'], tags: ['worker'], canInvite: false,
    nonce: 'test-nonce-fs', issuedAt: new Date().toISOString(),
  }, idA.privateKeyPem))
  const receiver = new FederationPeerReceiver()
  const peerServer = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const env = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    const reply = await receiver.receive(idB, [claimA], {
      index: async () => ({ sessions: [] }),
      models: async () => ({ models: [] }),
      view: async () => ({}),
      create: async () => ({ id: 'x' }),
      send: async () => {},
      cancel: async () => {},
      watch: async () => {},
      syncSpaces: s => s,
      fsList: async (p, h, inc) => listDeviceDirectories(p, { showHidden: h, includeFiles: inc }),
      fsUpload: async (name, b64, dir) => saveUploadedDeviceFile(stateDir, name, Buffer.from(b64, 'base64'), dir),
    }, env)
    res.writeHead(reply ? 200 : 403, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply ?? { error: 'denied' }))
  })
  await new Promise<void>(resolve => peerServer.listen(0, '127.0.0.1', resolve))
  const port = (peerServer.address() as { port: number }).port
  const peerEp = `http://127.0.0.1:${port}`
  try {
    const remoteList = await callFederationPeer<{ files?: Array<{ name: string; kind: string }> }>(
      idA,
      claimB,
      [peerEp],
      { kind: 'fs_list', path: workDir, includeFiles: true },
    )
    expect(remoteList.files?.some(f => f.name === 'shot.png' && f.kind === 'image')).toBe(true)

    const remoteSaved = await callFederationPeer<{ path: string; kind: string; name: string }>(
      idA,
      claimB,
      [peerEp],
      { kind: 'fs_upload', name: 'android.jpg', dataBase64: Buffer.from('jpgdata').toString('base64') },
    )
    expect(remoteSaved.kind).toBe('image')
    expect(remoteSaved.name).toContain('android.jpg')
  } finally {
    peerServer.close()
  }

  // 4. send and space-action relay append Markdown [参考资源附件]
  const sent: Array<{ id: string; text: string }> = []
  const fakeAdapter: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({
      url: 'http://127.0.0.1:3080',
      sessions: [{ id: 'exec-r', title: 'Exec R', running: false, cwd: workDir }],
    }),
    models: async () => ({ models: [] }),
    view: async id => ({ id, title: id, running: false, cursor: 0, live: '', pending: [], messages: [] }),
    create: async () => ({ id: 'new' }),
    send: async (id, text) => { sent.push({ id, text }) },
    cancel: async () => {},
    watch: async () => {},
  }
  const registry = new LocalRuntimeRegistry(stateDir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeAdapter,
    codex: { ...fakeAdapter, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeAdapter, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeAdapter, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeAdapter, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir, registry })
  try {
    await fed.call('GET', 'index', {})
    await fed.call('POST', 'send', {
      id: 'local:dsh:exec-r',
      text: '',
      mode: 'queue',
      requestId: '22222222-2222-4222-8222-222222222222',
      attachments: [
        { path: savedDefault.path, name: 'mobile.png', kind: 'image', deviceName: 'Local' },
        { path: savedTarget1.path, name: 'clip.mp4', kind: 'video', deviceName: 'Local' },
      ],
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('[参考资源附件]')
    expect(sent[0]!.text).toContain(`![mobile.png](<${savedDefault.path}>)`)
    expect(sent[0]!.text).toContain(`[clip.mp4](<${savedTarget1.path}>)`)

    const sp = await fed.call('POST', 'space-create', {
      name: 'MediaSpace',
      goal: 'Share media',
      tracks: [{ name: 'T1', executor: { sessionRef: 'local:dsh:exec-r', name: 'Exec R' } }],
    }) as { space: { id: string } }
    sent.length = 0
    await fed.call('POST', 'space-action', {
      spaceId: sp.space.id,
      action: 'relay',
      target: 'executor',
      text: '参考这张截图',
      attachments: [{ path: savedDefault.path, name: 'mobile.png', kind: 'image', deviceName: 'Local' }],
    })
    expect(sent[0]!.text).toContain('参考这张截图')
    expect(sent[0]!.text).toContain(`![mobile.png](<${savedDefault.path}>)`)
  } finally {
    await fed.close()
  }
})

it('parses native goals/steps across DSH, Antigravity, and Claude, supports promoted alias audit binding, mid-run checkpoint steer review, stand-by protocol, and pause-cancels executor', async () => {
  // 1. DSH goal/change + <goal_round> + todo_write extraction
  const dshJsonl = [
    JSON.stringify({
      type: 'goal/change',
      seq: 10,
      time: 1000,
      data: {
        operation: 'create',
        roundsStarted: 0,
        goal: { id: 'g1', objective: '将 TS 迁移为 C#', phase: 'active', maxGoalRounds: 80 },
      },
    }),
    JSON.stringify({
      type: 'user/message',
      seq: 20,
      time: 2000,
      data: {
        source: { kind: 'goal', goalId: 'g1', round: 6 },
        content: [{ type: 'text', text: '<goal_round>\nObjective: "将 TS 迁移为 C#"\nRound: 6/80\n</goal_round>' }],
      },
    }),
    JSON.stringify({
      type: 'tool/call',
      seq: 30,
      time: 3000,
      data: {
        name: 'todo_write',
        arguments: JSON.stringify({
          todos: [
            { content: '迁入核心模型', status: 'completed' },
            { content: '迁入来源接口', status: 'in_progress' },
          ],
        }),
      },
    }),
  ].join('\n')
  const dshGoal = parseDshGoalFromJsonl(dshJsonl)
  expect(dshGoal).toMatchObject({
    id: 'g1',
    objective: '将 TS 迁移为 C#',
    phase: 'active',
    round: 6,
    maxRounds: 80,
    source: 'DSH',
  })
  expect(dshGoal?.steps).toEqual([
    { label: '迁入核心模型', status: 'done' },
    { label: '迁入来源接口', status: 'in_progress' },
  ])

  // 2. Antigravity & Claude plan/step extraction
  const agyGoal = parseAgyGoalFromTranscript(JSON.stringify({
    tool_calls: [{ name: 'update_steps', args: { steps: [{ title: '检查接口', status: 'done' }, { title: '写测试', status: 'in_progress' }] } }],
  }))
  expect(agyGoal?.source).toBe('Antigravity')
  expect(agyGoal?.steps?.[1]).toEqual({ label: '写测试', status: 'in_progress' })

  const claudeGoal = parseClaudeGoalFromTranscript(JSON.stringify({
    message: { content: [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'Fix bug', status: 'completed' }] } }] },
  }))
  expect(claudeGoal).toMatchObject({ source: 'Claude Code', phase: 'completed' })

  // 3. Stand-by protocol prevents auto-start
  const dir = makeDir()
  const spaces = new FederationSpaces(dir)
  const sp = spaces.createSpace({ name: 'Proto', goal: 'Test stand-by', participants: [] })
  const proto = buildBootstrapProtocolMessage({ space: sp, role: 'executor', recipientName: 'Exec' })
  expect(proto).toContain('在用户明确下达开工指令前不要自行修改代码')
  spaces.close()

  // 4. Audit accepts promoted alias and supports mid-run checkpoint review with steer rework
  const sentAudit: Array<{ id: string; text: string; requestId: string; mode?: 'steer' | 'queue' }> = []
  let audMessages: NativeView['messages'] = []
  let execRunning = true
  const execMessages: NativeView['messages'] = [
    { seq: 1, role: 'user', text: '迁移全部模块', at: 1000, turn: 1 },
    { seq: 2, role: 'assistant', text: '已完成批次 1 并提交。', at: 2000, turn: 1, final: true },
  ]
  const audit = new FederationAudit(makeDir(), {
    view: async id => {
      if (id === 'exec-1') {
        return { id: 'exec-1', title: 'Exec', running: execRunning, cursor: 2, live: '', pending: [], messages: execMessages }
      }
      return {
        id: 'agy-real-uuid',
        aliases: ['agy-draft-old'],
        title: 'Auditor',
        running: false,
        cursor: audMessages.length,
        live: '',
        pending: [],
        lastEnd: audMessages.length ? 'completed' : undefined,
        messages: audMessages,
      }
    },
    send: async (id, text, requestId, mode) => {
      sentAudit.push({ id, text, requestId, mode })
      if (id === 'agy-draft-old') {
        audMessages = [
          { seq: 1, role: 'user', text, at: 3000, turn: 1, requestId },
          { seq: 2, role: 'assistant', text: JSON.stringify({ id: requestId, decision: 'rework', text: '请先补测边界条件' }), at: 4000, turn: 1, final: true },
        ]
      }
    },
  })
  try {
    await audit.bind({ executor: 'exec-1', auditor: 'agy-draft-old', prompt: '严格审查', auto: true, maxReworks: 3 })
    await audit.action('exec-1', 'submit', undefined, 'agy-draft-old', { allowRunning: true })
    expect(sentAudit[0]?.text).toContain('【运行中目标巡检】')

    await audit.tick()
    expect(sentAudit).toHaveLength(2)
    expect(sentAudit[1]).toMatchObject({ id: 'exec-1', mode: 'steer' })
    expect(sentAudit[1]!.text).toContain('请先补测边界条件')
  } finally {
    audit.close()
  }

  // 5. space-action pause stops running executor via cancel()
  const cancelled: string[] = []
  const fedDir = makeDir()
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({ url: 'http://127.0.0.1:3080', sessions: [{ id: 'exec-p', title: 'Exec P', running: true }] }),
    models: async () => ({ models: [] }),
    view: async id => ({ id, title: id, running: id === 'exec-p', cursor: 0, live: '', pending: [], messages: [] }),
    create: async () => ({ id: 'new' }),
    send: async () => {},
    cancel: async id => { cancelled.push(id) },
    watch: async () => {},
  }
  const registry = new LocalRuntimeRegistry(fedDir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir: fedDir, registry })
  try {
    await fed.call('GET', 'index', {})
    const sp = await fed.call('POST', 'space-create', {
      name: 'PauseSpace',
      goal: 'Stop running executor on pause',
      tracks: [{ name: 'T1', executor: { sessionRef: 'local:dsh:exec-p', name: 'Exec P' } }],
    }) as { space: { id: string; tracks: Array<{ id: string }> } }
    await fed.call('POST', 'space-action', { spaceId: sp.space.id, action: 'pause', trackId: sp.space.tracks[0]!.id })
    expect(cancelled).toEqual([])
    await fed.call('POST', 'space-action', { spaceId: sp.space.id, action: 'stop_executor', trackId: sp.space.tracks[0]!.id })
    expect(cancelled).toEqual(['exec-p'])
  } finally {
    await fed.close()
  }
})

it('parses DSH model/selection & team/mode metadata and routes set-model, set-team-mode, and goal-action locally and via peer RPC', async () => {
  const jsonl = [
    JSON.stringify({ type: 'model/selection', seq: 1, data: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' } }),
    JSON.stringify({ type: 'team/mode', seq: 2, data: { enabled: true } }),
    JSON.stringify({ type: 'goal/change', seq: 3, data: { operation: 'create', roundsStarted: 2, goal: { id: 'g2', objective: 'Ship controls', phase: 'active', maxGoalRounds: 10 } } }),
  ].join('\n')
  const meta = parseDshMetaFromJsonl(jsonl)
  expect(meta).toMatchObject({
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    effort: 'high',
    teamMode: true,
    goal: { id: 'g2', phase: 'active', round: 2, maxRounds: 10 },
  })

  const calls: Array<string> = []
  const fakeDsh: NativeRuntimeAdapter = {
    runtime: 'dsh',
    label: 'DSH',
    capabilities: { list: true, history: true, streaming: true, send: true, steer: true, queue: true, cancel: true, create: true, nativeOpen: true, concurrentControl: true },
    index: async () => ({ url: 'http://127.0.0.1:3080', sessions: [{ id: 's1', title: 'S1', running: false }] }),
    models: async () => ({ models: [{ provider: 'deepseek-account', id: 'deepseek-flash', name: 'Flash', efforts: ['low', 'high'] }] }),
    view: async id => ({ id, title: 'S1', running: false, cursor: 0, live: '', pending: [], messages: [] }),
    create: async () => ({ id: 'new' }),
    send: async () => {},
    cancel: async () => {},
    setModel: async (id, opts) => { calls.push(`model:${id}:${opts.model}:${opts.effort ?? ''}`); return opts },
    setTeamMode: async (id, enabled) => { calls.push(`team:${id}:${enabled}`); return { teamMode: enabled } },
    setGoal: async (id, edit) => { calls.push('edit:' + id + ':' + edit.objective); return { objective: edit.objective, phase:'active' } },
    goalAction: async (id, action) => { calls.push(`goal:${id}:${action}`); return { ok: true, goal: { objective: 'Ship', phase: action === 'pause' ? 'paused' : 'active' } } },
    watch: async () => {},
  }
  const dir = makeDir()
  const registry = new LocalRuntimeRegistry(dir, () => ({ deviceId: 'local', deviceName: 'Local' }), {
    dsh: fakeDsh,
    codex: { ...fakeDsh, runtime: 'codex', label: 'Codex', index: async () => ({ url: '', sessions: [] }) },
    antigravity: { ...fakeDsh, runtime: 'antigravity', label: 'AG', index: async () => ({ url: '', sessions: [] }) },
    cursor: { ...fakeDsh, runtime: 'cursor', label: 'Cursor', index: async () => ({ url: '', sessions: [] }) },
    claude: { ...fakeDsh, runtime: 'claude', label: 'Claude', index: async () => ({ url: '', sessions: [] }) },
  })
  const fed = new Federation({ stateDir: dir, registry })
  try {
    await fed.call('POST', 'set-model', { id: 'local:dsh:s1', provider: 'deepseek-account', model: 'deepseek-flash', effort: 'high' })
    await fed.call('POST', 'set-team-mode', { id: 'local:dsh:s1', enabled: true })
    await fed.call('POST', 'goal-action', { id: 'local:dsh:s1', action: 'pause' })
    await fed.call('POST', 'set-goal', { id:'local:dsh:s1', edit:{objective:' Updated '} })
    await expect(fed.call('POST', 'set-goal', {id:'local:dsh:s1', edit:{objective:'  '}})).rejects.toThrow()
    expect(calls).toEqual(['model:s1:deepseek-flash:high', 'team:s1:true', 'goal:s1:pause', 'edit:s1:Updated'])
  } finally {
    await fed.close()
  }

  // Signed peer RPC supports set_model, set_team_mode, and goal_action
  const idA = ensureDeviceIdentity(undefined, 4318, ['数据中心'])
  const idB = ensureDeviceIdentity(undefined, 4319, ['worker'])
  const packet = createDeviceGroup(idA, 'G')
  const claimA = verifySignedClaim(packet.root)
  const claimB = verifySignedClaim(signClaim({
    v: 1, kind: 'member', groupId: claimA.groupId, groupName: claimA.groupName,
    deviceId: idB.deviceId, deviceName: idB.deviceName, hostname: idB.hostname,
    publicKeyB64: idB.publicKeyB64, issuerPublicKeyB64: idA.publicKeyB64,
    endpoints: ['http://127.0.0.1:4319'], tags: ['worker'], canInvite: false,
    nonce: 'test-nonce-ctl', issuedAt: new Date().toISOString(),
  }, idA.privateKeyPem))
  const peerCalls: string[] = []
  const receiver = new FederationPeerReceiver()
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const reply = await receiver.receive(idB, [claimA], {
      index: async () => ({ sessions: [] }),
      models: async () => ({ models: [] }),
      view: async () => ({}),
      create: async () => ({ id: 'x' }),
      send: async () => {},
      cancel: async () => {},
      watch: async () => {},
      syncSpaces: s => s,
      setModel: async (_rt, id, opts) => { peerCalls.push(`m:${id}:${opts.model}`); return opts },
      setTeamMode: async (_rt, id, enabled) => { peerCalls.push(`t:${id}:${enabled}`); return { teamMode: enabled } },
      setGoal: async (_rt, id, edit) => { peerCalls.push('e:' + id + ':' + edit.objective); return {ok:true} },
      goalAction: async (_rt, id, action) => { peerCalls.push(`g:${id}:${action}`); return { ok: true } },
    }, JSON.parse(Buffer.concat(chunks).toString('utf8')))
    res.writeHead(reply ? 200 : 403, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply ?? { error: 'denied' }))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const ep = `http://127.0.0.1:${(srv.address() as { port: number }).port}`
  try {
    await callFederationPeer(idA, claimB, [ep], { kind: 'set_model', runtime: 'dsh', id: 's1', model: 'deepseek-flash', effort: 'low' })
    await callFederationPeer(idA, claimB, [ep], { kind: 'set_team_mode', runtime: 'dsh', id: 's1', enabled: false })
    await callFederationPeer(idA, claimB, [ep], { kind: 'goal_action', runtime: 'dsh', id: 's1', action: 'resume' })
    await callFederationPeer(idA, claimB, [ep], {kind:'set_goal',runtime:'codex',id:'s2',edit:{objective:'New'}})
    expect(peerCalls).toEqual(['m:s1:deepseek-flash', 't:s1:false', 'g:s1:resume','e:s2:New'])
  } finally {
    srv.close()
  }
})
