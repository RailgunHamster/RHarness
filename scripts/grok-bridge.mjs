// Per-user consent, scoped to the Windows user running both applications.
import { existsSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const file = join(homedir(), '.rharness-grok-bridge.enabled')
const op = process.argv[2] ?? 'status'
if (process.platform !== 'win32') throw new Error('The Grok Build desktop bridge requires Windows.')
if (!['enable','disable','status'].includes(op)) throw new Error('Usage: node scripts/grok-bridge.mjs [enable|disable|status]')
if (op === 'enable' && !existsSync(file)) writeFileSync(file, 'enabled\n', {flag:'wx'})
if (op === 'disable' && existsSync(file)) unlinkSync(file)
console.log('Grok Build desktop bridge ' + (existsSync(file) ? 'enabled' : 'disabled'))
