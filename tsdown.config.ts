import { androidUpdates, raw, teamClient } from './rteam.config.ts'
import { defineConfig } from 'tsdown'
export default defineConfig([
  { ...teamClient, plugins: [raw, androidUpdates('RHarness', 'RTeam')] },
  // The per-user bridge is copied outside the checkout and must be independently runnable.
  { entry: { 'codex-bridge': 'src/app/codex-bridge.ts' }, deps: { alwaysBundle: ['ws'] }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: false, clean: false },
  { entry: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts', 'panel-watch': 'src/sources/panel.ts', standalone: 'src/server/standalone.ts', cli: 'src/cli.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: true, deps: { alwaysBundle: ['ws'], neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile'] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, clean: false, plugins: [raw],
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom'] },
    outputOptions: { entryFileNames: 'client.js', banner: 'window.__ModuleLoader__.load({ id: "dsh-superagent", factory: (require) => {', footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' } },
  { entry: { 'standalone-web': 'src/client/standalone-web.tsx' }, outDir: 'lib', format: 'esm', platform: 'browser', dts: false, clean: false, plugins: [raw] },
])
