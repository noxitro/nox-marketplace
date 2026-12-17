// The m365 screen. Requests go to the extension with fetch (POST api/<name>); the progress of
// questions comes back as server-sent events (snapshot, entry, prefill). Every text from the
// extension or Microsoft 365 Copilot is put in with textContent, never as HTML.
import { DEFAULT_PROFILE, manualStarted, manualSteps, profileOptions, restoreDraft, saveName, savedProfile, scrollTarget, settingChips, sendLabel, withPending } from './logic.js'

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
// How the copy of the question sent by hand went: { id, copied, opened, edge }; { pending: true }
// while it is being copied.
let handed = null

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
    method: $('method').value,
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
  $('method').value = ['auto', 'manual'].includes(saved.method) ? saved.method : defaults.method
  return saved
}

/** Show what a change of the settings means: the chips, and what "no instructions" turns off. */
function applySettings() {
  const plain = $('plain').checked
  for (const id of ['profile', 'attach', 'file-input', 'file-add']) $(id).disabled = plain
  renderChips()
  renderMethod()
}

/** The send button and the box say which way the next question goes. */
function renderMethod() {
  const manual = $('method').value === 'manual'
  $('send').textContent = sendLabel({ method: $('method').value, newChat, started: manualStarted([...entries.values()]) })
  $('question').placeholder = manual ? '質問を入力(Ctrl+Enter でコピー。@docs/a.md でも添付)…' : '質問を入力(Ctrl+Enter で送信。@docs/a.md でも添付)…'
  $('method-note').textContent = manual
    ? '送る文面をクリップボードに入れ、ブラウザーで M365 Copilot を開きます。貼り付け・送信・返答のコピーはご自身で行います。アプリは操作しません。'
    : 'M365 Copilot のデスクトップアプリに入力して送り、返答を読み取ります。キーボードとマウスの操作が止まってから、アプリを前面に出します。'
}

