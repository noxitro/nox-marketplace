// The m365 screen's modes and what goes with a question on its own: the conversation and the
// changes in the working folder (git diff). Also what happens when the window asks for a person.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { collectDiff, diffBlock, nameList, runGit, splitDiff } from '../shared/extensions/m365/lib/diff.mjs'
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
  assert.deepEqual(info.diff, { on: true, available: true, files: 1, chars: 40, totalChars: 90000, atLeast: false, truncated: true, omitted: 1, held: ['.env'] })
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
  const look = async (root, p) => {
    const bytes = files[`${root}/${p}`]
    if (!bytes) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { kind: 'file', size: bytes.length, real: p }
  }
  const d = await collectDiff('/repo/sub', { maxChars: 1000, git, read, look })
  assert.equal(d.available, true)
  assert.deepEqual(d.files.map((f) => [f.path, f.cut]), [
    ['small.js', false],
    ['big.js', true],
  ])
  assert.ok(d.chars <= 1000, String(d.chars))
  assert.equal(d.truncated, true)
  assert.deepEqual(d.omitted, ['later.js', 'new.txt', 'bin.dat'])
  assert.deepEqual(d.held, ['.env', 'keys/id_rsa'])
  assert.doesNotMatch(d.text, /SECRET/)
  const block = diffBlock(d)
  assert.match(block, /切り詰めています/)
  assert.match(block, /機密を含みうるため載せていないファイル: \.env、keys\/id_rsa/)

  // With room, an untracked text file goes as a new file, its line ends made plain.
  const roomy = await collectDiff('/repo', { maxChars: 100000, git, read, look })
  assert.equal(roomy.truncated, false)
  assert.match(roomy.text, /\+\+\+ b\/new\.txt\n@@ -0,0 \+1,2 @@\n\+新しい\n\+ファイル/)
  assert.ok(roomy.files.find((f) => f.path === 'new.txt').untracked)
  assert.deepEqual(roomy.omitted, ['bin.dat(テキストとして読めないため中身は省略)'])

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

