// The m365 screen: the requests it sends, the server behind it, the /m365 command that opens
// it, and the wait for the user to pause before the window is brought to the front.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { listTextFiles } from '../shared/extensions/m365/lib/attachments.mjs'
import { CANVAS_ID, createOpenCommand } from '../shared/extensions/m365/lib/command.mjs'
import { runProcess } from '../shared/extensions/m365/lib/driver.mjs'
import { Stop, createEngine, isPrompt } from '../shared/extensions/m365/lib/engine.mjs'
import { DEFAULT_INSTRUCTION, composeHandoff, fileContent, parseHandoff } from '../shared/extensions/m365/lib/handoff.mjs'
import { REPLY_PREFIX, extractTurns } from '../shared/extensions/m365/lib/history.mjs'
import { M365_URL, browserCommand, hideToken, joinWithCanvas, loadSdk, m365Command } from '../shared/extensions/m365/lib/host.mjs'
import { loadConfig, normalizeRequest } from '../shared/extensions/m365/lib/options.mjs'
import { createScreen } from '../shared/extensions/m365/lib/screen.mjs'
import { HEADERS, startServer } from '../shared/extensions/m365/lib/server.mjs'
import { DEFAULT_PROFILE, manualStarted, manualSteps, profileOptions, restoreDraft, saveName, savedProfile, scrollTarget, sendLabel, settingChips, withPending } from '../shared/extensions/m365/ui/logic.js'

const here = dirname(fileURLToPath(import.meta.url))
const UI_DIR = join(here, '..', 'shared', 'extensions', 'm365', 'ui')

/** A window that answers every question with "こたえ". */
function simpleWindow(extra = () => undefined) {
  const requests = []
  const sent = []
  const call = async (request, timeoutMs, options) => {
    requests.push({ ...request, options })
    const replaced = await extra(request, options)
    if (replaced) return replaced
    if (request.action === 'send') sent.push(request.prompt)
    // Earlier exchanges stay on screen above the newest one, as in the app.
    if (request.action === 'snapshot') return { ok: true, text: sent.map((p, i) => `${p}\nこたえ${'!'.repeat(i)}`).join('\n'), generating: false }
    return { ok: true, newChat: true }
  }
  return { call, requests }
}

function engineFor(call, { env = {}, events = [] } = {}) {
  const logs = []
  const changes = []
  let now = 0
  const session = { getEvents: async () => events, log: async (message, options = {}) => void logs.push({ message, ...options }) }
  const engine = createEngine({
    session,
    call,
    config: loadConfig(env),
    env: { COPILOT_HOME: '/nowhere-home' },
    cwd: '/nowhere',
    clock: { now: () => now, sleep: async (ms) => void (now += ms) },
    onChange: (entry) => changes.push(entry),
  })
  return { engine, logs, changes }
}

// ------------------------------------------------------------------------------ requests

test('normalizeRequest keeps the known fields, with the types the engine expects', () => {
  assert.deepEqual(normalizeRequest({ question: '  q  ', plain: 'yes', files: ['a.md', 3, ' ', ' b.md '], context: 'bogus', noLog: true, extra: 1 }), {
    question: 'q',
    plain: false,
    profile: undefined,
    files: ['a.md', 'b.md'],
    newChat: false,
    context: 'delta',
    historyFile: false,
    noLog: true,
    method: 'auto',
  })
  assert.equal(normalizeRequest({ method: 'manual' }).method, 'manual')
  assert.equal(normalizeRequest({ method: 'other' }).method, 'auto')
  assert.equal(normalizeRequest({ profile: '' }).profile, '')
  assert.equal(normalizeRequest({ context: 'none' }).context, 'none')
  assert.equal(normalizeRequest().question, '')
})

test('the pause before the window comes to the front is 3 s by default, and can be changed or turned off', () => {
  assert.equal(loadConfig({}).idleMs, 3000)
  assert.equal(loadConfig({ M365_COPILOT_IDLE_SEC: '10' }).idleMs, 10000)
  assert.equal(loadConfig({ M365_COPILOT_IDLE_SEC: '0' }).idleMs, 0)
  assert.equal(loadConfig({ M365_COPILOT_IDLE_SEC: 'x' }).idleMs, 3000)
  assert.equal(loadConfig({}).browser, true)
  assert.equal(loadConfig({ M365_COPILOT_BROWSER: '0' }).browser, false)
})

// ------------------------------------------------------------------- the wait for a pause

test('only the steps that bring the window to the front wait for a pause', async () => {
  const w = simpleWindow()
  const { engine } = engineFor(w.call)
  const entry = await engine.ask({ question: 'q' }).done
  assert.equal(entry.stage, 'done')
  const by = (action) => w.requests.filter((r) => r.action === action)
  for (const r of [...by('newchat'), ...by('send')]) {
    assert.equal(r.idleMs, 3000)
    assert.ok(r.stageFile && r.controlFile, JSON.stringify(r))
    assert.equal(typeof r.options?.onStage, 'function')
  }
  for (const r of [...by('snapshot'), ...by('release')]) assert.equal(r.idleMs, 0, r.action)
})

