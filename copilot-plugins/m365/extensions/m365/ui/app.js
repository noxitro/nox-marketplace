// The m365 screen. Requests go to the extension with fetch (POST api/<name>); the progress of
// questions comes back as server-sent events (snapshot, entry, prefill). Every text from the
// extension or Microsoft 365 Copilot is put in with textContent, never as HTML.
import { DEFAULT_PROFILE, attachLines, modeOptions, questionHint, restoreDraft, saveName, savedProfile, scrollTarget, settingChips, withPending } from './logic.js'

const base = location.pathname.replace(/[^/]*$/, '')
const $ = (id) => document.getElementById(id)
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
// The modes offered, and the one chosen (a value of modeOptions()).
let modes = []
let mode = DEFAULT_PROFILE
// Whether the changes go with the question: null leaves it to the mode.
let diffChoice = null
// Whether the conversation was put back in a mode that leaves it out.
let historyChoice = false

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
    profile: mode,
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

/** Show what a change of the settings means: the chips, and what "no instructions" turns off. */
function applySettings() {
  const plain = $('plain').checked
  for (const id of ['attach', 'file-input', 'file-add']) $(id).disabled = plain
  for (const input of document.querySelectorAll('#mode-list input')) input.disabled = plain
  showMode()
  renderChips()
  refreshAttach()
}

function settings() {
  return {
    newChat,
    plain: $('plain').checked,
    noLog: $('no-log').checked,
    context: $('context').value,
    historyFile: $('history-file').checked,
  }
}

function clearSetting(id) {
  if (id === 'new-chat') return setNewChat(false)
  if (id === 'context') $('context').value = 'delta'
  else $(id).checked = false
  applySettings()
  saveOptions()
}

// ------------------------------------------------------------------------------ the request

function request() {
  const now = settings()
  return {
    ...now,
    question: $('question').value,
    profile: mode === DEFAULT_PROFILE ? undefined : mode,
    files: now.plain ? [] : files.slice(),
    ...(diffChoice === null ? {} : { diff: diffChoice }),
    ...(historyChoice ? { history: true } : {}),
  }
}

const chosenMode = () => modes.find((o) => o.value === mode)

function showFormError(message) {
  $('form-error').textContent = message || ''
  $('form-error').hidden = !message
}

function setNewChat(on) {
  newChat = on
  $('new-chat').setAttribute('aria-pressed', String(on))
  renderChips()
  // A new chat takes the whole conversation again.
  refreshAttach()
}

// ------------------------------------------------------------------------------- files

function chip(label, removeLabel, className, onRemove) {
  const item = el('li', className)
  item.append(el('span', '', label))
  const remove = el('button', '', '×')
  remove.type = 'button'
  remove.setAttribute('aria-label', removeLabel)
  remove.addEventListener('click', () => {
    onRemove()
    // The button that had the focus is gone.
    $('question').focus()
  })
  item.append(remove)
  return item
}

/** The chips by the question: the settings that are not the default, then the files. */
function renderChips() {
  const unused = $('plain').checked
  const fileChip = (path) => {
    const item = chip(path, `${path} を外す`, unused ? 'file unused' : 'file', () => {
      files = files.filter((f) => f !== path)
      renderChips()
      refreshAttach()
    })
    item.title = unused ? `${path}(「指示を付けない」の間は添付しません)` : path
    return item
  }
  $('chips').replaceChildren(
    ...settingChips(settings()).map((c) => chip(c.label, `「${c.label}」をやめる`, 'setting', () => clearSetting(c.id))),
    ...files.map(fileChip)
  )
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

/** Take the path in the attach box, whether or not "add" was pressed. */
function addFile() {
  if ($('plain').checked) return
  files = withPending(files, $('file-input').value)
  $('file-input').value = ''
  renderChips()
  refreshAttach()
}

function showAttach(open) {
  if (!open) addFile()
  $('attach-row').hidden = !open
  $('attach').setAttribute('aria-expanded', String(open))
  $(open ? 'file-input' : 'attach').focus()
}

// ---------------------------------------------------------------------------- profiles

/** The mode buttons, with `mode` checked. */
function renderModes() {
  const list = $('mode-list')
  list.replaceChildren(
    ...modes.map((o) => {
      const label = el('label', 'mode')
      const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'mode', value: o.value, checked: o.value === mode })
      input.disabled = $('plain').checked
      input.addEventListener('change', () => chooseMode(o.value))
      label.title = o.title
      label.append(input, el('span', '', o.label))
      return label
    })
  )
  showMode()
}

