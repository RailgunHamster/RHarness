import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {evaluate:'evaluate.ts'}, outDir:'../../.artifacts/native-drivers', format:'esm',
  platform:'node', target:'es2024', dts:false, clean:false, outputOptions:{entryFileNames:'[name].mjs'},
  deps:{alwaysBundle:[/./]},
})
