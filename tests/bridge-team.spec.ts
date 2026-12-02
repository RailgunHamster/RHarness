import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BridgeTeams } from '../src/app/bridge-team.ts'
import * as repositoryTools from '../src/app/bridge-repository.ts'
import { FALLBACK_CATALOG, type StandaloneHostOptions } from '../src/app/standalone-host.ts'
import { startStandaloneServer } from '../src/server/standalone.ts'
import { createDeviceGroup, createGroupInvitation, createJoinRequest, ensureDeviceIdentity, redeemGroupInvitation } from '../src/app/device-group.ts'
import { KV } from '../src/kv.ts'

type Driver = NonNullable<StandaloneHostOptions['driver']>
type Input = Parameters<Driver>[0]
const invoke = (r: Input, name: string, args: unknown) => r.tools.get(name)!.execute(args, { signal: r.signal })
let temp: string, repo: string, state: string, team: BridgeTeams | undefined
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'bridge-integration-'))
  repo = join(temp, 'project')
  state = join(temp, 'state')
  mkdirSync(repo)
  mkdirSync(state)
  git(repo, 'init', '-q')
  writeFileSync(join(repo, 'README.md'), 'base\n')
  git(repo, 'add', 'README.md')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base')
})
afterEach(async () => {
  await team?.close()
  team = undefined
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
})
const selection = (model: string, reasoningEffort: string) => ({
  provider: 'deepseek-official',
  model,
  reasoningEffort,
})

it('browses only folders on the Teamwork node and selects committed repositories including linked worktrees', async () => {
  const linked = join(temp, '工作树 #2 & 3%')
  git(repo, 'worktree', 'add', '--detach', linked, 'HEAD')
  const empty = join(temp, 'empty')
  mkdirSync(empty)
  git(empty, 'init', '-q')
  writeFileSync(join(temp, 'notes.txt'), 'not a folder')
  const server = await startStandaloneServer({ port: 0, stateDir: state, repoDir: repo, liveAgents: false })
  try {
    const endpoint = server.url + '/orchestrator/standalone/bridge/directories'
    const headers = { 'x-orchestrator-request': '1' }
    const browse = async (path: string) => (await fetch(endpoint + '?path=' + encodeURIComponent(path), { headers })).json()
    expect((await fetch(endpoint)).status).toBe(403)
    const start = await (await fetch(endpoint, { headers })).json()
    expect(start.path).toBe(realpathSync(temp))
    expect(start.folders.map((f: { name: string }) => f.name)).toEqual(expect.arrayContaining(['project', '工作树 #2 & 3%']))
    expect(start.folders).not.toContainEqual(expect.objectContaining({ name: 'notes.txt' }))
    const project = await browse(repo)
    expect(project).toMatchObject({ path: realpathSync(repo), parent: start.path, repository: realpathSync(repo) })
    expect(project.folders).not.toContainEqual(expect.objectContaining({ name: '.git' }))
    expect((await browse(linked)).repository).toBe(realpathSync(linked))
    expect(await browse(empty)).toMatchObject({ hasGitMarker: true, repository: null })
    expect(await browse(state)).toMatchObject({ hasGitMarker: false, repository: null })
    expect((await fetch(endpoint + '?path=relative', { headers })).ok).toBe(false)
    const places = await (await fetch(endpoint + '?locations=1', { headers })).json()
    expect(places.folders).toContainEqual(expect.objectContaining({ path: temp }))
  } finally { await server.stop() }
})
async function start(driver: Driver) {
  team = new BridgeTeams(
    state,
    driver,
    async () => FALLBACK_CATALOG,
    () => 2,
  )
  await team.configure({ role: 'bridge', selection: selection('deepseek-v4-pro', 'low') })
  await team.configure({ role: 'worker', selection: selection('deepseek-flash', 'low') })
  await team.configure({ role: 'auditor', selection: selection('deepseek-v4-pro', 'high') })
  return team
}

