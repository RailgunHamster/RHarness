import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
export const teamClient = {
  entry: { 'rteam-web': 'src/client/rteam-web.tsx' }, outDir: 'lib', format: 'esm', platform: 'browser',
  dts: false, clean: false, plugins: [raw], target: 'es2022',
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
} as const
export { raw }

// Stage only signed client artifacts with matching metadata. The cluster signs all of lib/.
export function androidUpdates(...products: string[]) {
  return {
    name: 'android-client-updates',
    writeBundle() {
      for (const product of products) {
        const base = resolve('.artifacts/apps/release', product)
        if (!existsSync(base + '.json')) continue
        const apk = readFileSync(base + '.apk')
        const { packageName, versionCode, size, sha256 } = JSON.parse(readFileSync(base + '.json', 'utf8'))
        if (packageName !== 'app.cordis.' + product.toLowerCase() || !Number.isSafeInteger(versionCode) ||
          versionCode <= 0 || versionCode > 2100000000 || size !== apk.length || size > 16 * 1024 * 1024 ||
          sha256 !== createHash('sha256').update(apk).digest('hex')) throw Error('Invalid client update for ' + product)
        mkdirSync('lib/client-updates', { recursive: true })
        const dest = resolve('lib/client-updates', product)
        writeFileSync(dest + '.apk', apk)
        writeFileSync(dest + '.json', JSON.stringify({ packageName, versionCode, size, sha256 }) + '\n')
      }
    },
  }
}

// The Windows installer copies this self-contained worker outside the checkout.
export const codexBridge = {
  entry: { 'codex-bridge': 'src/app/codex-bridge.ts' }, deps: { alwaysBundle: ['ws'] },
  outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: false, clean: false,
} satisfies import('tsdown').UserConfig

export default defineConfig([
  codexBridge,
  { ...teamClient,
    // The exported project declares React as a dependency. Its web entry runs
    // directly in a browser, without an import map or a second bundler.
    deps: { alwaysBundle: [/^react(?:-dom)?(?:\/|$)/, 'scheduler', 'marked'] },
    plugins: [raw, androidUpdates('RTeam'), {
      name: 'rteam-browser-imports',
      generateBundle(_, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue
          for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
            if (!Object.hasOwn(bundle, id)) throw Error('Unbundled RTeam browser import: ' + id)
          }
        }
      },
    }],
  },
  { entry: { rteam: 'src/server/rteam.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false,
    platform: 'node', target: 'es2024', dts: false, clean: false,
    deps: { alwaysBundle: [/@deepseek-ai\//, /@cordis/, /@satorijs/, 'zod', 'ws'] },
  },
])
