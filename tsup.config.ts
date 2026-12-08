import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/cli.tsx', 'src/api/index.ts'],
  format: ['esm'],
  target: 'node18',
  outDir: 'dist',
  outExtension: () => ({ js: '.js' }),
  clean: true,
  splitting: false,
  dts: true,
  sourcemap: false,
  shims: false,
})
