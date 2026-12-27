// Run on the receiving node. This intentionally has no HTTP equivalent.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  'state-dir': { type: 'string' }, file: { type: 'string' }, full: { type: 'boolean' },
} })
const state = values['state-dir'] || process.env.DSH_SUPERAGENT_STATE_DIR || process.env.RTEAM_STATE || '.rharness-dev/superagent'
const dir = process.env.RHARNESS_REPORT_DIR || join(state, 'bug-reports')
const valid = /^bug-[0-9a-f]{32}\.json$/
if (values.file !== undefined && !valid.test(values.file)) throw Error('Expected a report filename')
const files = await readdir(dir, { withFileTypes: true }).catch(error => {
  if (error.code === 'ENOENT') return []
  throw error
})
let latest
for (const entry of files) {
  if (!entry.isFile() || !valid.test(entry.name) || (values.file && entry.name !== values.file)) continue
  let data
  try { data = JSON.parse(await readFile(join(dir, entry.name), 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) continue
    throw error
  }
  const at = Date.parse(data?.receivedAt)
  if (!Number.isFinite(at) || data.schema !== 1 || !Array.isArray(data.events)) continue
  if (!latest || at > latest.at || (at === latest.at && entry.name > latest.file)) {
    latest = { at, file: entry.name, data }
  }
}

if (!latest) {
  console.log(JSON.stringify({ found: false }))
} else {
  const { file, data } = latest
  const { receivedAt, capturedAt, product, source, buildId, description, includeText, events } = data
  console.log(JSON.stringify({ found: true, file, report: values.full ? data : {
    receivedAt, capturedAt, product, source: source?.deviceName, buildId, description, includeText, eventCount: events.length,
  } }, null, 2))
}