it('routes a remote message and live worker progress through the viewing node while only the owner runs the assignment', async () => {
  let release!: () => void
  const untilReleased = new Promise<void>(resolve => { release = resolve })
  const ownerDriver: Driver = async r => {
    if (r.sessionId.startsWith('worker-')) {
      await invoke(r, 'report_progress', { text: 'Reading README on owner' })
      await untilReleased
      return 'Inspected README'
    }
    if (r.tools.has('assign_workers') && JSON.parse(r.messages[0]!.content[0]!.text!).current === 'Inspect README') {
      await invoke(r, 'assign_workers', { assignments: [{ title: 'Read README', acceptance: 'Inspect the tracked readme',
        targetFiles: ['README.md'], verification: 'inspection' }] })
    }
    return 'Acknowledged'
  }
  const viewerDriver = vi.fn(async () => { throw new Error('Viewer ran a role') })
  const owner = await startStandaloneServer({ port: 0, repoDir: repo, stateDir: state, host: '127.0.0.1', liveAgents: false, driver: ownerDriver })
  const viewer = await startStandaloneServer({ port: 0, stateDir: join(temp, 'viewer'), host: '127.0.0.1', liveAgents: false, driver: viewerDriver })
  const api = '/orchestrator/standalone/bridge'
  const request = (url: string, method = 'GET', body?: unknown) => fetch(url, { method, headers: { 'x-orchestrator-request': '1', 'content-type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }) })
  const a = { ...ensureDeviceIdentity(undefined, owner.port), endpoints: [owner.url] }
  const b = { ...ensureDeviceIdentity(undefined, viewer.port), endpoints: [viewer.url] }
  const group = createDeviceGroup(a)
  const packet = redeemGroupInvitation(a, group, createGroupInvitation(a, group, false).token, createJoinRequest(b))
  try {
    for (const [server, identity] of [[owner, a], [viewer, b]] as const) {
      server.runtime.store.set(KV.deviceGroup.identity, identity)
      server.runtime.store.set(KV.deviceGroup.packet, packet)
    }
    const id = randomUUID()
    expect((await request(owner.url + api + '/models', 'PUT', { role: 'worker', selection: selection('deepseek-flash', 'low') })).status).toBe(200)
    expect((await request(owner.url + api, 'POST', { id, path: repo, text: 'Initialize' })).status).toBe(201)
    const remote = viewer.url + api + '/replicas/' + a.deviceId + '/' + id
    expect((await (await request(remote)).json()).live).toBe(true)
    const message = { id: randomUUID(), text: 'Inspect README' }
    expect((await Promise.all([request(remote + '/messages', 'POST', message), request(remote + '/messages', 'POST', message)])).map(r => r.status)).toEqual([200, 200])
    await vi.waitFor(async () => {
      const detail = await (await request(remote)).json()
      expect(detail.thread.active).toContainEqual(expect.objectContaining({ role: 'worker', progress: 'Reading README on owner' }))
      expect(detail.events.filter((e: {text: string}) => e.text === message.text)).toHaveLength(1)
      const job = detail.thread.jobs[0].id
      const activity = await (await request(remote + '/activity?role=worker&job=' + job)).json()
      expect(activity.events).toContainEqual(expect.objectContaining({ kind: 'progress', job, text: 'Reading README on owner' }))
    }, { timeout: 7000 })
    expect((await request(remote, 'PATCH', { title: 'From viewer' })).status).toBe(200)
    expect((await (await request(owner.url + api + '/' + id)).json()).thread.title).toBe('From viewer')
    expect((await request(remote + '/pause', 'POST', {})).status).toBe(200)
    expect((await (await request(remote)).json()).thread.paused).toBe(true)
    expect((await request(owner.url + api + '/control', 'POST', { request: { operation: { team: id, command: { kind: 'resume' } } } })).status).toBe(403)
    expect((await (await request(viewer.url + api)).json()).threads).toHaveLength(0)
    expect(viewerDriver).not.toHaveBeenCalled()
  } finally {
    release()
    await viewer.stop()
    await owner.stop()
  }
})
it('dispatches two real checkouts, returns a rejected submission to its owner and publishes only the audited combined revision', async () => {
  const baseline = git(repo, 'rev-parse', 'HEAD')
  const workers = new Map<string, string[]>(),
    auditIds = new Set<string>()
  let workerCount = 0,
    release!: () => void
  const bothStarted = new Promise<void>((resolve) => {
    release = resolve
  })
  const teams = await start(async (r) => {
    if (r.sessionId.startsWith('team-bridge-')) {
      expect(r.reasoningEffort).toBe('low')
      if (r.tools.has('assign_workers'))
        await invoke(r, 'assign_workers', {
          assignments: ['first', 'second'].map((title) => ({
            title,
            acceptance: 'File must say verified',
            verification: 'inspection',
          })),
        })
      return r.tools.size ? 'Assigned two deliverables' : 'Accepted both'
    }
    const spec = JSON.parse(r.messages[0]!.content[0]!.text!)
    if (r.sessionId.startsWith('worker-')) {
      expect(r.model).toBe('deepseek-flash')
      expect(git(r.cwd, 'remote')).toBe('')
      const visits = workers.get(spec.title) ?? []
      visits.push(r.sessionId)
      workers.set(spec.title, visits)
      if (++workerCount === 2) release()
      await bothStarted
      await expect(invoke(r, 'edit_file', { path: '../outside.txt', content: 'no' })).rejects.toThrow()
      await expect(invoke(r, 'edit_file', { path: '.git/config', content: 'no' })).rejects.toThrow()
      await invoke(r, 'edit_file', {
        path: spec.title + '.txt',
        content: spec.title === 'first' && !spec.feedback ? 'incomplete\n' : 'verified\n',
      })
      return 'Worker report'
    }
    expect(r.reasoningEffort).toBe('high')
    expect(auditIds.has(r.sessionId)).toBe(false)
    auditIds.add(r.sessionId)
    await expect(invoke(r, 'record_audit', { outcome: 'accept', findings: 'worker said so' })).rejects.toThrow(
      'Inspect',
    )
    const result = (await invoke(r, 'inspect_candidate', { kind: 'read', path: spec.title + '.txt' })) as {
      text: string
    }
    await invoke(r, 'record_audit', {
      outcome: result.text === 'verified\n' ? 'accept' : 'rework',
      findings: result.text === 'verified\n' ? 'Read the verified file' : 'Replace incomplete with verified',
    })
    return 'reviewed'
  })
  const id = randomUUID(),
    t = await teams.create(repo, 'Prepare two files', id)
  teams.message(id, 'Prepare two files', id)
  await vi.waitFor(
    () => {
      expect(t.error).toBeUndefined()
      expect(t.jobs.filter((j) => j.stage === 'accepted')).toHaveLength(2)
      expect(teams.busy).toBe(false)
    },
    { timeout: 15000 },
  )
  expect(new Set(workers.get('first')).size).toBe(1)
  expect(workers.get('first')).toHaveLength(2)
  expect(workers.get('second')).toHaveLength(1)
  expect(auditIds.size).toBe(3)
  for (const name of ['first', 'second']) expect(git(repo, 'show', t.branch + ':' + name + '.txt')).toBe('verified')
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseline)
  expect(
    teams
      .events(id)
      .filter((e) => e.kind === 'rework')
      .map((e) => e.job),
  ).toEqual([t.jobs.find((j) => j.title === 'first')!.id])
})

it('resumes an interrupted audit of the same candidate without rerunning the worker', async () => {
  let started!: () => void,
    workers = 0
  const reviewing = new Promise<void>((ok) => {
    started = ok
  })
  const driver: Driver = async (r) => {
    if (r.sessionId.startsWith('team-bridge-')) {
      if (r.tools.has('assign_workers'))
        await invoke(r, 'assign_workers', {
          assignments: [{ title: 'one', acceptance: 'x exists', verification: 'inspection' }],
        })
      return 'OK'
    }
    if (r.sessionId.startsWith('worker-')) {
      workers++
      await invoke(r, 'edit_file', { path: 'x', content: 'ok' })
      return 'written'
    }
    started()
    await new Promise<void>((_, fail) =>
      r.signal.addEventListener('abort', () => fail(new Error('interrupted')), { once: true }),
    )
  }
  const a = await start(driver),
    id = randomUUID(),
    t = await a.create(repo, 'make x', id)
  await reviewing
  const candidate = t.jobs[0]!.sha
  await a.close()
  team = undefined
  const b = await start(async (r) => {
    if (!r.sessionId.startsWith('team-audit-')) return driver(r)
    const result = (await invoke(r, 'inspect_candidate', { kind: 'read', path: 'x' })) as { sha: string }
    expect(result.sha).toBe(candidate)
    await invoke(r, 'record_audit', { outcome: 'accept', findings: 'Read x' })
    return 'verified'
  })
  expect(b.get(id).paused).toBe(true)
  b.resume(id)
  await vi.waitFor(() => expect(b.get(id).jobs[0]?.stage).toBe('accepted'))
  expect(workers).toBe(1)
})

it('recovers a missing document inside the checkout and delivers the findings from the audited version', async () => {
  const nested = 'rh/docs/handoff.md'
  mkdirSync(join(repo, 'rh', 'docs'), { recursive: true })
  writeFileSync(join(repo, nested), 'Three modules remain.')
  git(repo, 'add', nested)
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'document')
  const teams = await start(async (r) => {
    if (r.tools.has('assign_workers')) {
      await invoke(r, 'assign_workers', {
        assignments: [{ title: 'Read handoff', acceptance: 'Discuss remaining work', verification: 'inspection' }],
      })
      return 'I will check the document.'
    }
    if (r.tools.has('read_file')) {
      const missing = await invoke(r, 'read_file', { path: 'docs/handoff.md' })
      expect(missing).toMatchObject({ ok: false, candidates: [nested] })
      const file = await invoke(r, 'read_file', { path: nested })
      expect(file).toMatchObject({ text: 'Three modules remain.' })
      return 'The document lists three remaining modules.'
    }
    if (r.tools.has('inspect_candidate')) {
      await invoke(r, 'inspect_candidate', { kind: 'read', path: nested })
      await invoke(r, 'record_audit', { outcome: 'accept', findings: 'Verified the tracked document.' })
      return 'Verified.'
    }
    expect(JSON.parse(r.messages[0]!.content[0]!.text!).work[0].report).toBe(
      'The document lists three remaining modules.',
    )
    return 'We can discuss the three remaining modules.'
  })
  const t = await teams.create(repo, 'Discuss docs/handoff.md', randomUUID())
  await vi.waitFor(
    () => {
      expect(t.error).toBeUndefined()
      expect(teams.events(t.id).at(-1)).toMatchObject({
        role: 'bridge',
        kind: 'message',
        text: 'We can discuss the three remaining modules.',
      })
    },
    { timeout: 12000 },
  )
  expect(t.jobs[0]).toMatchObject({ stage: 'accepted', attempt: 1 })
  expect(git(repo, 'diff', 'HEAD', t.branch)).toBe('')
})

it('keeps concurrent worker activity separate, coalesces visible reply text and pages durable history after restart', async () => {
  const hold = Promise.withResolvers<void>()
  const driver: Driver = async (r) => {
    if (r.tools.has('assign_workers')) {
      await invoke(r, 'assign_workers', {
        assignments: ['alpha', 'beta'].map((title) => ({
          title,
          acceptance: 'inspect README',
          verification: 'inspection',
        })),
      })
      return 'Delegated.'
    }
    if (r.tools.has('read_file')) {
      const { title } = JSON.parse(r.messages[0]!.content[0]!.text!)
      await invoke(r, 'report_progress', { text: 'Inspecting ' + title })
      for (let i = 0; i < 22; i++) {
        r.onEvent?.('tool/call', { tool: 'read_file', arguments: { path: 'README.md' } })
        r.onEvent?.('tool/result', {
          tool: 'read_file',
          output: JSON.stringify({ ok: false, error: 'Missing', candidates: ['rh/docs/handoff.md'] }),
        })
      }
      r.onEvent?.('assistant/step', { messageId: 'same', text: 'Partial' })
      r.onEvent?.('assistant/step', {
        messageId: 'same',
        message: {
          content: [
            { type: 'reasoning', text: 'private-block' },
            { type: 'text', text: 'Findings for ' + title },
          ],
        },
      })
      await hold.promise
      return 'Report for ' + title
    }
    if (r.tools.has('inspect_candidate')) {
      await invoke(r, 'inspect_candidate', { kind: 'read', path: 'README.md' })
      await invoke(r, 'record_audit', { outcome: 'accept', findings: 'checked' })
    }
    return 'Done.'
  }
  const teams = await start(driver),
    t = await teams.create(repo, 'Inspect both', randomUUID())
  try {
    await vi.waitFor(() => expect(teams.view(t.id).active.filter((r) => r.phase === 'writing')).toHaveLength(2), {
      timeout: 10000,
    })
    for (const j of t.jobs) {
      expect(teams.view(t.id).active).toContainEqual(
        expect.objectContaining({
          role: 'worker',
          job: j.id,
          phase: 'writing',
          stepCount: 22,
          text: 'Findings for ' + j.title,
          progress: 'Inspecting ' + j.title,
        }),
      )
      const recent = teams.activity(t.id, 'worker', j.id)
      expect(recent.events).toHaveLength(40)
      expect(recent.events.every((e) => e.job === j.id && e.role === 'worker')).toBe(true)
      expect(recent.events.filter((e) => e.kind === 'assistant/step').map((e) => e.text)).toEqual([
        'Findings for ' + j.title,
      ])
      expect(recent.events).toContainEqual(
        expect.objectContaining({ kind: 'tool/result', failed: true, text: 'Missing\nrh/docs/handoff.md' }),
      )
      expect(JSON.stringify(recent)).not.toContain('private-block')
      const older = teams.activity(t.id, 'worker', j.id, recent.older!)
      expect(older.events).toContainEqual(expect.objectContaining({ kind: 'progress', text: 'Inspecting ' + j.title }))
      expect(older.events.at(-1)!.seq).toBeLessThan(recent.events[0]!.seq)
    }
    expect(teams.activity(t.id, 'bridge').events.some((e) => e.role === 'worker')).toBe(false)
    expect(() => teams.rename(t.id, ' ')).toThrow()
    expect(() => teams.rename(t.id, 'x'.repeat(121))).toThrow()
    expect(teams.rename(t.id, '  文档复核  ').title).toBe('文档复核')
  } finally {
    hold.resolve()
  }
  await vi.waitFor(() => expect(teams.busy).toBe(false), { timeout: 12000 })
  expect(t.error).toBeUndefined()
  await teams.close()
  team = undefined
  const reopened = await start(driver)
  expect(reopened.view(t.id)).toMatchObject({ title: '文档复核', active: [] })
  expect(reopened.activity(t.id, 'auditor', t.jobs[0]!.id).events).toContainEqual(
    expect.objectContaining({ kind: 'accept' }),
  )
})

it('pauses a quota-limited worker and resumes its existing checkout with the newly selected model', async () => {
  const visits: { session: string; cwd: string; model: string }[] = []
  const teams = await start(async (r) => {
    if (r.sessionId.startsWith('team-bridge-')) {
      if (r.tools.has('assign_workers'))
        await invoke(r, 'assign_workers', {
          assignments: [{ title: 'prepare file', acceptance: 'draft exists', verification: 'inspection' }],
        })
      return 'OK'
    }
    if (r.sessionId.startsWith('worker-team-')) {
      visits.push({ session: r.sessionId, cwd: r.cwd, model: r.model })
      if (visits.length === 1) {
        await invoke(r, 'edit_file', { path: 'draft', content: 'saved' })
        throw new Error('429 quota exhausted')
      }
      return 'Ready for audit'
    }
    const file = await invoke(r, 'inspect_candidate', { kind: 'read', path: 'draft' })
    expect(file).toMatchObject({ text: 'saved' })
    await invoke(r, 'record_audit', { outcome: 'accept', findings: 'Verified saved draft' })
    return 'verified'
  })
  const id = randomUUID()
  await teams.create(repo, 'make draft', id)
  await vi.waitFor(() => expect(teams.view(id).paused && !teams.busy).toBe(true), { timeout: 8000 })
  const job = teams.view(id).jobs[0]!
  expect(teams.view(id)).toMatchObject({
    error: '429 quota exhausted',
    failedTurn: { role: 'worker', model: selection('deepseek-flash', 'low'), job: job.id },
    jobs: [{ stage: 'queued', attempt: 1 }],
  })
  await teams.configure({ role: 'worker', selection: selection('deepseek-v4-pro', 'low') })
  expect(teams.view(id).paused).toBe(true)
  expect(visits).toHaveLength(1)
  teams.resume(id)
  await vi.waitFor(() => expect(teams.view(id).jobs[0]?.stage).toBe('accepted'), { timeout: 8000 })
  expect(visits).toEqual([visits[0], { ...visits[0], model: 'deepseek-v4-pro' }])
  expect(teams.view(id).failedTurn).toBeUndefined()
  expect(teams.events(id, 0, job.id)).toContainEqual(
    expect.objectContaining({ role: 'worker', kind: 'error', text: expect.stringContaining('429 quota exhausted') }),
  )
})

it('exposes independent model settings via the workbench API and rejects unsupported role/effort combinations', async () => {
  const srv = await startStandaloneServer({ port: 0, repoDir: repo, stateDir: state, liveAgents: false })
  try {
    const put = (role: string, selection: unknown) =>
      fetch(srv.url + '/orchestrator/standalone/bridge/models', {
        method: 'PUT',
        headers: { 'x-orchestrator-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ role, selection }),
      })
    const saved = await put('auditor', selection('deepseek-flash', 'max'))
    expect(saved.ok).toBe(true)
    const config = (await saved.json()) as Record<string, unknown>
    expect(config.auditor).toEqual(selection('deepseek-flash', 'max'))
    expect(config.bridge).toEqual(selection('deepseek-v4-pro', 'low'))
    expect((await put('auditor', selection('deepseek-flash', 'invented'))).ok).toBe(false)
    expect((await put('bridge', { provider: 'human', model: 'human-operator' })).ok).toBe(false)
    await put('worker', selection('deepseek-flash', 'low'))
    const api = srv.url + '/orchestrator/standalone/bridge'
    const id = randomUUID(),
      headers = { 'x-orchestrator-request': '1', 'content-type': 'application/json' }
    expect(
      (
        await fetch(api, {
          method: 'POST',
          headers,
          body: JSON.stringify({ id, path: repo, text: 'Inspect the project' }),
        })
      ).status,
    ).toBe(201)
    const rename = await fetch(api + '/' + id, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ title: '  Project notes  ' }),
    })
    expect(await rename.json()).toEqual({ id, title: 'Project notes' })
    expect((await (await fetch(api, { headers })).json()).threads).toContainEqual(
      expect.objectContaining({ id, title: 'Project notes' }),
    )
    const activity = await fetch(api + '/' + id + '/activity?role=bridge', { headers })
    expect(await activity.json()).toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ role: 'user', text: 'Inspect the project' })]),
    })
    expect((await fetch(api + '/' + id + '/activity?role=invalid', { headers })).ok).toBe(false)
    expect((await fetch(api + '/' + id + '/activity?role=worker&job=unknown', { headers })).ok).toBe(false)
  } finally {
    await srv.stop()
  }
})

