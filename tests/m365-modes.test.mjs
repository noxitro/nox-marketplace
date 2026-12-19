// The m365 screen's modes and what goes with a question on its own: the conversation and the
// changes in the working folder (git diff). Also what happens when the window asks for a person.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { collectDiff, diffBlock, splitDiff } from '../shared/extensions/m365/lib/diff.mjs'
import { DriverError } from '../shared/extensions/m365/lib/driver.mjs'
import { createEngine } from '../shared/extensions/m365/lib/engine.mjs'
import { BUILTIN_DEFAULT, BUILTIN_MODES } from '../shared/extensions/m365/lib/modes.mjs'
import { loadConfig } from '../shared/extensions/m365/lib/options.mjs'
import { loadProfiles } from '../shared/extensions/m365/lib/profiles.mjs'

const user = (id, content) => ({ id, type: 'user.message', data: { content } })
const assistant = (id, content) => ({ id, type: 'assistant.message', data: { content } })

/** A window that answers every question with "こたえ"; `extra` may answer instead. */
function simpleWindow(extra = () => undefined) {
  const requests = []
  const sent = []
  const call = async (request) => {
    requests.push(request)
    const replaced = await extra(request)
    if (replaced) return replaced
    if (request.action === 'send') sent.push(request.prompt)
    if (request.action === 'snapshot') return { ok: true, text: sent.map((p) => `${p}\nこたえ`).join('\n'), generating: false }
    return { ok: true, newChat: true }
  }
  return { call, requests, sent }
}

const DIFF = {
  available: true,
  root: '/repo',
  files: [{ path: 'src/a.js', chars: 40, cut: false, untracked: false }],
  text: 'diff --git a/src/a.js b/src/a.js\n+const changed = 1',
  chars: 40,
  totalChars: 40,
  truncated: false,
  omitted: [],
  held: [],
}

function engineFor(call, { events = [user('u1', '設計を決めた'), assistant('a1', '実装しました')], diff = DIFF, env = {} } = {}) {
  let now = 0
  const asked = []
  const engine = createEngine({
    session: { getEvents: async () => events, log: async () => {} },
    call,
    config: loadConfig({ M365_COPILOT_IDLE_SEC: '0', ...env }),
    env: { COPILOT_HOME: '/nowhere-home' },
    cwd: '/nowhere',
    clock: { now: () => now, sleep: async (ms) => void (now += ms) },
    collectDiff: async (cwd, options) => (asked.push({ cwd, ...options }), diff),
  })
  return { engine, asked }
}

// ----------------------------------------------------------------------------------- modes

test('without m365.json the modes are review, question and summary, with question the default', () => {
  const loaded = loadProfiles([], undefined, { builtins: BUILTIN_MODES, builtinDefault: BUILTIN_DEFAULT })
  assert.deepEqual(Object.keys(loaded.profiles), ['レビュー', '質問', '要約'])
  assert.equal(loaded.defaultProfile, '質問')
  assert.deepEqual(loaded.problems, [])
  // A file's profile of the same name replaces the built-in one, and its default wins.
  const file = JSON.stringify({ defaultProfile: 'レビュー', profiles: { レビュー: { instructions: '独自' } } })
  const mixed = loadProfiles(['m365.json'], () => file, { builtins: BUILTIN_MODES, builtinDefault: BUILTIN_DEFAULT })
  assert.equal(mixed.profiles['レビュー'].instructions, '独自')
  assert.equal(mixed.origins['レビュー'].origin, 'user')
  assert.equal(mixed.defaultProfile, 'レビュー')
  // The new keys are checked like the others.
  const bad = loadProfiles(['m365.json'], () => JSON.stringify({ profiles: { x: { attach: { diff: 'yes', other: 1 }, question: 3 } } }))
  assert.equal(bad.problems.length, 3, bad.problems.join('\n'))
})

