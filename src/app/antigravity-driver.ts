import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify, stripVTControlCharacters } from 'node:util'
import { z } from 'zod'
import type { CatalogGroup, runDshTurn } from './local-drivers.ts'
import { messageText } from './local-images.ts'
import { scopedSession } from './model-profiles.ts'

export function findAntigravity(): string | undefined {
  const override = process.env.RHARNESS_ANTIGRAVITY_COMMAND
  const executable = process.platform === 'win32' ? 'agy.exe' : 'agy'
  const folders = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    folders.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'), join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))
  } else folders.push(join(homedir(), '.local', 'bin'))
  const candidates = override ? [override] : folders.map(dir => join(dir, executable))
  return candidates.find(path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile())
}

export async function discoverAntigravity(): Promise<CatalogGroup | undefined> {
  const command = findAntigravity()
  if (!command) return undefined
  const { stdout: output } = await promisify(execFile)(command, ['models'], { windowsHide: true, timeout: 20_000, encoding: 'utf8' })
  const models = stripVTControlCharacters(output).split(/\r?\n/).flatMap(line => {
    const match = /^([\w][\w./:-]*)(?:\t+| {2,})(.+)$/.exec(line.trim())
    return match ? [{ id: match[1]!, name: match[2]!.trim() }] : []
  })
  if (!models.length) throw new Error('agy models returned no model IDs. Check Antigravity CLI sign-in.')
  return { id: 'antigravity', name: 'Antigravity CLI (agy)', models }
}

const actionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply'), text: z.string().min(1) }),
  z.object({ kind: z.literal('tool'), name: z.string().min(1), argumentsJson: z.string() }),
])
const actionFormat = JSON.stringify({ type: 'object', properties: {
  kind: { type: 'string', enum: ['reply', 'tool'] }, text: { type: 'string' },
  name: { type: 'string' }, argumentsJson: { type: 'string' },
}, required: ['kind'] })
const resultSchema = z.object({
  status: z.string(), response: z.string().optional(), structured_output: z.unknown().optional(),
  conversation_id: z.string().optional(), error: z.string().optional().nullable(),
})

type Turn = Parameters<typeof runDshTurn>[0]

const personalAgent = 'rharness-assistant'
const personalAgentDefinition = `---
name: rharness-assistant
description: RHarness personal assistant
mainAgent: true
subagent: false
tools: []
mcpServers: []
commandExecutionPolicy: 'off'
---
Use the conversation and the RHarness tools supplied by the host.
`
const personalSettings = JSON.stringify({
  agentMode: '', toolPermission: 'strict',
  permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] },
})

const actionInstructions = 'The RHarness host reads your entire response as one JSON object. To request a host tool, output {"kind":"tool","name":"TOOL_NAME","argumentsJson":"{}"} with the actual name and JSON-encoded arguments, then stop and wait for its result. To answer, output {"kind":"reply","text":"YOUR ANSWER"}. Output only one object.'

function request(command: string, args: string[], input: Turn, prompt: string, step: number) {
  return new Promise<z.infer<typeof resultSchema>>((resolve, reject) => {
    const child = spawn(command, args, { cwd: input.cwd, signal: input.signal, windowsHide: true })
    let result: z.infer<typeof resultSchema> | undefined
    let diagnostic = ''
    child.stderr.setEncoding('utf8').on('data', text => { diagnostic = (diagnostic + text).slice(-1500) })
    child.once('error', reject)
    child.stdin.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'EPIPE') reject(err) })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      if (!line.trim()) return
      try {
        const event = JSON.parse(line)
        if (event.event === 'result') {
          if (result) throw new Error('Duplicate Antigravity result')
          result = resultSchema.parse(event.result)
        }
        const update = event.step_update
        if (event.event === 'step_update' && update?.step_type === 'tool' && update.state === 'DONE' && update.tool_info) {
          const info = update.tool_info
          const record = { toolCallId: `agy-native-${step}-${update.step_index}`, tool: info.name ?? update.tool_name }
          input.onEvent?.('tool/call', { ...record, arguments: info.parameters })
          input.onEvent?.('tool/result', { ...record, output: info.error ?? info.output, failed: !!info.error })
        }
      } catch (error) {
        lines.close()
        child.kill()
        reject(error)
      }
    })
    child.once('close', code => {
      if (input.signal.aborted) reject(input.signal.reason)
      else if (code !== 0 || result?.status !== 'SUCCESS')
        reject(new Error('Antigravity CLI: ' + (result?.error || diagnostic.trim() || result?.status || `missing result (exit ${code})`)))
      else resolve(result)
    })
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n')
  })
}