function settings() {
  return {
    newChat,
    plain: $('plain').checked,
    noLog: $('no-log').checked,
    context: $('context').value,
    historyFile: $('history-file').checked,
    method: $('method').value,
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
  const profile = $('profile').value
  const now = settings()
  return {
    ...now,
    question: $('question').value,
    profile: profile === DEFAULT_PROFILE ? undefined : profile,
    files: now.plain ? [] : files.slice(),
  }
}

function showFormError(message) {
  $('form-error').textContent = message || ''
  $('form-error').hidden = !message
}

function setNewChat(on) {
  newChat = on
  $('new-chat').setAttribute('aria-pressed', String(on))
  renderChips()
  renderMethod()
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
}

function showAttach(open) {
  if (!open) addFile()
  $('attach-row').hidden = !open
  $('attach').setAttribute('aria-expanded', String(open))
  $(open ? 'file-input' : 'attach').focus()
}

// ---------------------------------------------------------------------------- profiles

async function loadProfiles(saved) {
  const select = $('profile')
  try {
    const info = await api('profiles')
    const options = profileOptions(info)
    select.replaceChildren(...options.map((o) => Object.assign(new Option(o.label, o.value), { title: o.title })))
    select.value = savedProfile(saved.profile, options)
    const lines = ['読み込んだ m365.json:', ...(info.sources.length ? info.sources.map((s) => `- ${s}`) : ['- (見つかりません)'])]
    if (info.problems.length) lines.push('', '読み込めなかったもの(直すまで、指示を付けない送信だけができます):', ...info.problems.map((p) => `- ${p}`))
    $('profile-info').textContent = lines.join('\n')
    $('profile-info').hidden = false
    if (info.problems.length) showFormError(`m365.json に問題があります。右上の「⋯」の「診断」を見てください。`)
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

function entryTags(entry) {
  const tags = [timeOf(entry.at)]
  if (entry.method === 'manual') tags.push('手で送る')
  if (entry.plain) tags.push('指示なし')
  else if (entry.profile) tags.push(`返答の指示 ${entry.profile}`)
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
  $('question').value = restoreDraft(draft, entry.question)
  for (const path of entry.picked ?? []) files = withPending(files, path)
  renderChips()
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
  renderManual(entry?.stage === 'manual' ? entry : null)
  box.hidden = !entry || entry.stage === 'manual'
  if (!entry || entry.stage === 'manual') {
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
  if (!stale) {
    entries.set(entry.id, entry)
    $('empty').hidden = true
    renderEntry(entry)
  }
  renderStatus()
  renderMethod()
  if (move) scrollToNewest()
}

// --------------------------------------------------------------------------------- actions

/** The question box is done with: it went, or waits for its reply in the manual box. */
function clearComposer() {
  $('question').value = ''
  files = []
  setNewChat(false)
  showNotice('')
  $('preview').hidden = true
  showAttach(false)
}

async function send(event) {
  event?.preventDefault()
  showFormError('')
  if (!$('question').value.trim()) return showFormError('質問を入力してください。')
  addFile()
  if ($('method').value === 'manual') return sendByHand()
  $('send').disabled = true
  try {
    const { entry } = await api('ask', request())
    clearComposer()
    $('question').focus()
    update(entry, { follow: true })
  } catch (error) {
    showFormError(error.message)
  } finally {
    renderStatus()
  }
}

// -------------------------------------------------------------------------- sending by hand

/**
 * Put `text` (a string, or a promise of one) on the clipboard. The write is started at once, in
 * the click that asked for it, so that the browser still counts it as the user's doing while the
 * text is being prepared.
 */
async function copyText(text) {
  try {
    if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
      const blob = Promise.resolve(text).then((t) => new Blob([t], { type: 'text/plain' }))
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      return true
    }
    await navigator.clipboard.writeText(await text)
    return true
  } catch {
    return false
  }
}

async function sendByHand() {
  $('send').disabled = true
  handed = { pending: true }
  const asked = api('copy', request())
  const copied = copyText(asked.then((r) => r.prompt))
  let entry
  try {
    ;({ entry } = await asked)
  } catch (error) {
    handed = null
    showFormError(error.message)
    renderStatus()
    return
  }
  handed = { id: entry.id, copied: await copied, opened: false, edge: false }
  clearComposer()
  update(entry, { follow: true })
  // A new chat opens in the browser once the text is on the clipboard: with the browser in
  // front, the text could no longer be copied from here.
  if (handed.copied && entry.newChat) await openM365()
  else renderStatus()
  $(handed.copied ? 'paste-text' : 'manual-prompt').focus()
}

async function openM365() {
  manualMessage('')
  try {
    const { opened, edge } = await api('open')
    if (handed && !handed.pending) Object.assign(handed, { opened, edge })
    if (!opened) manualMessage('ブラウザーを開けませんでした。ブラウザーで https://m365.cloud.microsoft/chat を開いてください。')
  } catch (error) {
    manualMessage(error.message)
  }
  renderStatus()
}

function manualMessage(message) {
  panelMessage('manual-message', message)
}

/** The box for the question sent by hand that waits for its reply; hidden when there is none. */
function renderManual(entry) {
  const box = $('manual-box')
  if (!entry) {
    if (!box.hidden) {
      box.hidden = true
      $('paste-text').value = ''
      manualMessage('')
    }
    return
  }
  // Opened again after a reload, the page does not know how the copy went (`copied` unknown):
  // it says nothing about it, and "copy again" is there.
  const mine = handed?.pending ? null : handed?.id === entry.id ? handed : { id: entry.id, copied: undefined, opened: false, edge: false }
  box.hidden = false
  box.dataset.entry = String(entry.id)
  $('manual-of').textContent = `「${entry.question.split('\n')[0].slice(0, 60)}」の返答を待っています(${entry.newChat ? '新しいチャット' : '同じチャットの続き'})`
  const steps = manualSteps({ newChat: entry.newChat, opened: Boolean(mine?.opened), attachByHand: entry.attachByHand })
  $('manual-copied').textContent = !mine?.copied ? '' : mine.opened ? `文面をコピーし、${mine.edge ? 'Edge' : '既定のブラウザー'}で開きました` : '文面をコピーしました'
  const list = $('manual-steps')
  if (list.dataset.for !== JSON.stringify(steps)) {
    list.dataset.for = JSON.stringify(steps)
    list.replaceChildren(...steps.map((s) => el('li', '', s)))
  }
  const file = entry.attachByHand?.[0] ?? ''
  $('manual-files').hidden = !file
  if ($('manual-file').textContent !== file) {
    $('manual-file').textContent = file
    $('manual-file-copy').textContent = 'パスをコピー'
  }
  $('manual-fallback').hidden = mine?.copied !== false
  if (mine?.copied === false && $('manual-prompt').value !== entry.prompt) $('manual-prompt').value = entry.prompt
}

/** The entry the manual box is about: the one it shows, so that a reply never goes to another. */
const manualEntry = () => entries.get(Number($('manual-box').dataset.entry))

async function pasteReply(event) {
  event.preventDefault()
  manualMessage('')
  const entry = manualEntry()
  if (!entry) return
  let text = $('paste-text').value
  if (!text.trim()) {
    try {
      text = await navigator.clipboard.readText()
    } catch {
      manualMessage('クリップボードを読めませんでした。返答を上の欄に Ctrl+V で貼ってから、もう一度押してください。')
      $('paste-text').focus()
      return
    }
  }
  $('paste-go').disabled = true
  try {
    const done = await api('paste', { id: entry.id, text })
    handed = null
    update(done, { follow: true })
    $('question').focus()
  } catch (error) {
    manualMessage(error.message)
  } finally {
    $('paste-go').disabled = false
  }
}

async function withdraw() {
  const entry = manualEntry()
  if (!entry) return
  try {
    const done = await api('withdraw', { id: entry.id })
    handed = null
    update(done)
    $('question').focus()
  } catch (error) {
    manualMessage(error.message)
  }
}

async function recopy(button) {
  const entry = manualEntry()
  if (!entry) return
  const ok = await copyText(entry.prompt)
  handed = { ...(handed?.id === entry.id ? handed : { id: entry.id, opened: false, edge: false }), copied: ok }
  renderStatus()
  if (!ok) $('manual-prompt').focus()
  else button.focus()
}

function showMenu(open) {
  $('menu').hidden = !open
  $('menu-button').setAttribute('aria-expanded', String(open))
}

function closePreview() {
  $('preview').hidden = true
  $('menu-button').focus()
}

async function preview() {
  showFormError('')
  showMenu(false)
  closePanels()
  addFile()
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
    $('preview-close').focus()
  } catch (error) {
    $('menu-button').focus()
    showFormError(error.message)
  }
}

// ---------------------------------------------------------------- what to do with a reply
// These panels sit outside the thread, which is drawn again on every change of an entry.

let target = null // the entry the open panel is about
let opener = null // the button that opened it, for the focus to go back to
let overwrite = '' // the path the user was told exists

// The question box makes room while a panel is open; what was typed in it stays.
function showPanel(id) {
  $(id).hidden = false
  $('preview').hidden = true
  $('composer').hidden = true
}

function closePanels() {
  $('composer').hidden = false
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

function openHandoff(entry, button) {
  closePanels()
  opener = button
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
  box.value = restoreDraft(box.value, prefill.text)
  showNotice(prefill.notice)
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
    renderMethod()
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
$('preview-button').addEventListener('click', preview)
$('preview-close').addEventListener('click', closePreview)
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
$('attach').addEventListener('click', () => showAttach($('attach-row').hidden))
for (const id of ['profile', 'plain', 'no-log', 'context', 'history-file', 'method']) {
  $(id).addEventListener('change', () => {
    applySettings()
    saveOptions()
  })
}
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
$('manual-form').addEventListener('submit', pasteReply)
$('manual-withdraw').addEventListener('click', withdraw)
$('manual-recopy').addEventListener('click', (e) => recopy(e.currentTarget))
$('manual-open').addEventListener('click', openM365)
$('manual-file-copy').addEventListener('click', async (e) => {
  const button = e.currentTarget
  button.textContent = (await copyText($('manual-file').textContent)) ? 'コピーしました' : 'コピーできません'
})
setInterval(() => waitingSince && renderStatus(), 1000)

connect()