it('accepts clarification while paused and sends revised acceptance criteria to the original worker on resume', async () => {
  let owners: string[] = []
  const teams = await start(async (r) => {
    const payload = JSON.parse(r.messages[0]!.content[0]!.text!)
    if (r.sessionId.startsWith('team-bridge-')) {
      if (payload.current === 'create' || payload.existingAssignment)
        await invoke(r, 'assign_workers', {
          assignments: [{ title: 'greeting', acceptance: 'Write a greeting', verification: 'inspection' }],
        })
      if (payload.current === 'use hello')
        await invoke(r, 'amend_assignment', { id: payload.work[0].id, requirements: 'Use hello' })
      return 'acknowledged'
    }
    if (r.sessionId.startsWith('worker-')) {
      owners.push(r.sessionId)
      await invoke(r, 'edit_file', {
        path: 'greeting',
        content: payload.acceptance.includes('Use hello') ? 'hello' : 'hi',
      })
      return 'written'
    }
    const { text } = (await invoke(r, 'inspect_candidate', { kind: 'read', path: 'greeting' })) as { text: string }
    await invoke(r, 'record_audit', {
      outcome: text === 'hello' ? 'accept' : 'blocked',
      findings: 'Need the requested wording',
    })
    return 'checked'
  })
  const id = randomUUID(),
    t = await teams.create(repo, 'create', id)
  await vi.waitFor(() => expect(t.paused && !teams.busy).toBe(true), { timeout: 8000 })
  await expect(teams.retarget(id, t.jobs[0]!.id, 'engine')).rejects.toThrow('候选包含源码改动')
  teams.message(id, 'use hello', randomUUID())
  await vi.waitFor(() => expect(t.jobs[0]?.acceptance).toContain('Use hello'))
  expect(owners).toHaveLength(1)
  teams.resume(id)
  await vi.waitFor(() => expect(t.jobs[0]?.stage).toBe('accepted'), { timeout: 8000 })
  expect(owners).toHaveLength(2)
  expect(new Set(owners).size).toBe(1)
})

