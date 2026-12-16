// The m365 screen. Requests go to the extension with fetch (POST api/<name>); the progress of
// questions comes back as server-sent events (snapshot, entry, prefill). Every text from the
// extension or Microsoft 365 Copilot is put in with textContent, never as HTML.
'use strict'

const base = location.pathname.replace(/[^/]*$/, '')
const $ = (id) => document.getElementById(id)
const DEFAULT_PROFILE = '\u0000default'
const FINISHED = new Set(['done', 'failed', 'cancelled'])
const STORE = 'm365-screen-options'

let stages = {}
let idleSec = 3
const entries = new Map()
let files = []
let listed = false
let newChat = false
let waitingSince = 0
let lastPrefill = 0

async function api(name, body = {}) {
  const res = await fetch(`${base}api/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `要求に失敗しました(HTTP ${res.status})`)
  return data
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

// ------------------------------------------------------------------ options kept between opens

function saveOptions() {
  const value = {
    profile: $('profile').value,
    plain: $('plain').checked,
    noLog: $('no-log').checked,
    context: $('context').value,
    historyFile: $('history-file').checked,
  }
  try {
    localStorage.setItem(STORE, JSON.stringify(value))
  } catch {}
}

function loadOptions(defaults) {
  let saved = {}
  try {
    saved = JSON.parse(localStorage.getItem(STORE) || '{}')
  } catch {}
  $('plain').checked = Boolean(saved.plain)
  $('no-log').checked = saved.noLog ?? defaults.noLog
  $('context').value = ['delta', 'full', 'none'].includes(saved.context) ? saved.context : 'delta'
  $('history-file').checked = saved.historyFile ?? defaults.historyFile
  return saved
}

function applyPlain() {
  const plain = $('plain').checked
  for (const id of ['profile', 'file-input', 'file-add']) $(id).disabled = plain
  $('file-chips').classList.toggle('disabled', plain)
}

// ------------------------------------------------------------------------------ the request

function request() {
  const profile = $('profile').value
  return {
    question: $('question').value,
    plain: $('plain').checked,
    profile: profile === DEFAULT_PROFILE ? undefined : profile,
    files: $('plain').checked ? [] : files.slice(),
    newChat,
    context: $('context').value,
    historyFile: $('history-file').checked,
    noLog: $('no-log').checked,
  }
}

function showFormError(message) {
  $('form-error').textContent = message || ''
  $('form-error').hidden = !message
}

function setNewChat(on) {
  newChat = on
  $('new-chat').setAttribute('aria-pressed', String(on))
  $('new-chat').textContent = on ? '新しいチャット(次の送信)' : '新しいチャット'
}

// ------------------------------------------------------------------------------- files

function renderFiles() {
  const list = $('file-chips')
  list.replaceChildren()
  for (const path of files) {
    const item = el('li')
    item.append(el('span', '', path))
    const remove = el('button', '', '×')
    remove.type = 'button'
    remove.setAttribute('aria-label', `${path} を外す`)
    remove.addEventListener('click', () => {
      files = files.filter((f) => f !== path)
      renderFiles()
    })
    item.append(remove)
    list.append(item)
  }
}

async function listFiles() {
  if (listed) return
  listed = true
  try {
    const { files: found } = await api('files')
    const list = $('file-list')
    list.replaceChildren(...found.map((f) => Object.assign(document.createElement('option'), { value: f })))
  } catch {
    listed = false
  }
}

function addFile() {
  const path = $('file-input').value.trim()
  if (!path) return
  if (!files.includes(path)) files.push(path)
  $('file-input').value = ''
  renderFiles()
}

// ---------------------------------------------------------------------------- profiles

async function loadProfiles(saved) {
  const select = $('profile')
  try {
    const info = await api('profiles')
    const options = [new Option(info.defaultProfile ? `既定(${info.defaultProfile})` : '既定(指示なし)', DEFAULT_PROFILE)]
    for (const p of info.profiles) {
      const tags = [p.json ? 'JSON' : '', p.newChat ? '毎回新しいチャット' : '', p.project ? 'リポジトリ' : ''].filter(Boolean)
      const label = `${p.name}${tags.length ? `(${tags.join('・')})` : ''}`
      const option = new Option(label, p.name)
      if (p.description) option.title = p.description
      options.push(option)
    }
    options.push(new Option('プロファイルなし', ''))
    select.replaceChildren(...options)
    if (saved.profile !== undefined && options.some((o) => o.value === saved.profile)) select.value = saved.profile
    const lines = ['読み込んだ m365.json:', ...(info.sources.length ? info.sources.map((s) => `- ${s}`) : ['- (見つかりません)'])]
    if (info.problems.length) lines.push('', '読み込めなかったもの(直すまで、指示を付けない送信だけができます):', ...info.problems.map((p) => `- ${p}`))
    $('profile-info').textContent = lines.join('\n')
    $('profile-info').hidden = false
    if (info.problems.length) showFormError(`m365.json に問題があります。「診断」を見てください。`)
  } catch (error) {
    select.replaceChildren(new Option('既定', DEFAULT_PROFILE))
    showFormError(error.message)
  }
}

// ------------------------------------------------------------------------------ the thread

function timeOf(at) {
  try {
    return new Date(at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function renderEntry(entry) {
  let node = document.querySelector(`[data-entry="${entry.id}"]`)
  if (!node) {
    node = el('article', 'entry')
    node.dataset.entry = String(entry.id)
    $('thread').append(node)
  }
  const tags = [timeOf(entry.at)]
  if (entry.plain) tags.push('指示なし')
  else if (entry.profile) tags.push(`プロファイル ${entry.profile}`)
  if (entry.files?.length) tags.push(`添付 ${entry.files.join('、')}`)
  if (entry.newChat) tags.push('新しいチャット')
  if (entry.noLog) tags.push('記録に残さない')
  const parts = [el('div', 'ask', entry.question), el('p', 'meta', tags.filter(Boolean).join('・'))]
  if (!FINISHED.has(entry.stage)) {
    parts.push(el('p', 'entry-stage', entry.waitingIdle ? stages.idle : stages[entry.stage] || ''))
  } else if (entry.stage === 'done') {
    parts.push(el('div', 'reply', entry.reply))
    if (entry.note) parts.push(el('p', 'reply-note', entry.note))
    const tools = el('div', 'entry-tools')
    const copy = el('button', '', '返答をコピー')
    copy.type = 'button'
    copy.addEventListener('click', () => navigator.clipboard?.writeText(entry.reply).then(() => (copy.textContent = 'コピーしました'), () => {}))
    const save = el('button', '', 'ファイルに保存')
    save.type = 'button'
    save.addEventListener('click', () => openSave(entry))
    const hand = el('button', '', 'Copilot に渡す')
    hand.type = 'button'
    hand.addEventListener('click', () => openHandoff(entry))
    tools.append(copy, save, hand)
    parts.push(tools)
    const did = [entry.savedTo ? `${entry.savedTo} に保存しました` : '', entry.handedOff ? 'GitHub Copilot に渡しました' : ''].filter(Boolean)
    if (did.length) parts.push(el('p', 'reply-note', did.join('・')))
  } else {
    parts.push(el('div', 'entry-error', entry.error || stages[entry.stage] || ''))
    const tools = el('div', 'entry-tools')
    const back = el('button', '', '質問欄に戻す')
    back.type = 'button'
    back.addEventListener('click', () => {
      $('question').value = entry.question
      $('question').focus()
    })
    tools.append(back)
    parts.push(tools)
  }
  node.replaceChildren(...parts)
}

function renderThread() {
  $('empty').hidden = entries.size > 0
  const thread = $('thread')
  const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80
  for (const entry of entries.values()) renderEntry(entry)
  if (nearBottom) thread.scrollTop = thread.scrollHeight
}

function active() {
  for (const entry of entries.values()) if (!FINISHED.has(entry.stage)) return entry
  return null
}

function renderStatus() {
  const entry = active()
  const box = $('status')
  $('send').disabled = Boolean(entry)
  box.hidden = !entry
  if (!entry) {
    waitingSince = 0
    return
  }
  const waiting = Boolean(entry.waitingIdle)
  if (waiting && !waitingSince) waitingSince = Date.now()
  if (!waiting) waitingSince = 0
  box.classList.toggle('waiting', waiting)
  const seconds = waitingSince ? Math.floor((Date.now() - waitingSince) / 1000) : 0
  $('status-text').textContent = waiting
    ? `${stages.idle}(${idleSec} 秒止まると送ります。${seconds} 秒経過)`
    : stages[entry.stage] || ''
  $('now').hidden = !waiting
  $('cancel').hidden = !waiting
}

function update(entry) {
  // The answer to a request can arrive after events that are newer than it.
  const known = entries.get(entry.id)
  if (known && (known.rev ?? 0) > (entry.rev ?? 0)) return
  entries.set(entry.id, entry)
  renderThread()
  renderStatus()
}

// --------------------------------------------------------------------------------- actions

async function send(event) {
  event?.preventDefault()
  showFormError('')
  if (!$('question').value.trim()) return showFormError('質問を入力してください。')
  $('send').disabled = true
  try {
    const { entry } = await api('ask', request())
    update(entry)
    $('question').value = ''
    files = []
    renderFiles()
    setNewChat(false)
    $('notice').hidden = true
    $('preview').hidden = true
  } catch (error) {
    showFormError(error.message)
  } finally {
    renderStatus()
  }
}

async function preview() {
  showFormError('')
  try {
    const shown = await api('preview', request())
    $('preview-meta').textContent = shown.head.join('、')
    $('preview-text').textContent = shown.prompt
    $('preview-file-box').hidden = !shown.historyFile
    if (shown.historyFile) {
      $('preview-file-title').textContent = `添付する会話のファイル「${shown.historyFile.name}」(${shown.historyFile.chars} 文字)`
      $('preview-file').textContent = shown.historyFile.text
    }
    $('preview').hidden = false
  } catch (error) {
    showFormError(error.message)
  }
}

// ---------------------------------------------------------------- what to do with a reply
// These panels sit outside the thread, which is drawn again on every change of an entry.

let target = null // the entry the open panel is about
let overwrite = '' // the path the user was told exists

// The question box makes room while a panel is open; what was typed in it stays.
function showPanel(id) {
  $(id).hidden = false
  $('composer').hidden = true
}

function closePanels() {
  $('composer').hidden = false
  $('save-box').hidden = true
  $('handoff-box').hidden = true
  target = null
}

function panelMessage(id, message) {
  $(id).textContent = message || ''
  $(id).hidden = !message
}

function setOverwrite(path) {
  overwrite = path
  $('save-go').textContent = path ? '上書きする' : '保存'
}

function openSave(entry) {
  closePanels()
  target = entry.id
  $('save-of').textContent = `「${entry.question.split('\n')[0].slice(0, 60)}」への返答`
  $('save-path').value = entry.savedTo || ''
  setOverwrite('')
  panelMessage('save-message', '')
  showPanel('save-box')
  $('save-path').focus()
}

async function save(event) {
  event.preventDefault()
  const path = $('save-path').value.trim()
  panelMessage('save-message', '')
  $('save-go').disabled = true
  try {
    const result = await api('save', { id: target, path, overwrite: Boolean(overwrite) && overwrite === path })
    if (result.exists) {
      setOverwrite(path)
      panelMessage('save-message', `${result.path} はすでにあります。上書きするなら「上書きする」を押してください。`)
    } else {
      closePanels()
    }
  } catch (error) {
    panelMessage('save-message', error.message)
  } finally {
    $('save-go').disabled = false
  }
}

function showHandoffSize() {
  $('handoff-size').textContent = `${[...$('handoff-text').value].length} 文字`
}

function openHandoff(entry) {
  closePanels()
  target = entry.id
  $('handoff-instruction').value = ''
  $('handoff-text').value = entry.reply
  showHandoffSize()
  panelMessage('handoff-message', '')
  showPanel('handoff-box')
  $('handoff-instruction').focus()
}

async function handOff(event) {
  event.preventDefault()
  panelMessage('handoff-message', '')
  $('handoff-go').disabled = true
  try {
    await api('handoff', { id: target, instruction: $('handoff-instruction').value, text: $('handoff-text').value })
    closePanels()
  } catch (error) {
    panelMessage('handoff-message', error.message)
  } finally {
    $('handoff-go').disabled = false
  }
}

async function inspect() {
  const out = $('inspect-out')
  out.hidden = false
  out.textContent = '確認しています…'
  try {
    const r = await api('inspect')
    out.textContent = [
      `対象ウィンドウ: ${r.window || '(見つかりません)'}`,
      ...r.facts.map((f) => `- ${f}`),
      '',
      '開いているウィンドウ:',
      ...(r.windows.length ? r.windows.map((w) => `- ${w}`) : ['- (なし)']),
      '',
      '入力欄・ボタン:',
      ...(r.elements.length ? r.elements.map((e) => `- ${e}`) : ['- (対象のウィンドウが見つからないか、要素がありません)']),
    ].join('\n')
  } catch (error) {
    out.textContent = error.message
  }
}

function applyPrefill(prefill) {
  if (!prefill || prefill.seq <= lastPrefill) return
  lastPrefill = prefill.seq
  closePanels()
  const box = $('question')
  box.value = box.value.trim() ? `${box.value.replace(/\s+$/, '')}\n${prefill.text}` : prefill.text
  $('notice').textContent = prefill.notice || ''
  $('notice').hidden = !prefill.notice
  box.focus()
}

// ------------------------------------------------------------------------------ the stream

function connect() {
  const source = new EventSource(`${base}events`)
  source.addEventListener('open', () => {
    $('connection').textContent = ''
    $('connection').classList.remove('lost')
  })
  source.addEventListener('error', () => {
    $('connection').textContent = '拡張との接続が切れました(再接続しています。Copilot を終えたときは、/m365 で開き直してください)'
    $('connection').classList.add('lost')
  })
  source.addEventListener('snapshot', (e) => {
    const s = JSON.parse(e.data)
    stages = s.stages
    idleSec = s.defaults.idleSec
    entries.clear()
    $('thread').querySelectorAll('[data-entry]').forEach((n) => n.remove())
    for (const entry of s.entries) entries.set(entry.id, entry)
    renderThread()
    renderStatus()
    applyPrefill(s.prefill)
    if (!connect.started) {
      connect.started = true
      loadProfiles(loadOptions(s.defaults))
      applyPlain()
    }
  })
  source.addEventListener('entry', (e) => update(JSON.parse(e.data)))
  source.addEventListener('prefill', (e) => applyPrefill(JSON.parse(e.data)))
}

$('composer').addEventListener('submit', send)
$('question').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(e)
})
$('preview-button').addEventListener('click', preview)
$('preview-close').addEventListener('click', () => ($('preview').hidden = true))
$('save-form').addEventListener('submit', save)
$('save-path').addEventListener('input', () => setOverwrite(''))
$('save-close').addEventListener('click', closePanels)
$('handoff-form').addEventListener('submit', handOff)
$('handoff-text').addEventListener('input', showHandoffSize)
$('handoff-close').addEventListener('click', closePanels)
$('new-chat').addEventListener('click', () => setNewChat(!newChat))
$('file-input').addEventListener('focus', listFiles)
$('file-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    addFile()
  }
})
$('file-add').addEventListener('click', addFile)
$('plain').addEventListener('change', () => (applyPlain(), saveOptions()))
for (const id of ['profile', 'no-log', 'context', 'history-file']) $(id).addEventListener('change', saveOptions)
$('now').addEventListener('click', () => api('now').catch((error) => showFormError(error.message)))
$('cancel').addEventListener('click', () => api('cancel').catch((error) => showFormError(error.message)))
$('inspect').addEventListener('click', inspect)
setInterval(() => waitingSince && renderStatus(), 1000)

connect()
