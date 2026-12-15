import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'

// One self-contained entry, including the React Flow stylesheet. No runtime resolver or CDN.
const { outputFiles } = await build({
  entryPoints: ['src/canvas.tsx'],
  outfile: 'dist/canvas.js',
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  external: ['orca', 'orca/*'],
  legalComments: 'inline',
  write: false
})
const asset = ext => outputFiles.find(f => f.path.endsWith(ext)).text
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>任务画布</title><style>${asset('.css')}</style></head>
<body><div id="canvas"></div><script>${asset('.js')}</script></body></html>`
await mkdir('dist', { recursive: true })
await writeFile('dist/canvas.html', html)
