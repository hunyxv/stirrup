import * as esbuild from 'esbuild'

const watch = process.argv.includes('--watch')
const shared = {
  bundle: true,
  sourcemap: true,
  minify: !watch,
  logLevel: 'info',
}

// Extension host: Node, CommonJS, `vscode` is provided by the host.
const nodeBuild = {
  ...shared,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
}

// Webview: browser context, so Markdown + DOMPurify can use real DOM APIs.
const webviewBuild = {
  ...shared,
  entryPoints: ['src/webview/main.ts'],
  outfile: 'dist/webview.js',
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
}

if (watch) {
  const contexts = await Promise.all([esbuild.context(nodeBuild), esbuild.context(webviewBuild)])
  await Promise.all(contexts.map((context) => context.watch()))
  console.log('[stirrup] watching…')
} else {
  await Promise.all([esbuild.build(nodeBuild), esbuild.build(webviewBuild)])
}
