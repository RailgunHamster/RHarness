import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const dir = join(process.cwd(), 'src/client')
const css = ['client.css', 'workspace.css'].map(name => readFileSync(join(dir, name), 'utf8')).join('\n')
const code = readdirSync(dir).filter(name => /\.tsx?$/.test(name)).map(name => readFileSync(join(dir, name), 'utf8')).join('\n')

it('styles only classes a component uses', () => {
  // Template literals like `dt-btn-${variant}` match any class with that prefix.
  const prefixes = [...code.matchAll(/(dt-[\w-]*-)\$\{/g)].map(match => match[1]!)
  const used = (name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code) || prefixes.some(prefix => name.startsWith(prefix))
  const classes = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.(dt-[\w-]+)/g)].map(match => match[1]!))
  expect([...classes].filter(name => !used(name))).toEqual([])
})

it('keeps text, accents and selection labels readable across the six light palettes', () => {
  const luminance = (hex: string) => {
    const linear = (offset: number) => {
      const c = parseInt(hex.slice(offset, offset + 2), 16) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5)
  }
  const palettes = [...readFileSync(join(dir,'shared-controls.css'), 'utf8').matchAll(/\.dt-palette-choice\[data-palette='(\w+)'\] \{([^}]+)\}/g)]
  expect(palettes).toHaveLength(6)
  for (const [, name, rule] of palettes) {
    const tokens = new Map([...rule!.matchAll(/--([\w-]+): ([^;]+)/g)].map(match => [match[1]!, match[2]!]))
    tokens.set('white', '#ffffff')
    const value = (token: string) => {
      const raw = tokens.get(token)!
      const alias = raw.match(/^var\(--([\w-]+)\)$/)
      return luminance(alias ? tokens.get(alias[1]!)! : raw) + 0.05
    }
    const check = (text: string, background: string) => {
      const ratio = value(text) / value(background)
      expect(Math.max(ratio, 1 / ratio), `${name} ${text} on ${background}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const background of ['white', 'nav', 'rail', 'canvas', 'wash']) {
      for (const text of ['ink', 'muted', 'accent']) check(text, background)
    }
    check('selected-ink', 'selected')
  }
})

it('writes one rule per line, each selector once within its block', () => {
  const blocks: string[][] = [[]]
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(text => text.trim()).filter(Boolean)) {
    if (line === '}') { blocks.pop(); continue }
    if (/^@(media|container|supports)\b.*\{$/.test(line)) { blocks.push([]); continue }
    // A rule, or a keyframes rule with its steps, opens and closes on its line.
    expect(line).toMatch(/^[^{}]+\{[^{}]*\}$|^@keyframes [\w-]+ \{( [^{}]+ \{[^{}]*\})+ \}$/)
    if (line.startsWith('@')) continue
    const selector = line.slice(0, line.indexOf('{')).trim()
    expect(blocks.at(-1)).not.toContain(selector)
    blocks.at(-1)!.push(selector)
  }
})
