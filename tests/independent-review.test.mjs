import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const plugin = join(root, 'copilot-plugins', 'independent-review')

// A checkout with core.autocrlf has CRLF.
const read = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

function frontmatter(file) {
  const text = read(file)
  const end = text.indexOf('\n---', 3)
  return YAML.parse(text.slice(4, end))
}

test('independent-review ships its agent where plugin.json points', () => {
  const manifest = JSON.parse(read(join(plugin, 'plugin.json')))
  assert.equal(manifest.name, 'independent-review')
  // Copilot CLI reads agents from this directory and takes the ID from the file name.
  const agent = join(plugin, manifest.agents, 'independent-reviewer.agent.md')
  assert.ok(existsSync(agent), `${agent} is missing`)
  const fm = frontmatter(agent)
  assert.equal(fm.name, 'independent-reviewer')
  assert.ok(fm.description?.trim(), 'description is required by Copilot CLI')
})

test('independent-reviewer gets no edit tool', () => {
  const fm = frontmatter(join(plugin, 'agents', 'independent-reviewer.agent.md'))
  // An unset `tools` means every tool, so the list has to be there.
  assert.deepEqual(fm.tools, ['read', 'search', 'execute'])
})

// The documented --prompt command allows only the test command, so anything the agent needs to
// find its target has to be on Copilot CLI's read-only list. git symbolic-ref is not.
test('the git commands that pick the target run without a permission', () => {
  const agent = read(join(root, 'shared', 'agents', 'independent-reviewer.md'))
  const section = agent.slice(agent.indexOf('## 対象の決め方'), agent.indexOf('## 手順'))
  const used = new Set([...section.matchAll(/`git ([a-z-]+)/g)].map((m) => m[1]))
  used.delete('fetch') // named only as something not to do
  assert.deepEqual([...used].sort(), ['diff', 'log', 'merge-base', 'rev-parse', 'show', 'status'])
})

test('independent-reviewer prompt stays within the 30,000-character limit', () => {
  const text = read(join(plugin, 'agents', 'independent-reviewer.agent.md'))
  const body = text.slice(text.indexOf('\n---', 3) + 4)
  assert.ok(body.length < 30000, `body is ${body.length} characters`)
})

test('the guide lists every report field the agent writes, in the same order', () => {
  const agent = read(join(root, 'shared', 'agents', 'independent-reviewer.md'))
  const fields = [...agent.slice(agent.indexOf('## 報告')).matchAll(/^\d+\. \*\*(.+?)\*\*/gm)].map((m) => m[1])
  assert.deepEqual(fields, ['判定', '対象', '変更の意図', '必須の指摘', '参考の所見', '確かめたこと', '確かめられなかったこと'])
  const guide = read(join(root, 'shared', 'plugin-docs', 'independent-review.md'))
  const line = guide.match(/報告は、(.+?)の順に返る/s)[1].replace(/\s+/g, '')
  let at = -1
  for (const f of fields) {
    const i = line.indexOf(f)
    assert.ok(i > at, `the guide does not list ${f} after the previous field`)
    at = i
  }
})
