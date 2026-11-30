import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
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