it('recovers a blocked legacy assignment in an ignored nested repo and keeps both repositories and their histories separate', async () => {
  const child = join(repo, 'rh', 'engine')
  mkdirSync(child, { recursive: true })
  writeFileSync(join(repo, '.gitignore'), '/rh/engine/\n')
  git(repo, 'add', '.gitignore')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'workspace')
  git(child, 'init', '-q')
  writeFileSync(join(child, 'engine.txt'), 'baseline')
  git(child, 'add', 'engine.txt')
  git(child, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'engine')
  const outerHead = git(repo, 'rev-parse', 'HEAD'),
    innerHead = git(child, 'rev-parse', 'HEAD')
  writeFileSync(join(repo, 'README.md'), 'uncommitted parent notes')
  writeFileSync(join(child, 'engine.txt'), 'uncommitted engine work')
  const driver: Driver = async (r) => {
    if (r.tools.has('assign_workers')) {
      const { current, existingAssignment } = JSON.parse(r.messages[0]!.content[0]!.text!)
      if (current === 'follow up' || existingAssignment) {
        await invoke(r, 'assign_workers', {
          assignments: [
            {
              title: 'follow up',
              acceptance: 'Read prior change',
              targetFiles: ['engine.txt'],
              verification: 'inspection',
            },
          ],
        })
      } else {
        await invoke(r, 'assign_workers', {
          assignments: [
            { title: 'recover', acceptance: 'Fix engine', targetFiles: ['README.md'], verification: 'inspection' },
          ],
        })
      }
      return 'Assigned.'
    }
    if (!r.tools.size) return 'Reported.'
    const request = JSON.parse(r.messages[0]!.content[0]!.text!)
    if (r.tools.has('read_file')) {
      if (!r.tools.has('read_workspace_file')) return 'Engine is outside this snapshot.'
      expect(await invoke(r, 'read_workspace_file', { path: 'README.md' })).toMatchObject({
        sha: outerHead,
        text: 'base\n',
      })
      expect(request.repository).toBe('rh/engine')
      expect(await invoke(r, 'read_file', { path: 'engine.txt' })).toMatchObject({
        text: request.title === 'recover' ? 'baseline' : 'fixed',
      })
      await invoke(r, 'edit_file', { path: 'engine.txt', content: request.title === 'recover' ? 'fixed' : 'verified' })
      return 'Updated.'
    }
    if (r.tools.has('read_workspace_file')) {
      expect(await invoke(r, 'read_workspace_file', { path: 'README.md' })).toMatchObject({
        sha: outerHead,
        text: 'base\n',
      })
      expect(await invoke(r, 'inspect_candidate', { kind: 'read', path: 'engine.txt' })).toMatchObject({
        text: request.title === 'recover' ? 'fixed' : 'verified',
      })
      await invoke(r, 'record_audit', { outcome: 'accept', findings: 'Checked engine snapshot.' })
    } else await invoke(r, 'record_audit', { outcome: 'blocked', findings: 'Wrong repository.' })
    return 'Checked.'
  }
  const first = await start(driver),
    id = randomUUID(),
    t = await first.create(repo, 'implement', id)
  await vi.waitFor(() => expect(t.paused && !first.busy).toBe(true), { timeout: 7000 })
  const job = t.jobs[0]!.id,
    previous = t.jobs[0]!.sha
  expect(first.view(id).blockedJob).toBe(job)
  for (const path of ['rh', '../other', '.git', 'C:\\other']) {
    await expect(first.retarget(id, job, path)).rejects.toThrow()
    expect(first.view(id).blockedJob).toBe(job)
  }
  await first.close()
  team = undefined
  const srv = await startStandaloneServer({ port: 0, repoDir: repo, stateDir: state, liveAgents: false, driver })
  try {
    const api = srv.url + '/orchestrator/standalone/bridge/' + id
    const headers = { 'x-orchestrator-request': '1', 'content-type': 'application/json' }
    const get = async () => (await (await fetch(api, { headers })).json()).thread
    const bind = await fetch(api + '/jobs/' + job + '/repository', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ repository: 'rh/engine' }),
    })
    expect(bind.ok).toBe(true)
    expect(await bind.json()).toMatchObject({
      paused: true,
      active: [],
      head: outerHead,
      jobs: [{ id: job, stage: 'queued', attempt: 1, repository: 'rh/engine' }],
    })
    expect((await fetch(api + '/resume', { method: 'POST', headers })).ok).toBe(true)
    await vi.waitFor(
      async () => expect((await get()).jobs[0]).toMatchObject({ id: job, stage: 'accepted', attempt: 2 }),
      { timeout: 8000 },
    )
    expect(
      (
        await fetch(api + '/messages', {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: randomUUID(), text: 'follow up' }),
        })
      ).ok,
    ).toBe(true)
    await vi.waitFor(
      async () =>
        expect((await get()).jobs[1]).toMatchObject({ stage: 'accepted', attempt: 1, repository: 'rh/engine' }),
      { timeout: 8000 },
    )
    expect(git(child, 'show', t.branch + ':engine.txt')).toBe('verified')
    expect(git(repo, 'rev-parse', t.branch)).toBe(outerHead)
    expect(git(repo, 'show', previous + ':README.md')).toBe('base')
    expect(git(child, 'rev-parse', 'HEAD')).toBe(innerHead)
    expect(git(child, 'status', '--short')).toContain('M engine.txt')
    expect(git(repo, 'status', '--short')).toContain('M README.md')
  } finally {
    await srv.stop()
  }
}, 30000)

