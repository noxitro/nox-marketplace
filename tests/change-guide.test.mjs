// change-guide explains a change and must not alter it, and only the user may start it. Nothing
// runs the prompt in CI, so the checks here are about those two settings.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { splitFrontmatter } from '../scripts/lib/toolkit.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (dir) => {
  const file = join(root, dir, 'change-guide', 'skills', 'change-guide', 'SKILL.md')
  return splitFrontmatter(readFileSync(file, 'utf8'), file).data
}

test('change-guide: エージェントの判断では呼ばれない', () => {
  for (const dir of ['plugins', 'copilot-plugins']) assert.equal(read(dir)['disable-model-invocation'], true, dir)
})

test('change-guide: Claude Code で編集のツールを拒否する', () => {
  assert.deepEqual(read('plugins')['disallowed-tools'], ['Edit', 'Write', 'NotebookEdit'])
})