/** What the chosen mode does, under the buttons, and what an empty box asks. */
function showMode() {
  const option = chosenMode()
  $('mode-note').textContent = $('plain').checked ? '「指示を付けない」の間は、モードを使いません。' : (option?.title ?? '')
  $('question').placeholder = questionHint($('plain').checked ? null : option)
}

function chooseMode(value) {
  mode = value
  // Each mode says for itself what goes.
  diffChoice = null
  historyChoice = false
  showMode()
  saveOptions()
  refreshAttach()
}

async function loadProfiles(saved) {
  try {
    const info = await api('profiles')
    modes = modeOptions(info)
    mode = savedProfile(saved.profile, modes)
    renderModes()
    const lines = ['読み込んだ m365.json:', ...(info.sources.length ? info.sources.map((s) => `- ${s}`) : ['- (見つかりません。組み込みのモードだけを使います)'])]
    if (info.problems.length) lines.push('', '読み込めなかったもの(直すまで、指示を付けない送信だけができます):', ...info.problems.map((p) => `- ${p}`))
    $('profile-info').textContent = lines.join('\n')
    $('profile-info').hidden = false
    if (info.problems.length) showFormError(`m365.json に問題があります。右上の「⋯」の「診断」を見てください。`)
  } catch (error) {
    modes = []
    renderModes()
    showFormError(error.message)
  }
  refreshAttach()
}

// ------------------------------------------------------------------- what goes with a question

let attachTimer = 0
let attachSeq = 0

/** Ask the extension what would go with the question now, `delay` ms after the last change. */
function refreshAttach(delay = 250) {
  clearTimeout(attachTimer)
  attachTimer = setTimeout(async () => {
    const seq = ++attachSeq
    try {
      const info = await api('attachments', request())
      if (seq === attachSeq) renderAttach(info)
    } catch {}
  }, delay)
}

function renderAttach(info) {
  const lines = attachLines(info)
  $('attach-info').replaceChildren(
    ...lines.map((line) => {
      const item = el('li', line.warn ? 'warn' : '')
      if (!line.on) item.classList.add('off')
      const text = el('span', '', line.text)
      if (line.title) item.title = line.title
      item.append(text)
      if (line.on !== null) {
        const name = line.id === 'history' ? '会話' : '変更'
        const button = el('button', '', line.on ? '外す' : '添える')
        button.type = 'button'
        button.setAttribute('aria-label', line.on ? `${name}を外す` : `${name}を添える`)
        button.addEventListener('click', () => toggleAttach(line.id, !line.on))
        item.append(button)
      }
      return item
    })
  )
  const size = info.chars && !info.problem ? `${info.chars.toLocaleString('ja-JP')} 字` : ''
  $('size').textContent = size
  $('size').title = size ? '送る文面の長さ(会話と変更を含む)' : ''
}

function toggleAttach(id, on) {
  if (id === 'history') {
    $('context').value = on ? 'delta' : 'none'
    historyChoice = on
  } else diffChoice = on
  renderChips()
  saveOptions()
  refreshAttach()
  $('question').focus()
}

// ------------------------------------------------------------------------------ the thread