it('routes a fresh handoff by committed file ownership and reports a Windows prerequisite before any worker starts', async () => {
  const child = join(repo, 'rh', 'engine')
  mkdirSync(join(child, 'tests'), { recursive: true })
  mkdirSync(join(repo, 'rh', 'docs'), { recursive: true })
  writeFileSync(join(repo, '.gitignore'), '/rh/engine/\n')
  writeFileSync(
    join(repo, 'rh', 'docs', 'handoff.md'),
    '## F12\nFix [gate](../engine/tests/RoadmapTests.cs) and run the Windows suite.',
  )
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'handoff')
  git(child, 'init', '-q')
  writeFileSync(join(child, 'tests', 'RoadmapTests.cs'), 'gate')
  writeFileSync(join(child, 'README.md'), 'engine')
  git(child, 'add', '.')
  git(child, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'engine')
  writeFileSync(join(repo, 'rh', 'docs', 'handoff.md'), 'uncommitted override')
  let others = 0
  const teams = await start(async (r) => {
    if (!r.tools.has('assign_workers')) {
      others++
      return 'unexpected'
    }
    const request = JSON.parse(r.messages[0]!.content[0]!.text!)
    expect(request.repositories ?? []).toEqual([])
    expect(await invoke(r, 'locate_targets', {})).toMatchObject({ repositories: ['.', 'rh/engine'] })
    const doc = (await invoke(r, 'read_routing_document', { file: 'handoff.md', contains: 'F12' })) as {
      links: string[]
      text: string
    }
    expect(doc.text).toContain('Windows')
    expect(doc.links).toEqual(['rh/engine/tests/RoadmapTests.cs'])
    const dispatch = (fields: Record<string, unknown>) =>
      invoke(r, 'assign_workers', {
        assignments: [{ title: 'F12', acceptance: 'run Windows suite', verification: 'inspection', ...fields }],
      })
    expect(await dispatch({})).toMatchObject({ ok: false })
    expect(await dispatch({ targetFiles: ['README.md'] })).toMatchObject({ ok: false })
    expect(await dispatch({ repository: '.', targetFiles: ['RoadmapTests.cs'] })).toMatchObject({ ok: false })
    expect(await dispatch({ targetFiles: doc.links, verification: 'windows' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('rh/engine @'),
    })
    expect(await dispatch({ targetFiles: doc.links })).toMatchObject({
      ok: false,
      error: expect.stringContaining('windows'),
    })
    return '执行员尚未启动，正式验收需要 Windows。'
  })
  const t = await teams.create(repo, 'Implement F12 from handoff.md', randomUUID())
  await vi.waitFor(() => expect(teams.busy).toBe(false), { timeout: 7000 })
  expect(t.error).toBeUndefined()
  expect(t.jobs).toHaveLength(0)
  expect(others).toBe(0)
  expect(
    teams
      .events(t.id)
      .filter((e) => e.kind === 'preflight')
      .at(-1)?.text,
  ).toContain('无法执行 windows')
  expect(git(child, 'branch', '--list', t.branch)).toBe('')
})

