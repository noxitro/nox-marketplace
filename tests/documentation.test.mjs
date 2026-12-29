import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { documentationFiles } from '../scripts/lib/documentation.mjs'

const build = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'plugin-docs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, contents) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
  }
  const marketplace = (file, plugins) => write(file, JSON.stringify({ plugins }))
  return { root, write, marketplace }
}

test('documentation lists both marketplaces and includes the guide and matching source assets', (t) => {
  const { root, write, marketplace } = fixture(t)
  marketplace('.claude-plugin/marketplace.json', [{ name: 'example', description: 'Claude description' }])
  marketplace('.github/plugin/marketplace.json', [
    { name: 'second', description: 'Other description' },
    { name: 'example', description: 'Copilot description' },
  ])
  write('shared/plugin-docs/example.md', '# example\n\n> 日本語の概要です。\n\n## 使い方\n\nAn example.\n')
  write('shared/plugin-docs/second.md', '# second\n\n> 二番目の説明。\n\nAnother guide.\n')
  const assets = [{
    sourceFile: 'shared/skills/example/SKILL.md',
    data: { targets: ['copilot'], harness: { copilot: { plugin: 'example' } } },
  }]
  const files = documentationFiles(root, assets)
  assert.deepEqual(files.map((file) => file.path), [
    'docs/plugins/example.md', 'docs/plugins/second.md', 'docs/plugins/README.md',
  ])
  assert.deepEqual(files, documentationFiles(root, assets))
  assert.match(files[0].contents, /Claude description/)
  assert.match(files[0].contents, /Copilot description/)
  assert.match(files[0].contents, /## 使い方\n\nAn example/)
  assert.match(files[0].contents, /\]\(\.\.\/\.\.\/shared\/skills\/example\/SKILL\.md\)/)
  assert.doesNotMatch(files[1].contents, /shared\/skills\/example/)
  assert.match(files[2].contents, /\[`example`\]\(example\.md\)/)
  assert.match(files[2].contents, /\| \[`example`\]\(example\.md\).*日本語の概要です。 \|/)
  assert.doesNotMatch(files[2].contents, /Claude description|Copilot description/)
})

test('documentation rejects missing or mismatched guides', (t) => {
  const { root, write, marketplace } = fixture(t)
  marketplace('.claude-plugin/marketplace.json', [])
  marketplace('.github/plugin/marketplace.json', [{ name: 'example', description: 'Description' }])
  assert.throws(() => documentationFiles(root, []), /ENOENT/)
  write('shared/plugin-docs/example.md', '# wrong\n\nText\n')
  assert.throws(() => documentationFiles(root, []), /expected heading # example/)
  write('shared/plugin-docs/example.md', '# example\n\nNo summary.\n')
  assert.throws(() => documentationFiles(root, []), /expected a one-line summary blockquote/)
})

test('marketplace and plugin manifest descriptions are Japanese', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const hasJapanese = (text) => /[\u3040-\u30ff\u3400-\u9fff]/.test(text)
  for (const file of ['.claude-plugin/marketplace.json', '.github/plugin/marketplace.json']) {
    const marketplace = JSON.parse(readFileSync(join(root, file), 'utf8'))
    assert.ok(hasJapanese(marketplace.metadata.description), `${file} metadata`)
    for (const entry of marketplace.plugins)
      assert.ok(hasJapanese(entry.description), `${file}: ${entry.name}`)
  }
  for (const name of ['change-guide', 'code-review', 'direction-check', 'independent-review', 'm365', 'session-export']) {
    const manifest = JSON.parse(readFileSync(join(root, 'copilot-plugins', name, 'plugin.json'), 'utf8'))
    assert.ok(hasJapanese(manifest.description), `copilot-plugins/${name}/plugin.json`)
  }
})

test('build check detects stale and orphaned generated documentation', (t) => {
  const { root, write, marketplace } = fixture(t)
  marketplace('.claude-plugin/marketplace.json', [])
  marketplace('.github/plugin/marketplace.json', [{ name: 'example', description: 'Description' }])
  write('shared/plugin-docs/example.md', '# example\n\n> Japanese summary.\n\nUsage.\n')
  const run = (...args) => spawnSync(process.execPath, [build, ...args], {
    env: { ...process.env, TOOLKIT_ROOT: root }, encoding: 'utf8',
  })
  assert.equal(run().status, 0)
  assert.equal(run('--check').status, 0)
  write('shared/plugin-docs/example.md', '# example\n\n> Japanese summary.\n\nUpdated usage.\n')
  assert.match(run('--check').stderr, /stale\s+docs\/plugins\/example\.md/)
  assert.equal(run().status, 0)
  assert.match(readFileSync(join(root, 'docs/plugins/example.md'), 'utf8'), /Updated usage/)
  write('docs/plugins/orphan.md', 'orphan')
  assert.match(run('--check').stderr, /orphaned\s+docs\/plugins\/orphan\.md/)
})

test('build and check accept CRLF checkout text while checking copied files byte for byte', (t) => {
  const { root, write, marketplace } = fixture(t)
  marketplace('.claude-plugin/marketplace.json', [])
  marketplace('.github/plugin/marketplace.json', [{ name: 'example', description: 'Description' }])
  write('copilot-plugins/example/plugin.json', '{}')
  write('shared/plugin-docs/example.md', '# example\r\n\r\n> 日本語の概要。\r\n\r\nUsage.\r\n')
  write('shared/agents/example.md', '---\r\nname: example\r\ndescription: Example\r\ntargets: [copilot]\r\nharness:\r\n  copilot:\r\n    plugin: example\r\n---\r\n\r\nInstructions.\r\n')
  write('shared/extensions/example/EXTENSION.md', '---\r\nname: example\r\ndescription: Example\r\ntargets: [copilot]\r\nharness:\r\n  copilot:\r\n    plugin: example\r\n---\r\n\r\nNotes.\r\n')
  write('shared/extensions/example/extension.mjs', 'line one\r\nline two\r\n')
  const run = (...args) => spawnSync(process.execPath, [build, ...args], {
    env: { ...process.env, TOOLKIT_ROOT: root }, encoding: 'utf8',
  })
  assert.equal(run().status, 0)
  for (const path of ['docs/plugins/example.md', 'docs/plugins/README.md', 'copilot-plugins/example/agents/example.agent.md']) {
    const contents = readFileSync(join(root, path), 'utf8').replaceAll('\n', '\r\n')
    write(path, contents)
  }
  assert.equal(run('--check').status, 0)
  assert.equal(run().status, 0)
  assert.match(readFileSync(join(root, 'docs/plugins/example.md'), 'utf8'), /\r\n/)
  assert.equal(run('--check').status, 0)
  write('copilot-plugins/example/extensions/example/extension.mjs', 'line one\nline two\n')
  assert.match(run('--check').stderr, /stale\s+copilot-plugins\/example\/extensions\/example\/extension\.mjs/)
})
