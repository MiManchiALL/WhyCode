import path from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'

export function buildRendererFixture(outDir, entry, { name, format = 'iife', minify = false, rollupOptions }) {
  return build({
    root: path.resolve(import.meta.dirname, '../../../..'),
    base: './', configFile: false, logLevel: 'error',
    plugins: [react(), tailwindcss()],
    // 从开发中的桌面端运行测试时，也要让 JSX 产物与生产版 React 匹配。
    esbuild: { jsxDev: false },
    define: { 'process.env.NODE_ENV': '"production"' },
    worker: { format: 'es' },
    build: {
      outDir, emptyOutDir: false, minify, rollupOptions,
      lib: {
        entry: path.join(import.meta.dirname, `${entry}.tsx`),
        name, formats: [format], fileName: () => 'renderer.js', cssFileName: 'renderer',
      },
    },
  })
}
