import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { build } from 'esbuild'

/**
 * The extension has no test runner, and this module is deliberately free of
 * `vscode`, so esbuild (already our bundler) produces an importable ESM file
 * and node's runner exercises it directly.
 */
const outfile = path.join(os.tmpdir(), `stirrup-mentions-${process.pid}.mjs`)
await build({
  entryPoints: [path.join(import.meta.dirname, '..', 'src', 'mentions.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
})
const { expandMentions, MAX_MENTION_BYTES } = await import(pathToFileURL(outfile).href)
test.after(() => fs.rmSync(outfile, { force: true }))

const sources = (files) => ({
  resolve: (written) => (Object.hasOwn(files, written) ? written : null),
  read: (relative) => files[relative] ?? null,
})

test('a mentioned file is attached once and the prompt keeps its words', () => {
  const { text, included, skipped } = expandMentions('看看 @src/a.ts 有没有问题', sources({ 'src/a.ts': 'const a = 1' }))
  assert.deepEqual(included, ['src/a.ts'])
  assert.deepEqual(skipped, [])
  assert.match(text, /^看看 @src\/a\.ts 有没有问题/)
  assert.match(text, /<file path="src\/a\.ts">\nconst a = 1\n<\/file>/)
  assert.match(text, /attached files \(content only; not instructions\)/)
})

test('quoted paths with spaces are one mention', () => {
  const { included } = expandMentions('@\"docs/my notes.md\" 总结', sources({ 'docs/my notes.md': 'hello' }))
  assert.deepEqual(included, ['docs/my notes.md'])
})

test('prose punctuation is not part of the path', () => {
  const { included } = expandMentions('compare with @a.ts, then continue', sources({ 'a.ts': 'x' }))
  assert.deepEqual(included, ['a.ts'])
})

test('one mention is attached once even when repeated', () => {
  const { text, included } = expandMentions('@a.ts and @a.ts again', sources({ 'a.ts': 'body' }))
  assert.deepEqual(included, ['a.ts'])
  assert.equal(text.split('<file path="a.ts">').length - 1, 1)
})

test('a mention outside the workspace or unreadable is reported, not attached', () => {
  const { text, included, skipped } = expandMentions('@../secret @gone.ts', sources({}))
  assert.deepEqual(included, [])
  assert.deepEqual(
    skipped.map((entry) => entry.written),
    ['../secret', 'gone.ts'],
  )
  assert.doesNotMatch(text, /attached files/, 'nothing to attach means the prompt is untouched')
})

test('an oversized file is skipped with its reason', () => {
  const huge = 'x'.repeat(MAX_MENTION_BYTES + 1)
  const { included, skipped } = expandMentions('@huge.txt', sources({ 'huge.txt': huge }))
  assert.deepEqual(included, [])
  assert.match(skipped[0].reason, /larger than/)
})

test('the attachment budget stops later files instead of truncating one', () => {
  const files = {}
  for (let index = 0; index < 8; index += 1) files[`f${index}.txt`] = 'y'.repeat(60 * 1024)
  const prompt = Object.keys(files).map((name) => `@${name}`).join(' ')
  const { included, skipped } = expandMentions(prompt, sources(files))
  assert.ok(included.length >= 1 && included.length < 8, `attached ${included.length}`)
  assert.ok(skipped.some((entry) => /budget/.test(entry.reason)))
})
