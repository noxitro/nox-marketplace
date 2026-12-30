import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const validate = fileURLToPath(new URL('../scripts/validate.mjs', import.meta.url))

/** Validates a repository with one plugin in both marketplaces. `changes` overrides fields of a file. */
function run(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'validate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const about = { name: 'example', description: 'Example' }
  const marketplace = (entry) => ({ name: 'market', owner: { name: 'owner' }, plugins: [{ ...about, ...entry }] })
  const files = {
    'package.json': { version: '1.2.3' },
    '.claude-plugin/marketplace.json': marketplace({ source: './plugins/example', ...changes.claudeEntry }),
    'plugins/example/.claude-plugin/plugin.json': { ...about, ...changes.claudeManifest },
    '.github/plugin/marketplace.json': marketplace({ source: './copilot-plugins/example', ...changes.copilotEntry }),
    'copilot-plugins/example/plugin.json': { ...about, version: '1.2.3', ...changes.copilotManifest },
  }
  for (const [path, value] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), JSON.stringify(value))
  }
  const { status, stderr } = spawnSync(process.execPath, [validate], {
    env: { ...process.env, TOOLKIT_ROOT: root }, encoding: 'utf8',
  })
  return { status, stderr }
}

test('a Claude Code plugin has no version, so that every merged change is an update', (t) => {
  assert.deepEqual(run(t), { status: 0, stderr: '' })
  for (const [change, file] of [['claudeEntry', '.claude-plugin/marketplace.json'], ['claudeManifest', 'plugins/example/.claude-plugin/plugin.json']]) {
    // Matching package.json does not help: the number would still have to be raised for each change.
    const { status, stderr } = run(t, { [change]: { version: '1.2.3' } })
    assert.equal(status, 1)
    assert.ok(stderr.includes(file) && stderr.includes('`version` must be left out'), stderr)
  }
})

test('a Copilot CLI plugin has the version of package.json', (t) => {
  assert.match(run(t, { copilotManifest: { version: undefined } }).stderr, /copilot-plugins\/example\/plugin\.json: `version` is required/)
  assert.match(run(t, { copilotManifest: { version: '1.2.4' } }).stderr, /`version: 1\.2\.4` does not match package\.json/)
  assert.match(run(t, { copilotEntry: { version: '1.2.4' } }).stderr, /`version: 1\.2\.4` does not match package\.json/)
  assert.equal(run(t, { copilotEntry: { version: '1.2.3' } }).status, 0)
})