/** A repository with one commit of `files`, and `run` in it; removed afterwards. */
async function inRepo(t, files, run) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const dir = mkdtempSync(join(tmpdir(), 'm365-repo-'))
  const put = (path, text) => {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const commit = () => {
    git('add', '-A', '-f')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x')
  }
  try {
    try {
      git('init', '-q')
    } catch {
      return t.skip('git is not available')
    }
    git('config', 'core.autocrlf', 'false')
    for (const [path, text] of Object.entries(files)) put(path, text)
    commit()
    await run({ dir, git, put, commit, diff: (options) => collectDiff(dir, { maxChars: 20000, ...options }) })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

const LINES = Array.from({ length: 12 }, (_, i) => `NAME${i}=value${i}`).join('\n')

test('a file held back by its name stays back whatever its path and the git configuration look like', async (t) => {
  const secrets = ['.env', 'my app/.env', '設定/.env', 'dir\'s "x"/id_rsa'.replaceAll('"', process.platform === 'win32' ? '' : '"')]
  const files = { 'plain file.txt': 'one\n', ...Object.fromEntries(secrets.map((p) => [p, 'A=1\n'])) }
  for (const config of [[], ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['core.quotepath', 'true'], ['diff.srcPrefix', 'x/']]) {
    await inRepo(t, files, async ({ git, put, diff }) => {
      if (config.length) git('config', ...config)
      for (const path of secrets) put(path, 'A=1\nTOKEN=dummy\n')
      put('plain file.txt', 'one\ntwo\n')
      const d = await diff()
      assert.equal(d.available, true, d.reason)
      assert.doesNotMatch(diffBlock(d), /TOKEN/, config.join('='))
      assert.deepEqual([...d.held].sort(), [...secrets].sort(), config.join('='))
      assert.deepEqual(d.files.map((f) => f.path), ['plain file.txt'], config.join('='))
    })
  }
})

test('a file held back by its name stays back when it is renamed, either way', async (t) => {
  await inRepo(t, { '.env': LINES, 'my app/.env': LINES.replaceAll('value', 'other'), 'settings.txt': LINES.replaceAll('NAME', 'KEY') }, async ({ dir, git, put, diff }) => {
    renameSync(join(dir, '.env'), join(dir, 'config.txt'))
    put('config.txt', `${LINES}\nTOKEN=dummy`)
    renameSync(join(dir, 'my app/.env'), join(dir, 'my app/old env.txt'))
    put('my app/old env.txt', `${LINES.replaceAll('value', 'other')}\nTOKEN=dummy`)
    renameSync(join(dir, 'settings.txt'), join(dir, '.env.local'))
    put('.env.local', `${LINES.replaceAll('NAME', 'KEY')}\nTOKEN=dummy`)
    git('add', '-A', '-f')
    const d = await diff()
    assert.doesNotMatch(diffBlock(d), /TOKEN|NAME1=/)
    assert.deepEqual([...d.held].sort(), ['.env → config.txt', 'my app/.env → my app/old env.txt', 'settings.txt → .env.local'])
    assert.deepEqual(d.files, [])
  })
})

test('a file held back by its name stays back when git does not see the rename', async (t) => {
  // Not staged: git reports a deleted file and a new one.
  await inRepo(t, { '.env': `${LINES}\nTOKEN=dummy\n`, 'other.txt': 'one\n' }, async ({ dir, put, diff }) => {
    renameSync(join(dir, '.env'), join(dir, 'config.txt'))
    put('new.txt', 'nothing of it\n')
    const d = await diff()
    assert.doesNotMatch(diffBlock(d), /TOKEN|NAME1=/)
    assert.deepEqual(d.held, ['.env', 'config.txt(.env と同じ行を含む)'])
    assert.deepEqual(d.files.map((f) => f.path), ['new.txt'])
  })
  // Staged, with too little left the same to count as a rename; and with a limit that turns the search off.
  await inRepo(t, { '.env': 'TOKEN=dummy\n', 'b.txt': `${LINES.replaceAll('NAME', 'B')}\n`, 'c.txt': `${LINES.replaceAll('NAME', 'C')}\n` }, async ({ dir, git, put, diff }) => {
    git('config', 'diff.renameLimit', '1')
    renameSync(join(dir, '.env'), join(dir, 'config.txt'))
    put('config.txt', 'TOKEN=dummy\na new line that is a good deal longer than that\n')
    for (const name of ['b', 'c']) {
      renameSync(join(dir, `${name}.txt`), join(dir, `${name}2.txt`))
      put(`${name}2.txt`, `${LINES.replaceAll('NAME', name.toUpperCase())}\nmore\n`)
    }
    git('add', '-A', '-f')
    const d = await diff()
    assert.doesNotMatch(diffBlock(d), /TOKEN/)
    assert.deepEqual(d.held, ['.env', 'config.txt(.env と同じ行を含む)'])
    assert.ok(d.files.some((f) => f.path === 'b2.txt'))
  })
})

test('what a vanished file held is recognised wherever it went', async (t) => {
  const env = `${LINES}\nTOKEN=dummy\n`
  // Renamed to an example without the value; the value moved to a changed and to a new file.
  await inRepo(t, { '.env': env, 'app.ini': 'a=b\n' }, async ({ dir, git, put, diff }) => {
    git('mv', '.env', '.env.example')
    put('.env.example', env.replace('dummy', 'xxx'))
    put('app.ini', 'a=b\nTOKEN=dummy\n')
    git('add', '-A', '-f')
    put('settings.txt', env)
    const d = await diff()
    assert.doesNotMatch(diffBlock(d), /TOKEN/)
    assert.deepEqual(d.held, ['.env → .env.example', 'app.ini(.env と同じ行を含む)', 'settings.txt(.env と同じ行を含む)'])
  })
  // Renamed as it was, and copied.
  await inRepo(t, { '.env': env }, async ({ git, put, diff }) => {
    git('mv', '.env', 'config.txt')
    put('config.bak.txt', env)
    assert.doesNotMatch(diffBlock(await diff()), /TOKEN/)
  })
  // Binary to git; and staged but never committed.
  await inRepo(t, { '.gitattributes': '*.pem binary\n', 'certs/server.pem': 'BEGIN\nTOKENdummydummy\n' }, async ({ dir, git, put, diff }) => {
    renameSync(join(dir, 'certs/server.pem'), join(dir, 'certs/server.txt'))
    put('.env', env)
    git('add', '-f', '.env')
    renameSync(join(dir, '.env'), join(dir, 'config.txt'))
    const d = await diff()
    assert.doesNotMatch(diffBlock(d), /TOKEN/)
    assert.deepEqual(d.files, [])
  })
})

test('a file is not held back for lines any configuration file has', async (t) => {
  const secret = 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: app\ntype: Opaque\nstringData:\n  password: dummy-value\ntest:\n  port: 5432\n  debug: true\n# settings of the app\n'
  await inRepo(t, { 'k8s/secrets.yaml': secret, 'ci.yml': 'jobs:\n' }, async ({ dir, put, diff }) => {
    rmSync(join(dir, 'k8s/secrets.yaml'))
    put('ci.yml', 'jobs:\n  test:\n    debug: true\n')
    put('k8s/service.yaml', 'apiVersion: v1\nkind: Service\nmetadata:\n  name: app\nspec:\n  port: 5432\n# settings of the app\n')
    put('k8s/other.yaml', 'metadata:\n  x: "1"\n  password: dummy-value\n')
    const d = await diff()
    assert.deepEqual(d.files.map((f) => f.path), ['ci.yml', 'k8s/service.yaml'])
    assert.deepEqual(d.held, ['k8s/secrets.yaml', 'k8s/other.yaml(k8s/secrets.yaml と同じ行を含む)'])
  })
})

test('the headers of a diff give both names, and an unreadable one keeps the file back', async () => {
  const names = (text) => splitDiff(text).map((s) => [s.oldPath, s.path])
  assert.deepEqual(names('diff --git a/a b b/a b\nindex 1..2 100644\nBinary files a/a b and b/a b differ\n'), [['a b', 'a b']])
  assert.deepEqual(names('diff --git "a/\\350\\250\\255.txt" "b/\\350\\250\\255.txt"\nold mode 100644\nnew mode 100755\n'), [['設.txt', '設.txt']])
  assert.deepEqual(names('diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n'), [['x', 'x']])
  // Quoted, and with the tab that follows a name with a space in it.
  assert.deepEqual(names('diff --git "a/d \\"x\\"/id_rsa" "b/d \\"x\\"/id_rsa"\n--- "a/d \\"x\\"/id_rsa"\t\n+++ "b/d \\"x\\"/id_rsa"\t\n@@ -1 +1 @@\n'), [['d "x"/id_rsa', 'd "x"/id_rsa']])
  assert.deepEqual(names('diff --git "a/x "b/x\n--- "a/x\n+++ "b/x\n@@ -1 +1 @@\n'), [[null, null]])
  // Lines of the content that look like headers are not read as such.
  assert.deepEqual(names('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- a/.env\n+++ b/y\n'), [['x', 'x']])
  const git = async (args) => (args.includes('diff') ? 'diff --git x y\n--- x\n+++ y\n@@ -1 +1 @@\n+TOKEN=dummy\n' : args.includes('ls-files') ? '' : '/repo\n')
  const d = await collectDiff('/repo', { maxChars: 1000, git })
  assert.doesNotMatch(diffBlock(d), /TOKEN/)
  assert.deepEqual(d.held, ['(名前を読み取れないファイル)'])
})

test('links among the new files are named, not followed', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'm365-outside-'))
  try {
    writeFileSync(join(outside, 'note.txt'), 'OUTSIDE\n')
    await inRepo(t, { 'a.txt': 'a\n', 'kept/note.txt': 'kept\n' }, async ({ dir, put, diff }) => {
      // A junction needs no rights on Windows; elsewhere it is an ordinary link to a folder.
      symlinkSync(outside, join(dir, 'linked'), 'junction')
      let fileLink = true
      try {
        symlinkSync(join(outside, 'note.txt'), join(dir, 'link.txt'), 'file')
      } catch {
        fileLink = false // not allowed on this machine
      }
      put('inside.txt', 'INSIDE\n')
      const d = await diff()
      const block = diffBlock(d)
      assert.doesNotMatch(block, /OUTSIDE/)
      assert.match(block, /\+INSIDE/)
      assert.ok(d.omitted.some((n) => n.startsWith('linked')), d.omitted.join())
      // A committed folder replaced by a link: git may read through it.
      rmSync(join(dir, 'kept'), { recursive: true })
      symlinkSync(outside, join(dir, 'kept'), 'junction')
      assert.doesNotMatch(diffBlock(await diff()), /OUTSIDE/)
      if (fileLink) assert.ok(d.omitted.includes('link.txt(リンクのため中身は省略)'), d.omitted.join())
    })
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

test('thousands of new files do not swell the prompt, and are not all read', async () => {
  const many = Array.from({ length: 5000 }, (_, i) => `gen/file-${i}.txt`)
  const git = async (args) => (args.includes('ls-files') ? `${many.join('\0')}\0` : args.includes('diff') ? '' : '/repo\n')
  let reads = 0
  const d = await collectDiff('/repo', {
    maxChars: 2000,
    git,
    look: async (root, path) => ({ kind: 'file', size: 10, real: path }),
    read: async () => (reads++, Buffer.from('x'.repeat(200))),
  })
  assert.ok(reads < 20, String(reads))
  assert.equal(d.atLeast, true)
  assert.equal(d.files.length + d.omitted.length, 5000)
  const block = diffBlock(d)
  assert.ok([...block].length < 2000 + 30 * 20 + 400, String(block.length))
  assert.match(block, /全体 \d+ 文字以上のうち/)
  assert.match(block, new RegExp(`、ほか ${d.omitted.length - 30} ファイル`))
  assert.equal(nameList(['a', 'b']), 'a、b')
})

test('reading the changes says why it could not, shows submodules, and leaves the index alone', async (t) => {
  const missing = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
  const fail = (error, cwd = tmpdir()) => collectDiff(cwd, { maxChars: 100, git: async () => Promise.reject(error) }).then((d) => d.reason)
  assert.match(await fail(missing), /git が見つかりません/)
  assert.match(await fail(missing, join(tmpdir(), 'no-such-folder-m365')), /作業フォルダが見つかりません/)
  assert.match(await fail(new Error("Command failed: git rev-parse\nfatal: detected dubious ownership in repository at 'x'\n")), /git で変更を読めませんでした: fatal: detected dubious/)

  await inRepo(t, { 'a.txt': 'a\n' }, async ({ dir, git, diff }) => {
    git('config', 'diff.submodule', 'log')
    const head = git('rev-parse', 'HEAD').trim()
    mkdirSync(join(dir, 'sub'))
    git('update-index', '--add', '--cacheinfo', `160000,${head},sub`)
    const d = await diff()
    assert.match(d.text, new RegExp(`\\+Subproject commit ${head}`))
    // Touched, not changed: git would like to note that in the index.
    utimesSync(join(dir, 'a.txt'), new Date(2020, 1, 1), new Date(2020, 1, 1))
    const index = join(dir, '.git', 'index')
    const before = [readFileSync(index).toString('hex'), statSync(index).mtimeMs]
    const again = await diff()
    assert.deepEqual([readFileSync(index).toString('hex'), statSync(index).mtimeMs], before)
    assert.deepEqual(again.files.map((f) => f.path), ['sub'])
    assert.equal((await runGit(['rev-parse', 'HEAD'], dir)).trim(), head)
  })
})

// --------------------------------------------------------------- what goes, and comes back

test('a question that fails can be put back as it was typed', async () => {
  const w = simpleWindow((request) => {
    if (request.action === 'send') throw new DriverError('dialog_open', 'x (y).')
  })
  const base = mkdtempSync(join(tmpdir(), 'm365-typed-'))
  try {
    writeFileSync(join(base, 'a.md'), 'text\n')
    const events = [{ id: 's', type: 'session.start', data: { context: { cwd: base, gitRoot: base } } }]
    const { engine } = engineFor(w.call, { events })
    const entry = await engine.ask({ question: '@a.md を要約して', newChat: true }).done
    assert.equal(entry.stage, 'failed')
    assert.equal(entry.question, 'a.md を要約して')
    assert.equal(entry.typed, '@a.md を要約して')
    assert.equal(entry.wantedNewChat, true)
    // The first question starts a new chat by itself; that was not asked for.
    assert.equal((await engine.ask({ question: 'q' }).done).wantedNewChat, false)
    // While it is written, a mistyped path is reported beside what goes.
    const info = await engine.attachments({ question: '@b.md を要約して' })
    assert.match(info.problem, /b\.md/)
    assert.equal(info.diff.files, 1)
    assert.ok(info.history)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('the whole conversation goes the first time it goes, also after a question without it', async () => {
  const events = [user('u1', '設計を決めた'), assistant('a1', '実装しました')]
  const w = simpleWindow()
  const { engine } = engineFor(w.call, { events })
  await engine.ask({ question: 'q1', context: 'none' }).done
  assert.equal((await engine.attachments({ question: 'q2' })).history.mode, 'full')
  await engine.ask({ question: 'q2' }).done
  assert.doesNotMatch(w.sent[0], /設計を決めた/)
  assert.match(w.sent[1], /設計を決めた/)
  assert.doesNotMatch(w.sent[1], /前回の質問のあとに/)
  events.push(user('u2', '続きの話'))
  await engine.ask({ question: 'q3' }).done
  assert.match(w.sent[2], /前回の質問のあとに[^]*続きの話/)
  assert.doesNotMatch(w.sent[2], /設計を決めた/)
})

test('another window in place of the last one gets the whole conversation, also after a new chat that could not be opened', async () => {
  const events = [user('u1', '設計を決めた')]
  let hwnd = 1
  let opens = true
  const w = simpleWindow((request) => (request.action === 'newchat' ? { ok: true, hwnd, newChat: opens } : request.action === 'snapshot' ? undefined : (request.action === 'send' && w.sent.push(request.prompt), { ok: true, hwnd })))
  const { engine } = engineFor(w.call, { events })
  assert.equal((await engine.ask({ question: 'q1' }).done).stage, 'done')
  hwnd = 2
  opens = false
  assert.equal((await engine.ask({ question: 'q2', newChat: true, context: 'none' }).done).stage, 'done')
  events.push(user('u2', '続きの話'))
  assert.equal((await engine.ask({ question: 'q3' }).done).stage, 'done')
  assert.match(w.sent[2], /設計を決めた[^]*続きの話/)
})

test('the conversation can be put back in a mode that leaves it out', async () => {
  const base = mkdtempSync(join(tmpdir(), 'm365-none-'))
  try {
    mkdirSync(join(base, '.github'))
    writeFileSync(join(base, '.github', 'm365.json'), JSON.stringify({ profiles: { alone: { instructions: 'x', context: { mode: 'none' } } } }))
    const events = [{ id: 's', type: 'session.start', data: { context: { cwd: base, gitRoot: base } } }, user('u1', '設計を決めた')]
    const { engine } = engineFor(simpleWindow().call, { events })
    const on = async (extra) => (await engine.attachments({ question: 'q', profile: 'alone', ...extra })).history.on
    assert.equal(await on({}), false)
    assert.equal(await on({ history: true }), true)
    assert.equal(await on({ history: true, context: 'none' }), false)
    assert.equal(await on({ context: 'full' }), true)
    // Without instructions the changes cannot go, so there is nothing to choose.
    assert.deepEqual((await engine.attachments({ question: 'q', plain: true, diff: true })).diff, { on: false, fixed: true })
  } finally {
    rmSync(base, { recursive: true, force: true })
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
