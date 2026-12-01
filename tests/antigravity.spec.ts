import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { runAntigravityTurn } from '../src/app/antigravity-driver.ts'
import { spawn } from 'node:child_process'

vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs() })

function envelope(result: unknown, exit = 0) {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    })
    child.stdin.resume()
    child.stdin.once('finish', () => {
      child.stdout.end(JSON.stringify({ event: 'result', result }) + '\n')
      setImmediate(() => child.emit('close', exit))
    })
    return child as unknown as ReturnType<typeof spawn>
  })
}
function turn() {
  vi.stubEnv('RHARNESS_ANTIGRAVITY_COMMAND', process.execPath)
  const execute = vi.fn(async () => 'verified')
  return { input: { provider: 'antigravity', model: 'selected-slug', sessionId: 'worker-test', cwd: tmpdir(),
    messages: [], systemPrompt: 'Private test prompt', signal: new AbortController().signal,
    tools: new Map([['report', { name: 'report', description: 'report', execute }]]) }, execute }
}
it('dispatches only a registered host tool and continues its own CLI conversation with the selected model', async () => {
  const { input, execute } = turn()
  envelope({ status: 'SUCCESS', conversation_id: 'work-1', structured_output: { kind: 'tool', name: 'report', argumentsJson: '{"ready":true}' } })
  envelope({ status: 'SUCCESS', conversation_id: 'work-1', structured_output: { kind: 'reply', text: 'done' } })
  await expect(runAntigravityTurn(input)).resolves.toBe('done')
  expect(execute).toHaveBeenCalledExactlyOnceWith({ ready: true }, { signal: input.signal })
  const args = vi.mocked(spawn).mock.calls.map(call => call[1])
  expect(args[0]).toContain('selected-slug')
  expect(args[0]).toContain('--json-schema')
  expect(args[0]).not.toContain('Private test prompt')
  expect(args[0]).not.toContain('--conversation')
  expect(args[1]).toContain('work-1')
})
it('rejects unregistered tools and never executes an action from an unsuccessful envelope', async () => {
  const { input, execute } = turn()
  for (const [name, status] of [['other', 'SUCCESS'], ['report', 'INTERRUPTED']]) {
    envelope({ status, conversation_id: 'work-1', structured_output: { kind: 'tool', name, argumentsJson: '{}' } })
    await expect(runAntigravityTurn(input)).rejects.toThrow()
  }
  expect(execute).not.toHaveBeenCalled()
})

it('lets the same CLI conversation recover from a registered tool failure and records both outcomes', async () => {
  const {input, execute} = turn()
  execute.mockRejectedValueOnce(new Error('File was not found'))
  const onEvent = vi.fn(), onToolResult = vi.fn()
  const action = { status:'SUCCESS', conversation_id:'retry-1', structured_output:{ kind:'tool', name:'report', argumentsJson:'{}' } }
  envelope(action)
  envelope(action)
  envelope({ ...action, structured_output: { kind:'reply', text:'recovered' } })
  await expect(runAntigravityTurn({...input,onEvent,onToolResult})).resolves.toBe('recovered')
  expect(onEvent).toHaveBeenCalledWith('tool/result', expect.objectContaining({isError:true,output:'File was not found'}))
  expect(onToolResult).toHaveBeenCalledExactlyOnceWith('report','verified')
  for (const call of vi.mocked(spawn).mock.calls.slice(1)) expect(call[1]).toContain('retry-1')
})

it.each(['claw-assistant-main', 'btw-123'])('confines %s to its registered tools across CLI continuations', async sessionId => {
  const { input, execute } = turn()
  envelope({ status: 'SUCCESS', conversation_id: 'assistant-1', response: '```json\n{"kind":"tool","name":"report","argumentsJson":"{}"}\n```' })
  envelope({ status: 'SUCCESS', structured_output: { kind: 'reply', text: 'verified' } })
  await expect(runAntigravityTurn({ ...input, sessionId })).resolves.toBe('verified')
  expect(execute).toHaveBeenCalledOnce()
  const calls = vi.mocked(spawn).mock.calls
  const cwd = String(calls[0]![2]?.cwd)
  expect(cwd).not.toBe(input.cwd)
  for (const [, args, options] of calls) {
    expect(options?.cwd).toBe(cwd)
    expect(args).toEqual(expect.arrayContaining(['--agent', 'rharness-assistant', '--disable-slash-commands']))
    expect(args).not.toContain('--json-schema')
    const settings = JSON.parse(args![args!.indexOf('--settings') + 1]!)
    expect(settings.toolPermission).toBe('strict')
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)']))
  }
  expect(existsSync(cwd)).toBe(false)
})

it('asks once for a single action in the same conversation before dispatching an ambiguous response', async () => {
  const { input, execute } = turn()
  const ambiguous = '{"kind":"tool","name":"report","argumentsJson":"{}"}\n{"kind":"reply","text":"done"}'
  envelope({ status: 'SUCCESS', conversation_id: 'turn-1', response: ambiguous })
  envelope({ status: 'SUCCESS', conversation_id: 'turn-1', response: ambiguous })
  await expect(runAntigravityTurn(input)).rejects.toThrow()
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(vi.mocked(spawn).mock.calls[1]?.[1]).toContain('turn-1')
  expect(execute).not.toHaveBeenCalled()
})