it('requires a passing receipt from the requested image on the audited revision', async () => {
  const probe = vi.spyOn(repositoryTools, 'checkTeamRunner').mockResolvedValue(undefined)
  const checks = vi
    .spyOn(repositoryTools, 'testCandidate')
    .mockImplementation(async (_root, sha, image, argv) => ({
      sha,
      code: argv[0] === 'pass' ? 0 : 1,
      ran: true,
      output: image,
    }))
  try {
    const teams = await start(async (r) => {
      if (r.tools.has('assign_workers')) {
        await invoke(r, 'assign_workers', {
          assignments: [{ title: 'gate', acceptance: 'Run gate', verification: 'node:24' }],
        })
        return 'Started.'
      }
      if (r.tools.has('read_file')) return 'Ready.'
      if (r.tools.has('inspect_candidate')) {
        await invoke(r, 'inspect_candidate', { kind: 'read', path: 'README.md' })
        const accept = () => invoke(r, 'record_audit', { outcome: 'accept', findings: 'Checked exact revision.' })
        await expect(accept()).rejects.toThrow('receipt')
        await invoke(r, 'test_candidate', { image: 'python:3', argv: ['pass'] })
        await invoke(r, 'test_candidate', { image: 'node:24', argv: ['fail'] })
        await expect(accept()).rejects.toThrow('receipt')
        await invoke(r, 'test_candidate', { image: 'node:24', argv: ['pass'] })
        await accept()
      }
      return 'Done.'
    })
    const t = await teams.create(repo, 'Run the gate', randomUUID())
    await vi.waitFor(() => expect(t.jobs[0]?.stage).toBe('accepted'), { timeout: 8000 })
    expect(probe).toHaveBeenCalledWith('node:24', expect.any(AbortSignal))
    expect(checks).toHaveBeenCalledTimes(3)
  } finally {
    checks.mockRestore()
    probe.mockRestore()
  }
})

