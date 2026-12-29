// The two skills share one procedure and differ only in what they may do afterwards. Nothing
// runs these prompts in CI, so the checks here are about that split.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKILLS = ['direction-check', 'direction-fix']

function read(dir, name) {
  const text = readFileSync(join(root, dir, 'direction-check', 'skills', name, 'SKILL.md'), 'utf8').replaceAll('\r\n', '\n')
  const end = text.indexOf('\n---', 3)
  return { data: YAML.parse(text.slice(4, end)), body: text.slice(end + 4) }
}

test('direction-check: 方向を確かめる手順は、2 つの skill で同じ', () => {
  for (const dir of ['plugins', 'copilot-plugins']) {
    const [check, fix] = SKILLS.map((name) => {
      const { body } = read(dir, name)
      const start = body.indexOf('## 方向を確かめる手順')
      const end = body.indexOf('書かれていたことを伝える。\n', start)
      assert.ok(start > 0 && end > start, `${dir}: ${name}`)
      return body.slice(start, end)
    })
    assert.equal(check, fix, dir)
  }
})

test('direction-check: どちらの skill も、エージェントの判断では呼ばれない', () => {
  for (const dir of ['plugins', 'copilot-plugins'])
    for (const name of SKILLS) assert.equal(read(dir, name).data['disable-model-invocation'], true, `${dir}: ${name}`)
})

test('direction-check: 確認だけの skill は、Claude Code で編集のツールを拒否する', () => {
  assert.deepEqual(read('plugins', 'direction-check').data['disallowed-tools'], ['Edit', 'Write', 'NotebookEdit'])
  assert.equal(read('plugins', 'direction-fix').data['disallowed-tools'], undefined)
})