test('review with an empty box asks for a review, with its instruction, the conversation and the changes', async () => {
  const w = simpleWindow()
  const { engine, asked } = engineFor(w.call)
  const { done } = engine.ask({ question: '', profile: 'レビュー' })
  const entry = await done
  assert.equal(entry.stage, 'done', entry.error)
  assert.equal(entry.question, 'この変更をレビューしてください。')
  const prompt = w.sent[0]
  assert.match(prompt, /指示\(レビュー\):\nあなたはコードレビューの担当です/)
  assert.match(prompt, /設計を決めた/)
  assert.match(prompt, /作業フォルダの変更\(git diff/)
  assert.match(prompt, /\+const changed = 1/)
  assert.ok(prompt.endsWith('質問:\nこの変更をレビューしてください。'))
  // The diff was read from the session's folder, within its limit.
  assert.deepEqual(asked, [{ cwd: '/nowhere', maxChars: 20000 }])
  assert.equal(entry.attach.diff.files, 1)
  assert.equal(entry.attach.history.turns, 2)
})

test('the changes can be taken off, and are never read without instructions', async () => {
  const off = simpleWindow()
  const a = engineFor(off.call)
  assert.equal((await a.engine.ask({ question: 'q', profile: 'レビュー', diff: false }).done).stage, 'done')
  assert.doesNotMatch(off.sent[0], /作業フォルダの変更\(git diff。/)
  assert.equal(a.asked.length, 0, 'git is not even run')

  const plain = simpleWindow()
  const b = engineFor(plain.call)
  assert.equal((await b.engine.ask({ question: 'q', plain: true, diff: true }).done).stage, 'done')
  assert.doesNotMatch(plain.sent[0], /作業フォルダの変更\(git diff。/)
  assert.equal(b.asked.length, 0)
  // Without instructions an empty box has nothing to ask.
  assert.throws(() => b.engine.ask({ question: '', plain: true }), /質問を入力/)

  // "none" has no question of its own either: the question fails before anything is sent.
  const none = simpleWindow()
  const c = engineFor(none.call)
  const entry = await c.engine.ask({ question: '', profile: '' }).done
  assert.equal(entry.stage, 'failed')
  assert.match(entry.error, /質問を入力/)
  assert.equal(none.sent.length, 0)
})

test('the screen is told how much goes with the question, and whether it was cut', async () => {
  const cut = { ...DIFF, truncated: true, totalChars: 90000, omitted: ['b.js'], held: ['.env'] }
  const { engine } = engineFor(simpleWindow().call, { diff: cut })
  const info = await engine.attachments({ question: '', profile: 'レビュー' })
  assert.equal(info.problem, '')
  assert.equal(info.question, 'この変更をレビューしてください。')
  assert.deepEqual(info.diff, { on: true, available: true, files: 1, chars: 40, totalChars: 90000, truncated: true, omitted: 1, held: ['.env'] })
  assert.equal(info.history.on, true)
  assert.equal(info.history.turns, 2)
  assert.ok(info.chars > 0)
  const none = await engine.attachments({ question: 'q', profile: 'レビュー', context: 'none', diff: false })
  assert.equal(none.history.on, false)
  assert.deepEqual(none.diff, { on: false })
  // Shown before a question is written, also in a mode with no question of its own.
  const empty = await engine.attachments({ question: '', profile: '質問' })
  assert.equal(empty.problem, '')
  assert.equal(empty.diff.files, 1)
  // A question that cannot go says why, without failing the request.
  const bad = await engine.attachments({ question: 'q', profile: 'nope' })
  assert.match(bad.problem, /nope/)
})

// --------------------------------------------------------------------------------- git diff

test('git diff output is split per file, and cut to fit with what was left out named', async () => {
  const one = (name, body) => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}\n`
  assert.deepEqual(
    splitDiff(one('a.js', '+x') + one('b c.js', '+y')).map((s) => s.path),
    ['a.js', 'b c.js']
  )
  const long = '+' + 'z'.repeat(3000)
  const git = async (args) => {
    if (args.includes('--show-toplevel')) return '/repo\n'
    if (args.includes('--verify')) return 'abc\n'
    if (args.includes('diff')) return one('small.js', '+s') + one('big.js', long) + one('later.js', '+l') + one('.env', '+SECRET=1')
    if (args.includes('ls-files')) return 'new.txt\0bin.dat\0keys/id_rsa\0'
    throw new Error(args.join(' '))
  }
  const files = { '/repo/new.txt': Buffer.from('新しい\r\nファイル\n'), '/repo/bin.dat': Buffer.from([1, 0, 2]) }
  const read = async (p) => files[p.split('\\').join('/')]
  const size = async (p) => files[p.split('\\').join('/')].length
  const d = await collectDiff('/repo/sub', { maxChars: 1000, git, read, size })
  assert.equal(d.available, true)
  assert.deepEqual(d.files.map((f) => [f.path, f.cut]), [
    ['small.js', false],
    ['big.js', true],
  ])
  assert.ok(d.chars <= 1000, String(d.chars))
  assert.equal(d.truncated, true)
  assert.deepEqual(d.omitted, ['later.js', 'new.txt', 'bin.dat(テキストでないため中身は省略)'])
  assert.deepEqual(d.held, ['.env', 'keys/id_rsa'])
  assert.doesNotMatch(d.text, /SECRET/)
  const block = diffBlock(d)
  assert.match(block, /切り詰めています/)
  assert.match(block, /機密を含みうるため載せていないファイル: \.env、keys\/id_rsa/)

  // With room, an untracked text file goes as a new file, its line ends made plain.
  const roomy = await collectDiff('/repo', { maxChars: 100000, git, read, size })
  assert.equal(roomy.truncated, false)
  assert.match(roomy.text, /\+\+\+ b\/new\.txt\n@@ -0,0 \+1,2 @@\n\+新しい\n\+ファイル/)
  assert.ok(roomy.files.find((f) => f.path === 'new.txt').untracked)

  // Not a repository: nothing, with the reason.
  const none = await collectDiff('/x', { maxChars: 100, git: async () => Promise.reject(new Error('not a git repository')) })
  assert.deepEqual(none, { available: false, reason: '作業フォルダが git のリポジトリではありません' })
  assert.equal(diffBlock(none), '')
})

test('a fence in the changes cannot close the block around them', () => {
  const d = { available: true, files: [{ path: 'a.md' }], text: '+```js\n+x\n+````', chars: 1, totalChars: 1, truncated: false, omitted: [], held: [] }
  assert.match(diffBlock(d), /^`````diff$/m)
})

test('collectDiff reads a real repository: changes since the last commit and new files, not ignored ones', async (t) => {
  let git
  try {
    git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    git(['--version'])
  } catch {
    t.skip('git is not available')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'm365-diff-'))
  try {
    git(['init', '-q'], dir)
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], dir)
    writeFileSync(join(dir, 'kept.txt'), 'one\n')
    git(['add', 'kept.txt'], dir)
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'add'], dir)
    writeFileSync(join(dir, 'kept.txt'), 'one\ntwo\n')
    writeFileSync(join(dir, 'fresh.txt'), 'new\n')
    writeFileSync(join(dir, '.gitignore'), 'ignored.txt\n')
    writeFileSync(join(dir, 'ignored.txt'), 'no\n')
    writeFileSync(join(dir, '.env'), 'TOKEN=x\n')
    const d = await collectDiff(dir, { maxChars: 10000 })
    assert.equal(d.available, true)
    assert.deepEqual(d.files.map((f) => f.path).sort(), ['.gitignore', 'fresh.txt', 'kept.txt'])
    assert.match(d.text, /^\+two$/m)
    assert.doesNotMatch(d.text, /b\/ignored\.txt|TOKEN/)
    assert.deepEqual(d.held, ['.env'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------- a person is asked for

test('a check for a person or a dialog in the window stops the send; nothing answers it', async () => {
  for (const [code, message, expected] of [
    ['human_check', 'The Microsoft 365 Copilot window asks to confirm that a person is there (私はロボットではありません). Nothing was sent.', /人の操作を確かめる画面が出ています.私はロボットではありません.。送信を止めました。この拡張は、この確認に答えたり通したりしません/],
    ['dialog_open', 'A dialog is open in the Microsoft 365 Copilot window (サインイン). Answer it in the app, then try again. Nothing was sent.', /ダイアログが開いています.サインイン.。送信を止めました/],
  ]) {
    const w = simpleWindow((request) => {
      if (request.action === 'send') throw new DriverError(code, message)
    })
    const { engine } = engineFor(w.call)
    const entry = await engine.ask({ question: 'q', profile: '質問' }).done
    assert.equal(entry.stage, 'failed')
    assert.match(entry.error, expected)
    assert.equal(w.sent.length, 0)
  }
})

test('a check for a person that shows up while the reply is awaited ends the wait', async () => {
  let looks = 0
  const w = simpleWindow((request) => {
    if (request.action === 'snapshot' && request.restore === false && ++looks >= 2) return { ok: true, text: '', generating: false, blocked: 'CAPTCHA' }
  })
  const { engine } = engineFor(w.call)
  const entry = await engine.ask({ question: 'q', profile: '質問' }).done
  assert.equal(entry.stage, 'failed')
  assert.match(entry.error, /人の操作を確かめる画面が出たため、返答の読み取りをやめました.CAPTCHA.。.*質問は送信済みです/)
  // Nothing was pressed after it was seen.
  assert.equal(w.requests.filter((r) => r.action === 'snapshot' && r.restore === false).length, 2)
})

test('the driver is told what a check for a person looks like, and it can be turned off', () => {
  assert.match(loadConfig({}).patterns.block, /ロボットではありません/)
  assert.ok(new RegExp(loadConfig({}).patterns.block).test("I'm not a robot"))
  assert.equal(loadConfig({ M365_COPILOT_BLOCK: 'off' }).patterns.block, '')
  assert.equal(loadConfig({ M365_COPILOT_BLOCK: '確認' }).patterns.block, '確認')
  assert.equal(loadConfig({ M365_COPILOT_DIFF_MAX_CHARS: '5000' }).diffBudget, 5000)
})