it('returns a conflicting change to its own worker on the updated branch and audits the resolved content', async () => {
  let started = 0,
    release!: () => void
  const together = new Promise<void>((r) => {
    release = r
  })
  const owners = new Map<string, string>()
  const teams = await start(async (r) => {
    if (r.sessionId.startsWith('team-bridge-')) {
      if (r.tools.has('assign_workers'))
        await invoke(r, 'assign_workers', {
          assignments: ['red', 'blue'].map((title) => ({
            title,
            acceptance: 'Include ' + title,
            verification: 'inspection',
          })),
        })
      return 'OK'
    }
    const spec = JSON.parse(r.messages[0]!.content[0]!.text!)
    if (r.sessionId.startsWith('worker-')) {
      if (++started === 2) release()
      await together
      if (spec.feedback) {
        expect(owners.get(spec.title)).toBe(r.sessionId)
        const prior = (await invoke(r, 'previous_diff', {})) as { text: string }
        expect(prior.text).toContain(spec.title)
      }
      owners.set(spec.title, r.sessionId)
      await invoke(r, 'edit_file', { path: 'README.md', content: spec.feedback ? 'red blue\n' : spec.title + '\n' })
      return 'implemented'
    }
    await invoke(r, 'inspect_candidate', { kind: 'read', path: 'README.md' })
    await invoke(r, 'record_audit', { outcome: 'accept', findings: 'Read merged contents' })
    return 'audited'
  })
  const id = randomUUID(),
    t = await teams.create(repo, 'Add both colours', id)
  await vi.waitFor(
    () => {
      expect(t.error).toBeUndefined()
      expect(t.jobs.filter((j) => j.stage === 'accepted')).toHaveLength(2)
    },
    { timeout: 12000 },
  )
  expect(started).toBe(3)
  expect(git(repo, 'show', t.branch + ':README.md')).toBe('red blue')
})