function timeOf(at) {
  try {
    return new Date(at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function entryTags(entry) {
  const tags = [timeOf(entry.at)]
  if (entry.plain) tags.push('指示なし')
  else if (entry.profile) tags.push(`モード ${entry.profile}`)
  const h = entry.attach?.history
  if (h?.on && h.turns) tags.push(`会話 ${h.turns} 件`)
  const d = entry.attach?.diff
  if (d?.available && d.files) tags.push(`変更 ${d.files} ファイル${d.truncated ? '(切り詰め)' : ''}`)
  if (entry.files?.length) tags.push(`添付 ${entry.files.join('、')}`)
  if (entry.newChat) tags.push('新しいチャット')
  if (entry.noLog) tags.push('記録に残さない')
  return tags.filter(Boolean).join('・')
}

function entryButton(label, onClick) {
  const button = el('button', '', label)
  button.type = 'button'
  button.addEventListener('click', () => onClick(button))
  return button
}

/**
 * Draw one entry. Its parts are built once for each of: going, answered, failed. Later changes
 * only touch the two lines that can change, so that text the user has selected in the reply,
 * and the focus on a button, stay.
 */
function renderEntry(entry) {
  let node = document.querySelector(`[data-entry="${entry.id}"]`)
  if (!node) {
    node = el('article', 'entry')
    node.dataset.entry = String(entry.id)
    $('thread').append(node)
  }
  const shape = FINISHED.has(entry.stage) ? entry.stage : 'going'
  if (node.dataset.shape !== shape) {
    node.dataset.shape = shape
    const parts = [el('div', 'ask', entry.question), el('p', 'meta')]
    const tools = el('div', 'entry-tools')
    if (shape === 'done') {
      parts.push(el('div', 'reply', entry.reply))
      if (entry.note) parts.push(el('p', 'reply-note', entry.note))
      tools.append(
        entryButton('返答をコピー', (button) => navigator.clipboard?.writeText(entry.reply).then(() => (button.textContent = 'コピーしました'), () => {})),
        entryButton('ファイルに保存', (button) => openSave(entries.get(entry.id), button)),
        entryButton('Copilot に渡す', (button) => openHandoff(entries.get(entry.id), button))
      )
      parts.push(tools, el('p', 'reply-note did'))
    } else if (shape !== 'going') {
      parts.push(el('div', 'entry-error', entry.error || stages[entry.stage] || ''))
      tools.append(entryButton('質問欄に戻す', () => putBack(entries.get(entry.id))))
      parts.push(tools)
    }
    node.replaceChildren(...parts)
  }
  const setLine = (selector, text) => {
    const line = node.querySelector(selector)
    if (!line) return
    if (line.textContent !== text) line.textContent = text
    line.hidden = !text
  }
  // A mode's own question is known only once the question is under way.
  setLine('.ask', entry.question)
  setLine('.meta', entryTags(entry))
  setLine('.did', [entry.savedTo ? `${entry.savedTo} に保存しました` : '', entry.handedOff ? 'GitHub Copilot に渡しました' : ''].filter(Boolean).join('・'))
}

function showNotice(text) {
  $('notice').textContent = text || ''
  $('notice').hidden = !text
}

/** A question that did not go: back into the box with its files, after anything written there. */
function putBack(entry) {
  const draft = $('question').value
  closePanels()
  // What was typed, not what was sent: there an `@path` is a plain name, and attaches nothing.
  $('question').value = restoreDraft(draft, entry.typed || entry.question)
  for (const path of entry.picked ?? []) files = withPending(files, path)
  // Also draws the chips, and asks again what goes.
  setNewChat(newChat || Boolean(entry.wantedNewChat))
  showNotice(draft.trim() ? '書きかけの質問の後ろに足しました。' : '')
  $('question').focus()
}

function atEnd() {
  const thread = $('thread')
  return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80
}

/** Show the end of the thread, or the start of the last reply when that is taller than the view. */
function scrollToNewest() {
  const thread = $('thread')
  const reply = thread.lastElementChild?.querySelector('.reply')
  const replyTop = reply ? reply.getBoundingClientRect().top - thread.getBoundingClientRect().top + thread.scrollTop : Infinity
  thread.scrollTop = scrollTarget({ replyTop, viewport: thread.clientHeight, total: thread.scrollHeight })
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
  // The seconds are outside the live region: read aloud once a second they would be noise.
  const text = (waiting ? stages.idle : stages[entry.stage]) || ''
  if ($('status-text').textContent !== text) $('status-text').textContent = text
  $('status-detail').textContent = waiting ? `(${idleSec} 秒止まると送ります。${seconds} 秒経過)` : ''
  $('now').hidden = !waiting
  $('cancel').hidden = !waiting
}

function update(entry, { follow = false } = {}) {
  // The answer to a request can arrive after events that are newer than it.
  const known = entries.get(entry.id)
  const stale = known && (known.rev ?? 0) > (entry.rev ?? 0)
  // Only a question on its way, or its end, moves the thread, and not for someone reading
  // further up. (The status bar takes room from the thread as the stages go by.)
  const going = !FINISHED.has(entry.stage) || !known || !FINISHED.has(known.stage)
  const move = follow || (!stale && going && atEnd())
  // A question that has just ended changed what the next one takes (only what is new since).
  if (!stale && FINISHED.has(entry.stage) && (!known || !FINISHED.has(known.stage))) refreshAttach()
  if (!stale) {
    entries.set(entry.id, entry)
    $('empty').hidden = true
    renderEntry(entry)
  }
  renderStatus()
  if (move) scrollToNewest()
}

// --------------------------------------------------------------------------------- actions

async function send(event) {
  event?.preventDefault()
  showFormError('')
  const own = $('plain').checked ? '' : chosenMode()?.question
  if (!$('question').value.trim() && !own) return showFormError('質問を入力してください。')
  addFile()
  // A preview still on its way would cover the box.
  panels++
  $('send').disabled = true
  try {
    const { entry } = await api('ask', request())
    $('question').value = ''
    files = []
    setNewChat(false)
    showNotice('')
    showAttach(false)
    $('question').focus()
    update(entry, { follow: true })
  } catch (error) {
    showFormError(error.message)
  } finally {
    renderStatus()
  }
}

function showMenu(open) {
  $('menu').hidden = !open
  $('menu-button').setAttribute('aria-expanded', String(open))
}

function closePreview() {
  closePanels()
  $('menu-button').focus()
}

async function preview() {
  showFormError('')
  showMenu(false)
  closePanels()
  addFile()
  const mine = panels
  try {
    const shown = await api('preview', request())
    if (mine !== panels) return
    $('preview-meta').textContent = shown.head.join('、')
    $('preview-text').textContent = shown.prompt
    $('preview-file-box').hidden = !shown.historyFile
    if (shown.historyFile) {
      $('preview-file-title').textContent = `添付する会話のファイル「${shown.historyFile.name}」(${shown.historyFile.chars} 文字)`
      $('preview-file').textContent = shown.historyFile.text
    }
    $('preview').hidden = false
    $('composer').hidden = true
    $('preview-close').focus()
  } catch (error) {
    if (mine !== panels) return
    $('menu-button').focus()
    showFormError(error.message)
  }
}

// ---------------------------------------------------------------- what to do with a reply
// These panels sit outside the thread, which is drawn again on every change of an entry.

// Grows whenever the panels change: what arrives for an earlier one leaves the page alone.
let panels = 0
let target = null // the entry the open panel is about
let opener = null // the button that opened it, for the focus to go back to
let overwrite = '' // the path the user was told exists
// What was written in the hand-over panel, by entry: the panel can close before it is sent.
const handoffDrafts = new Map()

// The question box makes room while a panel is open; what was typed in it stays.
function showPanel(id) {
  $(id).hidden = false
  $('preview').hidden = true
  $('composer').hidden = true
}

function closePanels() {
  panels++
  $('composer').hidden = false
  $('preview').hidden = true
  $('save-box').hidden = true
  $('handoff-box').hidden = true
  target = null
  opener?.focus()
  opener = null
}

function panelMessage(id, message) {
  $(id).textContent = message || ''
  $(id).hidden = !message
}

function setOverwrite(path) {
  overwrite = path
  $('save-go').textContent = path ? '上書きする' : '保存'
}

function openSave(entry, button) {
  closePanels()
  opener = button
  target = entry.id
  $('save-of').textContent = `「${entry.question.split('\n')[0].slice(0, 60)}」への返答`
  $('save-path').value = entry.savedTo || saveName(entry)
  setOverwrite('')
  panelMessage('save-message', '')
  showPanel('save-box')
  $('save-path').focus()
  $('save-path').select()
}

async function save(event) {
  event.preventDefault()
  const path = $('save-path').value.trim()
  const mine = panels
  panelMessage('save-message', '')
  $('save-go').disabled = true
  try {
    const result = await api('save', { id: target, path, overwrite: Boolean(overwrite) && overwrite === path })
    if (mine !== panels) {
      if (result.exists) showFormError(`${result.path} はすでにあるため、保存していません。`)
    } else if (result.exists) {
      setOverwrite(path)
      panelMessage('save-message', `${result.path} はすでにあります。上書きするなら「上書きする」を押してください。`)
    } else {
      closePanels()
    }
  } catch (error) {
    if (mine === panels) panelMessage('save-message', error.message)
    else showFormError(`返答を保存できませんでした: ${error.message}`)
  } finally {
    $('save-go').disabled = false
  }
}

function showHandoffSize() {
  $('handoff-size').textContent = `${[...$('handoff-text').value].length} 文字`
}

function openHandoff(entry, button) {
  closePanels()
  opener = button
  target = entry.id
  const draft = handoffDrafts.get(entry.id)
  $('handoff-instruction').value = draft?.instruction ?? ''
  $('handoff-text').value = draft?.text ?? entry.reply
  showHandoffSize()
  panelMessage('handoff-message', '')
  showPanel('handoff-box')
  $('handoff-instruction').focus()
}

function keepHandoffDraft() {
  if (target !== null) handoffDrafts.set(target, { instruction: $('handoff-instruction').value, text: $('handoff-text').value })
  showHandoffSize()
}

async function handOff(event) {
  event.preventDefault()
  const id = target
  const mine = panels
  panelMessage('handoff-message', '')
  $('handoff-go').disabled = true
  try {
    await api('handoff', { id, instruction: $('handoff-instruction').value, text: $('handoff-text').value })
    handoffDrafts.delete(id)
    if (mine === panels) closePanels()
  } catch (error) {
    if (mine === panels) panelMessage('handoff-message', error.message)
    else showFormError(error.message)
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
  box.value = restoreDraft(box.value, prefill.text)
  showNotice(prefill.notice)
  refreshAttach()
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
    // After a reconnection the entries are mostly the ones already drawn: leave those alone.
    const ids = new Set(s.entries.map((entry) => entry.id))
    for (const id of [...entries.keys()]) {
      if (ids.has(id)) continue
      entries.delete(id)
      document.querySelector(`[data-entry="${id}"]`)?.remove()
    }
    const follow = atEnd()
    for (const entry of s.entries) {
      entries.set(entry.id, entry)
      renderEntry(entry)
    }
    $('empty').hidden = entries.size > 0
    renderStatus()
    if (follow) scrollToNewest()
    applyPrefill(s.prefill)
    if (!connect.started) {
      connect.started = true
      loadProfiles(loadOptions(s.defaults))
      applySettings()
    }
  })
  source.addEventListener('entry', (e) => update(JSON.parse(e.data)))
  source.addEventListener('prefill', (e) => applyPrefill(JSON.parse(e.data)))
}

$('composer').addEventListener('submit', send)
$('question').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(e)
})
// An `@path` in the question is a file that goes with it. Once the typing has paused.
$('question').addEventListener('input', () => refreshAttach(800))
$('preview-button').addEventListener('click', preview)
$('preview-close').addEventListener('click', closePreview)
$('save-form').addEventListener('submit', save)
$('save-path').addEventListener('input', () => setOverwrite(''))
$('save-close').addEventListener('click', closePanels)
$('handoff-form').addEventListener('submit', handOff)
for (const id of ['handoff-instruction', 'handoff-text']) $(id).addEventListener('input', keepHandoffDraft)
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
$('attach').addEventListener('click', () => showAttach($('attach-row').hidden))
for (const id of ['plain', 'no-log', 'context', 'history-file']) {
  $(id).addEventListener('change', () => {
    if (id === 'context') historyChoice = false
    applySettings()
    saveOptions()
  })
}
// What goes with a question changes as GitHub Copilot works: look again when the page comes back.
window.addEventListener('focus', () => refreshAttach())
$('menu-button').addEventListener('click', () => showMenu($('menu').hidden))
document.addEventListener('pointerdown', (e) => {
  if (!$('menu').contains(e.target) && !$('menu-button').contains(e.target)) showMenu(false)
})
document.addEventListener('keydown', (e) => {
  // Escape while composing Japanese belongs to the input method.
  if (e.key !== 'Escape' || e.isComposing) return
  if (!$('menu').hidden) {
    showMenu(false)
    $('menu-button').focus()
  } else if (!$('preview').hidden) closePreview()
  else if (!$('save-box').hidden) closePanels()
  else if ($('attach-row').contains(document.activeElement)) showAttach(false)
})
$('now').addEventListener('click', () => api('now').catch((error) => showFormError(error.message)))
$('cancel').addEventListener('click', () => api('cancel').catch((error) => showFormError(error.message)))
$('inspect').addEventListener('click', inspect)
setInterval(() => waitingSince && renderStatus(), 1000)

connect()