export async function runAntigravityTurn(input: Turn) {
  input.signal.throwIfAborted()
  if (input.messages.some(m => m.content.some(part => part.type !== 'text')))
    throw new Error('Antigravity CLI stream input supports text only')
  const command = findAntigravity()
  if (!command) throw new Error('Antigravity CLI (agy) unavailable. Install it or set RHARNESS_ANTIGRAVITY_COMMAND to the executable path.')
  const args = ['--model', input.model, '--input-format', 'stream-json', '--output-format', 'stream-json']
  if (input.reasoningEffort) args.push('--effort', input.reasoningEffort)
  if (scopedSession(input.sessionId)) {
    const workspace = await mkdtemp(join(tmpdir(), 'rharness-agy-asst-'))
    try {
      const agentsDir = join(workspace, '.agents', 'agents')
      await mkdir(agentsDir, { recursive: true })
      await writeFile(join(agentsDir, personalAgent + '.md'), personalAgentDefinition)
      args.push('--agent', personalAgent, '--disable-slash-commands', '--settings', personalSettings)
      return await runConversation(command, args, { ...input, cwd: workspace }, false)
    } finally {
      await rm(workspace, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  await mkdir(input.cwd, { recursive: true })
  if (input.diagnostic || input.sessionId?.startsWith('orchestrator-')) args.push('--mode', 'plan')
  return runConversation(command, args, input, true)
}

async function runConversation(command: string, args: string[], input: Turn, nativeSchema: boolean) {
  let prompt = input.systemPrompt + '\n\n' + messageText(input.messages)
  if (input.tools.size) {
    // The tool-free personal agent returns its JSON action as text.
    if (nativeSchema) args.push('--json-schema', actionFormat)
    const tools = [...input.tools.values()].map(t => ({ name: t.name, description: t.description, parameters: t.parameters }))
    prompt += '\n\nAvailable RHarness tools:\n' + JSON.stringify(tools) + '\n' + actionInstructions
  }
  let conversation: string | undefined
  let retriedFormat = false
  for (let step = 0; step < 32; step++) {
    const result = await request(command, conversation ? [...args, '--conversation', conversation] : args, input, prompt, step)
    if (!input.tools.size) {
      if (!result.response?.trim()) throw new Error('Antigravity CLI returned no assistant text')
      return result.response.trim()
    }
    const response = result.response?.trim() ?? ''
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(response)
    let action: z.infer<typeof actionSchema>
    try {
      action = actionSchema.parse(result.structured_output ?? JSON.parse(fenced?.[1] ?? response))
    } catch (error) {
      if (retriedFormat || !result.conversation_id || (conversation && conversation !== result.conversation_id)) throw error
      conversation = result.conversation_id
      retriedFormat = true
      prompt = 'The host could not parse the response. No action was executed. ' + actionInstructions
      continue
    }
    retriedFormat = false
    if (action.kind === 'reply') return action.text
    if (!result.conversation_id || (conversation && conversation !== result.conversation_id)) throw new Error('Missing or changed Antigravity conversation ID')
    conversation = result.conversation_id
    const tool = input.tools.get(action.name)
    if (!tool || tool.registration?.enabled() === false) throw new Error('Antigravity requested an unavailable RHarness tool: ' + action.name)
    const parameters = z.record(z.string(), z.unknown()).parse(JSON.parse(action.argumentsJson))
    input.signal.throwIfAborted()
    const event = { tool: tool.name, toolCallId: 'agy-' + step }
    input.onEvent?.('tool/call', { ...event, arguments: parameters })
    let output: unknown
    try {
      output = await tool.execute(parameters, { signal: input.signal })
    } catch (error) {
      input.signal.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      input.onEvent?.('tool/result', { ...event, isError: true, output: message })
      prompt = 'RHarness tool failed:\n' + JSON.stringify({ name: tool.name, error: message }) + '\n' + actionInstructions
      continue
    }
    input.onEvent?.('tool/result', { ...event, output })
    input.onToolResult?.(tool.name, output)
    prompt = 'RHarness tool result:\n' + JSON.stringify({ name: tool.name, output }) + '\n' + actionInstructions
  }
  throw new Error('Antigravity turn reached its tool-step limit')
}
