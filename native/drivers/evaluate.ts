// The installed DSH SDK retains custody of its existing accounts and provider configuration.
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { runNativeModelTurn } from '../../src/app/local-drivers.ts'

const input = createInterface({ input:process.stdin, crlfDelay:Infinity })
const controller = new AbortController()
input.on('close', () => controller.abort())
input.once('line', async line => {
  try {
    if (line.length > 256_000) throw new Error('Invalid driver frame')
    const { model, provider, reasoningEffort, systemPrompt, prompt } = JSON.parse(line)
    if (typeof provider !== 'string' || !provider || ['human','codex','cursor','antigravity','ollama-local'].includes(provider) ||
        typeof model !== 'string' || !model || typeof prompt !== 'string' || typeof systemPrompt !== 'string')
      throw new Error('Invalid evaluation driver input')
    const id = randomUUID()
    const result = await runNativeModelTurn({ provider, model, reasoningEffort, sessionId:'worker-discovery-' + id,
      cwd:process.cwd(), systemPrompt, messages:[{id,role:'user',content:[{type:'text',text:prompt}]}],
      tools:new Map(), signal:controller.signal })
    if (result.length > 12_000) throw new Error('Oversized evaluation result')
    process.stdout.write('\nRHARNESS_RESULT ' + JSON.stringify(result) + '\n', () => process.exit(0))
  } catch {
    process.stderr.write('The configured evaluation driver could not complete.\n', () => process.exit(1))
  }
})