test('the screen sees the wait, and "send now" ends it through the control file', async () => {
  let seen = ''
  const w = simpleWindow(async (request, options) => {
    if (request.action !== 'send') return
    options.onStage('waiting')
    // The driver reads the control file while it waits.
    for (let i = 0; i < 500 && !seen; i++) {
      await new Promise((r) => setTimeout(r, 10))
      seen = readFileSync(request.controlFile, 'utf8')
    }
    options.onStage('acting')
  })
  const { engine, changes } = engineFor(w.call)
  const { done } = engine.ask({ question: 'q' })
  for (let i = 0; i < 1000 && !changes.some((c) => c.waitingIdle); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(changes.some((c) => c.stage === 'send' && c.waitingIdle), 'the entry shows the wait')
  assert.equal(await engine.sendNow(), true)
  const entry = await done
  assert.equal(seen, 'now')
  assert.equal(entry.stage, 'done')
  assert.equal(entry.waitingIdle, false)
  // Nothing to end once the question is over.
  assert.equal(await engine.sendNow(), false)
})

test('a question called off during the wait is marked cancelled, with nothing sent', async () => {
  const w = simpleWindow(async (request) => {
    if (request.action !== 'newchat') return
    for (let i = 0; i < 1000; i++) {
      if (readFileSync(request.controlFile, 'utf8') === 'cancel') throw Object.assign(new Error('Cancelled'), { code: 'cancelled' })
      await new Promise((r) => setTimeout(r, 5))
    }
  })
  const { engine, logs } = engineFor(w.call)
  const { done } = engine.ask({ question: 'やめる質問' })
  // The screen offers "cancel" only once the driver waits, so wait for that here too.
  for (let i = 0; i < 1000 && !w.requests.some((r) => r.action === 'newchat'); i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(await engine.cancel(), true)
  const entry = await done
  assert.equal(entry.stage, 'cancelled')
  assert.ok(entry.error.includes('何も送っていません'), entry.error)
  assert.ok(!w.requests.some((r) => r.action === 'send'))
  // The question was echoed to the timeline before the send; without a reply, later summaries leave it out.
  assert.ok(!logs.some((l) => l.message.startsWith(REPLY_PREFIX)))
})

test('M365_COPILOT_IDLE_SEC=0 sends without waiting', async () => {
  const w = simpleWindow()
  const { engine } = engineFor(w.call, { env: { M365_COPILOT_IDLE_SEC: '0' } })
  await engine.ask({ question: 'q' }).done
  assert.ok(w.requests.filter((r) => r.action === 'send').every((r) => r.idleMs === 0))
})

test('the time limit of the driver does not run while it waits for a pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm365-stage-'))
  try {
    const stageFile = join(dir, 'stage')
    writeFileSync(stageFile, '')
    const script = join(dir, 'child.mjs')
    // Waits 2 s, then acts for 0.7 s: within a 2 s limit only if the wait does not count. The
    // stage is looked at every 0.25 s, so each has to last clearly longer than that; the rest
    // of the limit is room for a slow start of the child.
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs'
const f = process.argv[2]
writeFileSync(f, 'waiting')
setTimeout(() => { writeFileSync(f, 'acting'); setTimeout(() => process.exit(0), 700) }, 2000)`
    )
    const stages = []
    const waited = await runProcess(process.execPath, [script, stageFile], 2000, { stageFile, onStage: (s) => stages.push(s) })
    assert.equal(waited.error, null)
    assert.deepEqual(stages, ['waiting', 'acting'])

    // Without a wait, the same limit cuts it off.
    writeFileSync(join(dir, 'slow.mjs'), 'setTimeout(() => {}, 3000)')
    const cut = await runProcess(process.execPath, [join(dir, 'slow.mjs')], 500)
    assert.equal(cut.error?.killed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------------- the engine

test('a second question while one is going is refused; an empty one too', async () => {
  let release
  const w = simpleWindow(async (request) => {
    if (request.action === 'send') await new Promise((r) => (release = r))
  })
  const { engine } = engineFor(w.call)
  const first = engine.ask({ question: '一つ目' })
  assert.throws(() => engine.ask({ question: '二つ目' }), (e) => e instanceof Stop && e.message.includes('前の質問'))
  assert.throws(() => engine.ask({ question: '  ' }), Stop)
  for (let i = 0; i < 100 && !release; i++) await new Promise((r) => setTimeout(r, 5))
  release()
  assert.equal((await first.done).stage, 'done')
  assert.equal(engine.busy(), false)
  assert.deepEqual(engine.entries().map((e) => e.question), ['一つ目'])
})

test('"keep out of the record" leaves the timeline alone and keeps the reply on the entry', async () => {
  const w = simpleWindow()
  const { engine, logs } = engineFor(w.call)
  const entry = await engine.ask({ question: 'ひみつ', noLog: true, plain: true }).done
  assert.equal(entry.stage, 'done', entry.error)
  assert.equal(entry.reply, 'こたえ')
  assert.equal(entry.noLog, true)
  assert.deepEqual(logs, [])

  const kept = await engine.ask({ question: 'ふつう', plain: true }).done
  assert.equal(kept.reply, 'こたえ!')
  assert.deepEqual(logs.map((l) => l.message), ['**/m365-raw** ふつう', `${REPLY_PREFIX}\n\nこたえ!`])
})

test('every change to an entry carries a growing revision', async () => {
  const { engine, changes } = engineFor(simpleWindow().call)
  const { entry, done } = engine.ask({ question: 'q' })
  assert.equal(entry.rev, 1)
  await done
  const revs = changes.map((c) => c.rev)
  assert.deepEqual(revs, [...revs].sort((a, b) => a - b))
  assert.equal(new Set(revs).size, revs.length)
})

test('listTextFiles offers the project files, not dependencies, build output or binaries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm365-list-'))
  try {
    for (const d of ['docs', 'node_modules/x', '.git', 'bin']) mkdirSync(join(dir, d), { recursive: true })
    for (const f of ['README.md', 'docs/a.md', 'docs/logo.png', 'node_modules/x/i.js', '.git/HEAD', 'bin/tool.exe', '.github-like.txt'])
      writeFileSync(join(dir, f), 'x')
    assert.deepEqual(new Set(listTextFiles(dir)), new Set(['.github-like.txt', 'docs/a.md', 'README.md']))
    assert.equal(listTextFiles(dir, { max: 1 }).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------- the server

function http(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

/** Read the first `n` events of an event stream. */
function readEvents(url, n) {
  return new Promise((resolve, reject) => {
    const events = []
    let buffer = ''
    const req = httpRequest(url, (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buffer += chunk
        let at
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at)
          buffer = buffer.slice(at + 2)
          const kind = /^event: (.+)$/m.exec(block)?.[1]
          const data = /^data: (.+)$/m.exec(block)?.[1]
          if (kind) events.push({ kind, data: JSON.parse(data) })
          if (events.length >= n) {
            req.destroy()
            resolve(events)
          }
        }
      })
    })
    req.on('error', (e) => (events.length >= n ? undefined : reject(e)))
    req.end()
  })
}

test('the server answers only on its token path, its own host name, and JSON posts from itself', async () => {
  const server = await startServer({
    uiDir: UI_DIR,
    routes: { echo: async (body) => ({ got: body }), stop: async () => Promise.reject(Object.assign(new Error('x'), { userMessage: 'だめです' })) },
    snapshot: () => ({ entries: [] }),
    token: 'tok',
  })
  try {
    const url = new URL(server.url)
    const json = { 'Content-Type': 'application/json' }
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.pathname, '/m365/tok/')

    const page = await http(server.url)
    assert.equal(page.status, 200)
    // What the page may load. (Checked on the constant: a filtering proxy on the machine may
    // rewrite the header on its way.)
    assert.match(HEADERS['Content-Security-Policy'], /default-src 'none'/)
    assert.match(HEADERS['Content-Security-Policy'], /script-src 'self';/)
    assert.equal(HEADERS['Cache-Control'], 'no-store')
    assert.equal((await http(`${url.origin}/m365/other/`)).status, 404)
    assert.equal((await http(`${server.url}../../../package.json`)).status, 404)
    assert.equal((await http(server.url, { headers: { Host: `evil.example:${url.port}` } })).status, 421)

    const ok = await http(`${server.url}api/echo`, { method: 'POST', headers: json, body: '{"a":1}' })
    assert.deepEqual(JSON.parse(ok.body), { got: { a: 1 } })
    assert.equal((await http(`${server.url}api/echo`, { method: 'POST', headers: { ...json, Origin: url.origin }, body: '{}' })).status, 200)
    assert.equal((await http(`${server.url}api/echo`, { method: 'POST', headers: { ...json, Origin: 'https://evil.example' }, body: '{}' })).status, 403)
    // A form post from another page cannot carry this content type without asking first.
    assert.equal((await http(`${server.url}api/echo`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415)
    assert.equal((await http(`${server.url}api/echo`)).status, 405)
    assert.equal((await http(`${server.url}api/nope`, { method: 'POST', headers: json, body: '{}' })).status, 404)
    assert.equal((await http(`${server.url}api/toString`, { method: 'POST', headers: json, body: '{}' })).status, 404)
    assert.equal((await http(`${server.url}api/echo`, { method: 'POST', headers: json, body: '{oops' })).status, 400)
    const stopped = await http(`${server.url}api/stop`, { method: 'POST', headers: json, body: '{}' })
    assert.equal(stopped.status, 400)
    assert.deepEqual(JSON.parse(stopped.body), { error: 'だめです' })
  } finally {
    server.close()
  }
})

test('the screen streams entries, and hands a question from /m365 to the first page that opens', async () => {
  // The first question stays in progress until released, so the answers below do not depend
  // on how fast the machine is.
  let release
  const held = new Promise((resolve) => (release = resolve))
  const w = simpleWindow(() => held)
  let screen
  const { engine } = engineFor(w.call)
  screen = createScreen({ engine, config: loadConfig({}), uiDir: UI_DIR })
  try {
    // Before any page is open, the question waits for one.
    const { url } = await screen.ensureServer()
    screen.prefill('コマンドの質問', '注意')
    const [first] = await readEvents(`${url}events`, 1)
    assert.equal(first.kind, 'snapshot')
    assert.deepEqual(first.data.prefill, { seq: 1, text: 'コマンドの質問', notice: '注意' })
    assert.equal(first.data.defaults.idleSec, 3)
    assert.equal(first.data.stages.idle, 'キーボードとマウスの操作が止まるのを待っています')
    // Taken once: the next page starts empty.
    const [second] = await readEvents(`${url}events`, 1)
    assert.equal(second.data.prefill, null)

    const ask = await http(`${url}api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'q', plain: true }) })
    assert.equal(ask.status, 200)
    assert.equal(JSON.parse(ask.body).entry.question, 'q')
    const empty = await http(`${url}api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: '' }) })
    assert.equal(empty.status, 400)
    assert.equal(JSON.parse(empty.body).error, '質問を入力してください。')
    // Only a refusal because of the question in progress is a conflict.
    const again = await http(`${url}api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'q2' }) })
    assert.equal(again.status, 409)
    const inspect = await http(`${url}api/inspect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(inspect.status, 409)
  } finally {
    release()
    screen.close()
  }
})

// ------------------------------------------------------------------------- /m365 itself

function openHarness({ canvases = true, openFails = false, browserOpens = true, browser = true } = {}) {
  const logs = []
  const opened = []
  const browsed = []
  const prefills = []
  const session = {
    log: async (message, options = {}) => void logs.push({ message, ...options }),
    capabilities: { ui: { canvases } },
    rpc: { canvas: { open: async (p) => (openFails ? Promise.reject(new Error('no panel')) : void opened.push(p)) } },
  }
  const screen = {
    ensureServer: async () => ({ url: 'http://127.0.0.1:5555/m365/secret-token/' }),
    prefill: (text, notice) => prefills.push({ text, notice }),
  }
  const handler = createOpenCommand({
    getSession: () => session,
    screen,
    declared: () => true,
    browser,
    openBrowser: async (url) => (browsed.push(url), browserOpens),
  })
  return { handler, logs, opened, browsed, prefills }
}

test('/m365 opens the canvas, always the same instance, and says nothing when it worked', async () => {
  const t = openHarness()
  await t.handler({ args: '' })
  await t.handler({ args: '' })
  assert.deepEqual(t.opened, [
    { canvasId: CANVAS_ID, instanceId: CANVAS_ID, input: {} },
    { canvasId: CANVAS_ID, instanceId: CANVAS_ID, input: {} },
  ])
  assert.deepEqual(t.logs, [])
  assert.deepEqual(t.prefills, [])
})

test('/m365 <question> puts the question in the box; old options get a notice', async () => {
  const t = openHarness()
  await t.handler({ args: '  これを聞きたい  ' })
  await t.handler({ args: '--new 最初から' })
  assert.deepEqual(t.prefills[0], { text: 'これを聞きたい', notice: '' })
  assert.equal(t.prefills[1].text, '--new 最初から')
  assert.ok(t.prefills[1].notice.includes('画面の切り替え'), t.prefills[1].notice)
})

test('without a canvas /m365 opens the browser; failing that it gives the URL once, as an error', async () => {
  const noCanvas = openHarness({ canvases: false })
  await noCanvas.handler({ args: '' })
  assert.deepEqual(noCanvas.browsed, ['http://127.0.0.1:5555/m365/secret-token/'])
  assert.equal(noCanvas.logs.length, 1)
  assert.ok(!noCanvas.logs[0].message.includes('secret-token'), 'the token stays out of the record when not needed')

  const panelFails = openHarness({ openFails: true })
  await panelFails.handler({ args: '' })
  assert.equal(panelFails.browsed.length, 1)
  assert.ok(panelFails.logs.every((l) => !l.message.includes('secret-token')))

  const nothing = openHarness({ canvases: false, browserOpens: false })
  await nothing.handler({ args: '' })
  assert.equal(nothing.logs.at(-1).level, 'error')
  assert.ok(nothing.logs.at(-1).message.includes('http://127.0.0.1:5555/m365/secret-token/'))

  const off = openHarness({ canvases: false, browser: false })
  await off.handler({ args: '' })
  assert.deepEqual(off.browsed, [])
  assert.equal(off.logs.at(-1).level, 'error')
})

test('host helpers: SDK names, canvas fallback, browser command, token hiding', async () => {
  const missing = (name) => Object.assign(new Error(`Cannot find package '${name.split('/').slice(0, 2).join('/')}'`), { code: 'ERR_MODULE_NOT_FOUND' })
  assert.equal(await loadSdk(async (n) => (n.startsWith('@microsoft') ? Promise.reject(missing(n)) : { name: n })).then((m) => m.name), '@github/copilot-sdk/extension')
  await assert.rejects(loadSdk(async (n) => Promise.reject(missing(n))), /SDK が見つかりません/)
  await assert.rejects(loadSdk(async () => Promise.reject(new Error('broken inside'))), /broken inside/)

  const tried = []
  const join = async (o) => (tried.push(Boolean(o.canvases)), o.canvases ? Promise.reject(new Error('no canvases')) : { s: 1 })
  const joined = await joinWithCanvas(join, {}, ['c'])
  assert.deepEqual(tried, [true, false])
  assert.equal(joined.canvases, false)
  assert.match(joined.error.message, /no canvases/)

  assert.equal(browserCommand('https://example.com/', 'win32'), null)
  assert.deepEqual(browserCommand('http://127.0.0.1:1/m365/t/', 'win32', { SystemRoot: 'C:\\W' }).args, ['url.dll,FileProtocolHandler', 'http://127.0.0.1:1/m365/t/'])
  assert.equal(hideToken('at http://127.0.0.1:1/m365/AbC_-9/api/x'), 'at http://127.0.0.1:1/m365/…/api/x')
})

test('extension.mjs registers /m365 and its canvas, in the source and in the shipped plugin, under either SDK name', () => {
  const loader = pathToFileURL(join(here, 'fixtures', 'sdk-loader.mjs')).href
  for (const entry of [
    join(here, '..', 'shared', 'extensions', 'm365', 'extension.mjs'),
    join(here, '..', 'copilot-plugins', 'm365', 'extensions', 'm365', 'extension.mjs'),
  ]) {
    for (const sdk of ['@microsoft/copilot-sdk/extension', '@github/copilot-sdk/extension']) {
      const env = { ...process.env, M365_TEST_SDK_NAME: sdk, M365_COPILOT_BROWSER: '0' }
      const out = JSON.parse(execFileSync(process.execPath, ['--import', loader, entry], { encoding: 'utf8', timeout: 30_000, env }))
      assert.deepEqual(out.commands.map((c) => c.name), ['m365'], entry)
      assert.deepEqual(out.interaction, ['m365'])
      assert.ok(out.commands[0].description.includes('画面'))
      assert.deepEqual(out.canvases, [{ id: 'm365', displayName: 'M365 Copilot' }])
      assert.deepEqual(out.page, { title: 'M365 Copilot', status: 200, html: true })
      assert.deepEqual(out.opened, [{ canvasId: 'm365', instanceId: 'm365', input: {} }])
      assert.deepEqual(out.logs, [])
    }
    // A host that refuses canvases: the command still works, and opens the screen elsewhere.
    const env = { ...process.env, M365_TEST_NO_CANVAS: '1', M365_COPILOT_BROWSER: '0' }
    const out = JSON.parse(execFileSync(process.execPath, ['--import', loader, entry], { encoding: 'utf8', timeout: 30_000, env }))
    assert.deepEqual(out.commands.map((c) => c.name), ['m365'])
    assert.deepEqual(out.canvases, [])
    assert.ok(out.logs[0].message.includes('canvas') && out.logs[0].level === 'warning', JSON.stringify(out.logs))
    assert.equal(out.logs.at(-1).level, 'error')
    assert.ok(out.logs.at(-1).message.includes('http://127.0.0.1:'))
  }
})

// ------------------------------------------------------------------ what to do with a reply

/** An engine with one answered question, working in a folder of its own. */
async function answeredEngine({ events = [], send = async () => 'id' } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'm365-save-'))
  const sent = []
  const session = {
    getEvents: async () => [{ type: 'session.start', data: { context: { cwd: base } } }, ...events],
    log: async () => {},
    send: async (options) => (sent.push(options), send(options)),
  }
  let now = 0
  const engine = createEngine({
    session,
    call: simpleWindow().call,
    config: loadConfig({}),
    env: { COPILOT_HOME: '/nowhere-home' },
    cwd: '/nowhere',
    clock: { now: () => now, sleep: async (ms) => void (now += ms) },
  })
  const entry = await engine.ask({ question: 'q', plain: true }).done
  assert.equal(entry.stage, 'done', entry.error)
  return { engine, base, sent, entry }
}

test('a reply is saved under the working folder; an existing file only when told to overwrite', async () => {
  const { engine, base, entry } = await answeredEngine()
  try {
    assert.deepEqual(await engine.save({ id: entry.id, path: 'docs/new/a.md' }), { saved: true, path: 'docs/new/a.md' })
    const file = join(base, 'docs', 'new', 'a.md')
    assert.equal(readFileSync(file, 'utf8'), 'こたえ\n')
    assert.equal(engine.entries()[0].savedTo, 'docs/new/a.md')

    writeFileSync(file, 'mine')
    assert.deepEqual(await engine.save({ id: entry.id, path: 'docs/new/a.md' }), { exists: true, path: 'docs/new/a.md' })
    assert.equal(readFileSync(file, 'utf8'), 'mine')
    assert.equal((await engine.save({ id: entry.id, path: 'docs/new/a.md', overwrite: true })).saved, true)
    assert.equal(readFileSync(file, 'utf8'), 'こたえ\n')
    await assert.rejects(engine.save({ id: 99, path: 'b.md' }), Stop)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('a reply is never saved outside the working folder, into .git, or over a folder', async () => {
  const { engine, base, entry } = await answeredEngine()
  const outside = mkdtempSync(join(tmpdir(), 'm365-outside-'))
  try {
    mkdirSync(join(base, 'dir'))
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    symlinkSync(outside, join(base, 'link'), 'junction')
    const bad = ['', '  ', '../x.md', 'a/../../x.md', '..\\x.md', '/x.md', 'C:\\x.md', 'C:x.md', 'a.md:stream', '.git/config', '.GIT/hooks/x', 'a/.git/x', '.git./x', 'nul', 'con.txt', 'dir', 'dir/', 'link/x.md', 'link/new/x.md', 'a\u0000b']
    for (const path of bad) await assert.rejects(engine.save({ id: entry.id, path, overwrite: true }), Stop, JSON.stringify(path))
    assert.deepEqual(readdirSync(outside), [])
    assert.deepEqual(readdirSync(base).sort(), ['dir', 'link'])
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a reply that is one code block is saved without its fence; a mixed one as it is', () => {
  assert.equal(fileContent('```json\n{\n  "a": 1\n}\n```'), '{\n  "a": 1\n}\n')
  assert.equal(fileContent('前\n```js\nx\n```'), '前\n```js\nx\n```\n')
  assert.equal(fileContent('```js\nx\n```\nと\n```js\ny\n```'), '```js\nx\n```\nと\n```js\ny\n```\n')
})

test('handing a reply over sends one message to the session, with what the user kept of it', async () => {
  const { engine, base, sent, entry } = await answeredEngine()
  try {
    assert.equal(sent.length, 0, 'asking does not call the Copilot model')
    await engine.handOff({ id: entry.id, instruction: '実装して', text: '結論だけ' })
    assert.equal(sent.length, 1)
    assert.deepEqual(parseHandoff(sent[0].prompt), { instruction: '実装して', text: '結論だけ' })
    assert.equal(engine.entries()[0].handedOff, true)
    await engine.handOff({ id: entry.id, instruction: ' ' })
    assert.deepEqual(parseHandoff(sent[1].prompt), { instruction: DEFAULT_INSTRUCTION, text: 'こたえ' })
    await assert.rejects(engine.handOff({ id: entry.id, text: ' ' }), Stop)
    assert.equal(sent.length, 2)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
  const broken = await answeredEngine({ send: async () => Promise.reject(new Error('gone')) })
  rmSync(broken.base, { recursive: true, force: true })
  await assert.rejects(broken.engine.handOff({ id: broken.entry.id }), /渡せませんでした: gone/)
  assert.equal(broken.engine.entries()[0].handedOff, false)
})

test('a reply handed over is not repeated in later summaries, unless it is nowhere else', () => {
  const ask = { id: '1', type: 'session.info', data: { message: '**/m365** 質問' } }
  const reply = { id: '2', type: 'session.info', data: { message: `${REPLY_PREFIX}\n\n長い返答の結論です` } }
  const handed = { id: '3', type: 'user.message', data: { content: composeHandoff('実装して', '返答の結論') } }
  const known = extractTurns([ask, reply, handed]).at(-1)
  assert.equal(known.role, 'user')
  assert.ok(known.text.startsWith('実装して') && !known.text.includes('返答の結論'), known.text)
  assert.ok(extractTurns([handed]).at(-1).text.includes('返答の結論'))
})

test('the page can save and hand over through its server', async () => {
  const { engine, base, sent, entry } = await answeredEngine()
  const screen = createScreen({ engine, config: loadConfig({}), uiDir: UI_DIR })
  try {
    const { url } = await screen.ensureServer()
    const post = (name, body) => http(`${url}api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.deepEqual(JSON.parse((await post('save', { id: entry.id, path: 'a.md' })).body), { saved: true, path: 'a.md' })
    const refused = await post('save', { id: entry.id, path: '../a.md' })
    assert.equal(refused.status, 400)
    assert.match(JSON.parse(refused.body).error, /作業フォルダの外/)
    assert.equal((await post('handoff', { id: entry.id, instruction: 'x' })).status, 200)
    assert.equal(sent.length, 1)
  } finally {
    screen.close()
    rmSync(base, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------- what the page decides

test('a path left in the attach box is attached too, once', () => {
  assert.deepEqual(withPending(['a.md'], ' docs/b.md '), ['a.md', 'docs/b.md'])
  assert.deepEqual(withPending(['a.md'], 'a.md'), ['a.md'])
  assert.deepEqual(withPending(['a.md'], '  '), ['a.md'])
})

test('every setting that is not the default has a chip; the defaults have none', () => {
  const defaults = { newChat: false, plain: false, noLog: false, context: 'delta', historyFile: false }
  assert.deepEqual(settingChips(defaults), [])
  const ids = (changes) => settingChips({ ...defaults, ...changes }).map((c) => c.id)
  assert.deepEqual(ids({ newChat: true, plain: true, noLog: true, context: 'full', historyFile: true }), ['new-chat', 'plain', 'no-log', 'context', 'history-file'])
  // No conversation, so no file of it.
  assert.deepEqual(ids({ context: 'none', historyFile: true }), ['context'])
})

test('the default instructions are listed once', () => {
  const profiles = [{ name: 'review', json: true }, { name: 'default', description: '説明' }]
  const listed = profileOptions({ defaultProfile: 'default', profiles })
  assert.deepEqual(listed.map((o) => [o.value, o.label]), [[DEFAULT_PROFILE, 'default(既定)'], ['review', 'review(JSON)'], ['', 'なし']])
  assert.equal(listed[0].title, '説明')
  // Without a default, "none" is what the default means.
  assert.deepEqual(profileOptions({ defaultProfile: '', profiles: [] }).map((o) => o.label), ['なし(既定)'])
  assert.match(profileOptions({ defaultProfile: 'gone', profiles })[0].label, /gone.*見つかりません/)
  assert.equal(savedProfile('review', listed), 'review')
  assert.equal(savedProfile('default', listed), DEFAULT_PROFILE)
  assert.equal(savedProfile(undefined, listed), DEFAULT_PROFILE)
})

test('a question put back never replaces what is being written, and its files come with it', async () => {
  assert.equal(restoreDraft('', '前の質問'), '前の質問')
  assert.equal(restoreDraft('書きかけ\n', '前の質問'), '書きかけ\n前の質問')
  const { engine } = engineFor(simpleWindow().call)
  const entry = await engine.ask({ question: 'q', files: ['none.md'] }).done
  assert.equal(entry.stage, 'failed')
  assert.deepEqual(entry.picked, ['none.md'])
})

test('a reply that fits is shown to its end, a longer one from its first line', () => {
  assert.equal(scrollTarget({ replyTop: 900, viewport: 400, total: 1200 }), 800)
  assert.equal(scrollTarget({ replyTop: 900, viewport: 400, total: 3000 }), 888)
  assert.equal(scrollTarget({ replyTop: Infinity, viewport: 400, total: 3000 }), 2600)
  assert.equal(scrollTarget({ replyTop: 20, viewport: 400, total: 300 }), 0)
})

test('the suggested file name comes from the day and the question, and can be saved', async () => {
  const at = new Date(2026, 0, 2, 12).getTime()
  const name = (question, reply = 'x') => saveName({ question, at, reply })
  assert.equal(name('設計の弱いところは?\n2 行目'), '2026-01-02-設計の弱いところは.md')
  assert.equal(name('@docs/a.md を "要約" して: <b>|*'), '2026-01-02-docs-a.md-を-要約-して-b.md')
  assert.equal(name('???'), '2026-01-02-返答.md')
  assert.equal(name('../../x'), '2026-01-02-x.md')
  assert.equal(name('抽出', '```json\n{}\n```'), '2026-01-02-抽出.json')
  assert.ok([...name('あ'.repeat(500))].length < 50)
  const { engine, base, entry } = await answeredEngine()
  try {
    for (const q of ['a/b\\c:d*e?f"g<h>i|j. ', 'con', '.git', '改行\n', '😀 絵文字', '…']) {
      const path = name(q)
      assert.deepEqual(await engine.save({ id: entry.id, path, overwrite: true }), { saved: true, path }, q)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ----------------------------------------------------------------------- sending by hand

/** A driver that fails the test if anything calls it. */
const untouchable = async (request) => {
  throw new Error(`the driver was called: ${request.action}`)
}

/** A timeline with one exchange of the user and the assistant per pair of strings. */
function timeline(...pairs) {
  const events = [{ type: 'session.start', data: { context: { cwd: '/nowhere' } } }]
  pairs.forEach(([user, assistant], i) => {
    events.push({ id: `u${i}`, type: 'user.message', data: { content: user } })
    events.push({ id: `a${i}`, type: 'assistant.message', data: { content: assistant } })
  })
  return events
}

test('a question sent by hand never calls the driver, and waits until its reply is pasted', async () => {
  const events = timeline(['設計を相談したい', '了解しました'])
  const { engine, logs } = engineFor(untouchable, { events })
  const { entry, prompt } = await engine.copy({ question: '弱いところは?', plain: true })
  assert.equal(entry.stage, 'manual')
  assert.equal(entry.method, 'manual')
  assert.equal(entry.newChat, true)
  assert.equal(entry.prompt, prompt)
  assert.ok(prompt.includes('弱いところは?') && prompt.includes('設計を相談したい'), prompt)
  assert.equal(engine.busy(), true)
  assert.deepEqual(logs, [], 'nothing is recorded before the reply is back')
  // One question at a time, by either method.
  assert.throws(() => engine.ask({ question: '別の質問' }), (e) => e instanceof Stop && e.message.includes('貼'))
  await assert.rejects(engine.copy({ question: '別の質問' }), (e) => e instanceof Stop && e.message.includes('貼'))

  await assert.rejects(engine.paste({ id: entry.id, text: '  ' }), (e) => e.message.includes('空'))
  await assert.rejects(engine.paste({ id: entry.id + 1, text: 'こたえ' }), (e) => e.message.includes('見つかりません'))
  const done = await engine.paste({ id: entry.id, text: '  こたえです  ' })
  assert.equal(done.stage, 'done')
  assert.equal(done.reply, 'こたえです')
  assert.equal(done.prompt, '', 'the prompt is not kept once the reply is back')
  assert.equal(engine.busy(), false)
  assert.deepEqual(logs.map((l) => l.message), ['**/m365-raw** 弱いところは?', `${REPLY_PREFIX}\n\nこたえです`])
})

test('the prompt pasted back by mistake is refused; a reply that quotes the question is not', async () => {
  const { engine } = engineFor(untouchable, { events: timeline(['長めの相談をしています。'.repeat(10), 'はい']) })
  const { entry, prompt } = await engine.copy({ question: 'どう思う?', plain: true })
  await assert.rejects(engine.paste({ id: entry.id, text: prompt.replace(/\n/g, '\r\n') }), (e) => e.message.includes('送る文面'))
  assert.equal(isPrompt('「どう思う?」について: よいと思います', prompt), false)
  assert.equal(isPrompt('q', 'q'), true)
  assert.equal((await engine.paste({ id: entry.id, text: 'よいと思います' })).stage, 'done')
})

test('a question sent by hand can be called off; nothing is recorded and the next one can go', async () => {
  const { engine, logs } = engineFor(untouchable)
  const { entry } = await engine.copy({ question: 'やめる', plain: true })
  const off = await engine.withdraw({ id: entry.id })
  assert.equal(off.stage, 'cancelled')
  assert.ok(off.error.includes('取り消しました'))
  assert.deepEqual(logs, [])
  await assert.rejects(engine.paste({ id: entry.id, text: 'こたえ' }), Stop)
  assert.equal((await engine.copy({ question: '次', plain: true })).entry.stage, 'manual')
})

test('each method has its own chat: switching never leaves part of the conversation out', async () => {
  const events = timeline(['最初の相談', '最初の答え'])
  const w = simpleWindow()
  const { engine } = engineFor(w.call, { events })

  // By hand: a new chat with everything, then only what is new.
  const first = await engine.copy({ question: '一つ目', plain: true })
  assert.ok(first.prompt.includes('最初の相談'))
  await engine.paste({ id: first.entry.id, text: '答え1' })
  events.push({ id: 'u9', type: 'user.message', data: { content: '次の相談' } })
  const second = await engine.copy({ question: '二つ目', plain: true })
  assert.equal(second.entry.newChat, false)
  assert.ok(second.prompt.includes('次の相談') && !second.prompt.includes('最初の相談'), second.prompt)
  await engine.paste({ id: second.entry.id, text: '答え2' })

  // The app's chat has seen none of it: its first question gets the whole conversation.
  const auto = await engine.ask({ question: '三つ目', plain: true }).done
  assert.equal(auto.stage, 'done', auto.error)
  assert.equal(auto.newChat, true)
  const sent = w.requests.find((r) => r.action === 'send').prompt
  assert.ok(sent.includes('最初の相談') && sent.includes('次の相談'), sent)

  // Back by hand: the browser's chat goes on from where it was.
  events.push({ id: 'u10', type: 'user.message', data: { content: 'さらに次' } })
  const fourth = await engine.copy({ question: '四つ目', plain: true })
  assert.equal(fourth.entry.newChat, false)
  assert.ok(fourth.prompt.includes('さらに次') && !fourth.prompt.includes('最初の相談'), fourth.prompt)
  // The preview asks for the chat of the method chosen.
  await engine.withdraw({ id: fourth.entry.id })
  assert.ok((await engine.preview({ question: 'p', plain: true, method: 'manual' })).head.includes('いまのチャット'))
  assert.ok((await engine.preview({ question: 'p', plain: true, method: 'auto' })).head.includes('いまのチャット'))
  assert.ok((await engine.preview({ question: 'p', plain: true, method: 'manual', newChat: true })).head.includes('新しいチャット'))
})

test('the conversation as a file is left where the user can attach it, until the reply is back', async () => {
  const { engine } = engineFor(untouchable, { events: timeline(['相談', '答え']) })
  const { entry, prompt } = await engine.copy({ question: 'q', plain: true, historyFile: true })
  assert.equal(entry.attachByHand.length, 1)
  const file = entry.attachByHand[0]
  assert.ok(file.endsWith('chat-history.md'))
  assert.ok(readFileSync(file, 'utf8').includes('相談'))
  assert.ok(prompt.includes('chat-history.md'), prompt)
  const done = await engine.paste({ id: entry.id, text: 'こたえ' })
  assert.deepEqual(done.attachByHand, [])
  assert.throws(() => readFileSync(file), /ENOENT/)
})

test('Microsoft 365 Copilot opens in Edge where there is one, else in the default browser, always the same page', () => {
  assert.equal(M365_URL, 'https://m365.cloud.microsoft/chat')
  const env = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\L', SystemRoot: 'C:\\Windows' }
  const edge = m365Command('win32', env, (p) => p === join('C:\\PF', 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  assert.deepEqual(edge, { cmd: join('C:\\PF', 'Microsoft', 'Edge', 'Application', 'msedge.exe'), args: [M365_URL], edge: true })
  const none = m365Command('win32', env, () => false)
  assert.equal(none.edge, false)
  assert.deepEqual(none.args, ['url.dll,FileProtocolHandler', M365_URL])
  assert.deepEqual(m365Command('darwin', {}, () => true).args, ['-a', 'Microsoft Edge', M365_URL])
  assert.deepEqual(m365Command('linux', {}, () => true), { cmd: 'xdg-open', args: [M365_URL], edge: false })
})

test('the page copies, pastes, calls off and opens Microsoft 365 Copilot through its server', async () => {
  let opened = 0
  const { engine } = engineFor(untouchable)
  const screen = createScreen({ engine, config: loadConfig({ M365_COPILOT_METHOD: 'manual' }), uiDir: UI_DIR, openM365: async () => (opened++, { opened: true, edge: true }) })
  try {
    const { url } = await screen.ensureServer()
    const post = (name, body) => http(`${url}api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const [first] = await readEvents(`${url}events`, 1)
    assert.equal(first.data.defaults.method, 'manual')
    const copied = JSON.parse((await post('copy', { question: 'q', plain: true })).body)
    assert.equal(copied.entry.stage, 'manual')
    assert.equal(typeof copied.prompt, 'string')
    // Whatever the page sends, only the one page opens.
    assert.deepEqual(JSON.parse((await post('open', { url: 'https://example.com/' })).body), { opened: true, edge: true })
    assert.equal(opened, 1)
    assert.equal((await post('ask', { question: 'q2' })).status, 409)
    const pasted = await post('paste', { id: copied.entry.id, text: 'こたえ' })
    assert.equal(JSON.parse(pasted.body).reply, 'こたえ')
    const again = JSON.parse((await post('copy', { question: 'q3', plain: true })).body)
    assert.equal(JSON.parse((await post('withdraw', { id: again.entry.id })).body).stage, 'cancelled')
  } finally {
    screen.close()
  }
})

test('the send button says how the next question goes', () => {
  assert.equal(sendLabel({ method: 'auto', newChat: false, started: false }), '送信')
  assert.equal(sendLabel({ method: 'manual', newChat: false, started: false }), 'コピーして M365 を開く')
  assert.equal(sendLabel({ method: 'manual', newChat: false, started: true }), 'コピー(続きとして貼る)')
  assert.equal(sendLabel({ method: 'manual', newChat: true, started: true }), 'コピーして M365 を開く')
  assert.equal(manualStarted([{ method: 'manual', stage: 'cancelled' }, { method: 'auto', stage: 'done' }]), false)
  assert.equal(manualStarted([{ method: 'manual', stage: 'done' }]), true)
  const steps = manualSteps({ newChat: true, opened: true, attachByHand: ['C:\\t\\m365-manual-x\\chat-history.md'] })
  assert.ok(steps.some((s) => s.includes('chat-history.md を添付')), steps.join('\n'))
  assert.ok(manualSteps({ newChat: false, opened: false }).some((s) => s.includes('差分')))
})
