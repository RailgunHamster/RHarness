import { readFileSync } from 'node:fs'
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

export default defineConfig([
  { ...teamClient, plugins: [raw] },
  { entry: { rteam: 'src/server/rteam.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false,
    platform: 'node', target: 'es2024', dts: false, clean: false,
    deps: { alwaysBundle: [/@deepseek-ai\//, /@cordis/, /@satorijs/, 'zod', 'ws'] },
  },
])
